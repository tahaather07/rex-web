"""Tests for tailscale identity auth. Run from the repo root:  python -m unittest discover -s backend/tests -v"""

from __future__ import annotations

import asyncio
import http.client
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import unittest

BACKEND = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

import auth  # noqa: E402
import server  # noqa: E402

HOST = "rex-gateway.tail1234.ts.net"
CFG = {
    "auth_mode": "tailscale",
    "http_host": "127.0.0.1",
    "allowed_logins": ["Me@Example.com"],
    "allowed_hosts": [HOST],
}


def hdrs(**kw: str) -> dict[str, str]:
    base = {"tailscale-user-login": "me@example.com", "host": HOST}
    base.update({k.replace("_", "-"): v for k, v in kw.items()})
    return base


class CheckTailscaleRequest(unittest.TestCase):
    def test_allowed_login(self) -> None:
        self.assertEqual(auth.check_tailscale_request("127.0.0.1", hdrs(), CFG), (True, "ok", "me@example.com"))

    def test_ipv6_and_mapped_loopback(self) -> None:
        for ip in ("::1", "::ffff:127.0.0.1", "127.0.0.5"):
            self.assertTrue(auth.check_tailscale_request(ip, hdrs(), CFG)[0], ip)

    def test_wrong_login(self) -> None:
        ok, reason, login = auth.check_tailscale_request("127.0.0.1", hdrs(tailscale_user_login="evil@example.com"), CFG)
        self.assertFalse(ok)
        self.assertEqual(login, "evil@example.com")
        self.assertIn("login", reason)

    def test_missing_login_header(self) -> None:
        h = hdrs()
        del h["tailscale-user-login"]
        self.assertFalse(auth.check_tailscale_request("127.0.0.1", h, CFG)[0])
        self.assertFalse(auth.check_tailscale_request("127.0.0.1", hdrs(tailscale_user_login="  "), CFG)[0])

    def test_non_loopback_peer_with_valid_header(self) -> None:
        for ip in ("100.64.1.2", "192.168.1.5", "8.8.8.8", "fd7a:115c:a1e0::1", "garbage", ""):
            self.assertFalse(auth.check_tailscale_request(ip, hdrs(), CFG)[0], ip)

    def test_x_forwarded_for_is_ignored(self) -> None:
        self.assertFalse(auth.check_tailscale_request("100.64.1.2", hdrs(x_forwarded_for="127.0.0.1"), CFG)[0])

    def test_funnel_header(self) -> None:
        ok, reason, _ = auth.check_tailscale_request("127.0.0.1", hdrs(tailscale_funnel_request="?1"), CFG)
        self.assertFalse(ok)
        self.assertIn("funnel", reason)
        self.assertFalse(auth.check_tailscale_request("127.0.0.1", hdrs(tailscale_funnel_request=""), CFG)[0])

    def test_wrong_host(self) -> None:
        for bad in ("evil.example.com", "127.0.0.1:8090", "localhost", "", "rex-gateway.tail1234.ts.net.evil.com"):
            self.assertFalse(auth.check_tailscale_request("127.0.0.1", hdrs(host=bad), CFG)[0], bad)

    def test_host_port_stripped_and_case_insensitive(self) -> None:
        self.assertTrue(auth.check_tailscale_request("127.0.0.1", hdrs(host=HOST.upper() + ":443"), CFG)[0])
        self.assertTrue(auth.check_tailscale_request("127.0.0.1", hdrs(host=HOST + "."), CFG)[0])

    def test_login_case_insensitive(self) -> None:
        self.assertTrue(auth.check_tailscale_request("127.0.0.1", hdrs(tailscale_user_login="ME@EXAMPLE.COM"), CFG)[0])

    def test_empty_allowlists_deny(self) -> None:
        self.assertFalse(auth.check_tailscale_request("127.0.0.1", hdrs(), {**CFG, "allowed_logins": []})[0])
        self.assertFalse(auth.check_tailscale_request("127.0.0.1", hdrs(), {**CFG, "allowed_hosts": []})[0])


