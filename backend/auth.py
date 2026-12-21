"""Self-hosted authentication: salted PBKDF2-SHA256 passwords, HMAC-SHA256 session tokens, and IP rate limiting."""

from __future__ import annotations

import base64
import hashlib
import hmac
import ipaddress
import json
import re
import secrets
import threading
import time
import urllib.parse
from typing import Any, Mapping

PBKDF2_ITERATIONS = 200_000
TOKEN_TTL_SECONDS = 30 * 86400  # 30 days
MAX_FAILED_ATTEMPTS = 5
LOCKOUT_SECONDS = 600  # 10 minutes


def hash_password(password: str) -> str:
    """Create a salted PBKDF2-SHA256 password hash string."""
    salt = secrets.token_bytes(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt.hex()}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    """Verify a plaintext password against a stored PBKDF2-SHA256 hash."""
    try:
        alg, iters_s, salt_hex, dk_hex = stored_hash.split("$", 3)
        if alg != "pbkdf2_sha256":
            return False
        iters = int(iters_s)
        salt = bytes.fromhex(salt_hex)
        expected = bytes.fromhex(dk_hex)
        actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, iters)
        return hmac.compare_digest(actual, expected)
    except Exception:
        return False


def is_private_lan_ip(ip_str: str) -> bool:
    """True when `ip_str` is loopback or private RFC1918 LAN (NOT Tailscale 100.64/10 CGNAT)."""
    try:
        ip = ipaddress.ip_address((ip_str or "").split("%", 1)[0])
        mapped = getattr(ip, "ipv4_mapped", None)
        if mapped is not None:
            ip = mapped
        if ip.is_loopback:
            return True
        if ip.version == 4:
            if ip in ipaddress.ip_network("100.64.0.0/10"):
                return False
            return ip.is_private
        return ip.is_private
    except ValueError:
        return False


def resolve_rate_limit_ip(client_ip: str, forwarded_for: str = "") -> str:
    """Resolve client IP for password-mode rate limiting.

    Only reads X-Forwarded-For when the direct TCP peer is loopback (e.g. a local reverse
    proxy or Tailscale Funnel), selecting the rightmost valid IP address. Ignores
    X-Forwarded-For completely from non-loopback peers.
    """
    if not is_loopback_ip(client_ip) or not forwarded_for:
        return client_ip
    candidate = forwarded_for.split(",")[-1].strip()
    try:
        return str(ipaddress.ip_address(candidate))
    except ValueError:
        return client_ip


