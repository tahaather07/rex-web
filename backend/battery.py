#!/usr/bin/env python3
"""Battery levels for Rex hosts (pure stdlib).

Two roles:
- The gateway reads its own machine's battery (`read_battery`) and keeps the latest
  report from every other host in memory (`BatteryStore`).
- On any other host, `python3 battery.py report --gateway https://<gateway>` reads that
  machine's battery once a minute and POSTs it to the gateway's /api/battery.

A machine without a battery (a desktop) reports `null`, so the UI shows nothing for it.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
from typing import Any, Mapping, Optional

REPORT_TTL_SECONDS = 5 * 60
LOCAL_CACHE_SECONDS = 30.0
MAX_REPORTS = 64
_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")


# ---------------------------------------------------------------------------
# Reading this machine's battery
# ---------------------------------------------------------------------------


def _battery(percent: Any, charging: bool, plugged: Optional[bool], minutes_left: Optional[int]) -> Optional[dict[str, Any]]:
    try:
        pct = int(round(float(percent)))
    except (TypeError, ValueError):
        return None
    if not 0 <= pct <= 100:
        return None
    mins = minutes_left if isinstance(minutes_left, int) and 0 <= minutes_left <= 100_000 else None
    return {"percent": pct, "charging": bool(charging), "plugged": plugged, "minutes_left": mins}


def _read_windows() -> Optional[dict[str, Any]]:
    import ctypes
    from ctypes import wintypes

    class SYSTEM_POWER_STATUS(ctypes.Structure):
        _fields_ = [
            ("ACLineStatus", wintypes.BYTE),
            ("BatteryFlag", wintypes.BYTE),
            ("BatteryLifePercent", wintypes.BYTE),
            ("SystemStatusFlag", wintypes.BYTE),
            ("BatteryLifeTime", wintypes.DWORD),
            ("BatteryFullLifeTime", wintypes.DWORD),
        ]

    st = SYSTEM_POWER_STATUS()
    if not ctypes.windll.kernel32.GetSystemPowerStatus(ctypes.byref(st)):
        return None
    flag = st.BatteryFlag & 0xFF
    pct = st.BatteryLifePercent & 0xFF
    if flag == 255 or flag & 128 or pct == 255:  # unknown, or no system battery
        return None
    ac = st.ACLineStatus & 0xFF
    plugged = None if ac == 255 else ac == 1
    secs = st.BatteryLifeTime
    minutes = None if secs == 0xFFFFFFFF or plugged else secs // 60
    return _battery(pct, bool(flag & 8), plugged, minutes)


def _read_text(path: pathlib.Path) -> str:
    try:
        return path.read_text(encoding="ascii", errors="replace").strip()
    except OSError:
        return ""


def _read_int(path: pathlib.Path) -> Optional[int]:
    try:
        return int(_read_text(path))
    except ValueError:
        return None


def read_linux_battery(root: pathlib.Path = pathlib.Path("/sys/class/power_supply")) -> Optional[dict[str, Any]]:
    """Combine every system battery under `root` (peripheral batteries such as mice are skipped)."""
    try:
        supplies = sorted(p for p in root.iterdir() if p.is_dir())
    except OSError:
        return None
    caps: list[int] = []
    energy_now = energy_full = power_now = 0
    statuses: list[str] = []
    mains_online: Optional[bool] = None
    for sup in supplies:
        kind = _read_text(sup / "type")
        if kind in ("Mains", "USB", "USB_C", "USB_PD"):
            online = _read_int(sup / "online")
            if online is not None:
                mains_online = bool(mains_online) or online == 1
            continue
        if kind != "Battery" or _read_text(sup / "scope") == "Device":
            continue
        if _read_text(sup / "present") == "0":
            continue
        cap = _read_int(sup / "capacity")
        if cap is not None:
            caps.append(cap)
        statuses.append(_read_text(sup / "status").lower())
        en = _read_int(sup / "energy_now") or _read_int(sup / "charge_now") or 0
        ef = _read_int(sup / "energy_full") or _read_int(sup / "charge_full") or 0
        pw = _read_int(sup / "power_now") or _read_int(sup / "current_now") or 0
        energy_now += max(en, 0)
        energy_full += max(ef, 0)
        power_now += abs(pw)
    if not caps and not energy_full:
        return None
    pct = energy_now * 100 / energy_full if energy_full else sum(caps) / len(caps)
    charging = any(s == "charging" for s in statuses)
    discharging = any(s == "discharging" for s in statuses)
    # "Not charging" and "Full" mean the charger is connected but holding the level.
    plugged = mains_online if mains_online is not None else (not discharging if statuses else None)
    minutes = None
    if discharging and power_now > 0 and energy_now > 0:
        minutes = int(energy_now / power_now * 60)
    return _battery(min(pct, 100), charging, plugged, minutes)


_PMSET_RE = re.compile(r"InternalBattery[^\t]*\t\s*(\d+)%;\s*([^;]+);\s*(\d+:\d+)?")


def parse_pmset(output: str) -> Optional[dict[str, Any]]:
    """Parse `pmset -g batt` (macOS). Returns None when the Mac has no internal battery."""
    m = _PMSET_RE.search(output or "")
    if not m:
        return None
    state = m.group(2).strip().lower()
    plugged = "'ac power'" in output.lower()
    minutes = None
    if m.group(3) and state == "discharging":
        h, mm = m.group(3).split(":")
        minutes = int(h) * 60 + int(mm)
    return _battery(int(m.group(1)), state == "charging", plugged, minutes)


def _read_macos() -> Optional[dict[str, Any]]:
    try:
        out = subprocess.run(["pmset", "-g", "batt"], capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    return parse_pmset(out)


def read_battery() -> Optional[dict[str, Any]]:
    """This machine's battery, or None when it has none (or it cannot be read)."""
    try:
        if sys.platform == "win32":
            return _read_windows()
        if sys.platform == "darwin":
            return _read_macos()
        return read_linux_battery()
    except Exception:
        return None


