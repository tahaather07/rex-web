#!/usr/bin/env python3
"""Rex Web Gateway — Pure stdlib asyncio HTTP + Native Rex WebSocket Proxy.

Deployment modes:
- Runs on Windows, Linux, or macOS alongside a local Rex Server
- Password mode (default): protects host & terminal access with salted PBKDF2-SHA256 + 30-day
  HMAC tokens (binds 127.0.0.1 by default; refuses non-loopback bind without auth configured)
- Tailscale mode (`"auth_mode": "tailscale"`): loopback-only behind `tailscale serve`; login is the
  Tailscale identity header, checked on every request (see auth.check_tailscale_request)
- Proxies native `rex.control.v1` and `rex.data.terminal.v1` WebSockets with zero frame overhead
"""

from __future__ import annotations

import asyncio
import json
import mimetypes
import os
import pathlib
import platform
import re
import secrets
import signal
import socket
import sys
import time
import urllib.parse
from typing import Any, Optional

from auth import (
    AUTH_MODES,
    AuthManager,
    check_same_origin,
    check_tailscale_request,
    is_loopback_bind,
    is_loopback_ip,
    resolve_rate_limit_ip,
    validate_tailscale_config,
)
from battery import BatteryStore, read_battery_cached, validate_report
from limits import LimitsStore, read_limits_cached, validate_limits_report
from clipboard_store import DEFAULT_CLIPBOARD_PATH, ClipboardStore
from port_proxy import PortProxyError, proxy_external_web_request, proxy_http_request
from rex_transport import StreamReaderWriterAdapter, open_rex_websocket, probe_rex_host
from tailscale_discovery import (
    discover_tailscale_devices,
    get_cached_discovered_host,
    get_discovered_rex_hosts,
    get_local_rex_tailscale_status,
    has_discovery_cache,
    infer_connection_kind,
    merge_hosts,
)
from ws_proto import (
    OP_BINARY,
    OP_CLOSE,
    OP_CONT,
    OP_PING,
    OP_PONG,
    OP_TEXT,
    WebSocketClosed,
    WebSocketConn,
    accept_server_websocket,
)

BASE_DIR = pathlib.Path(__file__).resolve().parent
CONFIG_PATH = pathlib.Path(os.environ.get("REX_GATEWAY_CONFIG") or (BASE_DIR / "config.json"))
CLIPBOARD_PATH = pathlib.Path(os.environ.get("REX_CLIPBOARD_PATH") or DEFAULT_CLIPBOARD_PATH)
EXAMPLE_CONFIG_PATH = BASE_DIR / "config.example.json"
DIST_DIR = BASE_DIR.parent / "frontend" / "dist"
_PORT_PROXY_RE = re.compile(r"^/api/hosts/([^/]+)/port/([^/]+)(/.*)?$")

# Explicit MIME types: Windows' registry-backed mimetypes can return text/plain for .js
# (breaking ES modules) and older Pythons lack .wasm.
STATIC_MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".wasm": "application/wasm",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".svg": "image/svg+xml",
    ".map": "application/json",
}

BASELINE_STATIC_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
}

STATIC_SECURITY_HEADERS = {
    **BASELINE_STATIC_SECURITY_HEADERS,
    "Content-Security-Policy": (
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; "
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; "
        "img-src 'self' data: blob:; connect-src 'self' wss://*.ts.net wss://*.ts.net:* https://*.ts.net https://*.ts.net:* data:; "
        "worker-src 'self' blob:; object-src 'none'; "
        "base-uri 'self'; frame-src 'self' https: http: blob:; frame-ancestors 'none'"
    ),
}

# Headers that must appear at most once in tailscale mode (a duplicate could smuggle an identity).
_SINGLETON_HEADERS = ("host", "origin", "tailscale-user-login", "tailscale-funnel-request")


class ConfigError(Exception):
    """Fatal configuration problem; the gateway refuses to start."""


def resolve_static_file(dist_dir: pathlib.Path, url_path: str) -> Optional[pathlib.Path]:
    """Map a URL path to a file inside dist_dir (SPA fallback to index.html), or None.

    Percent-decoding happens first, then the resolved path must stay inside dist_dir.
    Missing paths that look like files (have an extension) are 404s, not index.html.
    """
    root = dist_dir.resolve()
    rel = urllib.parse.unquote(url_path).replace("\\", "/").lstrip("/")
    if "\x00" in rel:
        return None
    candidate = (root / (rel or "index.html")).resolve()
    if candidate.is_relative_to(root) and candidate.is_file():
        return candidate
    if pathlib.PurePosixPath(rel).suffix:
        return None
    index = root / "index.html"
    return index if index.is_file() else None