class AuthManager:
    def __init__(
        self,
        *,
        username: str = "admin",
        password_hash: str = "",
        api_token: str = "",
        session_secret: str = "",
        lan_bypass: bool = False,
    ) -> None:
        self.username = (username or "admin").strip().lower()
        self.password_hash = (password_hash or "").strip()
        self.api_token = (api_token or "").strip()
        self.session_secret = (session_secret or "").strip() or secrets.token_hex(32)
        self.lan_bypass = bool(lan_bypass)
        self._lock = threading.Lock()
        self._failures: dict[str, list[float]] = {}

    def verify_credentials(self, username: str, password: str) -> bool:
        """Constant-time check for username + PBKDF2 password (or static API token)."""
        user_ok = hmac.compare_digest((username or "").strip().lower(), self.username)
        if self.password_hash and verify_password(password, self.password_hash):
            return user_ok
        if self.api_token and hmac.compare_digest(password, self.api_token):
            return True
        return False

    @property
    def enabled(self) -> bool:
        return bool(self.password_hash or self.api_token)

    @property
    def password_login_enabled(self) -> bool:
        return bool(self.password_hash)

    def _prune_failures(self, client_ip: str, now: float) -> list[float]:
        arr = [t for t in self._failures.get(client_ip, []) if now - t < LOCKOUT_SECONDS]
        self._failures[client_ip] = arr
        return arr

    def is_locked_out(self, client_ip: str) -> int:
        now = time.time()
        with self._lock:
            arr = self._prune_failures(client_ip, now)
            if len(arr) >= MAX_FAILED_ATTEMPTS:
                oldest = arr[0]
                return max(1, int(LOCKOUT_SECONDS - (now - oldest)))
        return 0

    def record_failure(self, client_ip: str) -> int:
        now = time.time()
        with self._lock:
            arr = self._prune_failures(client_ip, now)
            arr.append(now)
            return max(0, MAX_FAILED_ATTEMPTS - len(arr))

    def clear_failures(self, client_ip: str) -> None:
        with self._lock:
            self._failures.pop(client_ip, None)

    def issue_session_token(self, ttl_s: int = TOKEN_TTL_SECONDS) -> dict[str, Any]:
        exp = int(time.time()) + ttl_s
        payload = json.dumps({"exp": exp, "v": 1}, separators=(",", ":")).encode("utf-8")
        p_b64 = base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")
        sig = hmac.new(self.session_secret.encode("utf-8"), p_b64.encode("ascii"), hashlib.sha256).digest()
        s_b64 = base64.urlsafe_b64encode(sig).decode("ascii").rstrip("=")
        return {"token": f"{p_b64}.{s_b64}", "expires_at": exp}

    def verify_token(self, token: str) -> bool:
        if not token:
            return False
        if self.api_token and hmac.compare_digest(token, self.api_token):
            return True
        if "." not in token:
            return False
        try:
            p_b64, s_b64 = token.split(".", 1)
            expected = hmac.new(self.session_secret.encode("utf-8"), p_b64.encode("ascii"), hashlib.sha256).digest()
            exp_b64 = base64.urlsafe_b64encode(expected).decode("ascii").rstrip("=")
            if not hmac.compare_digest(s_b64, exp_b64):
                return False
            pad = "=" * ((4 - len(p_b64) % 4) % 4)
            payload = json.loads(base64.urlsafe_b64decode(p_b64 + pad).decode("utf-8"))
            return int(payload.get("exp", 0)) > int(time.time())
        except Exception:
            return False

    def authorize_request(
        self,
        client_ip: str,
        auth_header: str = "",
        query_token: str = "",
        forwarded_for: str = "",
        *,
        peer_ip: str | None = None,
        is_funnel: bool = False,
    ) -> bool:
        raw_peer = client_ip if peer_ip is None else peer_ip
        has_forwarded = bool((forwarded_for or "").strip())
        if not self.enabled:
            return is_loopback_ip(raw_peer) and not is_funnel and not has_forwarded
        if self.lan_bypass and not is_funnel and not has_forwarded and is_private_lan_ip(raw_peer):
            return True
        tok = ""
        if auth_header.startswith("Bearer "):
            tok = auth_header[7:].strip()
        elif query_token:
            tok = query_token.strip()
        return self.verify_token(tok)


# ---------------------------------------------------------------------------
# Tailscale identity mode (auth_mode = "tailscale")
#
# The gateway listens on loopback only and sits behind `tailscale serve`, which
# terminates TLS and injects `Tailscale-User-Login` (stripping any client-supplied
# copy). Everything below is pure so it can be unit-tested without sockets.
# ---------------------------------------------------------------------------

AUTH_MODES = ("password", "tailscale")
LOOPBACK_HOST_NAMES = ("localhost",)
_HOSTNAME_RE = re.compile(r"[a-z0-9]([a-z0-9.-]*[a-z0-9])?")


def is_loopback_ip(ip_str: str) -> bool:
    """True for 127.0.0.0/8, ::1 and IPv4-mapped loopback (::ffff:127.0.0.1)."""
    try:
        ip = ipaddress.ip_address((ip_str or "").split("%", 1)[0])
    except ValueError:
        return False
    mapped = getattr(ip, "ipv4_mapped", None)
    if mapped is not None:
        ip = mapped
    return ip.is_loopback


