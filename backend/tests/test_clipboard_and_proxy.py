"""Unit and integration tests for ClipboardStore, port_proxy, and gateway routes."""

from __future__ import annotations

import asyncio
import http.client
import json
import pathlib
import sys
import tempfile
import threading
import unittest
from unittest import mock

BACKEND = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))

import clipboard_store  # noqa: E402
import port_proxy  # noqa: E402
import server  # noqa: E402


class ClipboardStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.path = pathlib.Path(self._tmp.name) / "clipboard_history.json"
        self.store = clipboard_store.ClipboardStore(self.path)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_add_schema_and_validation(self) -> None:
        self.assertIsNone(self.store.add_entry("", "dev1", "MacBook"))
        self.assertIsNone(self.store.add_entry("   \n\t  ", "dev1", "MacBook"))

        entry = self.store.add_entry("echo hello", "mac-1", "MacBook Pro", device_icon="laptop", source="osc52")
        assert entry is not None
        self.assertEqual(entry["text"], "echo hello")
        self.assertEqual(entry["deviceId"], "mac-1")
        self.assertEqual(entry["deviceLabel"], "MacBook Pro")
        self.assertEqual(entry["deviceIcon"], "laptop")
        self.assertEqual(entry["source"], "osc52")
        self.assertFalse(entry["pinned"])
        self.assertIsInstance(entry["id"], str)
        self.assertIsInstance(entry["createdAt"], int)

        # Invalid source defaults to local; huge text capped at 200_000 chars
        huge = "x" * 250_000
        e2 = self.store.add_entry(huge, "mac-1", "MacBook Pro", source="bogus")
        assert e2 is not None
        self.assertEqual(e2["source"], "local")
        self.assertEqual(len(e2["text"]), 200_000)

    def test_deduplication_per_device(self) -> None:
        first = self.store.add_entry("same text", "dev-a", "Dev A", source="local")
        assert first is not None
        dup = self.store.add_entry("same text", "dev-a", "Dev A", source="paste")
        assert dup is not None
        self.assertEqual(first["id"], dup["id"])
        self.assertGreater(dup["createdAt"], first["createdAt"])
        self.assertEqual(len(self.store.list_entries()), 1)

        # Same text on a DIFFERENT device creates a distinct entry
        other_dev = self.store.add_entry("same text", "dev-b", "Dev B", source="osc52")
        assert other_dev is not None
        self.assertNotEqual(other_dev["id"], first["id"])
        self.assertEqual(len(self.store.list_entries()), 2)

        # Different text on dev-a, then original text again creates a new entry
        self.store.add_entry("middle", "dev-a", "Dev A")
        again = self.store.add_entry("same text", "dev-a", "Dev A")
        assert again is not None
        self.assertNotEqual(again["id"], first["id"])
        self.assertEqual(len(self.store.list_entries(device_id="dev-a")), 3)

    def test_pin_filter_search_delete_and_clear(self) -> None:
        e1 = self.store.add_entry("Alpha token 123", "dev-a", "Dev A")
        e2 = self.store.add_entry("Beta snippet", "dev-b", "Dev B")
        e3 = self.store.add_entry("gamma ALPHA note", "dev-a", "Dev A")
        assert e1 and e2 and e3

        # Pin e1
        pinned = self.store.toggle_pin(e1["id"])
        assert pinned is not None
        self.assertTrue(pinned["pinned"])
        self.assertIsNone(self.store.toggle_pin("nonexistent"))

        # Pinned floats to top
        all_entries = self.store.list_entries()
        self.assertEqual(all_entries[0]["id"], e1["id"])

        # Device filter
        dev_a = self.store.list_entries(device_id="dev-a")
        self.assertEqual({e["id"] for e in dev_a}, {e1["id"], e3["id"]})

        # Case-insensitive search
        matches = self.store.list_entries(query="alpha")
        self.assertEqual({e["id"] for e in matches}, {e1["id"], e3["id"]})

        # Clear preserving pinned
        removed = self.store.clear(keep_pinned=True)
        self.assertEqual(removed, 2)
        remaining = self.store.list_entries()
        self.assertEqual([e["id"] for e in remaining], [e1["id"]])

        # Clear with keep_pinned=False
        removed_all = self.store.clear(keep_pinned=False)
        self.assertEqual(removed_all, 1)
        self.assertEqual(self.store.list_entries(), [])

        # Delete entry
        e4 = self.store.add_entry("to delete", "dev-a", "Dev A")
        assert e4 is not None
        self.assertTrue(self.store.delete_entry(e4["id"]))
        self.assertFalse(self.store.delete_entry(e4["id"]))

    def test_persistence_reload_and_atomic_write(self) -> None:
        e1 = self.store.add_entry("persist me", "dev-1", "Desktop", device_icon="desktop", source="manual")
        assert e1 is not None
        self.store.toggle_pin(e1["id"])

        # No leftover temp files in directory
        files = list(self.path.parent.iterdir())
        self.assertEqual([f.name for f in files], ["clipboard_history.json"])

        reloaded = clipboard_store.ClipboardStore(self.path)
        entries = reloaded.list_entries()
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]["id"], e1["id"])
        self.assertEqual(entries[0]["text"], "persist me")
        self.assertTrue(entries[0]["pinned"])

    def test_max_cap_trims_oldest_unpinned_first(self) -> None:
        # Pin first 3 entries, then add 205 more entries
        pinned_ids = []
        for i in range(3):
            e = self.store.add_entry(f"pinned-{i}", "dev-1", "Dev 1")
            assert e is not None
            self.store.toggle_pin(e["id"])
            pinned_ids.append(e["id"])

        for i in range(205):
            self.store.add_entry(f"item-{i}", "dev-1", "Dev 1")

        entries = self.store.list_entries()
        self.assertEqual(len(entries), 200)
        present_ids = {e["id"] for e in entries}
        for pid in pinned_ids:
            self.assertIn(pid, present_ids)
        texts = {e["text"] for e in entries}
        self.assertNotIn("item-0", texts)
        self.assertNotIn("item-7", texts)
        self.assertIn("item-204", texts)


