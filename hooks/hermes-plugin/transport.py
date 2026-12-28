"""HTTP transport, no-proxy opener, local port discovery, /state delivery,
and 600-second blocking /permission polling for the Clawd Hermes plugin.
"""

from __future__ import annotations

import json
import os
import sys
import time
from typing import Any, Dict, Optional
from urllib import request
from urllib.error import URLError

AGENT_ID = "hermes"
CLAWD_SERVER_HEADER = "x-clawd-server"
CLAWD_SERVER_ID = "clawd-on-desk"
ROUTING_NONCE_HEADER = "x-clawd-routing-nonce"
SERVER_PORTS = (23333, 23334, 23335, 23336, 23337)
POST_TIMEOUT_SECONDS = 0.25
PERMISSION_POST_TIMEOUT_SECONDS = 600.0
NO_SERVER_COOLDOWN_SECONDS = 2.0

_cached_port: Optional[int] = None
_no_server_until = 0.0

# Clawd only listens on 127.0.0.1. urllib.request.urlopen() inherits
# HTTP_PROXY/HTTPS_PROXY from the user's shell, and some proxy environments do
# not exempt loopback even when the destination is explicit. Sending local
# state or a blocking permission request through that proxy produces false
# 502s (verified in a real WSL Hermes run for #540). Use one explicit no-proxy
# opener for every Clawd request; this must cover both /state and /permission.
_LOCAL_URL_OPENER = request.build_opener(request.ProxyHandler({}))

_facade: Any = None


def _bind_facade(facade: Any) -> None:
    global _facade
    _facade = facade


def _f() -> Any:
    return _facade if _facade is not None else sys.modules[__name__]


def _local_urlopen(req: request.Request, timeout: float):
    return _LOCAL_URL_OPENER.open(req, timeout=timeout)


def _port_candidates(transport: Optional[Dict[str, Any]] = None) -> list[int]:
    facade = _f()
    if transport is None:
        transport = facade._resolve_secure_transport()
    if transport.get("secure"):
        identity = transport.get("identity")
        return [identity["remotePort"]] if isinstance(identity, dict) else []

    ports: list[int] = []
    seen = set()

    def add(port: Optional[int]) -> None:
        if facade._normalize_local_port(port) is not None and port not in seen:
            seen.add(port)
            ports.append(int(port))

    add(facade._cached_port)
    add(facade._read_runtime_port())
    for port in SERVER_PORTS:
        add(port)
    return ports


def _delivery_port_candidates(transport: Dict[str, Any]):
    # A cached success performs no file IO. Resuming after a failed request
    # immediately rereads runtime; secure transport never consults local cache.
    facade = _f()
    cached = None if transport.get("secure") else facade._normalize_local_port(facade._cached_port)
    if cached is not None:
        yield cached
    for port in facade._port_candidates(transport):
        if port != cached:
            yield port


def _secure_request_headers(transport: Dict[str, Any]) -> Dict[str, str]:
    identity = transport.get("identity")
    if not transport.get("secure") or not isinstance(identity, dict):
        return {}
    return {ROUTING_NONCE_HEADER: identity["routingNonce"]}


def _post_state(body: Dict[str, Any]) -> None:
    global _cached_port, _no_server_until
    facade = _f()
    transport = facade._resolve_secure_transport()
    if transport["secure"] and transport["identity"] is None:
        facade._append_log({
            "ts": facade._utc_now(),
            "event": "post_state_skipped_no_identity",
            "reason": transport["reason"],
        })
        return
    now = time.monotonic()
    if (transport["secure"] or facade._cached_port is None) and facade._no_server_until > now:
        facade._append_log({
            "ts": facade._utc_now(),
            "event": "post_state_skipped_no_server",
            "cooldown_ms": int((facade._no_server_until - now) * 1000),
        })
        return

    request_body = dict(body)
    if transport["secure"]:
        for key in ("agent_pid", "source_pid", "pid_chain", "editor", "tmux_socket", "tmux_client"):
            request_body.pop(key, None)
    payload = json.dumps(request_body).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Content-Length": str(len(payload)),
        **_secure_request_headers(transport),
    }
    for port in _delivery_port_candidates(transport):
        req = request.Request(
            f"http://127.0.0.1:{port}/state",
            data=payload,
            headers=headers,
            method="POST",
        )
        try:
            with facade._local_urlopen(req, timeout=POST_TIMEOUT_SECONDS) as response:
                if response.headers.get(CLAWD_SERVER_HEADER) == CLAWD_SERVER_ID:
                    if not transport["secure"]:
                        _cached_port = port
                        facade._cached_port = port
                    _no_server_until = 0.0
                    facade._no_server_until = 0.0
                    try:
                        response.read()
                    except Exception:
                        pass
                    return
                facade._append_log({
                    "ts": facade._utc_now(),
                    "event": "post_state_header_mismatch",
                    "port": port,
                    "header": response.headers.get(CLAWD_SERVER_HEADER),
                })
        except (OSError, URLError) as exc:
            facade._append_log({
                "ts": facade._utc_now(),
                "event": "post_state_failed",
                "port": port,
                "error": str(exc),
            })
            continue
        except Exception as exc:
            facade._append_log({
                "ts": facade._utc_now(),
                "event": "post_state_error",
                "port": port,
                "error": str(exc),
            })
            continue
    if not transport["secure"]:
        _cached_port = None
        facade._cached_port = None
    cooldown = time.monotonic() + NO_SERVER_COOLDOWN_SECONDS
    _no_server_until = cooldown
    facade._no_server_until = cooldown


