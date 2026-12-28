"""Configuration paths, secret-redacting JSONL logging, remote identity
validation, and one-way SSH secure-mode latching for the Clawd Hermes plugin.
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

try:
    from hermes_constants import get_hermes_home as _hermes_get_hermes_home  # type: ignore
except Exception:
    _hermes_get_hermes_home = None

CLAWD_SERVER_ID = "clawd-on-desk"
REMOTE_IDENTITY_VERSION = 2
REMOTE_IDENTITY_FILENAME = "clawd-remote.json"
SSH_SECURE_MARKER_FILENAME = "clawd-ssh-secure-v1"
# The latch checks existence only; this constant documents the exact on-disk contract.
SSH_SECURE_MARKER_CONTENT = "clawd-ssh-secure-v1"
ROUTING_NONCE_RE = re.compile(r"^[a-f0-9]{32}$", re.ASCII)
INSTALL_ID_RE = re.compile(r"^[a-f0-9]{64}$", re.ASCII)
SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$", re.ASCII)
SERVER_PORTS = (23333, 23334, 23335, 23336, 23337)
MAX_STRING = 2000
MAX_LIST = 20
MAX_DICT = 60
MAX_DEPTH = 4

_secure_latched: bool = False
_secure_latch_lock = threading.Lock()
_secure_latch_source: str = ""
_log_lock = threading.Lock()

_facade: Any = None


def _bind_facade(facade: Any) -> None:
    global _facade
    _facade = facade


def _f() -> Any:
    return _facade if _facade is not None else sys.modules[__name__]


def _debug_enabled() -> bool:
    value = _f().os.environ.get("CLAWD_HERMES_DEBUG", "").strip().lower()
    return value in ("1", "true", "yes", "on")


def _hermes_home() -> Path:
    if callable(_hermes_get_hermes_home):
        try:
            return Path(_hermes_get_hermes_home())
        except Exception:
            pass

    os_mod = _f().os
    value = os_mod.environ.get("HERMES_HOME", "").strip()
    if value:
        return Path(value)

    local = os_mod.environ.get("LOCALAPPDATA", "").strip()
    if local:
        candidate = Path(local) / "hermes"
        if (candidate / "config.yaml").exists():
            return candidate

    return Path.home() / ".hermes"


def _log_path() -> Path:
    return _f()._hermes_home() / "logs" / "clawd-hermes-plugin.jsonl"


def _runtime_path() -> Path:
    return Path.home() / ".clawd" / "runtime.json"


def _remote_identity_path() -> Path:
    override = _f().os.environ.get("CLAWD_REMOTE_IDENTITY_PATH", "").strip()
    if override:
        return Path(override)
    return Path.home() / ".claude" / "hooks" / REMOTE_IDENTITY_FILENAME


def _ssh_secure_marker_path() -> Path:
    override = _f().os.environ.get("CLAWD_SSH_SECURE_MARKER_PATH", "").strip()
    if override:
        return Path(override)
    try:
        return Path(__file__).resolve().parent / SSH_SECURE_MARKER_FILENAME
    except Exception:
        return _f()._hermes_home() / "plugins" / "clawd-on-desk" / SSH_SECURE_MARKER_FILENAME


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _is_secret_key(key: Any) -> bool:
    text = str(key).lower()
    return any(part in text for part in ("token", "secret", "api_key", "apikey", "authorization", "nonce"))


def _safe_value(value: Any, depth: int = 0) -> Any:
    if depth > MAX_DEPTH:
        return f"<{type(value).__name__}>"
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        if len(value) > MAX_STRING:
            return value[:MAX_STRING] + f"...<truncated {len(value) - MAX_STRING} chars>"
        return value
    if isinstance(value, bytes):
        return f"<bytes {len(value)}>"
    if isinstance(value, (list, tuple, set)):
        items = list(value)
        out = [_safe_value(item, depth + 1) for item in items[:MAX_LIST]]
        if len(items) > MAX_LIST:
            out.append(f"<truncated {len(items) - MAX_LIST} items>")
        return out
    if isinstance(value, dict):
        out: Dict[str, Any] = {}
        items = list(value.items())
        for key, entry in items[:MAX_DICT]:
            key_text = str(key)
            out[key_text] = "<redacted>" if _is_secret_key(key_text) else _safe_value(entry, depth + 1)
        if len(items) > MAX_DICT:
            out["<truncated>"] = len(items) - MAX_DICT
        return out
    return repr(value)[:MAX_STRING]


def _append_log(record: Dict[str, Any], force: bool = False) -> None:
    if not force and not _debug_enabled():
        return
    try:
        path = _f()._log_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        line = json.dumps(record, ensure_ascii=False, default=str)
        with _log_lock:
            with path.open("a", encoding="utf-8") as handle:
                handle.write(line + "\n")
    except Exception:
        # Hooks must never interfere with Hermes.
        pass


def _normalize_local_port(value: Any) -> Optional[int]:
    # Numeric JSON values are compared by value (JS cannot distinguish 45000.0
    # from 45000); bool is never a port. Strings must be canonical ASCII decimal.
    if isinstance(value, str):
        if re.fullmatch(r"[1-9][0-9]{0,4}", value) is None:
            return None
        value = int(value)
    if type(value) not in (int, float):
        return None
    if not 1 <= value <= 65535 or int(value) != value:
        return None
    return int(value)


def _read_runtime_port() -> Optional[int]:
    try:
        data = json.loads(_runtime_path().read_text(encoding="utf-8"))
        return _normalize_local_port(data.get("port")) if data.get("app") == CLAWD_SERVER_ID else None
    except Exception:
        return None


def _read_remote_identity() -> Tuple[Optional[Dict[str, Any]], str]:
    try:
        raw = json.loads(_remote_identity_path().read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None, "identity-missing"
    except Exception:
        return None, "identity-unreadable"

    if not isinstance(raw, dict):
        return None, "identity-invalid"

    version = raw.get("version")
    layout_version = raw.get("layoutVersion")
    runtime_key = raw.get("runtimeKey")
    profile_id = raw.get("profileId")
    install_id = raw.get("installId")
    remote_port_value = raw.get("remotePort")
    routing_nonce = raw.get("routingNonce")
    deployed_at = raw.get("deployedAt")

    if isinstance(remote_port_value, bool):
        remote_port = None
    elif isinstance(remote_port_value, int):
        remote_port = remote_port_value
    elif isinstance(remote_port_value, str) and re.fullmatch(r"[0-9]+", remote_port_value, re.ASCII):
        try:
            remote_port = int(remote_port_value)
        except (ValueError, OverflowError):
            remote_port = None
    else:
        remote_port = None

    deployed_at_valid = isinstance(deployed_at, (int, float)) and not isinstance(deployed_at, bool)
    if deployed_at_valid:
        try:
            deployed_at_valid = math.isfinite(deployed_at) and deployed_at > 0
        except (OverflowError, ValueError):
            deployed_at_valid = False

    if (
        not isinstance(version, int)
        or isinstance(version, bool)
        or version != REMOTE_IDENTITY_VERSION
        or not isinstance(layout_version, int)
        or isinstance(layout_version, bool)
        or layout_version <= 0
        or not isinstance(runtime_key, str)
        or SAFE_ID_RE.fullmatch(runtime_key) is None
        or not isinstance(profile_id, str)
        or SAFE_ID_RE.fullmatch(profile_id) is None
        or not isinstance(install_id, str)
        or INSTALL_ID_RE.fullmatch(install_id) is None
        or remote_port not in SERVER_PORTS
        or not isinstance(routing_nonce, str)
        or ROUTING_NONCE_RE.fullmatch(routing_nonce) is None
        or not deployed_at_valid
    ):
        return None, "identity-invalid"

    return {
        "version": version,
        "layoutVersion": layout_version,
        "runtimeKey": runtime_key,
        "profileId": profile_id,
        "installId": install_id,
        "remotePort": remote_port,
        "routingNonce": routing_nonce,
        "deployedAt": deployed_at,
    }, "ok"


def _env_flag_enabled(name: str) -> bool:
    value = _f().os.environ.get(name, "").strip().lower()
    return value not in ("", "0", "false")


def _latch_secure_mode(source: str) -> bool:
    global _secure_latched, _secure_latch_source
    facade = _f()
    first_latch = False
    with _secure_latch_lock:
        if not getattr(facade, "_secure_latched", _secure_latched):
            _secure_latched = True
            _secure_latch_source = source
            facade._secure_latched = True
            facade._secure_latch_source = source
            first_latch = True
    if first_latch:
        facade._append_log({
            "ts": _utc_now(),
            "event": "secure_transport_latched",
            "source": source,
        }, force=False)
    return True


def _path_exists_for_secure_latch(path: Path, override_name: str) -> bool:
    try:
        return path.exists()
    except Exception:
        return bool(_f().os.environ.get(override_name, "").strip())


def _ssh_secure_mode() -> bool:
    if getattr(_f(), "_secure_latched", _secure_latched):
        return True
    if _env_flag_enabled("CLAWD_SSH_REMOTE"):
        return _latch_secure_mode("env")
    if _path_exists_for_secure_latch(_ssh_secure_marker_path(), "CLAWD_SSH_SECURE_MARKER_PATH"):
        return _latch_secure_mode("marker")
    if _path_exists_for_secure_latch(_remote_identity_path(), "CLAWD_REMOTE_IDENTITY_PATH"):
        return _latch_secure_mode("identity")
    return False


def _resolve_secure_transport() -> Dict[str, Any]:
    facade = _f()
    if not facade._ssh_secure_mode():
        return {"secure": False, "identity": None, "reason": "local"}
    identity, reason = facade._read_remote_identity()
    if identity is None:
        facade._append_log({"event": "secure_identity_unavailable", "reason": reason}, force=False)
    return {"secure": True, "identity": identity, "reason": reason}