def is_loopback_bind(host: str) -> bool:
    """True when an `http_host` value can only be reached from this machine."""
    host = (host or "").strip().lower()
    return host in LOOPBACK_HOST_NAMES or (bool(host) and is_loopback_ip(host.strip("[]")))


def normalize_host(host_header: str) -> str:
    """Lower-case a Host header value and strip the port / trailing dot ('' if malformed)."""
    h = (host_header or "").strip().lower()
    if h.startswith("["):  # [::1]:8090
        end = h.find("]")
        h = h[1:end] if end > 0 else ""
    elif h.count(":") == 1:
        h = h.split(":", 1)[0]
    return h.rstrip(".")


def _clean_list(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    return [str(v).strip().lower() for v in value if isinstance(v, str) and v.strip()]


def validate_tailscale_config(cfg: Mapping[str, Any]) -> list[str]:
    """Return a list of fatal config problems for tailscale mode (empty list == OK). Fails closed."""
    errors: list[str] = []
    if not is_loopback_bind(str(cfg.get("http_host", ""))):
        errors.append(
            f"http_host must be a loopback address (127.0.0.1, ::1 or localhost), got {cfg.get('http_host')!r}; "
            "tailscale mode must never listen on a non-loopback interface"
        )
    if not _clean_list(cfg.get("allowed_logins")):
        errors.append("allowed_logins must be a non-empty list of Tailscale login names")
    hosts = _clean_list(cfg.get("allowed_hosts"))
    if not hosts:
        errors.append("allowed_hosts must be a non-empty list of Host header values (e.g. rex-gateway.<tailnet>.ts.net)")
    for h in hosts:
        if not _HOSTNAME_RE.fullmatch(h) or normalize_host(h) != h:
            errors.append(
                f"allowed_hosts entry {h!r} must be an exact host name (letters, digits, '.', '-') "
                "without port or wildcard; replace the placeholder with this node's MagicDNS name"
            )
    return errors


def check_tailscale_request(
    peer_ip: str, headers: Mapping[str, str], cfg: Mapping[str, Any]
) -> tuple[bool, str, str]:
    """Authenticate a request in tailscale mode.

    `headers` must have lower-cased keys. Returns (ok, reason, login). `login` is the
    (stripped) Tailscale-User-Login value as received, whether or not it was allowed.
    X-Forwarded-For is deliberately never consulted.
    """
    login = (headers.get("tailscale-user-login") or "").strip()
    if not is_loopback_ip(peer_ip):
        return False, "peer is not loopback", login
    if "tailscale-funnel-request" in headers:
        return False, "funnel request", login
    if not login:
        return False, "missing Tailscale-User-Login", login
    if login.lower() not in _clean_list(cfg.get("allowed_logins")):
        return False, "login not allowed", login
    host = normalize_host(headers.get("host", ""))
    if not host or host not in _clean_list(cfg.get("allowed_hosts")):
        return False, "host not allowed", login
    return True, "ok", login


def check_same_origin(method: str, is_websocket: bool, headers: Mapping[str, str]) -> tuple[bool, str]:
    """CSRF / cross-site WebSocket hijacking guard for tailscale mode.

    WebSocket upgrades and every non-GET request must carry an Origin whose host[:port]
    equals the Host header. Plain GETs are exempt (they cannot be read cross-origin
    because no CORS headers are ever sent).
    """
    if not is_websocket and method.upper() in ("GET", "HEAD"):
        return True, "ok"
    origin = (headers.get("origin") or "").strip()
    if not origin:
        return False, "missing Origin"
    host = (headers.get("host") or "").strip().lower()
    try:
        parts = urllib.parse.urlsplit(origin)
        origin_netloc = parts.netloc.lower()
        scheme = parts.scheme
    except ValueError:
        return False, "malformed Origin"
    if scheme not in ("http", "https") or not origin_netloc or "@" in origin_netloc:
        return False, "malformed Origin"
    if not host or origin_netloc != host:
        return False, "cross-origin request"
    return True, "ok"
