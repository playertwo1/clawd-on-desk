"""Cross-platform process tree queries, editor detection, tmux lookup,
background metadata resolution, and Orca pane key validation for the Clawd Hermes plugin.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any, Dict, Optional

TERMINAL_NAMES = {
    "win32": {
        "windowsterminal.exe", "cmd.exe", "powershell.exe", "pwsh.exe",
        "alacritty.exe", "wezterm-gui.exe", "mintty.exe", "conemu64.exe",
        "conemu.exe", "hyper.exe", "tabby.exe", "antigravity.exe",
        "warp.exe", "ghostty.exe",
    },
    "darwin": {"terminal", "iterm2", "alacritty", "wezterm-gui", "kitty", "hyper", "tabby", "warp", "ghostty"},
    "linux": {
        "gnome-terminal", "kgx", "konsole", "xfce4-terminal", "tilix",
        "alacritty", "wezterm", "wezterm-gui", "kitty", "ghostty",
        "xterm", "lxterminal", "terminator", "tabby", "hyper", "warp",
        "t3code",
    },
}
SYSTEM_BOUNDARY = {
    "win32": {"explorer.exe", "services.exe", "winlogon.exe", "svchost.exe", "system", "idle"},
    "darwin": {"launchd", "init", "systemd"},
    "linux": {"systemd", "init"},
}
EDITOR_NAMES = {
    "win32": {"code.exe": "code", "cursor.exe": "cursor"},
    "darwin": {"code": "code", "cursor": "cursor"},
    "linux": {"code": "code", "cursor": "cursor", "code-insiders": "code"},
}
EDITOR_PATH_CHECKS = (("visual studio code", "code"), ("cursor.app", "cursor"))
PROCESS_TREE_MAX_DEPTH = 8
PROCESS_QUERY_TIMEOUT_SECONDS = 0.8

_process_meta_lock = threading.Lock()
_process_meta_started = False
_process_meta_resolved = False
_process_meta: Dict[str, Any] = {}

_facade: Any = None


def _bind_facade(facade: Any) -> None:
    global _facade
    _facade = facade


def _f() -> Any:
    return _facade if _facade is not None else sys.modules[__name__]


def _platform_key() -> str:
    if sys.platform.startswith("win"):
        return "win32"
    if sys.platform == "darwin":
        return "darwin"
    return "linux"


def _normalize_process_name(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    text = value.strip().replace("\\", "/")
    if not text:
        return ""
    return Path(text).name.lower()


def _int_pid(value: Any) -> Optional[int]:
    try:
        pid = int(value)
    except Exception:
        return None
    return pid if pid > 0 else None


def _run_process_command(args: list[str], timeout: float = PROCESS_QUERY_TIMEOUT_SECONDS) -> Optional[subprocess.CompletedProcess]:
    kwargs: Dict[str, Any] = {
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "timeout": timeout,
    }
    if _f().os.name == "nt" and hasattr(subprocess, "CREATE_NO_WINDOW"):
        kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
    try:
        return subprocess.run(args, **kwargs)
    except Exception:
        return None


def _process_info(pid: int, name: Any, parent_pid: Any, path: Any = "", cmdline: Any = "") -> Optional[Dict[str, Any]]:
    parent = _int_pid(parent_pid)
    if not parent:
        return None
    normalized = _normalize_process_name(name or path)
    if not normalized:
        return None
    return {
        "pid": pid,
        "parent_pid": parent,
        "name": normalized,
        "path": path if isinstance(path, str) else "",
        "cmdline": cmdline if isinstance(cmdline, str) else "",
    }


def _windows_process_info_from_row(row: Any, fallback_pid: Optional[int] = None) -> Optional[Dict[str, Any]]:
    if not isinstance(row, dict):
        return None
    pid = _int_pid(row.get("ProcessId"))
    if not pid:
        pid = _int_pid(fallback_pid)
    if not pid:
        return None
    return _process_info(
        pid,
        row.get("Name"),
        row.get("ParentProcessId"),
        row.get("ExecutablePath") or "",
        row.get("CommandLine") or "",
    )


def _query_windows_process_snapshot() -> Dict[int, Dict[str, Any]]:
    script = (
        "Get-CimInstance Win32_Process | "
        "Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | "
        "ConvertTo-Json -Compress"
    )
    result = _f()._run_process_command(["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script], timeout=3.0)
    if not result or result.returncode != 0 or not result.stdout.strip():
        return {}
    try:
        parsed = json.loads(result.stdout)
    except Exception:
        return {}
    rows = parsed if isinstance(parsed, list) else [parsed]
    snapshot: Dict[int, Dict[str, Any]] = {}
    for row in rows:
        info = _windows_process_info_from_row(row)
        if info:
            snapshot[info["pid"]] = info
    return snapshot


def _query_windows_process_info(pid: int, snapshot: Optional[Dict[int, Dict[str, Any]]] = None) -> Optional[Dict[str, Any]]:
    if snapshot is not None:
        return snapshot.get(pid)

    run_cmd = _f()._run_process_command
    script = (
        f"$p=Get-CimInstance Win32_Process -Filter 'ProcessId={pid}' -ErrorAction SilentlyContinue; "
        "if ($p) { $p | Select-Object ProcessId,Name,ParentProcessId,ExecutablePath,CommandLine | ConvertTo-Json -Compress }"
    )
    result = run_cmd(["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script], timeout=3.0)
    if result and result.returncode == 0 and result.stdout.strip():
        try:
            row = json.loads(result.stdout)
            if isinstance(row, list):
                row = row[0] if row else {}
            info = _windows_process_info_from_row(row, pid)
            if info:
                return info
        except Exception:
            pass

    # PowerShell 7 exposes a Parent property on Get-Process. This is a useful
    # fallback when Win32_Process CIM is unavailable. Windows PowerShell 5.1
    # may return no Parent; that is fine.
    get_process_script = (
        f"$p=Get-Process -Id {pid} -ErrorAction SilentlyContinue; "
        "if ($p) { "
        "$name=$p.ProcessName + '.exe'; "
        "if ($p.Path) { $name=[IO.Path]::GetFileName($p.Path) }; "
        "$parentId=0; "
        "if ($p.Parent) { $parentId=$p.Parent.Id }; "
        f"[pscustomobject]@{{ProcessId={pid};Name=$name;ParentProcessId=$parentId;ExecutablePath=$p.Path;CommandLine=''}} | ConvertTo-Json -Compress "
        "}"
    )
    for shell in ("pwsh.exe", "powershell.exe"):
        result = run_cmd([shell, "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", get_process_script], timeout=2.5)
        if not result or result.returncode != 0 or not result.stdout.strip():
            continue
        try:
            row = json.loads(result.stdout)
            if isinstance(row, list):
                row = row[0] if row else {}
            info = _windows_process_info_from_row(row, pid)
            if info:
                return info
        except Exception:
            continue
    return None


def _query_linux_process_info(pid: int) -> Optional[Dict[str, Any]]:
    proc_dir = Path("/proc") / str(pid)
    try:
        stat_text = (proc_dir / "stat").read_text(encoding="utf-8", errors="replace")
        after_comm = stat_text.rsplit(")", 1)[1].strip().split()
        parent_pid = int(after_comm[1])
        name = (proc_dir / "comm").read_text(encoding="utf-8", errors="replace").strip()
        try:
            raw_cmdline = (proc_dir / "cmdline").read_bytes().replace(b"\x00", b" ").decode("utf-8", "replace")
        except Exception:
            raw_cmdline = ""
        return _process_info(pid, name, parent_pid, "", raw_cmdline)
    except Exception:
        return None


def _query_posix_process_info(pid: int) -> Optional[Dict[str, Any]]:
    facade = _f()
    if facade._platform_key() == "linux" and Path("/proc").exists():
        info = _query_linux_process_info(pid)
        if info:
            return info
    result = facade._run_process_command(["ps", "-o", "ppid=,comm=", "-p", str(pid)], timeout=0.8)
    if not result or result.returncode != 0:
        return None
    line = result.stdout.strip().splitlines()
    if not line:
        return None
    parts = line[-1].strip().split(None, 1)
    if len(parts) < 2:
        return None
    return _process_info(pid, parts[1], parts[0], parts[1], "")


def _query_process_info(pid: int) -> Optional[Dict[str, Any]]:
    if _f()._platform_key() == "win32":
        return _query_windows_process_info(pid)
    return _query_posix_process_info(pid)


_DEFAULT_QUERY_PROCESS_INFO = _query_process_info


def _detect_editor(platform: str, info: Dict[str, Any]) -> str:
    name = _normalize_process_name(info.get("name"))
    editor = EDITOR_NAMES.get(platform, EDITOR_NAMES["linux"]).get(name)
    if editor:
        return editor
    text = f"{info.get('path') or ''} {info.get('cmdline') or ''}".lower()
    for pattern, candidate in EDITOR_PATH_CHECKS:
        if pattern in text:
            return candidate
    return ""


def _resolve_process_metadata(start_pid: Optional[int] = None) -> Dict[str, Any]:
    facade = _f()
    os_mod = facade.os
    platform = facade._platform_key()
    terminal_names = TERMINAL_NAMES.get(platform, TERMINAL_NAMES["linux"])
    boundaries = SYSTEM_BOUNDARY.get(platform, SYSTEM_BOUNDARY["linux"])
    pid = _int_pid(start_pid if start_pid is not None else os_mod.getpid())
    if not pid:
        return {}

    pid_chain: list[int] = []
    seen = set()
    terminal_pid: Optional[int] = None
    editor_pid: Optional[int] = None
    detected_editor = ""
    query_process_info = facade._query_process_info
    windows_snapshot: Optional[Dict[int, Dict[str, Any]]] = None
    if platform == "win32" and query_process_info is _DEFAULT_QUERY_PROCESS_INFO:
        windows_snapshot = _query_windows_process_snapshot()

        if windows_snapshot:
            def query_process_info(snapshot_pid: int) -> Optional[Dict[str, Any]]:
                return _query_windows_process_info(snapshot_pid, windows_snapshot)

    for _ in range(PROCESS_TREE_MAX_DEPTH):
        if pid in seen:
            break
        seen.add(pid)
        info = query_process_info(pid)
        if not info:
            break
        current_pid = _int_pid(info.get("pid")) or pid
        name = _normalize_process_name(info.get("name"))
        parent_pid = _int_pid(info.get("parent_pid"))
        pid_chain.append(current_pid)

        if not detected_editor:
            editor = _detect_editor(platform, info)
            if editor:
                detected_editor = editor
                editor_pid = current_pid

        if name in terminal_names:
            terminal_pid = current_pid
        if name in boundaries:
            break
        if not parent_pid or parent_pid == current_pid or parent_pid <= 1:
            break
        pid = parent_pid

    source_pid = editor_pid or terminal_pid
    meta: Dict[str, Any] = {}
    if source_pid:
        meta["source_pid"] = source_pid
    if pid_chain:
        meta["pid_chain"] = pid_chain
    if detected_editor:
        meta["editor"] = detected_editor
    tmux_env = os_mod.environ.get("TMUX")
    if tmux_env:
        socket_path = tmux_env.split(",")[0]
        if socket_path and socket_path.startswith("/") and len(socket_path) <= 4096 and not re.search(r"[\x00\r\n]", socket_path):
            meta["tmux_socket"] = socket_path
        tmux_pane = os_mod.environ.get("TMUX_PANE")
        if tmux_pane:
            try:
                proc = subprocess.run(
                    ["tmux", "list-clients", "-t", tmux_pane, "-F", "#{client_tty}"],
                    capture_output=True,
                    text=True,
                    timeout=0.5,
                    check=False,
                )
                target = next((line.strip() for line in proc.stdout.splitlines() if line.strip()), "")
                if target and len(target) <= 256 and not target.startswith("-") and re.fullmatch(r"[\w./:-]+", target):
                    meta["tmux_client"] = target
            except Exception:
                pass
    return meta


def _resolve_process_meta_background() -> None:
    global _process_meta, _process_meta_resolved
    facade = _f()
    try:
        meta = facade._resolve_process_metadata()
        facade._append_log({"ts": facade._utc_now(), "event": "process_meta_resolved", "process_meta": meta})
    except Exception as exc:
        meta = {}
        facade._append_log({"ts": facade._utc_now(), "event": "process_meta_error", "error": str(exc)}, force=True)
    with _process_meta_lock:
        _process_meta = meta
        _process_meta_resolved = True
        facade._process_meta = meta
        facade._process_meta_resolved = True


def _ensure_process_meta_resolver_started() -> None:
    global _process_meta_started, _process_meta_resolved
    facade = _f()
    with _process_meta_lock:
        if getattr(facade, "_process_meta_started", _process_meta_started):
            return
        _process_meta_started = True
        facade._process_meta_started = True
    try:
        thread = threading.Thread(target=facade._resolve_process_meta_background, name="clawd-hermes-process-meta", daemon=True)
        thread.start()
    except Exception as exc:
        with _process_meta_lock:
            _process_meta_resolved = True
            facade._process_meta_resolved = True
        facade._append_log({"ts": facade._utc_now(), "event": "process_meta_thread_error", "error": str(exc)}, force=True)


def _cached_process_meta() -> Dict[str, Any]:
    facade = _f()
    with _process_meta_lock:
        resolved = getattr(facade, "_process_meta_resolved", _process_meta_resolved)
        meta = getattr(facade, "_process_meta", _process_meta)
        if not resolved or not meta:
            return {}
        return dict(meta)


_NESTED_TERMINAL_ENV = (
    "WT_SESSION", "ALACRITTY_WINDOW_ID", "WEZTERM_PANE", "KITTY_WINDOW_ID",
    "KONSOLE_VERSION", "GNOME_TERMINAL_SCREEN", "ConEmuPID", "TMUX", "STY", "ZELLIJ",
)


def _orca_pane_key_from_env(secure: bool = False) -> str:
    """Orca's pane key, or "" when this process is not an Orca pane.

    Read per payload rather than inside _resolve_process_metadata: that walk runs
    on a background thread and is cached, so a walk-derived value would be absent
    from every event posted before the thread finishes and from all of them if the
    walk raised. NESTED_TERMINAL_ENV in hooks/shared-process.js is the same list
    and carries the reasoning for each entry.
    """
    os_mod = _f().os
    if not secure and os_mod.environ.get("TERM_PROGRAM") != "Orca":
        return ""
    if any(os_mod.environ.get(key) for key in _NESTED_TERMINAL_ENV):
        return ""
    pane_key = (os_mod.environ.get("ORCA_PANE_KEY") or "").strip()
    # ASCII-only: Python's \w matches Unicode word characters, which would make
    # this copy of the validator laxer than the JavaScript ones.
    if pane_key and len(pane_key) <= 256 and re.fullmatch(r"[\w-]+:[\w-]+", pane_key, re.ASCII):
        return pane_key
    return ""


def _add_process_meta(payload: Dict[str, Any]) -> None:
    meta = _cached_process_meta()
    source_pid = _int_pid(meta.get("source_pid"))
    if source_pid:
        payload["source_pid"] = source_pid
    pid_chain = meta.get("pid_chain")
    if isinstance(pid_chain, list):
        safe_chain = [_int_pid(pid) for pid in pid_chain]
        safe_chain = [pid for pid in safe_chain if pid]
        if safe_chain:
            payload["pid_chain"] = safe_chain
    editor = meta.get("editor")
    if editor in ("code", "cursor"):
        payload["editor"] = editor
    tmux_socket = meta.get("tmux_socket")
    if isinstance(tmux_socket, str) and tmux_socket:
        payload["tmux_socket"] = tmux_socket
    tmux_client = meta.get("tmux_client")
    if isinstance(tmux_client, str) and tmux_client:
        payload["tmux_client"] = tmux_client
    orca_pane_key = _orca_pane_key_from_env()
    if orca_pane_key:
        payload["orca_pane_key"] = orca_pane_key
