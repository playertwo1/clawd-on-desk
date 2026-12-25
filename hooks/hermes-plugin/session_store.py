"""Thread-env helpers, session and task LRU maps, platform lookup,
and state payload builders for the Clawd Hermes plugin.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
from typing import Any, Dict, Optional, Tuple

AGENT_ID = "hermes"
TASK_SESSION_TTL_SECONDS = 10 * 60
MAX_TASK_SESSION_IDS = 256
TOOL_HOOKS = {"pre_tool_call", "post_tool_call"}

_session_lock = threading.Lock()
_active_session_id = ""
_task_session_ids: Dict[str, Tuple[str, float]] = {}
_known_session_ids: Dict[str, float] = {}
_session_platforms: Dict[str, str] = {}

_facade: Any = None


def _bind_facade(facade: Any) -> None:
    global _facade
    _facade = facade


def _f() -> Any:
    return _facade if _facade is not None else sys.modules[__name__]


def _first_string(*values: Any) -> str:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _thread_env_string(name: str) -> str:
    try:
        # Hermes WebUI keeps per-run env in its internal api.config._thread_ctx.
        # If that module layout changes, fall back to process env for CLI safety.
        config = sys.modules.get("api.config")
        if config is None:
            return ""
        _thread_ctx = getattr(config, "_thread_ctx", None)
        env = getattr(_thread_ctx, "env", None)
        if isinstance(env, dict):
            return _first_string(env.get(name))
    except Exception:
        return ""
    return ""


def _runtime_cwd() -> str:
    os_mod = _f().os
    return _first_string(
        _thread_env_string("TERMINAL_CWD"),
        os_mod.environ.get("TERMINAL_CWD"),
        os_mod.environ.get("PWD"),
        os_mod.getcwd(),
    )


def _prune_task_session_ids(now: Optional[float] = None) -> None:
    task_map = _f()._task_session_ids
    if now is None:
        now = time.time()
    stale = [
        task_id for task_id, (_, seen_at) in task_map.items()
        if now - seen_at > TASK_SESSION_TTL_SECONDS
    ]
    for task_id in stale:
        task_map.pop(task_id, None)
    if len(task_map) <= MAX_TASK_SESSION_IDS:
        return
    overflow = len(task_map) - MAX_TASK_SESSION_IDS
    oldest = sorted(task_map.items(), key=lambda item: item[1][1])[:overflow]
    for task_id, _ in oldest:
        task_map.pop(task_id, None)


def _prune_known_session_ids(now: Optional[float] = None) -> None:
    facade = _f()
    known_map = facade._known_session_ids
    platforms_map = facade._session_platforms
    if now is None:
        now = time.time()
    stale = [
        session_id for session_id, seen_at in known_map.items()
        if now - seen_at > TASK_SESSION_TTL_SECONDS
    ]
    for session_id in stale:
        known_map.pop(session_id, None)
        platforms_map.pop(session_id, None)
    if len(known_map) <= MAX_TASK_SESSION_IDS:
        return
    overflow = len(known_map) - MAX_TASK_SESSION_IDS
    oldest = sorted(known_map.items(), key=lambda item: item[1])[:overflow]
    for session_id, _ in oldest:
        known_map.pop(session_id, None)
        platforms_map.pop(session_id, None)


def _remember_known_session(session_id: str, platform: str = "") -> None:
    if not session_id:
        return
    facade = _f()
    _prune_known_session_ids()
    facade._known_session_ids[session_id] = time.time()
    if platform:
        facade._session_platforms[session_id] = platform


def _is_known_session(session_id: str) -> bool:
    if not session_id:
        return False
    _prune_known_session_ids()
    return session_id in _f()._known_session_ids


def _remember_task_session(task_id: str, session_id: str) -> None:
    if not task_id or not session_id:
        return
    _prune_task_session_ids()
    _f()._task_session_ids[task_id] = (session_id, time.time())


def _lookup_task_session(task_id: str) -> str:
    if not task_id:
        return ""
    task_map = _f()._task_session_ids
    entry = task_map.get(task_id)
    if not entry:
        return ""
    session_id, seen_at = entry
    if time.time() - seen_at > TASK_SESSION_TTL_SECONDS:
        task_map.pop(task_id, None)
        return ""
    return session_id


def _forget_task_session(event_name: str, kwargs: Dict[str, Any]) -> None:
    if event_name != "post_tool_call":
        return
    task_id = _first_string(kwargs.get("task_id"))
    if task_id:
        _f()._task_session_ids.pop(task_id, None)


def _forget_session_task_mappings(session_id: str) -> None:
    if not session_id:
        return
    task_map = _f()._task_session_ids
    stale = [
        task_id for task_id, (mapped_session_id, _) in task_map.items()
        if mapped_session_id == session_id
    ]
    for task_id in stale:
        task_map.pop(task_id, None)


def _session_id(event_name: str, kwargs: Dict[str, Any]) -> str:
    facade = _f()
    explicit = _first_string(kwargs.get("session_id"), kwargs.get("session_key"))
    thread_session = _thread_env_string("HERMES_SESSION_KEY")
    task_id = _first_string(kwargs.get("task_id"))
    parent_id = _first_string(kwargs.get("parent_session_id"))
    if explicit:
        return explicit

    with _session_lock:
        remembered = _lookup_task_session(task_id)
        if remembered:
            return remembered
        # WebUI calls run_conversation(task_id=session_id), but Hermes Agent's
        # pre_tool_call helper currently omits session_id. Prefer that stable
        # session key over the process-global active-session fallback.
        if event_name in TOOL_HOOKS and task_id and _is_known_session(task_id):
            _remember_task_session(task_id, task_id)
            return task_id
        if event_name in TOOL_HOOKS and thread_session:
            _remember_known_session(thread_session)
            if task_id:
                _remember_task_session(task_id, thread_session)
            return thread_session
        active_sid = facade._active_session_id
        if event_name == "pre_tool_call" and task_id and active_sid:
            _remember_task_session(task_id, active_sid)
            return active_sid
        if parent_id:
            return parent_id
        if event_name == "post_tool_call" and task_id:
            return ""
        if active_sid:
            return active_sid

    if event_name in TOOL_HOOKS:
        return ""

    return task_id or "hermes:default"


def _remember_session(event_name: str, kwargs: Dict[str, Any]) -> None:
    global _active_session_id
    facade = _f()
    explicit = _first_string(kwargs.get("session_id"), kwargs.get("session_key"))
    task_id = _first_string(kwargs.get("task_id"))
    if not explicit:
        return
    platform = _first_string(kwargs.get("platform"))
    with _session_lock:
        if event_name == "on_session_reset":
            facade._task_session_ids.clear()
        _remember_known_session(explicit, platform)
        if event_name in (
            "on_session_start",
            "pre_llm_call",
            "post_llm_call",
            "on_session_end",
            "on_session_reset",
        ):
            _active_session_id = explicit
            facade._active_session_id = explicit
        if task_id:
            _remember_task_session(task_id, explicit)


def _finish_session_boundary(event_name: str, payload: Dict[str, Any]) -> None:
    global _active_session_id
    facade = _f()
    if event_name != "on_session_finalize":
        return
    session_id = _first_string(payload.get("session_id"))
    if not session_id:
        return
    with _session_lock:
        if facade._active_session_id == session_id:
            _active_session_id = ""
            facade._active_session_id = ""
        _forget_session_task_mappings(session_id)
        facade._known_session_ids.pop(session_id, None)
        facade._session_platforms.pop(session_id, None)


def _session_platform(session_id: str, kwargs: Dict[str, Any]) -> str:
    platform = _first_string(kwargs.get("platform"))
    if platform:
        return platform
    if not session_id:
        return ""
    with _session_lock:
        return _f()._session_platforms.get(session_id, "")


def _event_extra(event_name: str, kwargs: Dict[str, Any], session_id: str = "") -> Dict[str, Any]:
    extra: Dict[str, Any] = {}
    tool_name = _first_string(kwargs.get("tool_name"))
    if tool_name:
        extra["tool_name"] = tool_name
    tool_call_id = _first_string(kwargs.get("tool_call_id"))
    if tool_call_id:
        extra["tool_use_id"] = tool_call_id
    platform = _session_platform(session_id, kwargs)
    if platform:
        extra["platform"] = platform
    model = _first_string(kwargs.get("model"))
    if model:
        extra["model"] = model
    provider = _first_string(kwargs.get("provider"))
    if provider:
        extra["provider"] = provider
    return extra


def _tool_result_has_error(result: Any) -> bool:
    if isinstance(result, dict):
        exit_code = result.get("exit_code")
        return bool(result.get("error")) or (isinstance(exit_code, int) and exit_code != 0)
    if not isinstance(result, str):
        return False
    text = result.strip()
    if not text:
        return False
    try:
        parsed = json.loads(text)
        if not isinstance(parsed, dict):
            return False
        exit_code = parsed.get("exit_code")
        return bool(parsed.get("error")) or (isinstance(exit_code, int) and exit_code != 0)
    except Exception:
        return '"error"' in text[:500].lower()


def _state_payload(event_name: str, kwargs: Dict[str, Any]) -> Dict[str, Any]:
    facade = _f()
    state, clawd_event = facade.HOOK_TO_STATE[event_name]
    if event_name == "post_tool_call" and _tool_result_has_error(kwargs.get("result")):
        state, clawd_event = "error", "PostToolUseFailure"
    if event_name == "on_session_end":
        completed = kwargs.get("completed")
        interrupted = kwargs.get("interrupted")
        if completed is False and interrupted is not True:
            state, clawd_event = "error", "StopFailure"

    session_id = _session_id(event_name, kwargs)
    platform = _session_platform(session_id, kwargs)
    transport = facade._resolve_secure_transport()
    payload: Dict[str, Any] = {
        "agent_id": AGENT_ID,
        "hook_source": "hermes-plugin",
        "state": state,
        "event": clawd_event,
        "session_id": session_id,
        "cwd": facade._runtime_cwd(),
    }
    if transport["secure"]:
        orca_pane_key = facade._orca_pane_key_from_env(secure=True)
        if orca_pane_key:
            payload["orca_pane_key"] = orca_pane_key
    else:
        payload["agent_pid"] = facade.os.getpid()
    if not transport["secure"] and platform != "webui":
        facade._add_process_meta(payload)
    payload.update(_event_extra(event_name, kwargs, session_id))
    return payload
