"""Automatic Tailscale tailnet device & Rex Server discovery (zero third-party deps)."""

from __future__ import annotations

import asyncio
import glob
import json
import os
import pathlib
import re
import shutil
import time
from typing import Any, Optional

from rex_transport import find_rex_binary, probe_rex_host

CACHE_TTL_SECONDS = 25.0
DESKTOP_OSES = {"linux", "macos", "windows", "freebsd"}
MOBILE_OSES = {"android", "ios"}
CONNECTION_KIND_PRIORITY = {
    "local": 0,
    "tailscale-native": 1,
    "ssh": 2,
}

_cache_lock: Optional[asyncio.Lock] = None
_cache_payload: Optional[dict[str, Any]] = None
_cache_monotonic: float = 0.0
_discovered_hosts_by_id: dict[str, dict[str, Any]] = {}
_discovered_alias_ids: dict[str, set[str]] = {}
_discovered_alias_ips: dict[str, set[str]] = {}


def _get_lock() -> asyncio.Lock:
    global _cache_lock
    if _cache_lock is None:
        _cache_lock = asyncio.Lock()
    return _cache_lock


def find_tailscale_binary() -> Optional[str]:
    """Locate the Tailscale CLI binary across Linux, macOS, and Windows."""
    found = shutil.which("tailscale")
    if found:
        return found
    candidates = [
        r"C:\Program Files\Tailscale\tailscale.exe",
        r"C:\Program Files (x86)\Tailscale\tailscale.exe",
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/usr/bin/tailscale",
        "/usr/local/bin/tailscale",
    ]
    for c in candidates:
        if os.path.isfile(c):
            return c
    return None


def _parse_ssh_config_file(
    path: pathlib.Path,
    ssh_dir: pathlib.Path,
    visited: set[pathlib.Path],
    entries: list[dict[str, str]],
) -> None:
    try:
        resolved = path.resolve()
    except Exception:
        return
    if resolved in visited or not resolved.is_file():
        return
    visited.add(resolved)

    try:
        lines = resolved.read_text(encoding="utf-8", errors="replace").splitlines()
    except Exception:
        return

    current_hosts: list[str] = []
    current_attrs: dict[str, str] = {}

    def flush() -> None:
        if not current_hosts:
            return
        for alias in current_hosts:
            if any(ch in alias for ch in ("*", "?", "!")):
                continue
            entries.append(
                {
                    "alias": alias,
                    "hostname": current_attrs.get("hostname", ""),
                    "user": current_attrs.get("user", ""),
                    "identity_file": current_attrs.get("identityfile", ""),
                    "port": current_attrs.get("port", ""),
                }
            )

    for raw_line in lines:
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        # Strip inline comments not inside quotes
        if "#" in line:
            in_q = False
            cleaned = []
            for ch in line:
                if ch in ('"', "'"):
                    in_q = not in_q
                elif ch == "#" and not in_q:
                    break
                cleaned.append(ch)
            line = "".join(cleaned).strip()
        if not line:
            continue

        # SSH config accepts "Key Value" or "Key=Value"
        m = re.match(r"^([A-Za-z0-9_-]+)(?:\s*=\s*|\s+)(.+)$", line)
        if not m:
            continue
        key = m.group(1).lower()
        val = m.group(2).strip()
        if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
            val = val[1:-1]

        if key == "include":
            for pattern in val.split():
                p = os.path.expanduser(pattern)
                if not os.path.isabs(p):
                    p = str(ssh_dir / p)
                for match_path in sorted(glob.glob(p)):
                    _parse_ssh_config_file(pathlib.Path(match_path), ssh_dir, visited, entries)
            continue

        if key == "match":
            flush()
            current_hosts = []
            current_attrs = {}
            continue

        if key == "host":
            flush()
            current_hosts = val.split()
            current_attrs = {}
            continue

        if current_hosts and key in ("hostname", "user", "identityfile", "port"):
            # OpenSSH uses first-match-wins for a keyword inside a Host block
            if key not in current_attrs:
                current_attrs[key] = val

    flush()


def parse_ssh_config(config_path: Optional[str] = None) -> dict[str, dict[str, dict[str, str]]]:
    """Parse ~/.ssh/config into lookup tables by HostName (IP/DNS) and Host alias."""
    ssh_dir = pathlib.Path.home() / ".ssh"
    cfg_path = pathlib.Path(os.path.expanduser(config_path)) if config_path else (ssh_dir / "config")

    entries: list[dict[str, str]] = []
    _parse_ssh_config_file(cfg_path, ssh_dir, set(), entries)

    by_hostname: dict[str, dict[str, str]] = {}
    by_alias: dict[str, dict[str, str]] = {}
    for entry in entries:
        alias_key = entry["alias"].strip().lower()
        if alias_key and alias_key not in by_alias:
            by_alias[alias_key] = entry
        hn_key = entry["hostname"].strip().rstrip(".").lower()
        if hn_key and hn_key not in by_hostname:
            by_hostname[hn_key] = entry

    return {"by_hostname": by_hostname, "by_alias": by_alias}


