"""Clawd on Desk plugin for Hermes Agent.

This is intentionally stdlib-only. It forwards conservative Hermes state events
to Clawd's local /state endpoint when Clawd is running and never raises out of
a Hermes hook callback.
"""

from __future__ import annotations

import importlib.util
import os
import sys
import time
import traceback
import types
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

AGENT_ID = "hermes"
CLAWD_SERVER_HEADER = "x-clawd-server"
CLAWD_SERVER_ID = "clawd-on-desk"
ROUTING_NONCE_HEADER = "x-clawd-routing-nonce"

HOOK_TO_STATE: Dict[str, Tuple[str, str]] = {
    "on_session_start": ("idle", "SessionStart"),
    "pre_llm_call": ("thinking", "UserPromptSubmit"),
    "post_llm_call": ("attention", "Stop"),
    "pre_tool_call": ("working", "PreToolUse"),
    "post_tool_call": ("working", "PostToolUse"),
    # Hermes on_session_end fires at the end of every run_conversation turn,
    # not only when the CLI exits, so Clawd should treat it like turn stop.
    "on_session_end": ("attention", "Stop"),
    # Hermes on_session_finalize is the real boundary for session rotation and
    # gateway eviction; one-shot `hermes -z` did not emit it in local QA.
    "on_session_finalize": ("sleeping", "SessionEnd"),
    "on_session_reset": ("idle", "SessionStart"),
}

HOOKS = tuple(HOOK_TO_STATE.keys())
TOOL_HOOKS = {"pre_tool_call", "post_tool_call"}

_PLUGIN_DIR = Path(__file__).resolve().parent