class PortProxyUnitTests(unittest.TestCase):
    def test_resolve_proxy_target(self) -> None:
        self.assertEqual(port_proxy.resolve_proxy_target({"transport": "local"}), "127.0.0.1")
        self.assertEqual(port_proxy.resolve_proxy_target({"connection_kind": "local"}), "127.0.0.1")
        self.assertEqual(port_proxy.resolve_proxy_target({"tailscale": {"is_self": True, "ip": "100.64.0.1"}}), "127.0.0.1")
        self.assertEqual(port_proxy.resolve_proxy_target({"tailscale": {"ip": "100.64.1.25"}}), "100.64.1.25")
        self.assertEqual(port_proxy.resolve_proxy_target({"tailscale": {"ip": "fd7a:115c:a1e0::1"}}), "fd7a:115c:a1e0::1")
        self.assertEqual(
            port_proxy.resolve_proxy_target({"tailscale": {"dns_name": "devbox.tail1234.ts.net."}}),
            "devbox.tail1234.ts.net",
        )
        self.assertEqual(
            port_proxy.resolve_proxy_target({"transport": "ws", "endpoint": "wss://rex-box.ts.net:443/ws"}),
            "rex-box.ts.net",
        )
        self.assertEqual(
            port_proxy.resolve_proxy_target({"transport": "http", "endpoint": "http://100.64.2.3:8090"}),
            "100.64.2.3",
        )

        # Invalid IP / non-HTTP SSH endpoint rejected
        with self.assertRaises(port_proxy.PortProxyError):
            port_proxy.resolve_proxy_target({"tailscale": {"ip": "not-an-ip"}})
        with self.assertRaises(port_proxy.PortProxyError):
            port_proxy.resolve_proxy_target({"transport": "ssh", "endpoint": "user@192.168.1.5"})
        with self.assertRaises(port_proxy.PortProxyError):
            port_proxy.resolve_proxy_target({})

    def test_validate_port(self) -> None:
        self.assertEqual(port_proxy.validate_port(80), 80)
        self.assertEqual(port_proxy.validate_port("5173"), 5173)
        self.assertEqual(port_proxy.validate_port(1), 1)
        self.assertEqual(port_proxy.validate_port(65535), 65535)
        for bad in (0, -1, 65536, "0", "65536", "abc", "", True, False, 80.5, None):
            with self.assertRaises(port_proxy.PortProxyError, msg=repr(bad)):
                port_proxy.validate_port(bad)

    def test_decode_chunked(self) -> None:
        raw = b"5;ext=1\r\nHello\r\n7\r\n, world\r\n1\r\n!\r\n0\r\n\r\n"
        self.assertEqual(port_proxy.decode_chunked(raw), b"Hello, world!")

        with self.assertRaises(port_proxy.PortProxyError):
            port_proxy.decode_chunked(b"5\r\nHello\r\n0\r\n\r\n", max_bytes=4)
        with self.assertRaises(port_proxy.PortProxyError):
            port_proxy.decode_chunked(b"ZZ\r\nabc\r\n0\r\n\r\n")

    def test_inject_base_href(self) -> None:
        html = b"<!doctype html><html><head><title>App</title></head><body>Hi</body></html>"
        out = port_proxy.inject_base_href(html, "/api/hosts/dev/port/3000/", "text/html; charset=utf-8")
        self.assertIn(b'<head><base href="/api/hosts/dev/port/3000/"><title>App</title>', out)

        # Uppercase <HEAD> with attributes
        html_attrs = b'<html><HEAD lang="en"><link href="app.css"></HEAD></html>'
        out2 = port_proxy.inject_base_href(html_attrs, "/api/hosts/dev/port/3000/", "text/html")
        self.assertIn(b'<HEAD lang="en"><base href="/api/hosts/dev/port/3000/">', out2)

        # Already has <base> tag -> unchanged
        with_base = b'<html><head><base href="/custom/"><title>X</title></head></html>'
        self.assertEqual(
            port_proxy.inject_base_href(with_base, "/api/hosts/dev/port/3000/", "text/html"),
            with_base,
        )

        # Non-HTML unchanged
        js = b"<head>not html</head>"
        self.assertEqual(port_proxy.inject_base_href(js, "/api/hosts/dev/port/3000/", "text/javascript"), js)

    def test_filter_response_headers(self) -> None:
        raw = [
            ("Content-Type", "text/html; charset=utf-8"),
            ("Connection", "keep-alive, x-custom-hop"),
            ("Keep-Alive", "timeout=5"),
            ("Transfer-Encoding", "chunked"),
            ("Upgrade", "h2c"),
            ("X-Custom-Hop", "drop-me"),
            ("X-Frame-Options", "SAMEORIGIN"),
            ("Content-Security-Policy", "frame-ancestors 'self'"),
            ("Content-Length", "1234"),
            ("X-App-Version", "1.2.3"),
            ("Location", "/dashboard"),
        ]
        ctype, cleaned = port_proxy.filter_response_headers(raw, proxy_base_path="/api/hosts/box/port/8080/")
        self.assertEqual(ctype, "text/html; charset=utf-8")
        lower_keys = {k.lower() for k in cleaned}
        for stripped in (
            "connection",
            "keep-alive",
            "transfer-encoding",
            "upgrade",
            "x-custom-hop",
            "x-frame-options",
            "content-security-policy",
            "content-length",
            "content-type",
        ):
            self.assertNotIn(stripped, lower_keys)
        self.assertEqual(cleaned["X-App-Version"], "1.2.3")
        self.assertEqual(cleaned["Location"], "/api/hosts/box/port/8080/dashboard")


