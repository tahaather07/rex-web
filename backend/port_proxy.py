"""Pure stdlib asyncio HTTP reverse proxy for previewing dev servers on Rex hosts."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
import gzip
import html as html_lib
import ipaddress
import re
import socket
import ssl
import urllib.error
import urllib.parse
import urllib.request
import zlib
from typing import Any, Mapping, Optional, Sequence

ALLOWED_METHODS = frozenset({"GET", "HEAD", "POST", "PUT", "DELETE", "PATCH"})
DEFAULT_TIMEOUT_SECONDS = 10.0
MAX_RESPONSE_BYTES = 10 * 1024 * 1024  # 10 MiB
MAX_HEADER_BYTES = 64 * 1024  # 64 KiB

HOP_BY_HOP_HEADERS = frozenset(
    {
        "connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailers",
        "transfer-encoding",
        "upgrade",
    }
)

IFRAME_BLOCKING_HEADERS = frozenset(
    {
        "x-frame-options",
        "content-security-policy",
        "content-security-policy-report-only",
    }
)

# Headers never forwarded from gateway client to proxied upstream dev server.
STRIPPED_REQUEST_HEADERS = HOP_BY_HOP_HEADERS | frozenset(
    {
        "host",
        "content-length",
        "accept-encoding",
        "authorization",
        "tailscale-user-login",
        "tailscale-user-name",
        "tailscale-user-profile-pic",
        "tailscale-funnel-request",
    }
)

_HOSTNAME_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$")
_HEAD_TAG_RE = re.compile(r"<head(?:\s[^>]*)?>", re.IGNORECASE)
_BASE_TAG_RE = re.compile(r"<base(?:\s|>|/)", re.IGNORECASE)
_CHARSET_RE = re.compile(r"charset=([^\s;]+)", re.IGNORECASE)


class PortProxyError(Exception):
    """Error raised when a port proxy request cannot be fulfilled."""

    def __init__(self, message: str, *, status: int = 502, reason: str = "Bad Gateway") -> None:
        super().__init__(message)
        self.status = status
        self.reason = reason


@dataclass
class ProxyResponse:
    status: int
    reason: str
    content_type: str
    headers: dict[str, str]
    body: bytes


def validate_port(raw_port: Any) -> int:
    """Validate that raw_port represents an integer TCP port in [1, 65535]."""
    if isinstance(raw_port, bool):
        raise PortProxyError("Invalid port", status=400, reason="Bad Request")
    if isinstance(raw_port, int):
        port = raw_port
    elif isinstance(raw_port, str):
        s = raw_port.strip()
        if not s or not s.isdigit():
            raise PortProxyError("Invalid port", status=400, reason="Bad Request")
        port = int(s, 10)
    else:
        raise PortProxyError("Invalid port", status=400, reason="Bad Request")
    if port < 1 or port > 65535:
        raise PortProxyError("Port must be between 1 and 65535", status=400, reason="Bad Request")
    return port


def _validate_ip(raw_ip: str) -> str:
    try:
        ip = ipaddress.ip_address(raw_ip.strip())
    except ValueError as exc:
        raise PortProxyError(f"Invalid target IP: {raw_ip!r}", status=400, reason="Bad Request") from exc
    return str(ip)


def _validate_hostname(raw_host: str) -> str:
    host = raw_host.strip().rstrip(".")
    if not host or len(host) > 253 or ".." in host:
        raise PortProxyError(f"Invalid target hostname: {raw_host!r}", status=400, reason="Bad Request")
    try:
        return str(ipaddress.ip_address(host))
    except ValueError:
        pass
    if not _HOSTNAME_RE.fullmatch(host):
        raise PortProxyError(f"Invalid target hostname: {raw_host!r}", status=400, reason="Bad Request")
    return host


def resolve_proxy_target(host_cfg: Mapping[str, Any]) -> str:
    """Safely resolve the upstream IP or hostname for a Rex host configuration."""
    if not isinstance(host_cfg, Mapping):
        raise PortProxyError("Invalid host configuration", status=400, reason="Bad Request")

    ts = host_cfg.get("tailscale")
    ts_dict = ts if isinstance(ts, Mapping) else {}

    transport = str(host_cfg.get("transport") or "").strip().lower()
    conn_kind = str(host_cfg.get("connection_kind") or "").strip().lower()

    if transport == "local" or conn_kind == "local" or bool(ts_dict.get("is_self")):
        return "127.0.0.1"

    ts_ip = ts_dict.get("ip")
    if isinstance(ts_ip, str) and ts_ip.strip():
        return _validate_ip(ts_ip)

    ts_dns = ts_dict.get("dns_name")
    if isinstance(ts_dns, str) and ts_dns.strip():
        return _validate_hostname(ts_dns)

    endpoint = host_cfg.get("endpoint")
    if isinstance(endpoint, str) and endpoint.strip():
        ep = endpoint.strip()
        parsed = urllib.parse.urlsplit(ep)
        if parsed.scheme.lower() in ("http", "https", "ws", "wss") and parsed.hostname:
            return _validate_hostname(parsed.hostname)

    raise PortProxyError("Unable to resolve target address for host", status=400, reason="Bad Request")


def filter_response_headers(
    headers: Sequence[tuple[str, str]] | Mapping[str, str],
    *,
    proxy_base_path: Optional[str] = None,
) -> tuple[str, dict[str, str]]:
    """Strip hop-by-hop, iframe-blocking, and framing headers from an upstream response.

    Returns (content_type, cleaned_headers_without_content_type).
    """
    pairs: list[tuple[str, str]] = list(headers.items()) if isinstance(headers, Mapping) else list(headers)

    dynamic_hop_by_hop: set[str] = set()
    for k, v in pairs:
        if k.strip().lower() == "connection":
            for token in v.split(","):
                tok = token.strip().lower()
                if tok:
                    dynamic_hop_by_hop.add(tok)

    strip_names = HOP_BY_HOP_HEADERS | IFRAME_BLOCKING_HEADERS | dynamic_hop_by_hop | {"content-length"}
    content_type = "application/octet-stream"
    cleaned: dict[str, str] = {}

    for raw_k, raw_v in pairs:
        k = raw_k.strip()
        v = raw_v.strip()
        if not k or "\r" in k or "\n" in k or "\r" in v or "\n" in v:
            continue
        kl = k.lower()
        if kl == "content-type":
            content_type = v or content_type
            continue
        if kl in strip_names:
            continue
        if kl == "location" and proxy_base_path and v.startswith("/") and not v.startswith("//"):
            v = proxy_base_path.rstrip("/") + v
        cleaned[k] = v

    return content_type, cleaned


def decode_chunked(data: bytes, *, max_bytes: int = MAX_RESPONSE_BYTES) -> bytes:
    """Decode an HTTP/1.1 Transfer-Encoding: chunked payload."""
    out = bytearray()
    pos = 0
    total_len = len(data)

    while True:
        crlf = data.find(b"\r\n", pos)
        if crlf == -1:
            raise PortProxyError("Malformed chunked response: missing chunk size line", status=502, reason="Bad Gateway")
        size_line = data[pos:crlf].split(b";", 1)[0].strip()
        if not size_line:
            raise PortProxyError("Malformed chunked response: empty chunk size", status=502, reason="Bad Gateway")
        try:
            chunk_size = int(size_line, 16)
        except ValueError as exc:
            raise PortProxyError("Malformed chunked response: invalid chunk size", status=502, reason="Bad Gateway") from exc
        if chunk_size < 0:
            raise PortProxyError("Malformed chunked response: negative chunk size", status=502, reason="Bad Gateway")
        pos = crlf + 2
        if chunk_size == 0:
            return bytes(out)
        if len(out) + chunk_size > max_bytes:
            raise PortProxyError("Proxied response exceeds 10 MiB limit", status=502, reason="Bad Gateway")
        end = pos + chunk_size
        if end + 2 > total_len or data[end : end + 2] != b"\r\n":
            raise PortProxyError("Malformed chunked response: truncated chunk", status=502, reason="Bad Gateway")
        out.extend(data[pos:end])
        pos = end + 2


def inject_base_href(body: bytes, base_href: str, content_type: str = "text/html") -> bytes:
    """Inject <base href="..."> right after <head> in HTML responses if no <base> exists."""
    mime = content_type.split(";", 1)[0].strip().lower()
    if mime != "text/html" or not body:
        return body

    m_cs = _CHARSET_RE.search(content_type)
    charset = m_cs.group(1).strip("\"'") if m_cs else "utf-8"
    try:
        text = body.decode(charset)
        encode_cs = charset
    except (LookupError, UnicodeDecodeError):
        try:
            text = body.decode("utf-8")
            encode_cs = "utf-8"
        except UnicodeDecodeError:
            text = body.decode("latin-1")
            encode_cs = "latin-1"

    if _BASE_TAG_RE.search(text):
        return body

    m_head = _HEAD_TAG_RE.search(text)
    if not m_head:
        return body

    safe_href = html_lib.escape(base_href, quote=True)
    tag = f'<base href="{safe_href}">'
    updated = text[: m_head.end()] + tag + text[m_head.end() :]
    return updated.encode(encode_cs, errors="replace")


def _remaining(deadline: float) -> float:
    rem = deadline - asyncio.get_running_loop().time()
    if rem <= 0:
        raise asyncio.TimeoutError()
    return rem


async def _read_chunked_stream(
    reader: asyncio.StreamReader,
    deadline: float,
    max_bytes: int,
) -> bytes:
    out = bytearray()
    while True:
        line = await asyncio.wait_for(reader.readuntil(b"\r\n"), timeout=_remaining(deadline))
        size_part = line[:-2].split(b";", 1)[0].strip()
        if not size_part:
            raise PortProxyError("Malformed chunked response: empty chunk size", status=502, reason="Bad Gateway")
        try:
            chunk_size = int(size_part, 16)
        except ValueError as exc:
            raise PortProxyError("Malformed chunked response: invalid chunk size", status=502, reason="Bad Gateway") from exc
        if chunk_size < 0:
            raise PortProxyError("Malformed chunked response: negative chunk size", status=502, reason="Bad Gateway")
        if chunk_size == 0:
            # Consume optional trailer headers until empty CRLF line
            while True:
                trailer = await asyncio.wait_for(reader.readuntil(b"\r\n"), timeout=_remaining(deadline))
                if trailer == b"\r\n":
                    break
            return bytes(out)
        if len(out) + chunk_size > max_bytes:
            raise PortProxyError("Proxied response exceeds 10 MiB limit", status=502, reason="Bad Gateway")
        chunk = await asyncio.wait_for(reader.readexactly(chunk_size), timeout=_remaining(deadline))
        out.extend(chunk)
        crlf = await asyncio.wait_for(reader.readexactly(2), timeout=_remaining(deadline))
        if crlf != b"\r\n":
            raise PortProxyError("Malformed chunked response: missing chunk CRLF", status=502, reason="Bad Gateway")


async def _read_bounded_eof(
    reader: asyncio.StreamReader,
    deadline: float,
    max_bytes: int,
) -> bytes:
    out = bytearray()
    while True:
        chunk = await asyncio.wait_for(reader.read(65536), timeout=_remaining(deadline))
        if not chunk:
            break
        if len(out) + len(chunk) > max_bytes:
            raise PortProxyError("Proxied response exceeds 10 MiB limit", status=502, reason="Bad Gateway")
        out.extend(chunk)
    return bytes(out)


async def _read_exact_bounded(
    reader: asyncio.StreamReader,
    content_length: int,
    deadline: float,
    max_bytes: int,
) -> bytes:
    if content_length < 0:
        raise PortProxyError("Invalid upstream Content-Length", status=502, reason="Bad Gateway")
    if content_length > max_bytes:
        raise PortProxyError("Proxied response exceeds 10 MiB limit", status=502, reason="Bad Gateway")
    if content_length == 0:
        return b""
    out = bytearray()
    remaining = content_length
    while remaining > 0:
        chunk = await asyncio.wait_for(reader.read(min(65536, remaining)), timeout=_remaining(deadline))
        if not chunk:
            break
        out.extend(chunk)
        remaining -= len(chunk)
    return bytes(out)


async def proxy_http_request(
    *,
    host_id: str,
    host_cfg: Mapping[str, Any],
    raw_port: Any,
    method: str,
    subpath: str = "/",
    query: str = "",
    request_headers: Optional[Mapping[str, str]] = None,
    request_body: bytes = b"",
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    max_response_bytes: int = MAX_RESPONSE_BYTES,
    blocked_loopback_port: Optional[int] = None,
) -> ProxyResponse:
    """Proxy an HTTP request to a dev server listening on a Rex host's TCP port."""
    verb = (method or "").strip().upper()
    if verb not in ALLOWED_METHODS:
        raise PortProxyError(f"Method {verb!r} not allowed", status=405, reason="Method Not Allowed")

    port = validate_port(raw_port)
    target = resolve_proxy_target(host_cfg)
    if blocked_loopback_port is not None and port == blocked_loopback_port and _is_loopback_target(target):
        raise PortProxyError(
            "Proxying to the gateway's own port is not allowed",
            status=403,
            reason="Forbidden",
        )

    clean_subpath = subpath or "/"
    if not clean_subpath.startswith("/"):
        clean_subpath = "/" + clean_subpath
    upstream_target = f"{clean_subpath}?{query}" if query else clean_subpath

    host_header = f"[{target}]:{port}" if ":" in target else f"{target}:{port}"
    req_lines = [
        f"{verb} {upstream_target} HTTP/1.1",
        f"Host: {host_header}",
        "Connection: close",
        "Accept-Encoding: identity",
    ]
    if request_headers:
        for k, v in request_headers.items():
            kl = k.strip().lower()
            if not kl or kl in STRIPPED_REQUEST_HEADERS:
                continue
            if "\r" in k or "\n" in k or "\r" in v or "\n" in v:
                continue
            req_lines.append(f"{k.strip()}: {v.strip()}")
    if request_body:
        req_lines.append(f"Content-Length: {len(request_body)}")

    raw_req = ("\r\n".join(req_lines) + "\r\n\r\n").encode("iso-8859-1") + request_body

    loop = asyncio.get_running_loop()
    deadline = loop.time() + max(0.1, float(timeout))
    writer: Optional[asyncio.StreamWriter] = None

    try:
        try:
            reader, writer = await asyncio.wait_for(
                asyncio.open_connection(target, port),
                timeout=_remaining(deadline),
            )
        except asyncio.TimeoutError as exc:
            raise PortProxyError(f"Timed out connecting to {target}:{port}", status=504, reason="Gateway Timeout") from exc
        except OSError as exc:
            raise PortProxyError(f"Could not connect to {target}:{port}: {exc}", status=502, reason="Bad Gateway") from exc

        writer.write(raw_req)
        await asyncio.wait_for(writer.drain(), timeout=_remaining(deadline))

        try:
            raw_head = await asyncio.wait_for(
                reader.readuntil(b"\r\n\r\n"),
                timeout=_remaining(deadline),
            )
        except asyncio.LimitOverrunError as exc:
            raise PortProxyError("Upstream response headers too large", status=502, reason="Bad Gateway") from exc
        except asyncio.IncompleteReadError as exc:
            raise PortProxyError("Upstream closed connection before sending headers", status=502, reason="Bad Gateway") from exc

        if len(raw_head) > MAX_HEADER_BYTES:
            raise PortProxyError("Upstream response headers too large", status=502, reason="Bad Gateway")

        head_text = raw_head[:-4].decode("iso-8859-1")
        head_lines = head_text.split("\r\n")
        if not head_lines:
            raise PortProxyError("Empty upstream response", status=502, reason="Bad Gateway")

        status_parts = head_lines[0].split(" ", 2)
        if len(status_parts) < 2 or not status_parts[0].upper().startswith("HTTP/"):
            raise PortProxyError("Malformed upstream status line", status=502, reason="Bad Gateway")
        try:
            status_code = int(status_parts[1])
        except ValueError as exc:
            raise PortProxyError("Invalid upstream status code", status=502, reason="Bad Gateway") from exc
        reason_phrase = status_parts[2].strip() if len(status_parts) >= 3 else "OK"

        raw_headers: list[tuple[str, str]] = []
        lower_map: dict[str, str] = {}
        for line in head_lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                ks, vs = k.strip(), v.strip()
                raw_headers.append((ks, vs))
                kl = ks.lower()
                if kl in lower_map:
                    lower_map[kl] = f"{lower_map[kl]}, {vs}"
                else:
                    lower_map[kl] = vs

        # Determine how to read body
        if verb == "HEAD" or (100 <= status_code < 200) or status_code in (204, 304):
            body = b""
        else:
            te = lower_map.get("transfer-encoding", "").lower()
            if "chunked" in te:
                body = await _read_chunked_stream(reader, deadline, max_response_bytes)
            elif "content-length" in lower_map:
                try:
                    cl = int(lower_map["content-length"].split(",", 1)[0].strip())
                except ValueError as exc:
                    raise PortProxyError("Invalid upstream Content-Length", status=502, reason="Bad Gateway") from exc
                body = await _read_exact_bounded(reader, cl, deadline, max_response_bytes)
            else:
                body = await _read_bounded_eof(reader, deadline, max_response_bytes)

        encoded_host_id = urllib.parse.quote(host_id, safe="")
        base_href = f"/api/hosts/{encoded_host_id}/port/{port}/"
        content_type, cleaned_headers = filter_response_headers(raw_headers, proxy_base_path=base_href)
        for hdr in ("x-content-type-options", "referrer-policy"):
            for k in list(cleaned_headers.keys()):
                if k.lower() == hdr:
                    del cleaned_headers[k]
        cleaned_headers["X-Content-Type-Options"] = "nosniff"
        cleaned_headers["Referrer-Policy"] = "no-referrer"
        if verb != "HEAD":
            body = inject_base_href(body, base_href, content_type)

        return ProxyResponse(
            status=status_code,
            reason=reason_phrase or "OK",
            content_type=content_type,
            headers=cleaned_headers,
            body=body,
        )
    except PortProxyError:
        raise
    except asyncio.TimeoutError as exc:
        raise PortProxyError(f"Upstream request to {target}:{port} timed out", status=504, reason="Gateway Timeout") from exc
    except Exception as exc:
        raise PortProxyError(f"Proxy error: {exc}", status=502, reason="Bad Gateway") from exc
    finally:
        if writer is not None:
            try:
                writer.close()
                await writer.wait_closed()
            except Exception:
                pass