def _find_ssh_alias(
    ssh_map: dict[str, dict[str, dict[str, str]]],
    *,
    ips: list[str],
    dns_name: str,
    short_id: str,
    label: str,
) -> Optional[dict[str, str]]:
    by_hn = ssh_map.get("by_hostname", {})
    by_alias = ssh_map.get("by_alias", {})

    for ip in ips:
        hit = by_hn.get(ip.strip().lower())
        if hit:
            return hit

    dns_l = dns_name.strip().rstrip(".").lower()
    if dns_l:
        if dns_l in by_hn:
            return by_hn[dns_l]
        short_dns = dns_l.split(".", 1)[0]
        if short_dns in by_hn:
            return by_hn[short_dns]
        if short_dns in by_alias:
            return by_alias[short_dns]

    for cand in (short_id.lower(), label.strip().lower()):
        if not cand:
            continue
        if cand in by_alias:
            return by_alias[cand]
        if cand in by_hn:
            return by_hn[cand]
    return None


def _normalize_os(raw_os: str) -> str:
    val = (raw_os or "").strip().lower()
    if val in ("macos", "darwin", "osx"):
        return "macos"
    if val in ("windows", "win32", "win"):
        return "windows"
    if val in ("linux", "android", "ios", "freebsd"):
        return val
    return val or "linux"


def _sanitize_id(raw: str) -> str:
    cleaned = re.sub(r"[^a-z0-9_-]+", "-", raw.strip().lower()).strip("-")
    return cleaned or "host"


def _pick_ipv4(ips: list[str]) -> str:
    for ip in ips:
        if "." in ip and ":" not in ip:
            return ip
    return ips[0] if ips else ""


def _pick_icon(os_name: str, label: str, device_id: str) -> str:
    if os_name in MOBILE_OSES:
        return "mobile"
    combined = f"{label} {device_id}".lower()
    if any(k in combined for k in ("laptop", "macbook", "notebook", "thinkpad", "air", "pro")):
        return "laptop"
    if os_name == "macos":
        return "laptop"
    if os_name == "windows" or "desktop" in combined or "xps" in combined or "pc" in combined:
        return "desktop"
    return "server"


def _normalize_last_seen(raw_last_seen: str) -> str:
    val = (raw_last_seen or "").strip()
    if not val or val.startswith("0001-01-01"):
        return ""
    return val


def infer_connection_kind(item: dict[str, Any]) -> str:
    """Classify a host/device connection as 'local', 'tailscale-native', or 'ssh'."""
    existing = str(item.get("connection_kind") or "").strip().lower()
    if existing in CONNECTION_KIND_PRIORITY:
        return existing

    transport = str(item.get("transport") or "").strip().lower()
    endpoint = str(item.get("endpoint") or "").strip().lower()

    if (
        transport == "local"
        or endpoint == "auto"
        or endpoint.startswith(("unix://", "npipe://", "\\\\.\\pipe\\"))
        or bool(item.get("is_self"))
    ):
        return "local"
    if transport in ("wss", "https", "ws", "http") or endpoint.startswith(("https://", "wss://")):
        return "tailscale-native"
    if transport == "ssh" or endpoint.startswith("ssh://") or bool(item.get("ssh_alias")):
        return "ssh"
    return ""


def _is_rex_hostname(dev: dict[str, Any]) -> bool:
    """Return True when a Tailscale peer hostname indicates an embedded Rex tsnet node (`rex` / `rex-*`)."""
    dns_name = str(dev.get("dns_name") or "").strip().rstrip(".").lower()
    short_dns = dns_name.split(".", 1)[0] if dns_name else ""
    candidates = (
        short_dns,
        str(dev.get("label") or "").strip().lower(),
        str(dev.get("id") or "").strip().lower(),
    )
    return any(c.startswith("rex") for c in candidates if c)


def _is_rex_prefixed_name(name: str) -> bool:
    low = (name or "").strip().lower()
    return low == "rex" or low.startswith("rex-") or low.startswith("rex_")


def _get_host_id(item: dict[str, Any]) -> str:
    hid = str(item.get("host_id") or "").strip()
    if hid:
        return hid
    st = item.get("status")
    if isinstance(st, dict):
        return str(st.get("host_id") or "").strip()
    return ""


def _extract_tailscale_rex_url(item: dict[str, Any]) -> str:
    url = str(item.get("tailscale_rex_url") or "").strip()
    if url:
        return url
    st = item.get("status")
    if isinstance(st, dict):
        st_url = str(st.get("tailscale_rex_url") or "").strip()
        if st_url:
            return st_url
    if infer_connection_kind(item) == "tailscale-native":
        ep = str(item.get("endpoint") or "").strip()
        if ep.startswith("https://"):
            return ep
        if ep.startswith("wss://"):
            return "https://" + ep[len("wss://") :]
    return ""


def _connection_rank(dev: dict[str, Any]) -> tuple[int, int, float]:
    kind = infer_connection_kind(dev)
    rank = CONNECTION_KIND_PRIORITY.get(kind, 3)
    detected_rank = 0 if dev.get("rex_detected") else 1
    rtt = dev.get("rtt_ms")
    if rtt is None and isinstance(dev.get("status"), dict):
        rtt = dev["status"].get("rtt_ms")
    rtt_val = float(rtt) if isinstance(rtt, (int, float)) else 999999.0
    return (rank, detected_rank, rtt_val)