class StartupValidation(unittest.TestCase):
    def test_valid(self) -> None:
        self.assertEqual(auth.validate_tailscale_config(CFG), [])
        for host in ("127.0.0.1", "::1", "localhost"):
            self.assertEqual(auth.validate_tailscale_config({**CFG, "http_host": host}), [])

    def test_non_loopback_bind_fails(self) -> None:
        for host in ("0.0.0.0", "::", "192.168.1.5", "100.64.0.1", "", "example.com"):
            self.assertTrue(auth.validate_tailscale_config({**CFG, "http_host": host}), host)

    def test_example_config_placeholders_refuse_to_start(self) -> None:
        ex = json.loads((BACKEND / "config.tailscale.example.json").read_text())
        self.assertTrue(auth.validate_tailscale_config(ex))
        ex["allowed_hosts"] = [HOST]
        self.assertEqual(auth.validate_tailscale_config(ex), [])

    def test_missing_http_host_fails(self) -> None:
        cfg = dict(CFG)
        del cfg["http_host"]
        self.assertTrue(auth.validate_tailscale_config(cfg))

    def test_empty_allowed_logins_fails(self) -> None:
        for v in ([], None, "me@example.com", [""]):
            self.assertTrue(auth.validate_tailscale_config({**CFG, "allowed_logins": v}), repr(v))

    def test_empty_allowed_hosts_fails(self) -> None:
        for v in ([], None, HOST, [""]):
            self.assertTrue(auth.validate_tailscale_config({**CFG, "allowed_hosts": v}), repr(v))

    def test_bad_host_entries_fail(self) -> None:
        for v in ("*.ts.net", HOST + ":443", "https://" + HOST, "rex-gateway.<tailnet>.ts.net", "a b.ts.net"):
            self.assertTrue(auth.validate_tailscale_config({**CFG, "allowed_hosts": [v]}), v)

    def test_server_constructor_fails_closed(self) -> None:
        for bad in ({"http_host": "0.0.0.0"}, {"allowed_logins": []}, {"allowed_hosts": []}, {"auth_mode": "bogus"}):
            with self.assertRaises(server.ConfigError):
                server.RexGatewayServer({**CFG, **bad})
        server.RexGatewayServer(CFG)

    def test_process_exits_with_message(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfgfile = pathlib.Path(d) / "config.json"
            cfgfile.write_text(json.dumps({**CFG, "http_host": "0.0.0.0", "http_port": 0, "allowed_hosts": []}))
            env = {**os.environ, "REX_GATEWAY_CONFIG": str(cfgfile)}
            env.pop("REX_GATEWAY_HOST", None)
            proc = subprocess.run(
                [sys.executable, str(BACKEND / "server.py")], env=env, capture_output=True, text=True, timeout=30
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("http_host", proc.stderr)
            self.assertIn("allowed_hosts", proc.stderr)


class CheckSameOrigin(unittest.TestCase):
    def h(self, origin: str | None, host: str = HOST) -> dict[str, str]:
        d = {"host": host}
        if origin is not None:
            d["origin"] = origin
        return d

    def test_websocket_requires_matching_origin(self) -> None:
        self.assertTrue(auth.check_same_origin("GET", True, self.h("https://" + HOST))[0])
        self.assertFalse(auth.check_same_origin("GET", True, self.h(None))[0])
        self.assertFalse(auth.check_same_origin("GET", True, self.h("https://evil.example.com"))[0])
        self.assertFalse(auth.check_same_origin("GET", True, self.h("null"))[0])

    def test_post_requires_matching_origin(self) -> None:
        for method in ("POST", "DELETE", "PUT"):
            self.assertTrue(auth.check_same_origin(method, False, self.h("https://" + HOST))[0])
            self.assertFalse(auth.check_same_origin(method, False, self.h(None))[0])
            self.assertFalse(auth.check_same_origin(method, False, self.h("https://evil.example.com"))[0])

    def test_port_must_match(self) -> None:
        self.assertTrue(auth.check_same_origin("POST", False, self.h("https://h.ts.net:8443", "h.ts.net:8443"))[0])
        self.assertFalse(auth.check_same_origin("POST", False, self.h("https://h.ts.net:9999", "h.ts.net:8443"))[0])

    def test_plain_get_exempt(self) -> None:
        self.assertTrue(auth.check_same_origin("GET", False, self.h(None))[0])

    def test_lookalike_origin_rejected(self) -> None:
        self.assertFalse(auth.check_same_origin("POST", False, self.h("https://" + HOST + ".evil.com"))[0])
        self.assertFalse(auth.check_same_origin("POST", False, self.h("https://" + HOST + "@evil.com"))[0])
        self.assertFalse(auth.check_same_origin("POST", False, self.h("ftp://" + HOST))[0])


class ServerHarness(unittest.TestCase):
    """Real asyncio server on an ephemeral loopback port, exercised with http.client."""

    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        tmp = pathlib.Path(cls._tmp.name)
        dist = tmp / "dist"
        (dist / "assets").mkdir(parents=True)
        (dist / "index.html").write_text("<!doctype html><title>SPA</title>")
        (dist / "assets" / "app.js").write_text("console.log(1)")
        (dist / "ghostty-vt.wasm").write_bytes(b"\0asm\1\0\0\0")
        (tmp / "secret.txt").write_text("TOP SECRET")
        (tmp / "dist-evil").mkdir()
        (tmp / "dist-evil" / "x.txt").write_text("SIBLING")
        cls._orig_dist, cls._orig_cfg_path = server.DIST_DIR, server.CONFIG_PATH
        server.DIST_DIR = dist
        server.CONFIG_PATH = tmp / "config.json"
        cls.gw = server.RexGatewayServer({**CFG, "hosts": [], "allowed_origins": ["*"], "password_hash": ""})

        async def no_host(_host_id: str):  # keep the suite offline: never shell out to `tailscale`
            return None

        cls.gw._resolve_host = no_host  # type: ignore[method-assign]
        cls.loop = asyncio.new_event_loop()
        started = threading.Event()

        async def start() -> None:
            cls.srv = await asyncio.start_server(cls.gw.handle_client, "127.0.0.1", 0)
            cls.port = cls.srv.sockets[0].getsockname()[1]
            started.set()

        def run() -> None:
            asyncio.set_event_loop(cls.loop)
            cls.loop.run_until_complete(start())
            cls.loop.run_forever()

        cls.thread = threading.Thread(target=run, daemon=True)
        cls.thread.start()
        assert started.wait(10)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.loop.call_soon_threadsafe(cls.srv.close)
        cls.loop.call_soon_threadsafe(cls.loop.stop)
        cls.thread.join(5)
        server.DIST_DIR, server.CONFIG_PATH = cls._orig_dist, cls._orig_cfg_path
        cls._tmp.cleanup()

    def req(self, method: str, path: str, headers: dict[str, str] | None = None, host: str = HOST, login: str | None = "me@example.com", body: bytes | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        conn.putheader("Host", host)
        if login is not None:
            conn.putheader("Tailscale-User-Login", login)
        for k, v in (headers or {}).items():
            conn.putheader(k, v)
        if body is not None:
            conn.putheader("Content-Length", str(len(body)))
        conn.endheaders(body)
        resp = conn.getresponse()
        data = resp.read()
        conn.close()
        return resp, data

    def test_authenticated_api_and_status(self) -> None:
        resp, data = self.req("GET", "/api/auth/status")
        self.assertEqual(resp.status, 200)
        st = json.loads(data)
        self.assertEqual((st["auth_mode"], st["authenticated"], st["login"]), ("tailscale", True, "me@example.com"))
        self.assertEqual(resp.getheader("Cache-Control"), "no-store")
        self.assertIsNone(resp.getheader("Access-Control-Allow-Origin"))
        resp, _ = self.req("GET", "/api/health")
        self.assertEqual(resp.status, 200)

    def test_denied_everywhere_without_identity(self) -> None:
        for path in ("/", "/index.html", "/assets/app.js", "/api/health", "/api/hosts", "/api/auth/status", "/ghostty-vt.wasm"):
            resp, data = self.req("GET", path, login=None)
            self.assertEqual(resp.status, 403, path)
            self.assertNotIn(b"SPA", data)
            resp, _ = self.req("GET", path, login="evil@example.com")
            self.assertEqual(resp.status, 403, path)
            resp, _ = self.req("GET", path, host="evil.example.com")
            self.assertEqual(resp.status, 403, path)
            resp, _ = self.req("GET", path, headers={"Tailscale-Funnel-Request": "?1"})
            self.assertEqual(resp.status, 403, path)

    def test_websocket_upgrade_gated(self) -> None:
        ws = {"Upgrade": "websocket", "Connection": "Upgrade", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13"}
        path = "/ws/hosts/nope/control"
        self.assertEqual(self.req("GET", path, headers=ws)[0].status, 403)  # missing Origin
        self.assertEqual(self.req("GET", path, headers={**ws, "Origin": "https://evil.example.com"})[0].status, 403)
        self.assertEqual(self.req("GET", path, headers={**ws, "Origin": "https://" + HOST}, login=None)[0].status, 403)
        # same-origin + identity passes the gate (unknown host -> 404 from the proxy logic, not 403)
        self.assertEqual(self.req("GET", path, headers={**ws, "Origin": "https://" + HOST})[0].status, 404)

    def test_post_origin(self) -> None:
        body = b"{}"
        hj = {"Content-Type": "application/json"}
        self.assertEqual(self.req("POST", "/api/hosts", headers=hj, body=body)[0].status, 403)
        self.assertEqual(self.req("POST", "/api/hosts", headers={**hj, "Origin": "https://evil.example.com"}, body=body)[0].status, 403)
        # same-origin POST passes the gate (handler then rejects empty body with 400)
        self.assertEqual(self.req("POST", "/api/hosts", headers={**hj, "Origin": "https://" + HOST}, body=body)[0].status, 400)

    def test_no_password_login_in_tailscale_mode(self) -> None:
        resp, _ = self.req("POST", "/api/auth/login", headers={"Origin": "https://" + HOST}, body=b"{}")
        self.assertEqual(resp.status, 404)

    def test_options_never_grants_cors(self) -> None:
        resp, _ = self.req("OPTIONS", "/api/hosts", headers={"Origin": "https://evil.example.com", "Access-Control-Request-Method": "POST"})
        self.assertEqual(resp.status, 403)
        self.assertIsNone(resp.getheader("Access-Control-Allow-Origin"))

    def test_static_serving(self) -> None:
        resp, data = self.req("GET", "/")
        self.assertEqual((resp.status, resp.getheader("Content-Type")), (200, "text/html; charset=utf-8"))
        self.assertIn(b"SPA", data)
        for h in ("X-Content-Type-Options", "X-Frame-Options", "Referrer-Policy", "Content-Security-Policy"):
            self.assertIsNotNone(resp.getheader(h), h)
        self.assertIn("frame-ancestors 'none'", resp.getheader("Content-Security-Policy"))
        resp, data = self.req("GET", "/some/spa/route")
        self.assertIn(b"SPA", data)
        resp, _ = self.req("GET", "/ghostty-vt.wasm")
        self.assertEqual(resp.getheader("Content-Type"), "application/wasm")
        resp, _ = self.req("GET", "/assets/app.js")
        self.assertTrue(resp.getheader("Content-Type").startswith("text/javascript"))
        self.assertEqual(self.req("GET", "/assets/missing.js")[0].status, 404)

    def test_path_traversal(self) -> None:
        for path in ("/../secret.txt", "/%2e%2e/secret.txt", "/..%2fsecret.txt", "/%2e%2e%2fsecret.txt", "/../dist-evil/x.txt", "/..%5csecret.txt", "/assets/../../secret.txt"):
            resp, data = self.req("GET", path)
            self.assertNotIn(b"TOP SECRET", data, path)
            self.assertNotIn(b"SIBLING", data, path)


class PathResolution(unittest.TestCase):
    def test_resolve_static_file(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = pathlib.Path(d) / "dist"
            root.mkdir()
            (root / "index.html").write_text("x")
            (root / "a.txt").write_text("a")
            (pathlib.Path(d) / "dist2").mkdir()
            (pathlib.Path(d) / "dist2" / "b.txt").write_text("b")
            self.assertEqual(server.resolve_static_file(root, "/a.txt").name, "a.txt")
            self.assertEqual(server.resolve_static_file(root, "/deep/link").name, "index.html")
            self.assertIsNone(server.resolve_static_file(root, "/nope.js"))
            self.assertIsNone(server.resolve_static_file(root, "/../dist2/b.txt"))
            self.assertIsNone(server.resolve_static_file(root, "/..%2fdist2/b.txt"))


if __name__ == "__main__":
    unittest.main()