_WEB_PROXY_USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
_CGNAT_NETWORK = ipaddress.ip_network("100.64.0.0/10")
_MAX_WEB_PROXY_REDIRECTS = 5
_WEB_PROXY_SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-popups"


def _is_loopback_target(target: str) -> bool:
    t = (target or "").strip().lower().rstrip(".")
    if t == "localhost":
        return True
    try:
        ip = ipaddress.ip_address(t.split("%", 1)[0])
    except ValueError:
        return False
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        ip = mapped
    return ip.is_loopback


def _is_blocked_web_proxy_ip(ip_str: str) -> bool:
    """Reject loopback, private, link-local, multicast, reserved, unspecified, and CGNAT IPs."""
    try:
        ip = ipaddress.ip_address((ip_str or "").split("%", 1)[0])
    except ValueError:
        return True
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        ip = mapped
    if (
        ip.is_loopback
        or ip.is_private
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    ):
        return True
    if ip.version == 4 and ip in _CGNAT_NETWORK:
        return True
    return False


def validate_web_proxy_url(raw_url: str) -> str:
    """Validate an external http(s) URL and its resolved IPs against SSRF."""
    url = (raw_url or "").strip()
    if not url or len(url) > 4096:
        raise PortProxyError("Missing or invalid URL", status=400, reason="Bad Request")
    parsed = urllib.parse.urlsplit(url)
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.hostname:
        raise PortProxyError("Only http:// and https:// URLs are supported", status=400, reason="Bad Request")
    host = parsed.hostname.strip().lower().rstrip(".")
    if not host or host == "localhost" or host.endswith(".localhost"):
        raise PortProxyError("Target address is not allowed", status=403, reason="Forbidden")
    try:
        ipaddress.ip_address(host.split("%", 1)[0])
        if _is_blocked_web_proxy_ip(host):
            raise PortProxyError("Target address is not allowed", status=403, reason="Forbidden")
        return url
    except ValueError:
        pass

    port = parsed.port or (443 if scheme == "https" else 80)
    try:
        infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise PortProxyError(f"Could not resolve target host: {host!r}", status=502, reason="Bad Gateway") from exc
    if not infos:
        raise PortProxyError(f"Could not resolve target host: {host!r}", status=502, reason="Bad Gateway")
    for info in infos:
        sockaddr = info[4]
        addr = sockaddr[0] if sockaddr else ""
        if _is_blocked_web_proxy_ip(addr):
            raise PortProxyError("Target address is not allowed", status=403, reason="Forbidden")
    return url