def _deduplicate_devices_with_aliases(
    devices: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], dict[str, set[str]], dict[str, set[str]]]:
    """Deduplicate devices reporting the exact same Rex `host_id`.

    Preference order: `local` > `tailscale-native` > `ssh`.
    - When `local` (Self) and `tailscale-native` share a `host_id`, keep `local` (`<1ms`)
      and attach `tailscale_rex_url` from the native Tailscale node.
    - When `tailscale-native` (`rex-*`) and `ssh` share a `host_id`, keep the native
      HTTPS/WSS transport & endpoint (zero SSH hop) while adopting the cleaner friendly
      label/id (e.g. `my-desktop` instead of `rex-my-desktop`).
    """
    grouped: dict[str, list[dict[str, Any]]] = {}
    passthrough: list[dict[str, Any]] = []
    group_order: list[str] = []

    for dev in devices:
        hid = _get_host_id(dev).lower()
        if not hid:
            item = dict(dev)
            kind = infer_connection_kind(item)
            if kind:
                item["connection_kind"] = kind
            ts_url = _extract_tailscale_rex_url(item)
            if ts_url:
                item["tailscale_rex_url"] = ts_url
            passthrough.append(item)
            continue
        if hid not in grouped:
            grouped[hid] = []
            group_order.append(hid)
        grouped[hid].append(dev)

    deduped: list[dict[str, Any]] = []
    alias_ids_by_primary: dict[str, set[str]] = {}
    alias_ips_by_primary: dict[str, set[str]] = {}

    for hid in group_order:
        members = grouped[hid]
        ranked = sorted(members, key=_connection_rank)
        winner = dict(ranked[0])
        losers = ranked[1:]

        winner_kind = infer_connection_kind(winner)
        if winner_kind:
            winner["connection_kind"] = winner_kind

        # Gather Tailscale native URL from winner or any merged member
        ts_rex_url = _extract_tailscale_rex_url(winner)
        if not ts_rex_url:
            for m in losers:
                ts_rex_url = _extract_tailscale_rex_url(m)
                if ts_rex_url:
                    break
        if ts_rex_url:
            winner["tailscale_rex_url"] = ts_rex_url

        all_ids: set[str] = set()
        all_ips: set[str] = set()
        for m in members:
            mid = str(m.get("id") or "").strip().lower()
            if mid:
                all_ids.add(mid)
            mip = str(m.get("ip") or "").strip().lower()
            if mip:
                all_ips.add(mip)

        # If tailscale-native wins with a `rex-*` name, adopt the cleaner friendly label/id from a non-rex peer.
        if winner_kind == "tailscale-native" and losers:
            winner_label = str(winner.get("label") or "")
            winner_id = str(winner.get("id") or "")
            if _is_rex_prefixed_name(winner_label) or _is_rex_prefixed_name(winner_id):
                friendly_peer = next(
                    (
                        m
                        for m in losers
                        if (m.get("label") and not _is_rex_prefixed_name(str(m.get("label"))))
                        or (m.get("id") and not _is_rex_prefixed_name(str(m.get("id"))))
                    ),
                    None,
                )
                if friendly_peer is not None:
                    f_label = str(friendly_peer.get("label") or "").strip()
                    f_id = str(friendly_peer.get("id") or "").strip()
                    if f_label and not _is_rex_prefixed_name(f_label):
                        winner["label"] = f_label
                    if f_id and not _is_rex_prefixed_name(f_id):
                        winner["id"] = f_id
                    os_name = str(winner.get("os") or winner.get("platform") or friendly_peer.get("os") or "linux")
                    winner["icon"] = _pick_icon(os_name, str(winner.get("label") or ""), str(winner.get("id") or ""))
                    if not winner.get("ssh_alias") and friendly_peer.get("ssh_alias"):
                        winner["ssh_alias"] = friendly_peer["ssh_alias"]

        primary_id = str(winner.get("id") or "").strip().lower()
        if primary_id:
            all_ids.add(primary_id)
            alias_ids_by_primary[primary_id] = all_ids
            alias_ips_by_primary[primary_id] = all_ips

        deduped.append(winner)

    return deduped + passthrough, alias_ids_by_primary, alias_ips_by_primary