class ServerClipboardAndProxyIntegrationTests(unittest.TestCase):
    """End-to-end tests against RexGatewayServer + a real local upstream HTTP server."""

    HOST = "rex-gateway.tail1234.ts.net"

    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        tmp = pathlib.Path(cls._tmp.name)
        dist = tmp / "dist"
        dist.mkdir()
        (dist / "index.html").write_text("<!doctype html><title>Rex</title>")
        cls._orig_dist, cls._orig_cfg_path = server.DIST_DIR, server.CONFIG_PATH
        server.DIST_DIR = dist
        server.CONFIG_PATH = tmp / "config.json"

        cfg = {
            "auth_mode": "tailscale",
            "http_host": "127.0.0.1",
            "allowed_logins": ["me@example.com"],
            "allowed_hosts": [cls.HOST],
            "enable_web_proxy": True,
            "clipboard_path": str(tmp / "clipboard_history.json"),
            "hosts": [
                {
                    "id": "local-dev",
                    "label": "Local Dev",
                    "transport": "local",
                    "endpoint": "auto",
                }
            ],
        }
        cls.gw = server.RexGatewayServer(cfg)

        async def _resolve(host_id: str):
            return cls.gw._get_host(host_id)

        cls.gw._resolve_host = _resolve  # type: ignore[method-assign]

        cls.loop = asyncio.new_event_loop()
        started = threading.Event()

        async def upstream_handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            try:
                raw_head = await reader.readuntil(b"\r\n\r\n")
                lines = raw_head.decode("iso-8859-1").split("\r\n")
                method, target, _ = lines[0].split(" ", 2)
                hdrs: dict[str, str] = {}
                for line in lines[1:]:
                    if ":" in line:
                        k, v = line.split(":", 1)
                        hdrs[k.strip().lower()] = v.strip()
                cl = int(hdrs.get("content-length") or "0")
                body = await reader.readexactly(cl) if cl > 0 else b""

                if target == "/chunked":
                    parts = [
                        b"<html><head><title>Dev</",
                        b"title></head><body>Chunked</body>",
                        b"</html>",
                    ]
                    chunked_body = b"".join(f"{len(p):x}\r\n".encode("ascii") + p + b"\r\n" for p in parts) + b"0\r\n\r\n"
                    resp = (
                        b"HTTP/1.1 200 OK\r\n"
                        b"Content-Type: text/html; charset=utf-8\r\n"
                        b"Transfer-Encoding: chunked\r\n"
                        b"X-Frame-Options: DENY\r\n"
                        b"Content-Security-Policy: frame-ancestors 'none'\r\n"
                        b"X-Upstream-Ok: yes\r\n"
                        b"\r\n"
                        + chunked_body
                    )
                    writer.write(resp)
                elif target.startswith("/echo"):
                    payload = json.dumps({"method": method, "target": target, "body": body.decode("utf-8")}).encode("utf-8")
                    resp = (
                        b"HTTP/1.1 200 OK\r\n"
                        b"Content-Type: application/json\r\n"
                        + f"Content-Length: {len(payload)}\r\n".encode("ascii")
                        + b"\r\n"
                        + payload
                    )
                    writer.write(resp)
                else:
                    html = b"<!doctype html><html><head><title>Home</title></head><body>Hello Dev</body></html>"
                    resp = (
                        b"HTTP/1.1 200 OK\r\n"
                        b"Content-Type: text/html; charset=utf-8\r\n"
                        b"X-Frame-Options: SAMEORIGIN\r\n"
                        + f"Content-Length: {len(html)}\r\n".encode("ascii")
                        + b"\r\n"
                        + html
                    )
                    writer.write(resp)
                await writer.drain()
            finally:
                writer.close()

        async def start() -> None:
            cls.gw_srv = await asyncio.start_server(cls.gw.handle_client, "127.0.0.1", 0)
            cls.gw_port = cls.gw_srv.sockets[0].getsockname()[1]
            cls.up_srv = await asyncio.start_server(upstream_handler, "127.0.0.1", 0)
            cls.up_port = cls.up_srv.sockets[0].getsockname()[1]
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
        cls.loop.call_soon_threadsafe(cls.gw_srv.close)
        cls.loop.call_soon_threadsafe(cls.up_srv.close)
        cls.loop.call_soon_threadsafe(cls.loop.stop)
        cls.thread.join(5)
        server.DIST_DIR, server.CONFIG_PATH = cls._orig_dist, cls._orig_cfg_path
        cls._tmp.cleanup()

    def req(
        self,
        method: str,
        path: str,
        *,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
        login: str | None = "me@example.com",
    ):
        conn = http.client.HTTPConnection("127.0.0.1", self.gw_port, timeout=10)
        conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        conn.putheader("Host", self.HOST)
        if login is not None:
            conn.putheader("Tailscale-User-Login", login)
        if method != "GET":
            conn.putheader("Origin", "https://" + self.HOST)
        for k, v in (headers or {}).items():
            conn.putheader(k, v)
        if body is not None:
            conn.putheader("Content-Length", str(len(body)))
        conn.endheaders(body)
        resp = conn.getresponse()
        data = resp.read()
        conn.close()
        return resp, data

    def test_static_csp_allows_frame_src_and_keeps_frame_ancestors_none(self) -> None:
        resp, _ = self.req("GET", "/")
        self.assertEqual(resp.status, 200)
        csp = resp.getheader("Content-Security-Policy") or ""
        self.assertIn("frame-src 'self' https: http: blob:", csp)
        self.assertIn("frame-ancestors 'none'", csp)

    def test_clipboard_routes_end_to_end(self) -> None:
        # Unauthenticated denied
        resp, _ = self.req("GET", "/api/clipboard", login=None)
        self.assertEqual(resp.status, 403)

        # Add two entries
        p1 = json.dumps({"text": "npm run dev", "deviceId": "mac", "deviceLabel": "Mac", "deviceIcon": "laptop", "source": "osc52"}).encode()
        resp, data = self.req("POST", "/api/clipboard", body=p1, headers={"Content-Type": "application/json"})
        self.assertEqual(resp.status, 200)
        e1 = json.loads(data)["entry"]
        self.assertEqual(e1["text"], "npm run dev")

        p2 = json.dumps({"text": "docker ps", "deviceId": "desktop", "deviceLabel": "Desktop", "source": "local"}).encode()
        resp, data = self.req("POST", "/api/clipboard", body=p2, headers={"Content-Type": "application/json"})
        self.assertEqual(resp.status, 200)
        e2 = json.loads(data)["entry"]

        # List with search & device filter
        resp, data = self.req("GET", "/api/clipboard?device=mac&q=npm")
        self.assertEqual(resp.status, 200)
        self.assertEqual(len(json.loads(data)["entries"]), 1)

        # Pin e1
        resp, data = self.req("POST", f"/api/clipboard/{e1['id']}/pin")
        self.assertEqual(resp.status, 200)
        self.assertTrue(json.loads(data)["entry"]["pinned"])

        # Pin nonexistent -> 404
        resp, _ = self.req("POST", "/api/clipboard/does-not-exist/pin")
        self.assertEqual(resp.status, 404)

        # Clear unpinned
        resp, data = self.req("DELETE", "/api/clipboard")
        self.assertEqual(resp.status, 200)
        self.assertEqual(json.loads(data), {"ok": True, "removed": 1})

        # Delete e1 by id
        resp, data = self.req("DELETE", f"/api/clipboard/{e1['id']}")
        self.assertEqual(resp.status, 200)
        self.assertEqual(json.loads(data), {"ok": True})

        # Delete again -> 404
        resp, _ = self.req("DELETE", f"/api/clipboard/{e1['id']}")
        self.assertEqual(resp.status, 404)

        # Re-add, pin, and clear with all=1
        resp, data = self.req("POST", "/api/clipboard", body=p2, headers={"Content-Type": "application/json"})
        e3 = json.loads(data)["entry"]
        self.req("POST", f"/api/clipboard/{e3['id']}/pin")
        resp, data = self.req("DELETE", "/api/clipboard?all=1")
        self.assertEqual(resp.status, 200)
        self.assertEqual(json.loads(data), {"ok": True, "removed": 1})

    def test_port_proxy_routes_end_to_end(self) -> None:
        # Root path without trailing slash
        resp, data = self.req("GET", f"/api/hosts/local-dev/port/{self.up_port}")
        self.assertEqual(resp.status, 200)
        self.assertIsNone(resp.getheader("X-Frame-Options"))
        self.assertIn(f'<base href="/api/hosts/local-dev/port/{self.up_port}/">'.encode(), data)
        self.assertIn(b"Hello Dev", data)

        # Chunked HTML response with iframe-blocking headers stripped + base injected
        resp, data = self.req("GET", f"/api/hosts/local-dev/port/{self.up_port}/chunked")
        self.assertEqual(resp.status, 200)
        self.assertIsNone(resp.getheader("X-Frame-Options"))
        self.assertIsNone(resp.getheader("Content-Security-Policy"))
        self.assertIsNone(resp.getheader("Transfer-Encoding"))
        self.assertEqual(resp.getheader("X-Upstream-Ok"), "yes")
        self.assertIn(f'<base href="/api/hosts/local-dev/port/{self.up_port}/">'.encode(), data)
        self.assertIn(b"Chunked", data)

        # POST with query string + JSON body
        resp, data = self.req(
            "POST",
            f"/api/hosts/local-dev/port/{self.up_port}/echo?foo=bar",
            body=b'{"hello":"world"}',
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(resp.status, 200)
        echoed = json.loads(data)
        self.assertEqual(echoed["method"], "POST")
        self.assertEqual(echoed["target"], "/echo?foo=bar")
        self.assertEqual(echoed["body"], '{"hello":"world"}')

        # Error cases: invalid port, unknown host, unauthenticated
        self.assertEqual(self.req("GET", "/api/hosts/local-dev/port/99999")[0].status, 400)
        self.assertEqual(self.req("GET", f"/api/hosts/nope/port/{self.up_port}")[0].status, 404)
        self.assertEqual(self.req("GET", f"/api/hosts/local-dev/port/{self.up_port}", login=None)[0].status, 403)

    def test_web_proxy_route_end_to_end(self) -> None:
        import urllib.parse

        # SSRF validation blocks direct loopback targets by default
        target = urllib.parse.quote(f"http://127.0.0.1:{self.up_port}/", safe="")
        self.assertEqual(self.req("GET", f"/api/web-proxy?url={target}")[0].status, 403)

        # With URL validation bypassed for the local test HTTP server, verify end-to-end
        # stripping of X-Frame-Options, strict sandbox CSP, <base> + nav shim without token injection
        with mock.patch.object(port_proxy, "validate_web_proxy_url", side_effect=lambda u: u):
            resp, data = self.req("GET", f"/api/web-proxy?url={target}&token=never-leak-token")
        self.assertEqual(resp.status, 200)
        self.assertIsNone(resp.getheader("X-Frame-Options"))
        self.assertEqual(resp.getheader("Content-Security-Policy"), "sandbox allow-scripts allow-forms allow-popups")
        self.assertEqual(resp.getheader("X-Content-Type-Options"), "nosniff")
        self.assertEqual(resp.getheader("Referrer-Policy"), "no-referrer")
        self.assertIn(f'<base href="http://127.0.0.1:{self.up_port}/">'.encode(), data)
        self.assertIn(b"rex-leaf-nav", data)
        self.assertNotIn(b"never-leak-token", data)
        self.assertIn(b"Hello Dev", data)

        # Rejects invalid scheme, metadata link-local IP, and unauthenticated requests
        self.assertEqual(self.req("GET", "/api/web-proxy?url=file:///etc/passwd")[0].status, 400)
        self.assertEqual(self.req("GET", "/api/web-proxy?url=http://169.254.169.254/latest")[0].status, 403)
        self.assertEqual(self.req("GET", f"/api/web-proxy?url={target}", login=None)[0].status, 403)


if __name__ == "__main__":
    unittest.main()
