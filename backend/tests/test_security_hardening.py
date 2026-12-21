"""Tests for security hardening across auth, server, and port/web proxies.

Run from the repo root:
    python -m unittest discover -s backend/tests -v
"""

from __future__ import annotations

import asyncio
import http.client
import json
import pathlib
import socket
import sys
import tempfile
import threading
import unittest
from unittest import mock

BACKEND = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

import auth  # noqa: E402
import port_proxy  # noqa: E402
import server  # noqa: E402


class _LiveGateway:
    """Context manager running RexGatewayServer on an ephemeral loopback port."""

    def __init__(self, cfg: dict, *, dist_dir: pathlib.Path | None = None) -> None:
        self.cfg = dict(cfg)
        self.dist_dir = dist_dir
        self._tmp: tempfile.TemporaryDirectory[str] | None = None
        self._orig_dist = server.DIST_DIR
        self._orig_cfg_path = server.CONFIG_PATH

    def __enter__(self) -> "_LiveGateway":
        self._tmp = tempfile.TemporaryDirectory()
        tmp = pathlib.Path(self._tmp.name)
        if self.dist_dir is not None:
            server.DIST_DIR = self.dist_dir
        else:
            dist = tmp / "dist"
            dist.mkdir()
            (dist / "index.html").write_text("<!doctype html><title>Rex Web</title>", encoding="utf-8")
            server.DIST_DIR = dist
        server.CONFIG_PATH = tmp / "config.json"
        self.cfg.setdefault("clipboard_path", str(tmp / "clipboard.json"))
        self.gw = server.RexGatewayServer(self.cfg)
        self.loop = asyncio.new_event_loop()
        started = threading.Event()

        async def _start() -> None:
            self.srv = await asyncio.start_server(self.gw.handle_client, "127.0.0.1", 0)
            self.port = self.srv.sockets[0].getsockname()[1]
            self.gw.http_port = self.port
            started.set()

        def _run() -> None:
            asyncio.set_event_loop(self.loop)
            self.loop.run_until_complete(_start())
            self.loop.run_forever()

        self.thread = threading.Thread(target=_run, daemon=True)
        self.thread.start()
        assert started.wait(10)
        return self

    def __exit__(self, *_exc: object) -> None:
        async def _shutdown() -> None:
            self.srv.close()
            await self.srv.wait_closed()

        fut = asyncio.run_coroutine_threadsafe(_shutdown(), self.loop)
        fut.result(timeout=5)
        self.loop.call_soon_threadsafe(self.loop.stop)
        self.thread.join(5)
        self.loop.close()
        server.DIST_DIR = self._orig_dist
        server.CONFIG_PATH = self._orig_cfg_path
        if self._tmp is not None:
            self._tmp.cleanup()

    def request(
        self,
        method: str,
        path: str,
        headers: dict[str, str] | None = None,
        body: bytes | None = None,
    ) -> tuple[http.client.HTTPResponse, bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.putrequest(method, path, skip_accept_encoding=True)
        for k, v in (headers or {}).items():
            conn.putheader(k, v)
        if body is not None:
            conn.putheader("Content-Length", str(len(body)))
        conn.endheaders(body)
        resp = conn.getresponse()
        data = resp.read()
        conn.close()
        return resp, data


class PasswordModeFailClosedTests(unittest.TestCase):
    def test_refuses_non_loopback_bind_when_auth_disabled(self) -> None:
        for bad_host in ("0.0.0.0", "::", "192.168.1.5", "100.64.0.1", ""):
            with self.assertRaises(server.ConfigError, msg=bad_host):
                server.RexGatewayServer({"http_host": bad_host})

    def test_allows_loopback_when_auth_disabled(self) -> None:
        for ok_host in ("127.0.0.1", "::1", "localhost"):
            gw = server.RexGatewayServer({"http_host": ok_host})
            self.assertEqual(gw.auth.username, "admin")
            self.assertFalse(gw.auth.enabled)
        # Missing http_host defaults to 127.0.0.1
        gw_default = server.RexGatewayServer({})
        self.assertFalse(gw_default.auth.enabled)

    def test_allows_non_loopback_when_password_or_token_configured(self) -> None:
        pw_hash = auth.hash_password("strongpass")
        gw1 = server.RexGatewayServer({"http_host": "0.0.0.0", "password_hash": pw_hash})
        self.assertTrue(gw1.auth.enabled)
        gw2 = server.RexGatewayServer({"http_host": "0.0.0.0", "api_token": "secret-token"})
        self.assertTrue(gw2.auth.enabled)


class UnauthenticatedAndLanBypassTests(unittest.TestCase):
    def test_unauthenticated_requires_direct_loopback_only(self) -> None:
        mgr = auth.AuthManager()
        self.assertEqual(mgr.username, "admin")
        self.assertTrue(mgr.authorize_request("127.0.0.1", peer_ip="127.0.0.1"))
        self.assertTrue(mgr.authorize_request("::1", peer_ip="::1"))
        self.assertFalse(mgr.authorize_request("192.168.1.5", peer_ip="192.168.1.5"))
        self.assertFalse(mgr.authorize_request("127.0.0.1", peer_ip="127.0.0.1", is_funnel=True))
        self.assertFalse(mgr.authorize_request("203.0.113.5", forwarded_for="203.0.113.5", peer_ip="127.0.0.1"))

    def test_lan_bypass_rejects_funnel_forwarded_and_cgnat(self) -> None:
        mgr = auth.AuthManager(password_hash=auth.hash_password("secret123"), lan_bypass=True)
        self.assertTrue(mgr.authorize_request("192.168.1.25", peer_ip="192.168.1.25"))
        self.assertTrue(mgr.authorize_request("127.0.0.1", peer_ip="127.0.0.1"))
        self.assertFalse(mgr.authorize_request("100.64.1.2", peer_ip="100.64.1.2"))
        self.assertFalse(mgr.authorize_request("::ffff:100.64.1.2", peer_ip="::ffff:100.64.1.2"))
        self.assertFalse(mgr.authorize_request("127.0.0.1", peer_ip="127.0.0.1", is_funnel=True))
        self.assertFalse(mgr.authorize_request("192.168.1.25", peer_ip="192.168.1.25", is_funnel=True))
        self.assertFalse(mgr.authorize_request("192.168.1.25", forwarded_for="192.168.1.25", peer_ip="127.0.0.1"))
        self.assertFalse(mgr.authorize_request("192.168.1.25", forwarded_for="192.168.1.25", peer_ip="192.168.1.25"))

    def test_live_unauthenticated_funnel_and_forwarded_rejected(self) -> None:
        with _LiveGateway({"http_host": "127.0.0.1"}) as live:
            # Direct loopback works
            resp, _ = live.request("GET", "/api/clipboard")
            self.assertEqual(resp.status, 200)
            resp, data = live.request("POST", "/api/auth/login", headers={"Content-Type": "application/json"}, body=b"{}")
            self.assertEqual(resp.status, 200)
            self.assertTrue(json.loads(data).get("token"))

            # Funnel header rejected on API, status, and login
            resp, _ = live.request("GET", "/api/clipboard", headers={"Tailscale-Funnel-Request": "?1"})
            self.assertEqual(resp.status, 401)
            resp, data = live.request("GET", "/api/auth/status", headers={"Tailscale-Funnel-Request": "?1"})
            self.assertEqual(resp.status, 200)
            self.assertFalse(json.loads(data)["authenticated"])
            resp, _ = live.request(
                "POST",
                "/api/auth/login",
                headers={"Content-Type": "application/json", "Tailscale-Funnel-Request": "?1"},
                body=b"{}",
            )
            self.assertEqual(resp.status, 403)

            # X-Forwarded-For rejected when unauthenticated
            resp, _ = live.request("GET", "/api/clipboard", headers={"X-Forwarded-For": "203.0.113.10"})
            self.assertEqual(resp.status, 401)
            resp, _ = live.request(
                "POST",
                "/api/auth/login",
                headers={"Content-Type": "application/json", "X-Forwarded-For": "203.0.113.10"},
                body=b"{}",
            )
            self.assertEqual(resp.status, 403)


class XForwardedForAndRateLimitTests(unittest.TestCase):
    def test_resolve_rate_limit_ip_rules(self) -> None:
        # Loopback peer trusts rightmost valid IP
        self.assertEqual(auth.resolve_rate_limit_ip("127.0.0.1", "1.1.1.1, 203.0.113.9"), "203.0.113.9")
        self.assertEqual(auth.resolve_rate_limit_ip("::1", "198.51.100.4"), "198.51.100.4")
        # Invalid rightmost falls back to client_ip
        self.assertEqual(auth.resolve_rate_limit_ip("127.0.0.1", "1.1.1.1, not-an-ip"), "127.0.0.1")
        # Non-loopback peer ignores X-Forwarded-For completely
        self.assertEqual(auth.resolve_rate_limit_ip("198.51.100.7", "1.2.3.4, 5.6.7.8"), "198.51.100.7")
        self.assertEqual(auth.resolve_rate_limit_ip("192.168.1.10", "127.0.0.1"), "192.168.1.10")

    def test_spoofed_leftmost_xff_cannot_bypass_lockout(self) -> None:
        pw_hash = auth.hash_password("correct-horse-battery")
        with _LiveGateway({"http_host": "127.0.0.1", "password_hash": pw_hash}) as live:
            bad_body = json.dumps({"username": "admin", "password": "wrong"}).encode("utf-8")
            for i in range(auth.MAX_FAILED_ATTEMPTS):
                resp, _ = live.request(
                    "POST",
                    "/api/auth/login",
                    headers={
                        "Content-Type": "application/json",
                        "X-Forwarded-For": f"10.0.0.{i + 1}, 203.0.113.42",
                    },
                    body=bad_body,
                )
                self.assertEqual(resp.status, 401)
            # Even with a brand new spoofed leftmost IP, rightmost IP is locked out (429)
            resp, _ = live.request(
                "POST",
                "/api/auth/login",
                headers={
                    "Content-Type": "application/json",
                    "X-Forwarded-For": "198.51.100.99, 203.0.113.42",
                },
                body=bad_body,
            )
            self.assertEqual(resp.status, 429)


class CorsAndStaticHeadersTests(unittest.TestCase):
    def test_cors_disabled_by_default(self) -> None:
        with _LiveGateway({"http_host": "127.0.0.1"}) as live:
            resp, _ = live.request("GET", "/api/health", headers={"Origin": "https://evil.example.com"})
            self.assertEqual(resp.status, 200)
            self.assertIsNone(resp.getheader("Access-Control-Allow-Origin"))

            resp, _ = live.request("OPTIONS", "/api/hosts", headers={"Origin": "https://evil.example.com"})
            self.assertEqual(resp.status, 204)
            self.assertIsNone(resp.getheader("Access-Control-Allow-Origin"))

    def test_cors_explicit_allowlist_and_wildcard(self) -> None:
        with _LiveGateway(
            {"http_host": "127.0.0.1", "allowed_origins": ["https://app.example.com"]}
        ) as live:
            resp, _ = live.request("GET", "/api/health", headers={"Origin": "https://app.example.com"})
            self.assertEqual(resp.getheader("Access-Control-Allow-Origin"), "https://app.example.com")
            self.assertEqual(resp.getheader("Vary"), "Origin")

            resp, _ = live.request("GET", "/api/health", headers={"Origin": "https://evil.example.com"})
            self.assertIsNone(resp.getheader("Access-Control-Allow-Origin"))

        with _LiveGateway({"http_host": "127.0.0.1", "allowed_origins": ["*"]}) as live:
            resp, _ = live.request("GET", "/api/health", headers={"Origin": "https://anything.example.com"})
            self.assertEqual(resp.getheader("Access-Control-Allow-Origin"), "*")

    def test_static_responses_include_baseline_security_headers_in_password_mode(self) -> None:
        with _LiveGateway({"http_host": "127.0.0.1"}) as live:
            resp, _ = live.request("GET", "/")
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.getheader("X-Content-Type-Options"), "nosniff")
            self.assertEqual(resp.getheader("X-Frame-Options"), "DENY")
            self.assertEqual(resp.getheader("Referrer-Policy"), "no-referrer")