def deduplicate_devices_by_host_id(devices: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deduplicate Tailscale devices sharing a Rex `host_id` (`local > tailscale-native > ssh`)."""
    deduped, _, _ = _deduplicate_devices_with_aliases(devices)
    return deduped


def _device_to_host_cfg(dev: dict[str, Any]) -> dict[str, Any]:
    connection_kind = infer_connection_kind(dev)
    host: dict[str, Any] = {
        "id": dev["id"],
        "label": dev["label"],
        "icon": dev["icon"],
        "platform": dev["platform"],
        "transport": dev["transport"],
        "endpoint": dev["endpoint"],
        "connection_kind": connection_kind,
        "dns_name": dev["dns_name"],
        "ip": dev["ip"],
        "is_self": dev["is_self"],
        "source": "tailscale",
        "rex_detected": dev["rex_detected"],
    }
    ts_rex_url = _extract_tailscale_rex_url(dev)
    if ts_rex_url:
        host["tailscale_rex_url"] = ts_rex_url
    host_id = _get_host_id(dev)
    if host_id:
        host["host_id"] = host_id
    if dev.get("ssh_alias"):
        host["ssh_alias"] = dev["ssh_alias"]
    if dev.get("rex_detected"):
        host["status"] = {
            "online": True,
            "rtt_ms": dev["rtt_ms"],
            "rex_version": dev["rex_version"],
            "api_revision": dev["api_revision"],
            "session_count": dev["session_count"],
            "host_id": host_id,
            "account": dev.get("account", ""),
            "error": None,
        }
    return host


async def _probe_device(
    dev: dict[str, Any],
    ips: list[str],
    ssh_map: dict[str, dict[str, dict[str, str]]],
) -> dict[str, Any]:
    os_name = dev["os"]
    is_self = dev["is_self"]
    online = dev["online"]

    # Skip mobile OSes and offline peers
    if os_name in MOBILE_OSES or not online:
        return dev

    if is_self:
        dev["transport"] = "local"
        dev["endpoint"] = "auto"
        dev["connection_kind"] = "local"
        res = await probe_rex_host(
            {"transport": "local", "endpoint": "auto", "platform": os_name},
            timeout_s=3.5,
        )
        if res.get("online"):
            dev["rex_detected"] = True
            dev["rex_version"] = res.get("rex_version", "")
            dev["api_revision"] = res.get("api_revision", 0)
            dev["session_count"] = res.get("session_count", 0)
            dev["rtt_ms"] = res.get("rtt_ms")
            dev["host_id"] = res.get("host_id", "")
            dev["account"] = res.get("account", "")
            if res.get("tailscale_rex_url"):
                dev["tailscale_rex_url"] = res["tailscale_rex_url"]
        return dev

    is_rex_peer = _is_rex_hostname(dev)

    # Step (a): Probe EVERY online non-mobile Tailscale peer over direct HTTPS/WSS FIRST.
    # Embedded tsnet Rex peers (`rex` / `rex-*`) get a priority 3.5s HTTPS probe and skip SSH.
    dns_name = dev["dns_name"]
    if dns_name:
        https_ep = f"https://{dns_name}"
        https_timeout = 3.5 if is_rex_peer else 2.5
        https_res = await probe_rex_host(
            {"transport": "wss", "endpoint": https_ep, "platform": os_name},
            timeout_s=https_timeout,
        )
        if https_res.get("online"):
            dev["rex_detected"] = True
            dev["rex_version"] = https_res.get("rex_version", "")
            dev["api_revision"] = https_res.get("api_revision", 0)
            dev["session_count"] = https_res.get("session_count", 0)
            dev["rtt_ms"] = https_res.get("rtt_ms")
            dev["host_id"] = https_res.get("host_id", "")
            dev["account"] = https_res.get("account", "")
            dev["transport"] = "wss"
            dev["endpoint"] = https_ep
            dev["connection_kind"] = "tailscale-native"
            dev["tailscale_rex_url"] = https_ep
            return dev

    # Embedded Rex tsnet peers do not run sshd — skip SSH probing entirely.
    if is_rex_peer or os_name not in DESKTOP_OSES:
        return dev

    ssh_entry = _find_ssh_alias(
        ssh_map,
        ips=ips,
        dns_name=dev["dns_name"],
        short_id=dev["id"],
        label=dev["label"],
    )
    ssh_alias = ssh_entry["alias"] if ssh_entry else ""
    if ssh_alias:
        dev["ssh_alias"] = ssh_alias

    # Step (b): SSH probe (preferred alias from ~/.ssh/config, or fallback ssh://<ip>)
    ssh_target = ssh_alias or dev["ip"]
    if ssh_target:
        ssh_ep = f"ssh://{ssh_target}"
        ssh_cfg: dict[str, Any] = {
            "transport": "ssh",
            "endpoint": ssh_ep,
            "platform": os_name,
        }
        if ssh_alias:
            ssh_cfg["ssh_alias"] = ssh_alias
        # Configured Windows SSH aliases can take ~3.5-4.5s on cold connect;
        # keep generic unconfigured SSH probes strictly capped at 4.0s.
        ssh_timeout = 7.0 if (ssh_alias and os_name == "windows") else 4.0
        ssh_res = await probe_rex_host(ssh_cfg, timeout_s=ssh_timeout)
        if ssh_res.get("online"):
            dev["rex_detected"] = True
            dev["rex_version"] = ssh_res.get("rex_version", "")
            dev["api_revision"] = ssh_res.get("api_revision", 0)
            dev["session_count"] = ssh_res.get("session_count", 0)
            dev["rtt_ms"] = ssh_res.get("rtt_ms")
            dev["host_id"] = ssh_res.get("host_id", "")
            dev["account"] = ssh_res.get("account", "")
            dev["transport"] = "ssh"
            dev["endpoint"] = ssh_ep
            dev["connection_kind"] = "ssh"
            if ssh_res.get("tailscale_rex_url"):
                dev["tailscale_rex_url"] = ssh_res["tailscale_rex_url"]
            return dev

        # Even if Rex wasn't detected, keep the SSH endpoint hint if an alias exists
        if ssh_alias:
            dev["transport"] = "ssh"
            dev["endpoint"] = ssh_ep
            dev["connection_kind"] = "ssh"

    return dev


def _is_funnel_ingress(node: dict[str, Any]) -> bool:
    """Tailscale Funnel relay peers (not user machines); they only add noise to the device list."""
    host = str(node.get("HostName") or "").strip().lower()
    short_dns = str(node.get("DNSName") or "").split(".", 1)[0].strip().lower()
    return host == "funnel-ingress-node" or short_dns == "funnel-ingress-node"


def _node_to_device(node: dict[str, Any], *, is_self: bool) -> tuple[dict[str, Any], list[str]]:
    dns_name = str(node.get("DNSName") or "").strip().rstrip(".")
    host_name = str(node.get("HostName") or "").strip()
    ips = [str(x).strip() for x in (node.get("TailscaleIPs") or []) if str(x).strip()]
    ip = _pick_ipv4(ips)
    os_name = _normalize_os(str(node.get("OS") or ""))
    short_dns = dns_name.split(".", 1)[0] if dns_name else ""
    dev_id = _sanitize_id(short_dns or host_name or ip)
    label = host_name or short_dns or ip or dev_id
    online = True if is_self else bool(node.get("Online", False))
    last_seen = _normalize_last_seen(str(node.get("LastSeen") or ""))

    dev: dict[str, Any] = {
        "id": dev_id,
        "label": label,
        "dns_name": dns_name,
        "ip": ip,
        "os": os_name,
        "platform": os_name,
        "icon": _pick_icon(os_name, label, dev_id),
        "is_self": is_self,
        "is_mobile": os_name in MOBILE_OSES,
        "online": online,
        "last_seen": last_seen,
        "rex_detected": False,
        "rex_version": "",
        "api_revision": 0,
        "session_count": 0,
        "rtt_ms": None,
        "host_id": "",
        "account": "",
        "transport": "local" if is_self else "",
        "endpoint": "auto" if is_self else "",
        "connection_kind": "local" if is_self else "",
        "tailscale_rex_url": "",
        "ssh_alias": "",
        "source": "tailscale",
    }
    return dev, ips


async def _run_tailscale_status_json(ts_bin: str) -> Optional[dict[str, Any]]:
    proc: Optional[asyncio.subprocess.Process] = None
    try:
        proc = await asyncio.create_subprocess_exec(
            ts_bin,
            "status",
            "--json",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=5.0)
        if proc.returncode != 0 or not stdout:
            return None
        return json.loads(stdout.decode("utf-8"))
    except Exception:
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except Exception:
                pass
        return None


def _short_name(dev: dict[str, Any]) -> str:
    dns = str(dev.get("dns_name") or "").strip().rstrip(".").lower()
    return dns.split(".", 1)[0] if dns else str(dev.get("id") or "").strip().lower()


def _drop_rex_siblings(devices: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Hide plain Tailscale nodes that are the same machine as a Rex node.

    Every machine running Rex shows up twice in the tailnet: its normal Tailscale
    client (`dev-laptop`) and Rex's built-in node (`rex-dev-laptop`). When the
    Rex host_id can't be probed (no SSH route from the gateway) they can't be merged
    by id, so pair them by name instead: `rex-<n>` belongs to a plain node of the
    same OS named `<n>` or ending in `-<n>` (`alice-macbook` for `rex-macbook`).
    """
    rex_names: list[tuple[str, str]] = []
    for d in devices:
        name = _short_name(d)
        if name.startswith("rex-") and len(name) > 4:
            rex_names.append((name[4:], str(d.get("os") or "")))
    if not rex_names:
        return devices

    def has_sibling(d: dict[str, Any]) -> bool:
        name = _short_name(d)
        if not name or name.startswith("rex"):
            return False
        os_name = str(d.get("os") or "")
        return any(
            os_name == rex_os and (name == base or name.endswith("-" + base))
            for base, rex_os in rex_names
        )

    return [d for d in devices if d.get("is_self") or d.get("rex_detected") or not has_sibling(d)]


def _sort_devices(devices: list[dict[str, Any]]) -> list[dict[str, Any]]:
    def key(d: dict[str, Any]) -> tuple[int, str]:
        if d.get("is_self"):
            rank = 0
        elif d.get("rex_detected") and infer_connection_kind(d) == "tailscale-native":
            rank = 1
        elif d.get("rex_detected"):
            rank = 2
        elif d.get("online") and not d.get("is_mobile"):
            rank = 3
        elif not d.get("is_mobile"):
            rank = 4
        else:
            rank = 5
        return (rank, str(d.get("label") or d.get("id") or "").lower())

    return sorted(devices, key=key)


async def discover_tailscale_devices(force: bool = False) -> dict[str, Any]:
    """Query Tailscale status, probe online non-mobile peers for Rex Server, and cache for 25s."""
    global _cache_payload, _cache_monotonic, _discovered_hosts_by_id, _discovered_alias_ids, _discovered_alias_ips

    now_mono = time.monotonic()
    if not force and _cache_payload is not None and (now_mono - _cache_monotonic) < CACHE_TTL_SECONDS:
        return _cache_payload

    async with _get_lock():
        now_mono = time.monotonic()
        if not force and _cache_payload is not None and (now_mono - _cache_monotonic) < CACHE_TTL_SECONDS:
            return _cache_payload

        ts_bin = find_tailscale_binary()
        if not ts_bin:
            payload: dict[str, Any] = {
                "available": False,
                "tailnet": "",
                "self_ip": "",
                "devices": [],
                "updated_at": time.time(),
            }
            _cache_payload = payload
            _cache_monotonic = time.monotonic()
            _discovered_hosts_by_id = {}
            _discovered_alias_ids = {}
            _discovered_alias_ips = {}
            return payload

        raw = await _run_tailscale_status_json(ts_bin)
        if not raw or raw.get("BackendState") not in ("Running", None):
            # Tailscale installed but logged out / stopped
            if not raw or not raw.get("Self"):
                payload = {
                    "available": False,
                    "tailnet": "",
                    "self_ip": "",
                    "devices": [],
                    "updated_at": time.time(),
                }
                _cache_payload = payload
                _cache_monotonic = time.monotonic()
                _discovered_hosts_by_id = {}
                _discovered_alias_ids = {}
                _discovered_alias_ips = {}
                return payload

        tailnet_info = raw.get("CurrentTailnet") or {}
        tailnet_name = str(tailnet_info.get("Name") or tailnet_info.get("MagicDNSSuffix") or raw.get("MagicDNSSuffix") or "")

        ssh_map = await asyncio.to_thread(parse_ssh_config)

        node_pairs: list[tuple[dict[str, Any], list[str]]] = []
        self_node = raw.get("Self")
        self_ip = ""
        if isinstance(self_node, dict):
            self_dev, self_ips = _node_to_device(self_node, is_self=True)
            self_ip = self_dev["ip"]
            node_pairs.append((self_dev, self_ips))

        peers = raw.get("Peer") or {}
        if isinstance(peers, dict):
            for peer_node in peers.values():
                if not isinstance(peer_node, dict) or _is_funnel_ingress(peer_node):
                    continue
                node_pairs.append(_node_to_device(peer_node, is_self=False))

        probed = await asyncio.gather(*(_probe_device(dev, ips, ssh_map) for dev, ips in node_pairs))
        deduped, alias_ids_by_primary, alias_ips_by_primary = _deduplicate_devices_with_aliases(list(probed))
        devices = _sort_devices(_drop_rex_siblings(deduped))

        new_hosts_by_id: dict[str, dict[str, Any]] = {}
        for dev in devices:
            if dev.get("rex_detected") or (dev.get("online") and dev.get("endpoint")):
                host_cfg = _device_to_host_cfg(dev)
                primary_id = dev["id"]
                new_hosts_by_id[primary_id] = host_cfg
                for alias_id in alias_ids_by_primary.get(primary_id.lower(), ()):
                    if alias_id not in new_hosts_by_id:
                        new_hosts_by_id[alias_id] = host_cfg

        payload = {
            "available": True,
            "tailnet": tailnet_name,
            "self_ip": self_ip,
            "devices": devices,
            "updated_at": time.time(),
        }
        _cache_payload = payload
        _cache_monotonic = time.monotonic()
        _discovered_hosts_by_id = new_hosts_by_id
        _discovered_alias_ids = alias_ids_by_primary
        _discovered_alias_ips = alias_ips_by_primary
        return payload


async def get_discovered_rex_hosts(force: bool = False) -> list[dict[str, Any]]:
    """Return host config dicts for all Tailscale devices where Rex Server was detected."""
    data = await discover_tailscale_devices(force=force)
    if not data.get("available"):
        return []
    return [_device_to_host_cfg(dev) for dev in data.get("devices", []) if dev.get("rex_detected")]


def has_discovery_cache() -> bool:
    return _cache_payload is not None


def get_cached_discovered_host(host_id: str) -> Optional[dict[str, Any]]:
    """Look up an auto-discovered Tailscale host from the latest in-memory cache."""
    if not host_id:
        return None
    hit = _discovered_hosts_by_id.get(host_id)
    if hit:
        return hit
    low = host_id.lower()
    for k, v in _discovered_hosts_by_id.items():
        if k.lower() == low:
            return v
    return None


def _extract_host_ip(host_cfg: dict[str, Any]) -> str:
    ip = str(host_cfg.get("ip") or "").strip()
    if ip:
        return ip
    ep = str(host_cfg.get("endpoint") or "")
    m = re.search(r"(\d{1,3}(?:\.\d{1,3}){3})", ep)
    return m.group(1) if m else ""


def merge_hosts(
    manual_hosts: list[dict[str, Any]],
    discovered_hosts: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Merge manual config.json hosts with discovered Tailscale Rex hosts.

    Manual hosts take precedence when matching by id, IP, label, host_id, or local/self.
    Matching manual hosts are enriched with Tailscale metadata (`connection_kind`,
    `tailscale_rex_url`, `status`, etc.).
    """
    merged: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    seen_ips: set[str] = set()
    seen_labels: set[str] = set()
    seen_host_ids: set[str] = set()
    has_local_manual = False

    # Index discovered hosts for enriching matching manual entries
    disc_by_id: dict[str, dict[str, Any]] = {}
    disc_by_ip: dict[str, dict[str, Any]] = {}
    disc_by_label: dict[str, dict[str, Any]] = {}
    disc_by_host_id: dict[str, dict[str, Any]] = {}
    for h in discovered_hosts:
        did = str(h.get("id") or "").lower()
        dip = str(h.get("ip") or "").lower()
        dlabel = str(h.get("label") or "").lower()
        dhid = _get_host_id(h).lower()
        if did:
            disc_by_id[did] = h
            for alias_id in _discovered_alias_ids.get(did, ()):
                disc_by_id.setdefault(alias_id, h)
            for alias_ip in _discovered_alias_ips.get(did, ()):
                disc_by_ip.setdefault(alias_ip, h)
        if dip:
            disc_by_ip[dip] = h
        if dlabel:
            disc_by_label[dlabel] = h
        if dhid:
            disc_by_host_id[dhid] = h
    disc_self = next((h for h in discovered_hosts if h.get("is_self")), None)

    for mh in manual_hosts:
        entry = dict(mh)
        hid = str(entry.get("id") or "").lower()
        hlabel = str(entry.get("label") or "").lower()
        hip = _extract_host_ip(entry).lower()
        h_host_id = _get_host_id(entry).lower()
        is_local = (str(entry.get("transport") or "local").lower() == "local") or (
            str(entry.get("endpoint") or "").strip() == "auto"
        )

        match = (
            (disc_by_host_id.get(h_host_id) if h_host_id else None)
            or disc_by_id.get(hid)
            or (disc_by_ip.get(hip) if hip else None)
            or disc_by_label.get(hlabel)
            or (disc_self if is_local else None)
        )
        if match:
            for meta_key in ("ip", "dns_name", "is_self", "rex_detected", "status", "host_id", "tailscale_rex_url"):
                if not entry.get(meta_key) and match.get(meta_key):
                    entry[meta_key] = match[meta_key]
            m_id = str(match.get("id") or "").lower()
            if m_id:
                seen_ids.add(m_id)
                seen_ids.update(_discovered_alias_ids.get(m_id, ()))
                seen_ips.update(_discovered_alias_ips.get(m_id, ()))
            if match.get("ip"):
                seen_ips.add(str(match["ip"]).lower())
            if match.get("label"):
                seen_labels.add(str(match["label"]).lower())
            m_hid = _get_host_id(match).lower()
            if m_hid:
                seen_host_ids.add(m_hid)

        entry["connection_kind"] = infer_connection_kind(entry) or ("local" if is_local else "ssh")
        ts_url = _extract_tailscale_rex_url(entry)
        if ts_url:
            entry["tailscale_rex_url"] = ts_url

        if hid:
            seen_ids.add(hid)
        if hip:
            seen_ips.add(hip)
        if hlabel:
            seen_labels.add(hlabel)
        e_hid = _get_host_id(entry).lower()
        if e_hid:
            seen_host_ids.add(e_hid)
        if is_local:
            has_local_manual = True

        merged.append(entry)

    for dh in discovered_hosts:
        did = str(dh.get("id") or "").lower()
        dip = str(dh.get("ip") or "").lower()
        dlabel = str(dh.get("label") or "").lower()
        dhid = _get_host_id(dh).lower()
        if dhid and dhid in seen_host_ids:
            continue
        if did and did in seen_ids:
            continue
        if dip and dip in seen_ips:
            continue
        if dlabel and dlabel in seen_labels:
            continue
        if dh.get("is_self") and has_local_manual:
            continue
        item = dict(dh)
        item["connection_kind"] = infer_connection_kind(item) or "ssh"
        ts_url = _extract_tailscale_rex_url(item)
        if ts_url:
            item["tailscale_rex_url"] = ts_url
        merged.append(item)
        if did:
            seen_ids.add(did)
        if dip:
            seen_ips.add(dip)
        if dlabel:
            seen_labels.add(dlabel)
        if dhid:
            seen_host_ids.add(dhid)

    return merged


async def _run_rex_cli(rex_bin: str, args: list[str], timeout_s: float = 5.0) -> tuple[int, str, str]:
    proc: Optional[asyncio.subprocess.Process] = None
    try:
        proc = await asyncio.create_subprocess_exec(
            rex_bin,
            *args,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout_s)
        return (
            proc.returncode or 0,
            stdout.decode("utf-8", errors="replace"),
            stderr.decode("utf-8", errors="replace"),
        )
    except Exception as exc:
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
                await proc.wait()
            except Exception:
                pass
        return -1, "", str(exc)


def _normalize_rex_tailscale_state(raw_state: str, auth_url: str) -> str:
    low = (raw_state or "").strip().lower().replace("-", "_").replace(" ", "_")
    if low in ("running", "ready", "connected", "online", "active", "on", "enabled"):
        return "running"
    if low in ("needs_login", "needs_auth", "auth_needed", "authenticating", "login_required"):
        return "needs_login"
    if auth_url and low not in ("off", "disabled", "stopped"):
        return "needs_login"
    return "disabled"


async def get_local_rex_tailscale_status() -> dict[str, Any]:
    """Inspect local Rex Server's native Tailscale status (`running`, `needs_login`, or `disabled`)."""
    rex_bin = find_rex_binary()
    if not rex_bin:
        return {
            "available": False,
            "state": "disabled",
            "raw_state": "",
            "auth_url": "",
            "https_state": "",
            "tailscale_rex_url": "",
            "hostname": "",
            "dns_name": "",
            "host_id": "",
            "rex_version": "",
            "allow_tailnet_members": False,
            "error": "rex CLI not found",
        }

    data: Optional[dict[str, Any]] = None
    last_err = ""
    for args in (
        ["server", "status", "--json", "--autostart=false"],
        ["whoami", "--json", "--autostart=false"],
    ):
        rc, out, err = await _run_rex_cli(rex_bin, args)
        if rc == 0 and out.strip():
            try:
                parsed = json.loads(out)
                if isinstance(parsed, dict):
                    data = parsed
                    break
            except Exception as exc:
                last_err = str(exc)
        elif err.strip():
            last_err = err.strip()

    if data is None:
        # Fallback: parse plain-text `rex server status --autostart=false`
        rc, out, err = await _run_rex_cli(rex_bin, ["server", "status", "--autostart=false"])
        if rc != 0 or not out.strip():
            return {
                "available": False,
                "state": "disabled",
                "raw_state": "",
                "auth_url": "",
                "https_state": "",
                "tailscale_rex_url": "",
                "hostname": "",
                "dns_name": "",
                "host_id": "",
                "rex_version": "",
                "allow_tailnet_members": False,
                "error": err.strip() or last_err or "Local Rex Server is not running",
            }
        raw_state = ""
        auth_url = ""
        https_state = ""
        host_id = ""
        rex_version = ""
        ts_url = ""
        for line in out.splitlines():
            s = line.strip()
            if s.startswith("tailscale:"):
                raw_state = s.split(":", 1)[1].strip()
            elif s.startswith("authenticate:"):
                auth_url = s.split(":", 1)[1].strip()
            elif s.startswith("https:"):
                https_state = s.split(":", 1)[1].strip()
            elif s.startswith("host:"):
                host_id = s.split(":", 1)[1].strip()
            elif s.startswith("version:"):
                rex_version = s.split(":", 1)[1].strip()
            elif "https://" in s and not auth_url and "login.tailscale.com" not in s:
                m = re.search(r"https://[^\s)]+", s)
                if m:
                    ts_url = m.group(0)
        return {
            "available": True,
            "state": _normalize_rex_tailscale_state(raw_state, auth_url),
            "raw_state": raw_state,
            "auth_url": auth_url,
            "https_state": https_state,
            "tailscale_rex_url": ts_url,
            "hostname": "",
            "dns_name": "",
            "host_id": host_id,
            "rex_version": rex_version,
            "allow_tailnet_members": False,
            "error": None,
        }

    ts = data.get("tailscale") if isinstance(data.get("tailscale"), dict) else {}
    raw_state = str(ts.get("state") or "").strip()
    auth_url = str(ts.get("auth_url") or ts.get("login_url") or "").strip()
    https_obj = ts.get("https") if isinstance(ts.get("https"), dict) else {}
    https_state = str(
        https_obj.get("state") or (ts.get("https") if isinstance(ts.get("https"), str) else "") or ""
    ).strip()
    dns_name = str(
        ts.get("dns_name") or ts.get("fqdn") or https_obj.get("dns_name") or ""
    ).strip().rstrip(".")
    hostname = str(
        ts.get("hostname") or ts.get("node_name") or (dns_name.split(".", 1)[0] if dns_name else "")
    ).strip()

    ts_rex_url = str(
        ts.get("url")
        or https_obj.get("url")
        or ts.get("endpoint")
        or https_obj.get("endpoint")
        or ""
    ).strip()
    if not ts_rex_url:
        for listener in data.get("listeners") or []:
            if isinstance(listener, dict):
                lep = str(listener.get("endpoint") or "").strip()
                if lep.startswith("https://"):
                    ts_rex_url = lep
                    break
    if not ts_rex_url and dns_name:
        ts_rex_url = f"https://{dns_name}"

    host_id = str(data.get("host_id") or "").strip()
    if not ts_rex_url and host_id and _cache_payload:
        for dev in _cache_payload.get("devices") or []:
            if _get_host_id(dev).lower() == host_id.lower():
                found_url = _extract_tailscale_rex_url(dev)
                if found_url:
                    ts_rex_url = found_url
                    if not dns_name and found_url.startswith("https://"):
                        dns_name = found_url[len("https://") :].split("/", 1)[0]
                    break

    return {
        "available": True,
        "state": _normalize_rex_tailscale_state(raw_state, auth_url),
        "raw_state": raw_state,
        "auth_url": auth_url,
        "https_state": https_state,
        "tailscale_rex_url": ts_rex_url,
        "hostname": hostname,
        "dns_name": dns_name,
        "host_id": host_id,
        "rex_version": str(data.get("rex_version") or "").strip(),
        "allow_tailnet_members": bool(ts.get("allow_tailnet_members", False)),
        "error": None,
    }