def enable_windows_wakelock() -> None:
    """Keep Windows Modern Standby from suspending the gateway while running 24/7."""
    if os.name != "nt":
        return
    try:
        import ctypes

        ES_CONTINUOUS = 0x80000000
        ES_SYSTEM_REQUIRED = 0x00000001
        ctypes.windll.kernel32.SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
    except Exception:
        pass


def load_config() -> dict[str, Any]:
    if CONFIG_PATH.exists():
        cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    elif EXAMPLE_CONFIG_PATH.exists():
        cfg = json.loads(EXAMPLE_CONFIG_PATH.read_text(encoding="utf-8"))
        # Auto-adapt default local host to current machine if config.json doesn't exist yet
        hostname = socket.gethostname()
        sys_name = platform.system().lower()
        plat = "windows" if sys_name == "windows" else ("macos" if sys_name == "darwin" else "linux")
        cfg["hosts"] = [
            {
                "id": hostname.lower().replace(" ", "-"),
                "label": hostname,
                "icon": "desktop" if plat == "windows" else "laptop",
                "platform": plat,
                "transport": "local",
                "endpoint": "auto",
            }
        ]
    else:
        cfg = {"http_host": "127.0.0.1", "http_port": 8090, "hosts": []}

    # Environment overrides for quick testing / CI
    if os.environ.get("REX_GATEWAY_PORT"):
        cfg["http_port"] = int(os.environ["REX_GATEWAY_PORT"])
    if os.environ.get("REX_GATEWAY_HOST"):
        cfg["http_host"] = os.environ["REX_GATEWAY_HOST"]
    return cfg


def save_config(cfg: dict[str, Any]) -> None:
    CONFIG_PATH.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")


