#!/usr/bin/env python3
"""Per-machine AI provider usage limits for Rex hosts (pure stdlib).

Security invariant:
- OAuth tokens and credential files stay strictly local on each machine.
- Reporters only POST sanitized quota percentages / reset timestamps to /api/limits.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import pathlib
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Mapping, Optional

from battery import _short, identify

REPORT_TTL_SECONDS = 15 * 60
LOCAL_CACHE_SECONDS = 120.0
MAX_REPORTS = 64
HTTP_TIMEOUT_SECONDS = 10.0
_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")
_PROVIDER_RE = re.compile(r"^[a-z0-9_-]{1,32}$")
_ALLOWED_STATUSES = {"ok", "auth_expired", "error"}
_FORBIDDEN_KEY_FRAGMENTS = ("token", "secret", "password", "authorization", "cookie", "credential")

CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"

_CLAUDE_WINDOWS: list[tuple[str, str]] = [
    ("five_hour", "5-Hour Session"),
    ("seven_day", "7-Day All Models"),
    ("seven_day_sonnet", "7-Day Sonnet"),
    ("seven_day_opus", "7-Day Opus"),
    ("seven_day_cowork", "7-Day Cowork"),
    ("seven_day_oauth_apps", "7-Day OAuth Apps"),
]


# ---------------------------------------------------------------------------
# Formatting & normalization helpers
# ---------------------------------------------------------------------------


def _clamp_percent(val: Any) -> Optional[float]:
    if isinstance(val, bool):
        return None
    try:
        num = float(val)
    except (TypeError, ValueError):
        return None
    if num != num:  # NaN
        return None
    return round(max(0.0, min(100.0, num)), 1)


def _unix_to_iso(ts: Any) -> Optional[str]:
    if isinstance(ts, bool):
        return None
    try:
        sec = float(ts)
    except (TypeError, ValueError):
        return None
    if sec <= 0:
        return None
    try:
        return datetime.datetime.fromtimestamp(sec, tz=datetime.timezone.utc).isoformat()
    except (OSError, OverflowError, ValueError):
        return None


def _normalize_iso(val: Any) -> Optional[str]:
    if isinstance(val, str):
        s = val.strip()
        if s and len(s) <= 64:
            return s
    return _unix_to_iso(val)


def format_claude_plan(subscription_type: Any, rate_limit_tier: Any) -> str:
    sub = str(subscription_type or "").strip()
    tier = str(rate_limit_tier or "").strip()
    parts: list[str] = []
    if sub:
        parts.append(sub.replace("_", " ").title())
    if tier:
        t_low = tier.lower()
        m_max = re.search(r"max[_\s-]*(\d+x)", t_low)
        if m_max:
            parts.append(f"Max {m_max.group(1)}")
        elif "pro" in t_low:
            if not sub or "pro" not in sub.lower():
                parts.append("Pro")
        elif "team" in t_low:
            if not sub or "team" not in sub.lower():
                parts.append("Team")
        elif "enterprise" in t_low:
            if not sub or "enterprise" not in sub.lower():
                parts.append("Enterprise")
        elif not parts:
            parts.append(tier.replace("_", " ").title())
    return " · ".join(parts) if parts else "Claude"


def _codex_window_label(limit_seconds: Any, fallback: str) -> str:
    try:
        sec = int(limit_seconds)
    except (TypeError, ValueError):
        return fallback
    if sec <= 0:
        return fallback
    if sec <= 18_000:
        return "5-Hour Window"
    if sec <= 86_400:
        return "Daily Window"
    if sec <= 604_800:
        return "7-Day Window"
    return "30-Day Window"


def _make_window(window_id: str, label: str, used: float, resets_at: Optional[str]) -> dict[str, Any]:
    used_pct = round(max(0.0, min(100.0, used)), 1)
    return {
        "id": window_id,
        "label": label,
        "used_percent": used_pct,
        "remaining_percent": round(max(0.0, 100.0 - used_pct), 1),
        "resets_at": resets_at,
    }


def _http_get_json(url: str, headers: dict[str, str], timeout_s: float = HTTP_TIMEOUT_SECONDS) -> tuple[int, Any]:
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            return int(resp.status), json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as exc:
        body = ""
        try:
            body = exc.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        try:
            parsed = json.loads(body) if body.strip() else {}
        except ValueError:
            parsed = {"error": body[:200]}
        return int(exc.code), parsed
    except Exception as exc:
        return 0, {"error": str(exc)[:200]}


# ---------------------------------------------------------------------------
# Provider parsers (pure functions — easy to unit test)
# ---------------------------------------------------------------------------


def parse_claude_usage(
    data: Any,
    *,
    subscription_type: Any = None,
    rate_limit_tier: Any = None,
) -> dict[str, Any]:
    if not isinstance(data, Mapping):
        return {
            "provider": "claude",
            "label": "Claude Code",
            "status": "error",
            "plan": format_claude_plan(subscription_type, rate_limit_tier),
            "account": None,
            "windows": [],
            "error": "Unexpected response from Claude usage API",
        }

    windows: list[dict[str, Any]] = []
    for key, label in _CLAUDE_WINDOWS:
        raw_w = data.get(key)
        if not isinstance(raw_w, Mapping):
            continue
        used = _clamp_percent(
            raw_w.get("utilization_precise")
            if raw_w.get("utilization_precise") is not None
            else raw_w.get("utilization")
        )
        if used is None:
            continue
        windows.append(_make_window(key, label, used, _normalize_iso(raw_w.get("resets_at"))))

    extra_enabled = False
    extra = data.get("extra_usage")
    if isinstance(extra, Mapping):
        extra_enabled = bool(extra.get("is_enabled"))

    return {
        "provider": "claude",
        "label": "Claude Code",
        "status": "ok",
        "plan": format_claude_plan(subscription_type, rate_limit_tier),
        "account": None,
        "windows": windows,
        "extra_usage_enabled": extra_enabled,
        "error": None,
    }


def parse_codex_usage(data: Any) -> dict[str, Any]:
    if not isinstance(data, Mapping):
        return {
            "provider": "codex",
            "label": "Codex",
            "status": "error",
            "plan": "Codex",
            "account": None,
            "windows": [],
            "error": "Unexpected response from Codex usage API",
        }

    plan_raw = str(data.get("plan_type") or "").strip()
    plan = plan_raw.replace("_", " ").title() if plan_raw else "Codex"
    email = data.get("email")
    account = str(email).strip() if isinstance(email, str) and email.strip() else None

    windows: list[dict[str, Any]] = []
    rl = data.get("rate_limit")
    if isinstance(rl, Mapping):
        for key, fallback in (
            ("primary_window", "Primary Window"),
            ("secondary_window", "Secondary Window"),
        ):
            w = rl.get(key)
            if not isinstance(w, Mapping):
                continue
            used = _clamp_percent(w.get("used_percent"))
            if used is None:
                continue
            label = _codex_window_label(w.get("limit_window_seconds"), fallback)
            windows.append(_make_window(key, label, used, _normalize_iso(w.get("reset_at"))))

    cr = data.get("code_review_rate_limit")
    if isinstance(cr, Mapping):
        pw = cr.get("primary_window")
        if isinstance(pw, Mapping):
            used = _clamp_percent(pw.get("used_percent"))
            if used is not None:
                label = "Code Review · " + _codex_window_label(pw.get("limit_window_seconds"), "Window")
                windows.append(_make_window("code_review", label, used, _normalize_iso(pw.get("reset_at"))))

    return {
        "provider": "codex",
        "label": "Codex",
        "status": "ok",
        "plan": plan,
        "account": account,
        "windows": windows,
        "error": None,
    }


# ---------------------------------------------------------------------------
# Local credential loading & provider probes (never leak tokens!)
# ---------------------------------------------------------------------------


def _load_claude_credentials() -> Optional[dict[str, Any]]:
    cred_path = pathlib.Path.home() / ".claude" / ".credentials.json"
    if cred_path.is_file():
        try:
            raw = json.loads(cred_path.read_text(encoding="utf-8"))
            oauth = raw.get("claudeAiOauth") if isinstance(raw, Mapping) else None
            if isinstance(oauth, Mapping) and oauth.get("accessToken"):
                return dict(oauth)
        except (OSError, ValueError):
            pass

    if sys.platform == "darwin":
        try:
            out = subprocess.run(
                ["security", "find-generic-password", "-s", "Claude Code-credentials", "-w"],
                capture_output=True,
                text=True,
                timeout=5,
            )
            if out.returncode == 0 and out.stdout.strip():
                raw = json.loads(out.stdout)
                oauth = raw.get("claudeAiOauth") if isinstance(raw, Mapping) else None
                if isinstance(oauth, Mapping) and oauth.get("accessToken"):
                    return dict(oauth)
        except (OSError, subprocess.SubprocessError, ValueError):
            pass

    return None


def probe_claude(
    http_get: Callable[[str, dict[str, str]], tuple[int, Any]] = _http_get_json,
) -> Optional[dict[str, Any]]:
    oauth = _load_claude_credentials()
    if not oauth:
        return None
    token = str(oauth.get("accessToken") or "").strip()
    if not token:
        return None
    sub = oauth.get("subscriptionType")
    tier = oauth.get("rateLimitTier")
    plan = format_claude_plan(sub, tier)

    status, body = http_get(
        CLAUDE_USAGE_URL,
        {
            "Authorization": f"Bearer {token}",
            "anthropic-beta": "oauth-2025-04-20",
            "Accept": "application/json",
            "User-Agent": "claude-code/2.0",
        },
    )
    if status == 200:
        return parse_claude_usage(body, subscription_type=sub, rate_limit_tier=tier)
    if status in (401, 403):
        return {
            "provider": "claude",
            "label": "Claude Code",
            "status": "auth_expired",
            "plan": plan,
            "account": None,
            "windows": [],
            "error": "OAuth token expired — re-login in Claude Code",
        }
    return {
        "provider": "claude",
        "label": "Claude Code",
        "status": "error",
        "plan": plan,
        "account": None,
        "windows": [],
        "error": f"Usage API failed (HTTP {status})" if status else "Could not reach Claude usage API",
    }


def _load_codex_credentials() -> Optional[dict[str, Any]]:
    codex_home = os.environ.get("CODEX_HOME")
    base = pathlib.Path(codex_home).expanduser() if codex_home else (pathlib.Path.home() / ".codex")
    auth_path = base / "auth.json"
    if not auth_path.is_file():
        return None
    try:
        raw = json.loads(auth_path.read_text(encoding="utf-8"))
        tokens = raw.get("tokens") if isinstance(raw, Mapping) else None
        if isinstance(tokens, Mapping) and tokens.get("access_token"):
            return dict(tokens)
    except (OSError, ValueError):
        pass
    return None


def probe_codex(
    http_get: Callable[[str, dict[str, str]], tuple[int, Any]] = _http_get_json,
) -> Optional[dict[str, Any]]:
    tokens = _load_codex_credentials()
    if not tokens:
        return None
    access_token = str(tokens.get("access_token") or "").strip()
    if not access_token:
        return None
    headers = {
        "Authorization": f"Bearer {access_token}",
        "Accept": "application/json",
        "User-Agent": "codex-cli/1.0",
    }
    account_id = str(tokens.get("account_id") or "").strip()
    if account_id:
        headers["ChatGPT-Account-Id"] = account_id

    status, body = http_get(CODEX_USAGE_URL, headers)
    if status == 200:
        return parse_codex_usage(body)
    if status in (401, 403):
        return {
            "provider": "codex",
            "label": "Codex",
            "status": "auth_expired",
            "plan": "Codex",
            "account": None,
            "windows": [],
            "error": "Codex token expired — re-login in Codex CLI",
        }
    return {
        "provider": "codex",
        "label": "Codex",
        "status": "error",
        "plan": "Codex",
        "account": None,
        "windows": [],
        "error": f"Usage API failed (HTTP {status})" if status else "Could not reach Codex usage API",
    }


def parse_antigravity_usage(data: Any) -> dict[str, Any]:
    if not isinstance(data, Mapping):
        return {
            "provider": "antigravity",
            "label": "Antigravity",
            "status": "error",
            "plan": "Antigravity",
            "account": None,
            "windows": [],
            "error": "Unexpected response from agy usage",
        }
    cmd = data.get("command") if isinstance(data.get("command"), Mapping) else {}
    payload = cmd.get("data") if isinstance(cmd.get("data"), Mapping) else data
    groups = payload.get("groups")
    if not isinstance(groups, list):
        return {
            "provider": "antigravity",
            "label": "Antigravity",
            "status": "error",
            "plan": "Antigravity",
            "account": None,
            "windows": [],
            "error": "No quota groups returned by agy usage",
        }

    windows: list[dict[str, Any]] = []
    for grp in groups:
        if not isinstance(grp, Mapping):
            continue
        gname = str(grp.get("name") or "").strip()
        short_g = "Gemini" if "gemini" in gname.lower() else ("3P" if "claude" in gname.lower() or "gpt" in gname.lower() else gname)
        for bucket in grp.get("buckets") or []:
            if not isinstance(bucket, Mapping):
                continue
            rem_frac = bucket.get("remaining_fraction")
            if isinstance(rem_frac, bool) or rem_frac is None:
                continue
            try:
                rem_pct = max(0.0, min(100.0, float(rem_frac) * 100.0))
            except (TypeError, ValueError):
                continue
            used = round(max(0.0, 100.0 - rem_pct), 1)
            wid = str(bucket.get("id") or f"{short_g}-{bucket.get('window') or 'limit'}").strip()[:48]
            win_kind = str(bucket.get("window") or "").strip().lower()
            win_label = "5-Hour" if win_kind == "5h" else ("Weekly" if win_kind == "weekly" else str(bucket.get("name") or win_kind))
            label = f"{short_g} · {win_label}" if short_g else win_label
            windows.append(_make_window(wid, label, used, _normalize_iso(bucket.get("reset_time"))))

    return {
        "provider": "antigravity",
        "label": "Antigravity",
        "status": "ok",
        "plan": None,
        "account": None,
        "windows": windows,
        "error": None,
    }


def _find_agy_binary() -> Optional[str]:
    import shutil

    found = shutil.which("agy")
    if found:
        return found
    candidates = [
        os.path.expandvars(r"%LOCALAPPDATA%\agy\bin\agy.exe"),
        os.path.expanduser(r"~\AppData\Local\agy\bin\agy.exe"),
        os.path.expanduser("~/.local/bin/agy"),
        "/usr/local/bin/agy",
        "/opt/homebrew/bin/agy",
    ]
    return next((p for p in candidates if p and os.path.isfile(p)), None)


def probe_antigravity() -> Optional[dict[str, Any]]:
    agy = _find_agy_binary()
    if not agy:
        return None
    try:
        out = subprocess.run(
            [agy, "usage", "--json"],
            capture_output=True,
            text=True,
            timeout=15,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return {
            "provider": "antigravity",
            "label": "Antigravity",
            "status": "error",
            "plan": None,
            "account": None,
            "windows": [],
            "error": str(exc)[:200],
        }
    if out.returncode != 0 or not out.stdout.strip():
        err_txt = (out.stderr or out.stdout or "").strip()
        if "login" in err_txt.lower() or "auth" in err_txt.lower():
            return {
                "provider": "antigravity",
                "label": "Antigravity",
                "status": "auth_expired",
                "plan": None,
                "account": None,
                "windows": [],
                "error": "Not signed in to Antigravity — run `agy login`",
            }
        return {
            "provider": "antigravity",
            "label": "Antigravity",
            "status": "error",
            "plan": None,
            "account": None,
            "windows": [],
            "error": err_txt[:200] or f"agy usage exited {out.returncode}",
        }
    try:
        parsed = json.loads(out.stdout)
    except ValueError:
        return {
            "provider": "antigravity",
            "label": "Antigravity",
            "status": "error",
            "plan": None,
            "account": None,
            "windows": [],
            "error": "Invalid JSON returned by agy usage",
        }
    return parse_antigravity_usage(parsed)


PROVIDER_PROBES: list[Callable[[], Optional[dict[str, Any]]]] = [
    probe_claude,
    probe_codex,
    probe_antigravity,
]


def read_limits() -> list[dict[str, Any]]:
    providers: list[dict[str, Any]] = []
    for probe in PROVIDER_PROBES:
        try:
            entry = probe()
        except Exception:
            entry = None
        if entry is not None:
            providers.append(entry)
    return providers


_local_lock = threading.Lock()
_local_cache: tuple[float, list[dict[str, Any]]] = (0.0, [])


def read_limits_cached(force: bool = False) -> list[dict[str, Any]]:
    global _local_cache
    now = time.monotonic()
    if not force:
        with _local_lock:
            at, val = _local_cache
            if at and now - at < LOCAL_CACHE_SECONDS:
                return val
    val = read_limits()
    with _local_lock:
        _local_cache = (time.monotonic(), val)
    return val


# ---------------------------------------------------------------------------
# Gateway side: validation & in-memory store
# ---------------------------------------------------------------------------


def _contains_forbidden_key(obj: Any) -> bool:
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            kl = str(k).lower()
            if any(frag in kl for frag in _FORBIDDEN_KEY_FRAGMENTS):
                return True
            if _contains_forbidden_key(v):
                return True
    elif isinstance(obj, list):
        return any(_contains_forbidden_key(x) for x in obj)
    return False


def _sanitize_provider(raw: Any) -> Optional[dict[str, Any]]:
    if not isinstance(raw, Mapping):
        return None
    if _contains_forbidden_key(raw):
        return None
    provider = str(raw.get("provider") or "").strip().lower()
    if not _PROVIDER_RE.match(provider):
        return None
    label = str(raw.get("label") or provider.title()).strip()[:64]
    status = str(raw.get("status") or "ok").strip().lower()
    if status not in _ALLOWED_STATUSES:
        return None
    plan = str(raw.get("plan") or "").strip()[:80] or None
    account_raw = raw.get("account")
    account = str(account_raw).strip()[:128] if isinstance(account_raw, str) and account_raw.strip() else None
    err_raw = raw.get("error")
    error = str(err_raw).strip()[:240] if isinstance(err_raw, str) and err_raw.strip() else None

    raw_windows = raw.get("windows") or []
    if not isinstance(raw_windows, list) or len(raw_windows) > 16:
        return None
    windows: list[dict[str, Any]] = []
    for rw in raw_windows:
        if not isinstance(rw, Mapping):
            continue
        wid = str(rw.get("id") or "").strip()[:48]
        wlabel = str(rw.get("label") or wid).strip()[:64]
        used = _clamp_percent(rw.get("used_percent"))
        if not wid or used is None:
            continue
        resets_at = _normalize_iso(rw.get("resets_at"))
        windows.append(_make_window(wid, wlabel, used, resets_at))

    out: dict[str, Any] = {
        "provider": provider,
        "label": label,
        "status": status,
        "plan": plan,
        "account": account,
        "windows": windows,
        "error": error,
    }
    if isinstance(raw.get("extra_usage_enabled"), bool):
        out["extra_usage_enabled"] = raw["extra_usage_enabled"]
    return out


def validate_limits_report(data: Any) -> tuple[Optional[dict[str, Any]], str]:
    """Validate a POSTed /api/limits report; rejects credential-like keys."""
    if not isinstance(data, Mapping):
        return None, "body must be a JSON object"
    if _contains_forbidden_key(data):
        return None, "report must not include credential or token fields"
    host_id = str(data.get("host_id") or "").strip()
    name = str(data.get("name") or "").strip()
    if host_id and not _ID_RE.match(host_id):
        return None, "invalid host_id"
    if name and not _ID_RE.match(name):
        return None, "invalid name"
    if not host_id and not name:
        return None, "host_id or name is required"
    raw_ips = data.get("ips") or []
    if not isinstance(raw_ips, list) or len(raw_ips) > 8:
        return None, "ips must be a list of at most 8 addresses"
    ips = [str(ip).strip().lower() for ip in raw_ips if isinstance(ip, str) and 0 < len(ip.strip()) <= 45]
    raw_providers = data.get("providers")
    if not isinstance(raw_providers, list) or len(raw_providers) > 16:
        return None, "providers must be a list of at most 16 entries"
    providers: list[dict[str, Any]] = []
    for rp in raw_providers:
        sanitized = _sanitize_provider(rp)
        if sanitized is None:
            return None, "invalid provider entry"
        providers.append(sanitized)
    return {
        "host_id": host_id.lower(),
        "name": _short(name),
        "ips": ips,
        "providers": providers,
    }, ""


class LimitsStore:
    """Latest sanitized provider limits report per host, in memory only."""

    def __init__(self, ttl_s: float = REPORT_TTL_SECONDS) -> None:
        self.ttl_s = ttl_s
        self._lock = threading.Lock()
        self._reports: dict[str, dict[str, Any]] = {}

    def put(self, report: dict[str, Any], now: Optional[float] = None) -> None:
        now = time.time() if now is None else now
        key = report["host_id"] or "name:" + report["name"]
        with self._lock:
            self._reports[key] = {**report, "received_at": now}
            self._prune(now)
            if len(self._reports) > MAX_REPORTS:
                oldest = sorted(self._reports, key=lambda k: self._reports[k]["received_at"])
                for k in oldest[: len(self._reports) - MAX_REPORTS]:
                    del self._reports[k]

    def _prune(self, now: float) -> None:
        for k in [k for k, r in self._reports.items() if now - r["received_at"] > self.ttl_s]:
            del self._reports[k]

    def find(self, host: Mapping[str, Any], now: Optional[float] = None) -> Optional[dict[str, Any]]:
        now = time.time() if now is None else now
        status = host.get("status") if isinstance(host.get("status"), Mapping) else {}
        hid = str(host.get("host_id") or status.get("host_id") or "").strip().lower()
        names = {_short(host.get(k)) for k in ("id", "label", "dns_name")} - {""}
        ip = str(host.get("ip") or "").strip().lower()
        with self._lock:
            self._prune(now)
            reports = list(self._reports.values())
        for match in (
            lambda r: bool(hid) and r["host_id"] == hid,
            lambda r: bool(r["name"]) and r["name"] in names,
            lambda r: bool(ip) and ip in r["ips"],
        ):
            hit = next((r for r in reports if match(r)), None)
            if hit:
                return hit
        return None

    def limits_for(self, host: Mapping[str, Any], now: Optional[float] = None) -> Optional[dict[str, Any]]:
        rep = self.find(host, now)
        if not rep:
            return None
        return {
            "providers": rep["providers"],
            "updated_at": rep["received_at"],
            "source": "reported",
        }


# ---------------------------------------------------------------------------
# Reporter CLI (runs on every other host)
# ---------------------------------------------------------------------------


def post_report(gateway: str, payload: dict[str, Any], timeout_s: float = 15.0) -> int:
    parts = urllib.parse.urlsplit(gateway)
    origin = f"{parts.scheme}://{parts.netloc}"
    req = urllib.request.Request(
        origin + "/api/limits",
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={"Content-Type": "application/json", "Origin": origin, "User-Agent": "rex-web-limits/1"},
    )
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        return int(resp.status)


def run_reporter(gateway: str, interval_s: float, once: bool) -> int:
    ident = identify()
    ident_at = time.monotonic()
    while True:
        if time.monotonic() - ident_at > 600:
            ident, ident_at = identify(), time.monotonic()
        payload = {**ident, "providers": read_limits()}
        try:
            post_report(gateway, payload)
            if once:
                print(json.dumps(payload, indent=2))
                return 0
        except Exception as exc:
            print(f"limits report failed: {exc}", file=sys.stderr, flush=True)
            if once:
                return 1
        time.sleep(interval_s)


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Read this machine's AI provider limits, or report them to a Rex Web gateway.")
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("show", help="print sanitized provider limits as JSON")
    rp = sub.add_parser("report", help="POST sanitized provider limits to a gateway every --interval seconds")
    rp.add_argument("--gateway", required=True, help="gateway URL, e.g. https://my-gateway.tailnet.ts.net:8443")
    rp.add_argument("--interval", type=float, default=180.0)
    rp.add_argument("--once", action="store_true", help="send one report and exit")
    args = ap.parse_args(argv)
    if args.cmd == "report":
        return run_reporter(args.gateway, max(args.interval, 30.0), args.once)
    print(json.dumps({"identity": identify(), "providers": read_limits()}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