class _SafeWebProxyRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Follow at most N redirects while re-validating every redirect target URL and its resolved IPs."""

    def __init__(self, max_redirects: int = _MAX_WEB_PROXY_REDIRECTS) -> None:
        super().__init__()
        self._max_redirects = max_redirects
        self._redirect_count = 0

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        self._redirect_count += 1
        if self._redirect_count > self._max_redirects:
            raise PortProxyError("Too many redirects", status=502, reason="Bad Gateway")
        target_url = urllib.parse.urljoin(req.full_url, newurl)
        validate_web_proxy_url(target_url)
        return super().redirect_request(req, fp, code, msg, headers, target_url)


def _build_web_nav_shim(proxy_prefix: str) -> str:
    """Tiny script injected into proxied HTML so links and GET forms stay inside Leaf proxy."""
    return (
        "<script>(function(){"
        "var P=" + repr(proxy_prefix) + ";"
        "function wrap(u){try{var r=new URL(u,document.baseURI);if(r.protocol!=='http:'&&r.protocol!=='https:')return null;"
        "return P+'?url='+encodeURIComponent(r.href);}catch(e){return null;}}"
        "function notify(u){try{window.parent.postMessage({type:'rex-leaf-nav',url:u},'*');}catch(e){}}"
        "document.addEventListener('click',function(e){"
        "var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!a)return;"
        "var raw=a.getAttribute('href')||'';if(!raw||raw[0]==='#'||/^javascript:/i.test(raw))return;"
        "var abs;try{abs=new URL(raw,document.baseURI).href;}catch(err){return;}"
        "var proxied=wrap(abs);if(!proxied)return;"
        "e.preventDefault();notify(abs);window.location.href=proxied;"
        "},true);"
        "document.addEventListener('submit',function(e){"
        "var f=e.target;if(!f||f.tagName!=='FORM')return;"
        "var m=(f.getAttribute('method')||'get').toLowerCase();if(m!=='get')return;"
        "var act=f.getAttribute('action')||document.baseURI;"
        "var u;try{u=new URL(act,document.baseURI);}catch(err){return;}"
        "var fd=new FormData(f);fd.forEach(function(v,k){if(typeof v==='string')u.searchParams.append(k,v);});"
        "var proxied=wrap(u.href);if(!proxied)return;"
        "e.preventDefault();notify(u.href);window.location.href=proxied;"
        "},true);"
        "})();</script>"
    )


def rewrite_web_proxy_html(
    body: bytes,
    final_url: str,
    content_type: str,
    proxy_prefix: str = "/api/web-proxy",
    token: str = "",
) -> bytes:
    """Inject <base href> and link/form navigation shim into proxied external HTML."""
    del token  # Never inject gateway bearer tokens into untrusted proxied HTML.
    mime = content_type.split(";", 1)[0].strip().lower()
    if mime != "text/html" or not body:
        return body

    m_cs = _CHARSET_RE.search(content_type)
    charset = m_cs.group(1).strip("\"'") if m_cs else "utf-8"
    try:
        text = body.decode(charset)
        encode_cs = charset
    except (LookupError, UnicodeDecodeError):
        try:
            text = body.decode("utf-8")
            encode_cs = "utf-8"
        except UnicodeDecodeError:
            text = body.decode("latin-1")
            encode_cs = "latin-1"

    safe_href = html_lib.escape(final_url, quote=True)
    base_tag = f'<base href="{safe_href}">'
    shim = _build_web_nav_shim(proxy_prefix)

    m_head = _HEAD_TAG_RE.search(text)
    if not _BASE_TAG_RE.search(text):
        if m_head:
            text = text[: m_head.end()] + base_tag + shim + text[m_head.end() :]
        else:
            text = base_tag + shim + text
    else:
        if m_head:
            text = text[: m_head.end()] + shim + text[m_head.end() :]
        else:
            text = shim + text

    return text.encode(encode_cs, errors="replace")


def _fetch_external_sync(url: str, timeout: float, max_bytes: int) -> tuple[int, str, str, list[tuple[str, str]], bytes]:
    req = urllib.request.Request(
        url,
        headers={
            "User-Agent": _WEB_PROXY_USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Accept-Encoding": "gzip, deflate",
        },
        method="GET",
    )
    ctx = ssl.create_default_context()
    opener = urllib.request.build_opener(
        urllib.request.HTTPSHandler(context=ctx),
        _SafeWebProxyRedirectHandler(max_redirects=_MAX_WEB_PROXY_REDIRECTS),
    )
    try:
        resp = opener.open(req, timeout=timeout)
    except PortProxyError:
        raise
    except urllib.error.HTTPError as err:
        resp = err
    except Exception as exc:
        raise PortProxyError(f"Failed to fetch {url}: {exc}", status=502, reason="Bad Gateway") from exc

    with resp:
        status = int(getattr(resp, "status", 200) or 200)
        reason = str(getattr(resp, "reason", "OK") or "OK")
        final_url = str(resp.geturl() or url)
        raw_headers = list(resp.headers.items())
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise PortProxyError("Proxied web page exceeds 10 MiB limit", status=502, reason="Bad Gateway")
            chunks.append(chunk)
        body = b"".join(chunks)

    enc = ""
    for k, v in raw_headers:
        if k.lower() == "content-encoding":
            enc = v.strip().lower()
            break
    if enc == "gzip":
        try:
            body = gzip.decompress(body)
        except Exception:
            pass
    elif enc == "deflate":
        try:
            body = zlib.decompress(body)
        except Exception:
            try:
                body = zlib.decompress(body, -zlib.MAX_WBITS)
            except Exception:
                pass
    return status, reason, final_url, raw_headers, body


async def proxy_external_web_request(
    raw_url: str,
    *,
    proxy_prefix: str = "/api/web-proxy",
    token: str = "",
    timeout: float = 12.0,
    max_bytes: int = MAX_RESPONSE_BYTES,
) -> ProxyResponse:
    """Fetch an external http(s) page and strip iframe-blocking headers for Leaf Web Preview."""
    del token  # Never inject gateway bearer tokens into untrusted proxied HTML.
    url = await asyncio.to_thread(validate_web_proxy_url, raw_url)
    status, reason, final_url, raw_headers, body = await asyncio.to_thread(
        _fetch_external_sync, url, timeout, max_bytes
    )
    content_type, cleaned_headers = filter_response_headers(raw_headers)
    for drop in (
        "content-encoding",
        "set-cookie",
        "strict-transport-security",
        "cross-origin-opener-policy",
        "cross-origin-embedder-policy",
        "cross-origin-resource-policy",
        "content-security-policy",
        "x-content-type-options",
        "referrer-policy",
    ):
        for k in list(cleaned_headers.keys()):
            if k.lower() == drop:
                del cleaned_headers[k]

    body = rewrite_web_proxy_html(body, final_url, content_type, proxy_prefix=proxy_prefix)
    cleaned_headers["Content-Security-Policy"] = _WEB_PROXY_SANDBOX_CSP
    cleaned_headers["X-Content-Type-Options"] = "nosniff"
    cleaned_headers["Referrer-Policy"] = "no-referrer"
    cleaned_headers["X-Rex-Final-Url"] = final_url
    return ProxyResponse(
        status=status,
        reason=reason,
        content_type=content_type,
        headers=cleaned_headers,
        body=body,
    )