class RexGatewayServer:
    def __init__(self, cfg: dict[str, Any]) -> None:
        self.cfg = cfg
        self.auth = AuthManager(
            username=cfg.get("username", "admin"),
            password_hash=cfg.get("password_hash", ""),
            api_token=cfg.get("api_token", ""),
            session_secret=cfg.get("session_secret", ""),
            lan_bypass=bool(cfg.get("lan_bypass", False)),
        )
        raw_origins = cfg.get("allowed_origins")
        self.allowed_origins: list[str] = (
            [str(o).strip() for o in raw_origins if isinstance(o, str) and o.strip()]
            if isinstance(raw_origins, list)
            else []
        )
        self.auth_mode = str(cfg.get("auth_mode") or "password").strip().lower()
        if self.auth_mode not in AUTH_MODES:
            raise ConfigError(f"auth_mode must be one of {list(AUTH_MODES)}, got {cfg.get('auth_mode')!r}")
        self.tailscale = self.auth_mode == "tailscale"
        if self.tailscale:
            problems = validate_tailscale_config(cfg)
            if problems:
                raise ConfigError("auth_mode 'tailscale' refused to start:\n  - " + "\n  - ".join(problems))
        elif not self.auth.enabled:
            bind_host = str(cfg.get("http_host", "127.0.0.1"))
            if not is_loopback_bind(bind_host):
                raise ConfigError(
                    f"Refusing to bind non-loopback http_host {bind_host!r} with authentication disabled; "
                    "set password_hash/api_token (run backend/set_password.py), use auth_mode='tailscale', "
                    "or bind http_host to 127.0.0.1."
                )
        self.http_port = int(cfg.get("http_port", 8090))
        self.enable_web_proxy = bool(cfg.get("enable_web_proxy", False))
        self.enable_port_proxy = bool(cfg.get("enable_port_proxy", True))
        self.clipboard = ClipboardStore(cfg.get("clipboard_path") or CLIPBOARD_PATH)
        self.batteries = BatteryStore()
        self.limits = LimitsStore()

    def _authorize(
        self,
        effective_ip: str,
        auth_header: str,
        query_token: str,
        forwarded_for: str,
        *,
        peer_ip: str | None = None,
        is_funnel: bool = False,
    ) -> bool:
        # In tailscale mode the identity gate in handle_client has already run for this request;
        # the password/token machinery must never be consulted (it is "open" when no password is set).
        if self.tailscale:
            return True
        return self.auth.authorize_request(
            effective_ip,
            auth_header,
            query_token,
            forwarded_for,
            peer_ip=peer_ip,
            is_funnel=is_funnel,
        )

    def _cors_headers(self, origin: str) -> dict[str, str]:
        if self.tailscale or not self.allowed_origins:
            return {}
        if "*" in self.allowed_origins:
            return {
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
                "Access-Control-Allow-Headers": "Authorization, Content-Type",
                "Access-Control-Max-Age": "86400",
            }
        if origin and origin in self.allowed_origins:
            return {
                "Access-Control-Allow-Origin": origin,
                "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
                "Access-Control-Allow-Headers": "Authorization, Content-Type",
                "Access-Control-Max-Age": "86400",
                "Vary": "Origin",
            }
        return {}

    def _get_host(self, host_id: str) -> Optional[dict[str, Any]]:
        for h in self.cfg.get("hosts", []):
            if h.get("id") == host_id:
                return h
        return get_cached_discovered_host(host_id)

    async def _resolve_host(self, host_id: str) -> Optional[dict[str, Any]]:
        host = self._get_host(host_id)
        if host is not None:
            return host
        if not has_discovery_cache():
            await discover_tailscale_devices(force=False)
            return self._get_host(host_id)
        return None

    async def _send_http(
        self,
        writer: asyncio.StreamWriter,
        status: int,
        reason: str,
        body: bytes,
        *,
        content_type: str = "application/json; charset=utf-8",
        origin: str = "",
        extra_headers: Optional[dict[str, str]] = None,
        static: bool = False,
    ) -> None:
        headers = {
            "Content-Type": content_type,
            "Content-Length": str(len(body)),
            "Connection": "close",
            "Cache-Control": "no-store",
            **self._cors_headers(origin),
        }
        if static:
            headers.update(STATIC_SECURITY_HEADERS if self.tailscale else BASELINE_STATIC_SECURITY_HEADERS)
        if extra_headers:
            headers.update(extra_headers)
        head = f"HTTP/1.1 {status} {reason}\r\n" + "".join(f"{k}: {v}\r\n" for k, v in headers.items()) + "\r\n"
        writer.write(head.encode("iso-8859-1", errors="replace") + body)
        await writer.drain()

    async def _send_json(
        self,
        writer: asyncio.StreamWriter,
        status: int,
        payload: Any,
        *,
        reason: str = "OK",
        origin: str = "",
    ) -> None:
        body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
        await self._send_http(writer, status, reason, body, origin=origin)

    async def _relay_websockets(self, client_ws: WebSocketConn, upstream_ws: WebSocketConn) -> None:
        """Full-duplex low-latency WebSocket frame relay between browser and Rex Server."""

        async def pump(src: WebSocketConn, dst: WebSocketConn) -> None:
            while True:
                fin, opcode, payload = await src.recv_frame()
                if opcode == OP_CLOSE:
                    code = 1000
                    reason = ""
                    if len(payload) >= 2:
                        code = int.from_bytes(payload[:2], "big")
                        reason = payload[2:].decode("utf-8", errors="replace")
                    await dst.close(code, reason)
                    return
                if opcode == OP_PING:
                    await src.send_frame(OP_PONG, payload)
                    continue
                if opcode == OP_PONG:
                    continue
                if opcode in (OP_TEXT, OP_BINARY, OP_CONT):
                    await dst.send_frame(opcode, payload, fin=fin)

        t1 = asyncio.create_task(pump(client_ws, upstream_ws))
        t2 = asyncio.create_task(pump(upstream_ws, client_ws))
        try:
            done, pending = await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
            for p in pending:
                p.cancel()
            for d in done:
                exc = d.exception()
                if isinstance(exc, WebSocketClosed):
                    await client_ws.close(exc.code, exc.reason)
                    await upstream_ws.close(exc.code, exc.reason)
        finally:
            await client_ws.close(1000, "")
            await upstream_ws.close(1000, "")

    @staticmethod
    def _log_denial(peer_ip: str, method: str, path: str, reason: str, login: str) -> None:
        # One line; no header values except the (truncated, repr-escaped) login name.
        print(
            f"[rex-web-gateway] DENY {method[:8]!r} {path[:80]!r} peer={peer_ip} reason={reason} login={login[:64]!r}",
            flush=True,
        )

    async def handle_client(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        sock = writer.get_extra_info("socket")
        if sock is not None:
            try:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except Exception:
                pass

        peer = writer.get_extra_info("peername")
        # Unknown peer (e.g. unix socket) must never be mistaken for loopback in tailscale mode.
        client_ip = peer[0] if isinstance(peer, tuple) and peer else ("" if self.tailscale else "127.0.0.1")

        try:
            raw_head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), timeout=15.0)
        except Exception:
            writer.close()
            return

        try:
            head_str = raw_head.decode("iso-8859-1")
            lines = head_str.split("\r\n")
            req_line = lines[0].split(" ")
            if len(req_line) < 2:
                writer.close()
                return
            method, raw_target = req_line[0].upper(), req_line[1]
            headers: dict[str, str] = {}
            for line in lines[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    headers[k.strip().lower()] = v.strip()

            parsed = urllib.parse.urlsplit(raw_target)
            path = parsed.path
            query = urllib.parse.parse_qs(parsed.query)
            origin = headers.get("origin", "")
            forwarded_for = headers.get("x-forwarded-for", "")
            is_funnel = "tailscale-funnel-request" in headers
            effective_ip = resolve_rate_limit_ip(client_ip, forwarded_for)
            is_ws = headers.get("upgrade", "").lower() == "websocket"
            ts_login = ""

            if self.tailscale:
                # Identity gate for EVERY request (API, WebSocket, static, OPTIONS). X-Forwarded-For is ignored.
                effective_ip = client_ip
                forwarded_for = ""
                dup = [
                    k
                    for k in _SINGLETON_HEADERS
                    if sum(1 for line in lines[1:] if line.split(":", 1)[0].strip().lower() == k) > 1
                ]
                ok, reason, ts_login = (False, "duplicate " + dup[0] + " header", "") if dup else check_tailscale_request(
                    client_ip, headers, self.cfg
                )
                if ok:
                    ok, reason = check_same_origin(method, is_ws, headers)
                if not ok:
                    self._log_denial(client_ip, method, parsed.path, reason, ts_login)
                    await self._send_json(writer, 403, {"error": "Forbidden"}, reason="Forbidden")
                    return
            auth_header = headers.get("authorization", "")
            query_token = (query.get("token") or [""])[0]

            # CORS preflight (in tailscale mode this is just a bare 204 with no CORS headers)
            if method == "OPTIONS":
                await self._send_http(writer, 204, "No Content", b"", origin=origin)
                return

            # WebSocket upgrades: /ws/hosts/<host_id>/control | /ws/hosts/<host_id>/data
            if is_ws and path.startswith("/ws/hosts/"):
                if not self._authorize(
                    effective_ip,
                    auth_header,
                    query_token,
                    forwarded_for,
                    peer_ip=client_ip,
                    is_funnel=is_funnel,
                ):
                    await self._send_json(writer, 401, {"error": "Unauthorized"}, reason="Unauthorized", origin=origin)
                    return

                parts = [p for p in path.split("/") if p]
                # Expected: ['ws', 'hosts', host_id, 'control'|'data']
                if len(parts) != 4 or parts[3] not in ("control", "data"):
                    await self._send_json(writer, 404, {"error": "Unknown WebSocket path"}, reason="Not Found", origin=origin)
                    return

                host_id, channel = parts[2], parts[3]
                host_cfg = await self._resolve_host(host_id)
                if not host_cfg:
                    await self._send_json(writer, 404, {"error": f"Unknown host: {host_id}"}, reason="Not Found", origin=origin)
                    return

                req_protos = [p.strip() for p in headers.get("sec-websocket-protocol", "").split(",") if p.strip()]
                if channel == "control":
                    upstream_path = "/api/control"
                    subproto = "rex.control.v1"
                    allowed = ["rex.control.v1"]
                else:
                    upstream_path = "/api/data"
                    subproto = req_protos[0] if req_protos else "rex.data.terminal.v1"
                    allowed = ["rex.data.terminal.v1", "rex.data.bytes.v1"]

                try:
                    upstream_ws = await asyncio.wait_for(
                        open_rex_websocket(host_cfg, path=upstream_path, subprotocol=subproto),
                        timeout=10.0,
                    )
                except Exception as exc:
                    await self._send_json(
                        writer,
                        502,
                        {"error": f"Could not connect to Rex Server on '{host_id}': {exc}"},
                        reason="Bad Gateway",
                        origin=origin,
                    )
                    return

                try:
                    client_ws = await accept_server_websocket(
                        StreamReaderWriterAdapter(reader, writer),
                        headers,
                        allowed_subprotocols=allowed,
                    )
                except Exception:
                    await upstream_ws.close(1011, "client handshake failed")
                    return

                await self._relay_websockets(client_ws, upstream_ws)
                return

            # Read JSON body if present
            body_bytes = b""
            try:
                content_len = int(headers.get("content-length") or "0")
            except ValueError:
                content_len = -1
            if content_len < 0:
                await self._send_json(writer, 400, {"error": "Invalid Content-Length"}, reason="Bad Request", origin=origin)
                return
            if content_len > 0:
                if content_len > 1_048_576:
                    await self._send_json(writer, 413, {"error": "Payload too large"}, reason="Payload Too Large", origin=origin)
                    return
                body_bytes = await asyncio.wait_for(reader.readexactly(content_len), timeout=15.0)

            # Public endpoints
            if path == "/api/health" and method == "GET":
                await self._send_json(
                    writer,
                    200,
                    {"ok": True, "service": "rex-web-gateway", "host_count": len(self.cfg.get("hosts", []))},
                    origin=origin,
                )
                return

            if path == "/api/auth/status" and method == "GET":
                if self.tailscale:
                    status = {
                        "auth_mode": "tailscale",
                        "auth_enabled": True,
                        "password_login": False,
                        "authenticated": True,
                        "username": ts_login,
                        "login": ts_login,
                    }
                else:
                    authed = self.auth.authorize_request(
                        effective_ip,
                        auth_header,
                        query_token,
                        forwarded_for,
                        peer_ip=client_ip,
                        is_funnel=is_funnel,
                    )
                    status = {
                        "auth_mode": "password",
                        "auth_enabled": self.auth.enabled,
                        "password_login": self.auth.password_login_enabled,
                        "authenticated": authed,
                        "username": self.auth.username if authed else "",
                    }
                await self._send_json(writer, 200, status, origin=origin)
                return

            if path == "/api/auth/login" and method == "POST":
                if self.tailscale:
                    await self._send_json(writer, 404, {"error": "Password login is disabled in tailscale mode"}, reason="Not Found")
                    return
                lock_s = self.auth.is_locked_out(effective_ip)
                if lock_s > 0:
                    await self._send_json(
                        writer,
                        429,
                        {"error": f"Too many failed attempts. Try again in {lock_s}s.", "retry_after": lock_s},
                        reason="Too Many Requests",
                        origin=origin,
                    )
                    return
                try:
                    data = json.loads(body_bytes.decode("utf-8") or "{}")
                except Exception:
                    await self._send_json(writer, 400, {"error": "Invalid JSON"}, reason="Bad Request", origin=origin)
                    return

                if not self.auth.enabled:
                    if not is_loopback_ip(client_ip) or is_funnel or bool(forwarded_for.strip()):
                        await self._send_json(
                            writer,
                            403,
                            {
                                "error": (
                                    "Authentication is not configured. Run backend/set_password.py to set a password "
                                    "before allowing remote or proxied access."
                                )
                            },
                            reason="Forbidden",
                            origin=origin,
                        )
                        return
                    tok = self.auth.issue_session_token()
                    await self._send_json(writer, 200, {"ok": True, **tok}, origin=origin)
                    return

                user = str(data.get("username", ""))
                pw = str(data.get("password", ""))
                if self.auth.verify_credentials(user, pw):
                    self.auth.clear_failures(effective_ip)
                    tok = self.auth.issue_session_token()
                    await self._send_json(writer, 200, {"ok": True, **tok}, origin=origin)
                else:
                    rem = self.auth.record_failure(effective_ip)
                    await self._send_json(
                        writer,
                        401,
                        {"error": f"Invalid credentials ({rem} attempts remaining)"},
                        reason="Unauthorized",
                        origin=origin,
                    )
                return

            # Protected API routes
            if path.startswith("/api/"):
                if not self._authorize(
                    effective_ip,
                    auth_header,
                    query_token,
                    forwarded_for,
                    peer_ip=client_ip,
                    is_funnel=is_funnel,
                ):
                    await self._send_json(writer, 401, {"error": "Unauthorized"}, reason="Unauthorized", origin=origin)
                    return

                if path == "/api/hosts" and method == "GET":
                    do_probe = (query.get("probe") or ["0"])[0] in ("1", "true", "yes")
                    do_refresh = (query.get("refresh") or ["0"])[0] in ("1", "true", "yes")
                    discovered = await get_discovered_rex_hosts(force=do_refresh)
                    hosts = merge_hosts(self.cfg.get("hosts", []), discovered)
                    if do_probe:
                        async def _ensure_status(h: dict[str, Any]) -> dict[str, Any]:
                            if do_refresh and isinstance(h.get("status"), dict):
                                item = dict(h)
                            else:
                                st = await probe_rex_host(h)
                                item = {**h, "status": st}
                                if not item.get("tailscale_rex_url") and st.get("tailscale_rex_url"):
                                    item["tailscale_rex_url"] = st["tailscale_rex_url"]
                            if not item.get("connection_kind"):
                                item["connection_kind"] = infer_connection_kind(item) or "ssh"
                            return item

                        out = list(await asyncio.gather(*(_ensure_status(h) for h in hosts)))
                    else:
                        out = hosts
                    await self._send_json(writer, 200, {"hosts": out}, origin=origin)
                    return

                if path == "/api/tailscale/devices" and method == "GET":
                    do_refresh = (query.get("refresh") or ["0"])[0] in ("1", "true", "yes")
                    ts_data = await discover_tailscale_devices(force=do_refresh)
                    await self._send_json(writer, 200, ts_data, origin=origin)
                    return

                if path == "/api/tailscale/refresh" and method == "POST":
                    ts_data = await discover_tailscale_devices(force=True)
                    await self._send_json(writer, 200, ts_data, origin=origin)
                    return

                if path == "/api/tailscale/rex-status" and method == "GET":
                    rex_ts = await get_local_rex_tailscale_status()
                    await self._send_json(writer, 200, rex_ts, origin=origin)
                    return

                if path == "/api/battery" and method == "GET":
                    discovered = await get_discovered_rex_hosts(force=False)
                    hosts = merge_hosts(self.cfg.get("hosts", []), discovered)
                    local_battery = None
                    if any(h.get("is_self") or infer_connection_kind(h) == "local" for h in hosts):
                        local_battery = await asyncio.to_thread(read_battery_cached)
                    batteries: dict[str, Any] = {}
                    for h in hosts:
                        hid = str(h.get("id") or "")
                        if not hid:
                            continue
                        if h.get("is_self") or infer_connection_kind(h) == "local":
                            bat = {**local_battery, "updated_at": time.time()} if local_battery else None
                        else:
                            bat = self.batteries.battery_for(h)
                        if bat:
                            batteries[hid] = bat
                    await self._send_json(writer, 200, {"batteries": batteries}, origin=origin)
                    return

                if path == "/api/battery" and method == "POST":
                    try:
                        data = json.loads(body_bytes.decode("utf-8") or "{}")
                    except Exception:
                        await self._send_json(writer, 400, {"error": "Invalid JSON"}, reason="Bad Request", origin=origin)
                        return
                    report, problem = validate_report(data)
                    if report is None:
                        await self._send_json(writer, 400, {"error": problem}, reason="Bad Request", origin=origin)
                        return
                    self.batteries.put(report)
                    await self._send_json(writer, 200, {"ok": True}, origin=origin)
                    return

                if path == "/api/limits" and method == "GET":
                    force_refresh = (query.get("refresh") or ["0"])[0] in ("1", "true", "yes")
                    discovered = await get_discovered_rex_hosts(force=False)
                    hosts = merge_hosts(self.cfg.get("hosts", []), discovered)
                    local_providers: Optional[list[dict[str, Any]]] = None
                    if any(h.get("is_self") or infer_connection_kind(h) == "local" for h in hosts):
                        local_providers = await asyncio.to_thread(read_limits_cached, force_refresh)
                    out_limits: dict[str, Any] = {}
                    for h in hosts:
                        hid = str(h.get("id") or "")
                        if not hid:
                            continue
                        if h.get("is_self") or infer_connection_kind(h) == "local":
                            out_limits[hid] = {
                                "providers": local_providers or [],
                                "updated_at": time.time(),
                                "source": "local",
                            }
                        else:
                            rep = self.limits.limits_for(h)
                            if rep:
                                out_limits[hid] = rep
                    await self._send_json(writer, 200, {"limits": out_limits}, origin=origin)
                    return

                if path == "/api/limits" and method == "POST":
                    try:
                        data = json.loads(body_bytes.decode("utf-8") or "{}")
                    except Exception:
                        await self._send_json(writer, 400, {"error": "Invalid JSON"}, reason="Bad Request", origin=origin)
                        return
                    report, problem = validate_limits_report(data)
                    if report is None:
                        await self._send_json(writer, 400, {"error": problem}, reason="Bad Request", origin=origin)
                        return
                    self.limits.put(report)
                    await self._send_json(writer, 200, {"ok": True}, origin=origin)
                    return

                if path == "/api/hosts" and method == "POST":
                    data = json.loads(body_bytes.decode("utf-8") or "{}")
                    label = str(data.get("label", "")).strip()
                    transport = str(data.get("transport", "ssh")).strip().lower()
                    endpoint = str(data.get("endpoint", "")).strip()
                    if not label or not endpoint:
                        await self._send_json(writer, 400, {"error": "label and endpoint are required"}, reason="Bad Request", origin=origin)
                        return
                    host_id = str(data.get("id") or label.lower().replace(" ", "-")).strip()
                    host_id = "".join(c for c in host_id if c.isalnum() or c in "-_") or secrets.token_hex(4)
                    entry = {
                        "id": host_id,
                        "label": label,
                        "icon": str(data.get("icon") or "server"),
                        "platform": str(data.get("platform") or "linux"),
                        "transport": transport,
                        "endpoint": endpoint,
                    }
                    entry["connection_kind"] = infer_connection_kind(entry) or "ssh"
                    if entry["connection_kind"] == "tailscale-native" and endpoint.startswith(("https://", "wss://")):
                        entry["tailscale_rex_url"] = (
                            "https://" + endpoint[len("wss://") :] if endpoint.startswith("wss://") else endpoint
                        )
                    if data.get("ssh_key"):
                        entry["ssh_key"] = str(data["ssh_key"]).strip()
                    if data.get("ssh_alias"):
                        entry["ssh_alias"] = str(data["ssh_alias"]).strip()
                    hosts = [h for h in self.cfg.get("hosts", []) if h.get("id") != host_id]
                    hosts.append(entry)
                    self.cfg["hosts"] = hosts
                    save_config(self.cfg)
                    await self._send_json(writer, 200, {"host": entry}, origin=origin)
                    return

                if path == "/api/clipboard" and method == "GET":
                    device = (query.get("device") or [""])[0].strip()
                    device_id = None if device in ("", "all") else device
                    q = (query.get("q") or [""])[0]
                    entries = self.clipboard.list_entries(device_id=device_id, query=q or None)
                    await self._send_json(writer, 200, {"entries": entries}, origin=origin)
                    return

                if path == "/api/clipboard" and method == "POST":
                    try:
                        data = json.loads(body_bytes.decode("utf-8") or "{}")
                    except Exception:
                        await self._send_json(writer, 400, {"error": "Invalid JSON"}, reason="Bad Request", origin=origin)
                        return
                    if not isinstance(data, dict):
                        await self._send_json(writer, 400, {"error": "Invalid JSON"}, reason="Bad Request", origin=origin)
                        return
                    text = data.get("text", "")
                    device_id = str(data.get("deviceId") or data.get("device_id") or "local")
                    device_label = str(data.get("deviceLabel") or data.get("device_label") or device_id)
                    device_icon = str(data.get("deviceIcon") or data.get("device_icon") or "desktop")
                    source = str(data.get("source") or "local")
                    entry = self.clipboard.add_entry(
                        text=text if isinstance(text, str) else "",
                        device_id=device_id,
                        device_label=device_label,
                        device_icon=device_icon,
                        source=source,
                    )
                    await self._send_json(writer, 200, {"entry": entry}, origin=origin)
                    return

                if path == "/api/clipboard" and method == "DELETE":
                    device = (query.get("device") or [""])[0].strip()
                    device_id = None if device in ("", "all") else device
                    clear_all = (query.get("all") or ["0"])[0].strip().lower() in ("1", "true", "yes")
                    removed = self.clipboard.clear(device_id=device_id, keep_pinned=not clear_all)
                    await self._send_json(writer, 200, {"ok": True, "removed": removed}, origin=origin)
                    return

                if path.startswith("/api/clipboard/"):
                    parts = [p for p in path.split("/") if p]
                    if len(parts) == 4 and parts[3] == "pin" and method == "POST":
                        entry_id = urllib.parse.unquote(parts[2])
                        entry = self.clipboard.toggle_pin(entry_id)
                        if entry is None:
                            await self._send_json(
                                writer, 404, {"error": "Clipboard entry not found"}, reason="Not Found", origin=origin
                            )
                            return
                        await self._send_json(writer, 200, {"entry": entry}, origin=origin)
                        return
                    if len(parts) == 3 and method == "DELETE":
                        entry_id = urllib.parse.unquote(parts[2])
                        if not self.clipboard.delete_entry(entry_id):
                            await self._send_json(
                                writer, 404, {"error": "Clipboard entry not found"}, reason="Not Found", origin=origin
                            )
                            return
                        await self._send_json(writer, 200, {"ok": True}, origin=origin)
                        return

                if path == "/api/web-proxy" and method == "GET":
                    if not self.enable_web_proxy:
                        await self._send_json(
                            writer,
                            403,
                            {"error": "External web proxy is disabled"},
                            reason="Forbidden",
                            origin=origin,
                        )
                        return
                    raw_url = (query.get("url") or [""])[0]
                    try:
                        proxied = await proxy_external_web_request(
                            raw_url,
                            proxy_prefix="/api/web-proxy",
                        )
                    except PortProxyError as exc:
                        await self._send_json(
                            writer,
                            exc.status,
                            {"error": str(exc)},
                            reason=exc.reason,
                            origin=origin,
                        )
                        return
                    await self._send_http(
                        writer,
                        proxied.status,
                        proxied.reason,
                        proxied.body,
                        content_type=proxied.content_type,
                        origin=origin,
                        extra_headers=proxied.headers,
                        static=False,
                    )
                    return

                port_match = _PORT_PROXY_RE.match(path)
                if port_match:
                    if not self.enable_port_proxy:
                        await self._send_json(
                            writer,
                            403,
                            {"error": "Port proxy is disabled"},
                            reason="Forbidden",
                            origin=origin,
                        )
                        return
                    host_id = urllib.parse.unquote(port_match.group(1))
                    raw_port = port_match.group(2)
                    subpath = port_match.group(3) or "/"
                    host_cfg = await self._resolve_host(host_id)
                    if not host_cfg:
                        await self._send_json(writer, 404, {"error": "Host not found"}, reason="Not Found", origin=origin)
                        return
                    try:
                        proxied = await proxy_http_request(
                            host_id=host_id,
                            host_cfg=host_cfg,
                            raw_port=raw_port,
                            method=method,
                            subpath=subpath,
                            query=parsed.query,
                            request_headers=headers,
                            request_body=body_bytes,
                            blocked_loopback_port=self.http_port,
                        )
                    except PortProxyError as exc:
                        await self._send_json(
                            writer,
                            exc.status,
                            {"error": str(exc)},
                            reason=exc.reason,
                            origin=origin,
                        )
                        return
                    await self._send_http(
                        writer,
                        proxied.status,
                        proxied.reason,
                        proxied.body,
                        content_type=proxied.content_type,
                        origin=origin,
                        extra_headers=proxied.headers,
                        static=False,
                    )
                    return

                if path.startswith("/api/hosts/"):
                    parts = [p for p in path.split("/") if p]
                    # ['api', 'hosts', host_id] or ['api', 'hosts', host_id, 'probe']
                    if len(parts) == 4 and parts[3] == "probe" and method == "GET":
                        host_cfg = await self._resolve_host(parts[2])
                        if not host_cfg:
                            await self._send_json(writer, 404, {"error": "Host not found"}, reason="Not Found", origin=origin)
                            return
                        st = await probe_rex_host(host_cfg)
                        await self._send_json(writer, 200, {"id": parts[2], "status": st}, origin=origin)
                        return
                    if len(parts) == 3 and method == "DELETE":
                        host_id = parts[2]
                        before = len(self.cfg.get("hosts", []))
                        self.cfg["hosts"] = [h for h in self.cfg.get("hosts", []) if h.get("id") != host_id]
                        if len(self.cfg["hosts"]) == before:
                            await self._send_json(writer, 404, {"error": "Host not found"}, reason="Not Found", origin=origin)
                            return
                        save_config(self.cfg)
                        await self._send_json(writer, 200, {"ok": True}, origin=origin)
                        return

                await self._send_json(writer, 404, {"error": "Not found"}, reason="Not Found", origin=origin)
                return

            # Static frontend fallback (when running locally without Vercel)
            if method in ("GET", "HEAD") and DIST_DIR.is_dir():
                candidate = resolve_static_file(DIST_DIR, path)
                if candidate is None:
                    await self._send_json(writer, 404, {"error": "Not found"}, reason="Not Found", origin=origin)
                    return
                ctype = STATIC_MIME_TYPES.get(candidate.suffix.lower()) or mimetypes.guess_type(str(candidate))[0]
                raw = candidate.read_bytes()
                await self._send_http(
                    writer,
                    200,
                    "OK",
                    b"" if method == "HEAD" else raw,
                    content_type=ctype or "application/octet-stream",
                    origin=origin,
                    extra_headers={"Content-Length": str(len(raw))} if method == "HEAD" else None,
                    static=True,
                )
                return

            await self._send_json(
                writer,
                200,
                {"service": "rex-web-gateway", "docs": "Open the Vercel frontend or build frontend/dist."},
                origin=origin,
            )
        except Exception as exc:
            try:
                msg = "Internal error" if self.tailscale else str(exc)
                await self._send_json(writer, 500, {"error": msg}, reason="Internal Server Error")
            except Exception:
                pass
        finally:
            try:
                writer.close()
            except Exception:
                pass


async def run_server() -> None:
    enable_windows_wakelock()
    cfg = load_config()
    host = cfg.get("http_host", "127.0.0.1")
    port = int(cfg.get("http_port", 8090))

    try:
        gw = RexGatewayServer(cfg)
    except ConfigError as exc:
        sys.exit(f"[rex-web-gateway] FATAL: {exc}")
    server = await asyncio.start_server(gw.handle_client, host, port)
    if server.sockets:
        gw.http_port = int(server.sockets[0].getsockname()[1])
    addrs = ", ".join(str(s.getsockname()) for s in (server.sockets or []))
    if gw.tailscale:
        n = len(cfg.get("allowed_logins") or [])
        auth_mode = f"tailscale identity ({n} allowed login{'s' if n != 1 else ''}, hosts: {', '.join(cfg.get('allowed_hosts') or [])})"
    else:
        auth_mode = "PBKDF2 password enabled" if gw.auth.enabled else "OPEN (run backend/set_password.py before Funnel!)"
    print(f"[rex-web-gateway] Listening on {addrs} | auth: {auth_mode} | hosts: {len(cfg.get('hosts', []))}", flush=True)

    stop_event = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop_event.set)
        except NotImplementedError:
            pass

    async def _warm_tailscale_cache() -> None:
        try:
            await discover_tailscale_devices(force=False)
        except Exception:
            pass

    warmup_task = asyncio.create_task(_warm_tailscale_cache())
    try:
        async with server:
            await stop_event.wait()
    finally:
        if not warmup_task.done():
            warmup_task.cancel()


if __name__ == "__main__":
    try:
        asyncio.run(run_server())
    except KeyboardInterrupt:
        pass