_local_lock = threading.Lock()
_local_cache: tuple[float, Optional[dict[str, Any]]] = (0.0, None)


def read_battery_cached() -> Optional[dict[str, Any]]:
    global _local_cache
    now = time.monotonic()
    with _local_lock:
        at, val = _local_cache
        if at and now - at < LOCAL_CACHE_SECONDS:
            return val
    val = read_battery()
    with _local_lock:
        _local_cache = (time.monotonic(), val)
    return val


# ---------------------------------------------------------------------------
# Gateway side: reports from other hosts
# ---------------------------------------------------------------------------


def _short(name: Any) -> str:
    low = str(name or "").strip().rstrip(".").lower().split(".", 1)[0]
    return low[4:] if low.startswith("rex-") else low


def validate_report(data: Any) -> tuple[Optional[dict[str, Any]], str]:
    """Check a POSTed report; returns (report, "") or (None, reason)."""
    if not isinstance(data, Mapping):
        return None, "body must be a JSON object"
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
    raw_bat = data.get("battery")
    battery = None
    if raw_bat is not None:
        if not isinstance(raw_bat, Mapping):
            return None, "battery must be an object or null"
        plugged = raw_bat.get("plugged")
        mins = raw_bat.get("minutes_left")
        battery = _battery(
            raw_bat.get("percent"),
            raw_bat.get("charging") is True,
            plugged if isinstance(plugged, bool) else None,
            mins if isinstance(mins, int) and not isinstance(mins, bool) else None,
        )
        if battery is None:
            return None, "battery.percent must be 0-100"
    return {"host_id": host_id.lower(), "name": _short(name), "ips": ips, "battery": battery}, ""


class BatteryStore:
    """Latest battery report per host, in memory only."""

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
        """The live report for a host config: by Rex host_id, then by machine name, then by IP."""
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

    def battery_for(self, host: Mapping[str, Any], now: Optional[float] = None) -> Optional[dict[str, Any]]:
        rep = self.find(host, now)
        if not rep or rep["battery"] is None:
            return None
        return {**rep["battery"], "updated_at": rep["received_at"]}


# ---------------------------------------------------------------------------
# Reporter (runs on every other host)
# ---------------------------------------------------------------------------


def _run_json(argv: list[str]) -> Optional[dict[str, Any]]:
    try:
        out = subprocess.run(argv, capture_output=True, text=True, timeout=10)
        return json.loads(out.stdout) if out.returncode == 0 and out.stdout.strip() else None
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def _find_binary(name: str, extra: list[str]) -> Optional[str]:
    found = shutil.which(name)
    if found:
        return found
    return next((p for p in extra if os.path.isfile(p)), None)


def identify() -> dict[str, Any]:
    """This machine's Rex host_id and Tailscale name/IPs, as far as they can be found."""
    ident: dict[str, Any] = {"host_id": "", "name": socket.gethostname().split(".", 1)[0], "ips": []}
    rex = _find_binary("rex", ["/Applications/Rex.app/Contents/MacOS/rex", "/opt/homebrew/bin/rex", "/usr/local/bin/rex"])
    if rex:
        st = _run_json([rex, "--autostart=false", "api", "call", "server.status"])
        if st and st.get("host_id"):
            ident["host_id"] = str(st["host_id"])
    ts = _find_binary("tailscale", ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/local/bin/tailscale"])
    if ts:
        st = _run_json([ts, "status", "--json"])
        node = (st or {}).get("Self") or {}
        dns = str(node.get("DNSName") or "").split(".", 1)[0]
        if dns:
            ident["name"] = dns
        ident["ips"] = [str(ip) for ip in (node.get("TailscaleIPs") or [])][:8]
    return ident


def post_report(gateway: str, payload: dict[str, Any], timeout_s: float = 15.0) -> int:
    parts = urllib.parse.urlsplit(gateway)
    origin = f"{parts.scheme}://{parts.netloc}"
    req = urllib.request.Request(
        origin + "/api/battery",
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        # The gateway requires Origin == Host on every non-GET request (CSRF guard).
        headers={"Content-Type": "application/json", "Origin": origin, "User-Agent": "rex-web-battery/1"},
    )
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        return resp.status


def run_reporter(gateway: str, interval_s: float, once: bool) -> int:
    ident = identify()
    ident_at = time.monotonic()
    while True:
        if time.monotonic() - ident_at > 600:
            ident, ident_at = identify(), time.monotonic()
        payload = {**ident, "battery": read_battery()}
        try:
            post_report(gateway, payload)
            if once:
                print(json.dumps(payload))
                return 0
        except Exception as exc:  # keep reporting through gateway restarts
            print(f"battery report failed: {exc}", file=sys.stderr, flush=True)
            if once:
                return 1
        time.sleep(interval_s)


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Read this machine's battery, or report it to a Rex Web gateway.")
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("show", help="print this machine's battery as JSON")
    rp = sub.add_parser("report", help="POST this machine's battery to a gateway every --interval seconds")
    rp.add_argument("--gateway", required=True, help="gateway URL, e.g. https://my-gateway.tailnet.ts.net:8443")
    rp.add_argument("--interval", type=float, default=60.0)
    rp.add_argument("--once", action="store_true", help="send one report and exit")
    args = ap.parse_args(argv)
    if args.cmd == "report":
        return run_reporter(args.gateway, max(args.interval, 10.0), args.once)
    print(json.dumps({"identity": identify(), "battery": read_battery()}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
