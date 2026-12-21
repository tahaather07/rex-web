"""Persistent cross-device clipboard history store (pure Python stdlib)."""

from __future__ import annotations

import json
import os
import pathlib
import secrets
import tempfile
import threading
import time
from typing import Any, Optional

DEFAULT_CLIPBOARD_PATH = pathlib.Path(__file__).resolve().parent / "clipboard_history.json"
VALID_SOURCES = ("osc52", "local", "paste", "manual")
MAX_ENTRIES = 200
MAX_TEXT_CHARS = 200_000


class ClipboardStore:
    """Thread-safe JSON-backed clipboard history with atomic writes."""

    def __init__(
        self,
        path: str | os.PathLike[str] = DEFAULT_CLIPBOARD_PATH,
        *,
        max_entries: int = MAX_ENTRIES,
        max_text_chars: int = MAX_TEXT_CHARS,
    ) -> None:
        self.path = pathlib.Path(path)
        self.max_entries = max(1, int(max_entries))
        self.max_text_chars = max(1, int(max_text_chars))
        self._lock = threading.Lock()
        self._entries: list[dict[str, Any]] = []
        self._load()

    def _normalize_entry(self, raw: Any) -> Optional[dict[str, Any]]:
        if not isinstance(raw, dict):
            return None
        text = raw.get("text")
        if not isinstance(text, str) or not text.strip():
            return None
        entry_id = str(raw.get("id") or "").strip() or secrets.token_hex(8)
        device_id = str(raw.get("deviceId") or "local").strip() or "local"
        device_label = str(raw.get("deviceLabel") or device_id).strip() or device_id
        device_icon = str(raw.get("deviceIcon") or "desktop").strip() or "desktop"
        source = str(raw.get("source") or "local").strip().lower()
        if source not in VALID_SOURCES:
            source = "local"
        pinned = bool(raw.get("pinned", False))
        try:
            created_at = int(raw.get("createdAt", 0))
        except (TypeError, ValueError):
            created_at = int(time.time() * 1000)
        return {
            "id": entry_id,
            "text": text[: self.max_text_chars],
            "deviceId": device_id,
            "deviceLabel": device_label,
            "deviceIcon": device_icon,
            "source": source,
            "pinned": pinned,
            "createdAt": created_at,
        }

    def _load(self) -> None:
        if not self.path.exists():
            self._entries = []
            return
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except Exception:
            self._entries = []
            return
        items = raw.get("entries", []) if isinstance(raw, dict) else (raw if isinstance(raw, list) else [])
        loaded: list[dict[str, Any]] = []
        for item in items:
            norm = self._normalize_entry(item)
            if norm is not None:
                loaded.append(norm)
        self._entries = loaded
        self._trim()

    def _save_locked(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps({"entries": self._entries}, ensure_ascii=False, indent=2) + "\n"
        tmp_path: Optional[str] = None
        try:
            fd, tmp_path = tempfile.mkstemp(
                prefix=".clipboard_history_",
                suffix=".tmp",
                dir=str(self.path.parent),
            )
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_path, self.path)
            tmp_path = None
        finally:
            if tmp_path is not None:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    def _trim(self) -> None:
        while len(self._entries) > self.max_entries:
            unpinned_indices = [i for i, e in enumerate(self._entries) if not e.get("pinned")]
            if unpinned_indices:
                victim = min(unpinned_indices, key=lambda i: (int(self._entries[i].get("createdAt", 0)), i))
            else:
                victim = min(range(len(self._entries)), key=lambda i: (int(self._entries[i].get("createdAt", 0)), i))
            self._entries.pop(victim)

    def list_entries(
        self,
        device_id: Optional[str] = None,
        query: Optional[str] = None,
    ) -> list[dict[str, Any]]:
        dev = (device_id or "").strip()
        q = (query or "").strip().lower()
        with self._lock:
            result: list[tuple[int, dict[str, Any]]] = []
            for idx, entry in enumerate(self._entries):
                if dev and entry.get("deviceId") != dev:
                    continue
                if q and q not in entry.get("text", "").lower():
                    continue
                result.append((idx, dict(entry)))
            result.sort(key=lambda pair: (0 if pair[1].get("pinned") else 1, -int(pair[1].get("createdAt", 0)), -pair[0]))
            return [entry for _, entry in result]

    def add_entry(
        self,
        text: str,
        device_id: str,
        device_label: str,
        device_icon: str = "desktop",
        source: str = "local",
    ) -> Optional[dict[str, Any]]:
        if not isinstance(text, str) or not text.strip():
            return None
        clipped = text[: self.max_text_chars]
        dev_id = (str(device_id or "local")).strip() or "local"
        dev_label = (str(device_label or dev_id)).strip() or dev_id
        dev_icon = (str(device_icon or "desktop")).strip() or "desktop"
        src = (str(source or "local")).strip().lower()
        if src not in VALID_SOURCES:
            src = "local"
        now_ms = int(time.time() * 1000)

        with self._lock:
            max_existing_ts = max((int(e.get("createdAt", 0)) for e in self._entries), default=0)
            ts_ms = max(now_ms, max_existing_ts + 1)

            # Deduplicate if the most recent item for the same deviceId has identical text
            latest_for_device: Optional[dict[str, Any]] = None
            for entry in self._entries:
                if entry.get("deviceId") == dev_id:
                    if latest_for_device is None or int(entry.get("createdAt", 0)) >= int(
                        latest_for_device.get("createdAt", 0)
                    ):
                        latest_for_device = entry

            if latest_for_device is not None and latest_for_device.get("text") == clipped:
                latest_for_device["createdAt"] = ts_ms
                latest_for_device["deviceLabel"] = dev_label
                latest_for_device["deviceIcon"] = dev_icon
                latest_for_device["source"] = src
                self._save_locked()
                return dict(latest_for_device)

            entry = {
                "id": secrets.token_hex(8),
                "text": clipped,
                "deviceId": dev_id,
                "deviceLabel": dev_label,
                "deviceIcon": dev_icon,
                "source": src,
                "pinned": False,
                "createdAt": ts_ms,
            }
            self._entries.append(entry)
            self._trim()
            self._save_locked()
            return dict(entry)

    def toggle_pin(self, entry_id: str) -> Optional[dict[str, Any]]:
        target_id = (entry_id or "").strip()
        if not target_id:
            return None
        with self._lock:
            for entry in self._entries:
                if entry.get("id") == target_id:
                    entry["pinned"] = not bool(entry.get("pinned", False))
                    self._save_locked()
                    return dict(entry)
            return None

    def delete_entry(self, entry_id: str) -> bool:
        target_id = (entry_id or "").strip()
        if not target_id:
            return False
        with self._lock:
            for i, entry in enumerate(self._entries):
                if entry.get("id") == target_id:
                    self._entries.pop(i)
                    self._save_locked()
                    return True
            return False

    def clear(self, device_id: Optional[str] = None, keep_pinned: bool = True) -> int:
        dev = (device_id or "").strip()
        with self._lock:
            kept: list[dict[str, Any]] = []
            removed = 0
            for entry in self._entries:
                matches_device = (not dev) or (entry.get("deviceId") == dev)
                can_remove = matches_device and (not keep_pinned or not entry.get("pinned"))
                if can_remove:
                    removed += 1
                else:
                    kept.append(entry)
            if removed > 0:
                self._entries = kept
                self._save_locked()
            return removed