def _post_permission(tool_name: str, tool_input: dict, session_id: str, platform: str = "") -> Optional[dict]:
    """POST to Clawd's /permission endpoint and block until user decides.

    Returns the JSON response body as a dict, or None if Clawd is unreachable,
    returns 204 (no-decision), or the request fails.

    Respects the no-server cooldown to avoid blocking Hermes tool calls when
    Clawd is known to be absent.  Before the long blocking POST, issues a short
    header probe so a non-Clawd service on a candidate port cannot block a
    Hermes tool call for up to PERMISSION_POST_TIMEOUT_SECONDS.
    """
    global _cached_port, _no_server_until
    facade = _f()
    probe_transport = facade._resolve_secure_transport()
    if probe_transport["secure"] and probe_transport["identity"] is None:
        facade._append_log({
            "ts": facade._utc_now(),
            "event": "post_permission_skipped_no_identity",
            "reason": probe_transport["reason"],
        })
        return None

    now = time.monotonic()
    if (probe_transport["secure"] or facade._cached_port is None) and facade._no_server_until > now:
        facade._append_log({
            "ts": facade._utc_now(),
            "event": "post_permission_skipped_no_server",
            "cooldown_ms": int((facade._no_server_until - now) * 1000),
        })
        return None

    probe_headers = _secure_request_headers(probe_transport)
    for port in _delivery_port_candidates(probe_transport):
        # ── Short probe — verify Clawd is on this port before the long POST ──
        # Reuse the existing GET /state health route instead of inventing a
        # plugin-only /probe endpoint.  The server includes CLAWD_SERVER_HEADER
        # on /state responses; non-Clawd services or stale candidate ports fail
        # here with a short timeout and never reach the 600s permission POST.
        probe_req = request.Request(
            f"http://127.0.0.1:{port}/state",
            headers=probe_headers,
            method="GET",
        )
        try:
            with facade._local_urlopen(probe_req, timeout=POST_TIMEOUT_SECONDS) as probe_resp:
                if probe_resp.headers.get(CLAWD_SERVER_HEADER) != CLAWD_SERVER_ID:
                    continue
        except Exception:
            continue

        post_transport = facade._resolve_secure_transport()
        if post_transport["secure"] and post_transport["identity"] is None:
            facade._append_log({
                "ts": facade._utc_now(),
                "event": "post_permission_skipped_no_identity",
                "reason": post_transport["reason"],
            })
            return None
        post_identity = post_transport.get("identity")
        if post_transport["secure"] and post_identity["remotePort"] != port:
            facade._append_log({
                "ts": facade._utc_now(),
                "event": "post_permission_port_changed",
                "reason": "identity-port-changed",
                "probed_port": port,
                "new_port": post_identity["remotePort"],
            })
            return None
        post_port = post_identity["remotePort"] if post_transport["secure"] else port
        payload_dict: Dict[str, Any] = {
            "agent_id": AGENT_ID,
            "tool_name": tool_name,
            "tool_input": tool_input,
            "session_id": session_id,
            "cwd": facade._runtime_cwd(),
        }
        if post_transport["secure"]:
            orca_pane_key = facade._orca_pane_key_from_env(secure=True)
            if orca_pane_key:
                payload_dict["orca_pane_key"] = orca_pane_key
        else:
            payload_dict["agent_pid"] = facade.os.getpid()
        if not post_transport["secure"] and platform != "webui":
            facade._add_process_meta(payload_dict)
        payload = json.dumps(payload_dict).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Content-Length": str(len(payload)),
            **_secure_request_headers(post_transport),
        }

        # ── Blocking permission POST ──
        req = request.Request(
            f"http://127.0.0.1:{post_port}/permission",
            data=payload,
            headers=headers,
            method="POST",
        )
        try:
            with facade._local_urlopen(req, timeout=PERMISSION_POST_TIMEOUT_SECONDS) as response:
                if response.status == 204:
                    if not post_transport["secure"]:
                        _cached_port = post_port
                        facade._cached_port = post_port
                    return None
                if response.headers.get(CLAWD_SERVER_HEADER) == CLAWD_SERVER_ID:
                    if not post_transport["secure"]:
                        _cached_port = post_port
                        facade._cached_port = post_port
                    body = json.loads(response.read().decode("utf-8"))
                    return body
                facade._append_log({
                    "ts": facade._utc_now(),
                    "event": "post_permission_header_mismatch",
                    "port": post_port,
                })
        except (OSError, URLError) as exc:
            facade._append_log({
                "ts": facade._utc_now(),
                "event": "post_permission_failed",
                "port": post_port,
                "error": str(exc),
            })
            continue
        except Exception as exc:
            facade._append_log({
                "ts": facade._utc_now(),
                "event": "post_permission_error",
                "port": post_port,
                "error": str(exc),
            })
            continue
    if not probe_transport["secure"]:
        _cached_port = None
        facade._cached_port = None
    cooldown = time.monotonic() + NO_SERVER_COOLDOWN_SECONDS
    _no_server_until = cooldown
    facade._no_server_until = cooldown
    return None