class WebProxyAndPortProxyHardeningTests(unittest.TestCase):
    def test_web_proxy_disabled_by_default(self) -> None:
        with _LiveGateway({"http_host": "127.0.0.1"}) as live:
            resp, data = live.request("GET", "/api/web-proxy?url=https://example.com")
            self.assertEqual(resp.status, 403)
            self.assertEqual(json.loads(data), {"error": "External web proxy is disabled"})

    def test_validate_web_proxy_url_blocks_ssrf_targets(self) -> None:
        blocked_urls = [
            "http://127.0.0.1/",
            "http://127.0.0.1:8090/api/hosts",
            "http://localhost/admin",
            "http://sub.localhost/",
            "http://10.0.0.1/",
            "http://172.16.0.5/",
            "http://192.168.1.1/",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.64.0.1/",
            "http://100.127.255.254/",
            "http://[::1]/",
            "http://[::ffff:127.0.0.1]/",
            "http://[::ffff:100.64.1.2]/",
            "http://[::ffff:169.254.169.254]/",
            "http://0.0.0.0/",
            "http://224.0.0.1/",
        ]
        for url in blocked_urls:
            with self.assertRaises(port_proxy.PortProxyError, msg=url) as ctx:
                port_proxy.validate_web_proxy_url(url)
            self.assertEqual(ctx.exception.status, 403, url)

    def test_validate_web_proxy_url_blocks_dns_resolving_to_private_ip(self) -> None:
        for resolved_ip in ("127.0.0.1", "10.0.0.5", "169.254.169.254", "100.64.10.20", "::1", "::ffff:127.0.0.1"):
            fake_info = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (resolved_ip, 80))]
            with mock.patch("port_proxy.socket.getaddrinfo", return_value=fake_info):
                with self.assertRaises(port_proxy.PortProxyError, msg=resolved_ip) as ctx:
                    port_proxy.validate_web_proxy_url("http://rebind.example.test/")
                self.assertEqual(ctx.exception.status, 403, resolved_ip)

    def test_redirect_handler_blocks_ssrf_and_caps_redirects(self) -> None:
        handler = port_proxy._SafeWebProxyRedirectHandler(max_redirects=5)
        req = port_proxy.urllib.request.Request("https://example.test/start")
        with self.assertRaises(port_proxy.PortProxyError) as ctx:
            handler.redirect_request(req, None, 302, "Found", {}, "http://169.254.169.254/latest/meta-data/")
        self.assertEqual(ctx.exception.status, 403)

        # Max 5 redirects enforced
        handler2 = port_proxy._SafeWebProxyRedirectHandler(max_redirects=5)
        public_info = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
        with mock.patch("port_proxy.socket.getaddrinfo", return_value=public_info):
            for i in range(5):
                handler2.redirect_request(req, None, 302, "Found", {}, f"https://example.test/hop-{i}")
            with self.assertRaises(port_proxy.PortProxyError) as ctx2:
                handler2.redirect_request(req, None, 302, "Found", {}, "https://example.test/hop-6")
            self.assertEqual(ctx2.exception.status, 502)

    def test_web_proxy_sets_sandbox_csp_and_strips_token_injection(self) -> None:
        public_info = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
        fake_fetch = (
            200,
            "OK",
            "https://example.test/page",
            [("Content-Type", "text/html; charset=utf-8")],
            b"<html><head><title>Hi</title></head><body><a href='/next'>Next</a></body></html>",
        )
        with (
            mock.patch("port_proxy.socket.getaddrinfo", return_value=public_info),
            mock.patch("port_proxy._fetch_external_sync", return_value=fake_fetch),
        ):
            proxied = asyncio.run(
                port_proxy.proxy_external_web_request(
                    "https://example.test/page",
                    proxy_prefix="/api/web-proxy",
                    token="super-secret-bearer-token",
                )
            )
        csp = proxied.headers.get("Content-Security-Policy", "")
        self.assertEqual(csp, "sandbox allow-scripts allow-forms allow-popups")
        self.assertNotIn("allow-same-origin", csp)
        self.assertEqual(proxied.headers.get("X-Content-Type-Options"), "nosniff")
        self.assertEqual(proxied.headers.get("Referrer-Policy"), "no-referrer")
        self.assertNotIn(b"super-secret-bearer-token", proxied.body)

    def test_self_port_proxy_blocked_and_upstream_proxy_hardened(self) -> None:
        local_host = {
            "id": "local-host",
            "label": "Local",
            "transport": "local",
            "endpoint": "auto",
            "platform": "linux",
        }

        # Start a tiny upstream HTTP server on another ephemeral loopback port
        up_loop = asyncio.new_event_loop()
        up_started = threading.Event()
        up_port_box: list[int] = []

        async def _up_handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            try:
                await reader.readuntil(b"\r\n\r\n")
                body = b"<html><head></head><body>ok</body></html>"
                writer.write(
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n"
                    + f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode("ascii")
                    + body
                )
                await writer.drain()
            finally:
                writer.close()

        async def _start_up() -> None:
            up_srv = await asyncio.start_server(_up_handler, "127.0.0.1", 0)
            up_port_box.append(up_srv.sockets[0].getsockname()[1])
            up_started.set()
            return up_srv

        up_srv_holder: list[asyncio.AbstractServer] = []

        def _run_up() -> None:
            asyncio.set_event_loop(up_loop)
            up_srv_holder.append(up_loop.run_until_complete(_start_up()))
            up_loop.run_forever()

        up_thread = threading.Thread(target=_run_up, daemon=True)
        up_thread.start()
        assert up_started.wait(10)
        up_port = up_port_box[0]

        try:
            with _LiveGateway({"http_host": "127.0.0.1", "hosts": [local_host]}) as live:
                # Self-proxy recursion to gateway's own port must be 403
                resp, _ = live.request("GET", f"/api/hosts/local-host/port/{live.port}/api/health")
                self.assertEqual(resp.status, 403)

                # Proxying to another local port succeeds with hardening headers
                resp, data = live.request("GET", f"/api/hosts/local-host/port/{up_port}/")
                self.assertEqual(resp.status, 200)
                self.assertIn(b"ok", data)
                self.assertEqual(resp.getheader("X-Content-Type-Options"), "nosniff")
                self.assertEqual(resp.getheader("Referrer-Policy"), "no-referrer")

            # Opt-out enable_port_proxy = False returns 403
            with _LiveGateway(
                {"http_host": "127.0.0.1", "hosts": [local_host], "enable_port_proxy": False}
            ) as live_disabled:
                resp, _ = live_disabled.request("GET", f"/api/hosts/local-host/port/{up_port}/")
                self.assertEqual(resp.status, 403)
        finally:
            async def _close_up() -> None:
                up_srv_holder[0].close()
                await up_srv_holder[0].wait_closed()

            asyncio.run_coroutine_threadsafe(_close_up(), up_loop).result(timeout=5)
            up_loop.call_soon_threadsafe(up_loop.stop)
            up_thread.join(5)
            up_loop.close()


if __name__ == "__main__":
    unittest.main()