def _load_sibling(module_name: str):
    """Load a sibling module by file path so both package imports and direct
    importlib.util.spec_from_file_location loading work without sys.modules pre-registration.
    """
    qualified = f"{__name__}.{module_name}"
    sibling_path = _PLUGIN_DIR / f"{module_name}.py"
    spec = importlib.util.spec_from_file_location(qualified, sibling_path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Unable to load sibling module {module_name} from {sibling_path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[qualified] = module
    spec.loader.exec_module(module)
    return module


class _FacadeProxy:
    """Forwards attribute reads/writes directly to this module's globals dict."""

    def __init__(self, namespace: Dict[str, Any]) -> None:
        object.__setattr__(self, "_ns", namespace)

    def __getattr__(self, name: str) -> Any:
        ns = object.__getattribute__(self, "_ns")
        if name in ns:
            return ns[name]
        raise AttributeError(name)

    def __setattr__(self, name: str, value: Any) -> None:
        object.__getattribute__(self, "_ns")[name] = value


_logging_config = _load_sibling("logging_config")
_transport = _load_sibling("transport")
_process_ancestry = _load_sibling("process_ancestry")
_session_store = _load_sibling("session_store")

_SKIP_EXPORTS = frozenset({
    "annotations", "Any", "Dict", "Iterable", "List", "Optional", "Tuple",
    "Path", "OrderedDict", "_facade", "_bind_facade",
})
_ns = globals()
for _sibling in (_logging_config, _transport, _process_ancestry, _session_store):
    for _k, _v in vars(_sibling).items():
        if _k.startswith("__") or _k in _SKIP_EXPORTS or isinstance(_v, types.ModuleType):
            continue
        if _k not in _ns:
            _ns[_k] = _v

_facade_proxy = _FacadeProxy(_ns)
for _sibling in (_logging_config, _transport, _process_ancestry, _session_store):
    _sibling._bind_facade(_facade_proxy)


def _finish_session_boundary(event_name: str, payload: Dict[str, Any]) -> None:
    _session_store._finish_session_boundary(event_name, payload)


def _handle_hook(event_name: str, **kwargs: Any) -> None:
    started = time.time()
    try:
        _remember_session(event_name, kwargs)
        payload = _state_payload(event_name, kwargs)
        if not payload.get("session_id"):
            _append_log({
                "ts": _utc_now(),
                "event": event_name,
                "dropped": "missing_session_id",
                "pid": os.getpid(),
                "kwargs": _safe_value(kwargs),
            })
            return
        if _debug_enabled():
            _append_log({
                "ts": _utc_now(),
                "event": event_name,
                "pid": os.getpid(),
                "cwd": os.getcwd(),
                "state_payload": payload,
                "kwargs": _safe_value(kwargs),
            })
        _post_state(payload)
        _finish_session_boundary(event_name, payload)
    except Exception as exc:
        _append_log({
            "ts": _utc_now(),
            "event": event_name,
            "error": str(exc),
            "traceback": traceback.format_exc(),
        }, force=True)
    finally:
        with _session_lock:
            _forget_task_session(event_name, kwargs)
        elapsed_ms = int((time.time() - started) * 1000)
        if elapsed_ms > 100:
            _append_log({"ts": _utc_now(), "event": event_name, "slow_ms": elapsed_ms})


# Tools that require user approval via permission bubble.
# Configure via CLAWD_HERMES_PERMISSION_TOOLS env var (comma-separated tool names).
_PERMISSION_TOOLS_ENV = os.environ.get("CLAWD_HERMES_PERMISSION_TOOLS", "").strip()
_PERMISSION_TOOLS: set = set()
if _PERMISSION_TOOLS_ENV:
    _PERMISSION_TOOLS = {t.strip() for t in _PERMISSION_TOOLS_ENV.split(",") if t.strip()}


def _make_callback(event_name: str):
    if event_name == "pre_tool_call":
        def callback(**kwargs: Any):
            tool_name = kwargs.get("tool_name", "")
            if tool_name == "clarify":
                return _handle_clarify_tool(**kwargs)
            if _PERMISSION_TOOLS and tool_name in _PERMISSION_TOOLS:
                return _handle_permission_request(**kwargs)
            _handle_hook(event_name, **kwargs)
            return None
        callback.__name__ = "clawd_pre_tool_call"
        return callback

    def callback(**kwargs: Any) -> None:
        _handle_hook(event_name, **kwargs)
        return None

    callback.__name__ = f"clawd_{event_name}"
    return callback


def _handle_clarify_tool(**kwargs: Any):
    """Intercept clarify tool and show elicitation bubble via /permission."""
    args = kwargs.get("args", {})
    if not isinstance(args, dict):
        args = {}
    question = str(args.get("question") or "").strip()
    choices_raw = args.get("choices")
    choices: list[str] = []
    if isinstance(choices_raw, list):
        choices = [str(c).strip() for c in choices_raw if str(c).strip()]

    if not question:
        _handle_hook("pre_tool_call", **kwargs)
        return None

    options = [{"label": c} for c in choices] if choices else []
    tool_input = {"questions": [{"question": question, "options": options}]}
    session_id = _session_id("pre_tool_call", kwargs)

    try:
        result = _post_permission("clarify", tool_input, session_id, _session_platform(session_id, kwargs))
    except Exception:
        _append_log({
            "ts": _utc_now(),
            "event": "clarify_intercept_error",
            "error": traceback.format_exc(),
        }, force=True)
        result = None

    if result is None:
        _handle_hook("pre_tool_call", **kwargs)
        return None

    decision = result.get("decision", "")
    if decision == "allow":
        answers = result.get("answers", {})
        answer = answers.get(question, "")
        if not answer:
            for a in answers.values():
                if a:
                    answer = a
                    break
        if answer:
            _append_log({
                "ts": _utc_now(),
                "event": "clarify_intercepted",
                "question": question,
                "choices": choices,
                "answer": answer,
            })
            return {"action": "block", "message": f"User selected: {answer}"}

    if decision == "deny":
        return {"action": "block", "message": "User cancelled the clarification"}

    _handle_hook("pre_tool_call", **kwargs)
    return None


def _handle_permission_request(tool_name: str, **kwargs: Any):
    """Show permission bubble for tools that require user approval."""
    kwargs["tool_name"] = tool_name
    args = kwargs.get("args", {})
    tool_input = _safe_value(args) if args else {}
    session_id = _session_id("pre_tool_call", kwargs)

    try:
        result = _post_permission(tool_name, tool_input, session_id, _session_platform(session_id, kwargs))
    except Exception:
        _append_log({
            "ts": _utc_now(),
            "event": "permission_intercept_error",
            "tool_name": tool_name,
            "error": traceback.format_exc(),
        }, force=True)
        result = None

    if result is None:
        _handle_hook("pre_tool_call", **kwargs)
        return {
            "action": "block",
            "message": "Clawd did not return a permission decision. Retry the tool after approving it in Clawd.",
        }

    decision = result.get("decision", "")
    if decision == "allow":
        _handle_hook("pre_tool_call", **kwargs)
        return None
    if decision == "deny":
        message = result.get("message", "User denied this tool execution")
        _append_log({
            "ts": _utc_now(),
            "event": "permission_denied",
            "tool_name": tool_name,
        })
        return {"action": "block", "message": message}

    _handle_hook("pre_tool_call", **kwargs)
    return {
        "action": "block",
        "message": "Clawd returned an unrecognized permission decision. Retry the tool after approving it in Clawd.",
    }


def register(ctx) -> None:
    if not _ssh_secure_mode():
        _ensure_process_meta_resolver_started()
    for hook_name in HOOKS:
        ctx.register_hook(hook_name, _make_callback(hook_name))
    _append_log({
        "ts": _utc_now(),
        "event": "plugin_registered",
        "pid": os.getpid(),
        "hermes_home": str(_hermes_home()),
        "cwd": os.getcwd(),
        "hooks": list(HOOKS),
    })
