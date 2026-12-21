import { useSyncExternalStore } from 'react';
import {
  clearClipboardEntriesApi,
  deleteClipboardEntryApi,
  fetchClipboardEntries,
  pinClipboardEntryApi,
  postClipboardEntry,
} from './api';
import type { AppConnectionMode, ClipboardEntry } from './types';

export const CLIPBOARD_STORAGE_KEY = 'rex.clipboardHistory.v1';
export const MAX_CLIPBOARD_ENTRIES = 200;
const MAX_CLIPBOARD_TEXT_CHARS = 200_000;

export interface LocalDeviceInfo {
  deviceId: string;
  deviceLabel: string;
  deviceIcon: string;
}

export interface ClipboardDeviceSummary {
  deviceId: string;
  deviceLabel: string;
  deviceIcon?: string;
  count: number;
  lastSeenAt: number;
}

export interface ClipboardSyncOptions {
  appMode?: AppConnectionMode | null;
  gatewayUrl?: string;
  authToken?: string;
}

export interface RecordClipboardInput {
  text: string;
  deviceId?: string;
  deviceLabel?: string;
  deviceIcon?: string;
  source?: ClipboardEntry['source'];
  pinned?: boolean;
  createdAt?: number;
}

export interface FilterClipboardOptions {
  deviceId?: string | null;
  query?: string;
  pinnedOnly?: boolean;
}

export function getLocalDeviceInfo(): LocalDeviceInfo {
  if (typeof navigator === 'undefined') {
    return {
      deviceId: 'browser-local',
      deviceLabel: 'This Browser',
      deviceIcon: 'desktop',
    };
  }
  const ua = navigator.userAgent ?? '';
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
    navigator.platform ??
    '';
  const combined = `${platform} ${ua}`;

  if (/android/i.test(combined)) {
    return { deviceId: 'browser-android', deviceLabel: 'Android Browser', deviceIcon: 'mobile' };
  }
  if (/iphone|ipod/i.test(combined)) {
    return { deviceId: 'browser-iphone', deviceLabel: 'iPhone Browser', deviceIcon: 'mobile' };
  }
  if (/ipad/i.test(combined)) {
    return { deviceId: 'browser-ipad', deviceLabel: 'iPad Browser', deviceIcon: 'mobile' };
  }
  if (/mac/i.test(combined)) {
    return { deviceId: 'browser-macos', deviceLabel: 'Mac Browser', deviceIcon: 'laptop' };
  }
  if (/win/i.test(combined)) {
    return { deviceId: 'browser-windows', deviceLabel: 'Windows Browser', deviceIcon: 'desktop' };
  }
  if (/linux|cros/i.test(combined)) {
    return { deviceId: 'browser-linux', deviceLabel: 'Linux Browser', deviceIcon: 'desktop' };
  }
  return {
    deviceId: 'browser-local',
    deviceLabel: 'This Browser',
    deviceIcon: 'desktop',
  };
}

function makeLocalId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `clip-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeEntry(raw: Partial<ClipboardEntry>): ClipboardEntry | null {
  if (!raw || typeof raw.text !== 'string' || !raw.text.trim()) {
    return null;
  }
  const fallback = getLocalDeviceInfo();
  const deviceId = (raw.deviceId || fallback.deviceId).trim() || fallback.deviceId;
  const deviceLabel = (raw.deviceLabel || deviceId).trim() || deviceId;
  const deviceIcon = (raw.deviceIcon || fallback.deviceIcon).trim() || fallback.deviceIcon;
  const validSources: ReadonlyArray<ClipboardEntry['source']> = [
    'osc52',
    'local',
    'paste',
    'manual',
  ];
  const source: ClipboardEntry['source'] =
    raw.source && validSources.includes(raw.source) ? raw.source : 'local';
  const createdAt =
    typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
      ? Math.trunc(raw.createdAt)
      : Date.now();
  return {
    id: (raw.id || '').trim() || makeLocalId(),
    text: raw.text.slice(0, MAX_CLIPBOARD_TEXT_CHARS),
    deviceId,
    deviceLabel,
    deviceIcon,
    source,
    pinned: Boolean(raw.pinned),
    createdAt,
  };
}

function sortEntries(entries: readonly ClipboardEntry[]): ClipboardEntry[] {
  return [...entries].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    return a.id.localeCompare(b.id);
  });
}

function trimEntries(entries: readonly ClipboardEntry[], maxEntries: number): ClipboardEntry[] {
  const cap = Math.max(1, Math.trunc(maxEntries));
  const list = [...entries];
  while (list.length > cap) {
    let victimIdx = -1;
    for (let i = 0; i < list.length; i++) {
      if (list[i].pinned) continue;
      if (victimIdx === -1 || list[i].createdAt < list[victimIdx].createdAt) {
        victimIdx = i;
      }
    }
    if (victimIdx === -1) {
      victimIdx = 0;
      for (let i = 1; i < list.length; i++) {
        if (list[i].createdAt < list[victimIdx].createdAt) {
          victimIdx = i;
        }
      }
    }
    list.splice(victimIdx, 1);
  }
  return list;
}

/**
 * Pure reducer that merges one or more incoming clipboard entries into an existing list,
 * deduplicating consecutive identical entries per device, enforcing the max cap (evicting
 * oldest unpinned entries first), and sorting pinned items first then newest first.
 */
export function upsertClipboardEntries(
  existing: readonly ClipboardEntry[],
  incoming: ClipboardEntry | readonly ClipboardEntry[],
  maxEntries = MAX_CLIPBOARD_ENTRIES,
): ClipboardEntry[] {
  const next = existing.map((e) => ({ ...e }));
  const items = Array.isArray(incoming) ? incoming : [incoming];

  for (const rawItem of items) {
    const item = normalizeEntry(rawItem);
    if (!item) continue;

    // 1. Exact id match -> update in place
    const byIdIdx = next.findIndex((e) => e.id === item.id);
    if (byIdIdx !== -1) {
      next[byIdIdx] = {
        ...next[byIdIdx],
        ...item,
      };
      continue;
    }

    // 2. Deduplicate against the most recent entry for the same deviceId with identical text
    let latestIdx = -1;
    for (let i = 0; i < next.length; i++) {
      if (next[i].deviceId !== item.deviceId) continue;
      if (latestIdx === -1 || next[i].createdAt >= next[latestIdx].createdAt) {
        latestIdx = i;
      }
    }

    if (latestIdx !== -1 && next[latestIdx].text === item.text) {
      const prev = next[latestIdx];
      next[latestIdx] = {
        ...prev,
        id: item.id,
        deviceLabel: item.deviceLabel,
        deviceIcon: item.deviceIcon ?? prev.deviceIcon,
        source: item.source,
        pinned: prev.pinned || item.pinned,
        createdAt: Math.max(prev.createdAt, item.createdAt),
      };
      continue;
    }

    next.push(item);
  }

  return sortEntries(trimEntries(next, maxEntries));
}

export function filterClipboardEntries(
  entries: readonly ClipboardEntry[],
  opts: FilterClipboardOptions = {},
): ClipboardEntry[] {
  const dev = (opts.deviceId ?? '').trim();
  const filterByDevice = Boolean(dev) && dev !== 'all';
  const query = (opts.query ?? '').trim().toLowerCase();
  const pinnedOnly = Boolean(opts.pinnedOnly);

  const filtered = entries.filter((entry) => {
    if (filterByDevice && entry.deviceId !== dev) return false;
    if (pinnedOnly && !entry.pinned) return false;
    if (query) {
      const matchesText = entry.text.toLowerCase().includes(query);
      const matchesDevice = entry.deviceLabel.toLowerCase().includes(query);
      if (!matchesText && !matchesDevice) return false;
    }
    return true;
  });

  return sortEntries(filtered);
}

export function getClipboardDevices(entries: readonly ClipboardEntry[]): ClipboardDeviceSummary[] {
  const map = new Map<string, ClipboardDeviceSummary>();
  for (const entry of entries) {
    const existing = map.get(entry.deviceId);
    if (!existing) {
      map.set(entry.deviceId, {
        deviceId: entry.deviceId,
        deviceLabel: entry.deviceLabel || entry.deviceId,
        deviceIcon: entry.deviceIcon,
        count: 1,
        lastSeenAt: entry.createdAt,
      });
    } else {
      existing.count += 1;
      if (entry.createdAt >= existing.lastSeenAt) {
        existing.lastSeenAt = entry.createdAt;
        if (entry.deviceLabel) existing.deviceLabel = entry.deviceLabel;
        if (entry.deviceIcon) existing.deviceIcon = entry.deviceIcon;
      }
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
    return a.deviceLabel.localeCompare(b.deviceLabel);
  });
}

// --- Reactive external store ---

let stateEntries: ClipboardEntry[] = [];
let initialized = false;
let activeSync: ClipboardSyncOptions = {};
const listeners = new Set<() => void>();

function readLocalStorage(): ClipboardEntry[] {
  if (typeof localStorage === 'undefined') return [];
  try {
    const raw = localStorage.getItem(CLIPBOARD_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return upsertClipboardEntries([], parsed as ClipboardEntry[], MAX_CLIPBOARD_ENTRIES);
  } catch {
    return [];
  }
}

function writeLocalStorage(entries: readonly ClipboardEntry[]): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(CLIPBOARD_STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function ensureInitialized(): void {
  if (initialized) return;
  initialized = true;
  stateEntries = readLocalStorage();
}

function setEntries(next: ClipboardEntry[]): void {
  stateEntries = next;
  writeLocalStorage(stateEntries);
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  ensureInitialized();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ClipboardEntry[] {
  ensureInitialized();
  return stateEntries;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (ev) => {
    if (ev.key === CLIPBOARD_STORAGE_KEY) {
      stateEntries = readLocalStorage();
      for (const listener of listeners) {
        listener();
      }
    }
  });
}

function resolveSync(sync?: ClipboardSyncOptions): ClipboardSyncOptions {
  if (!sync) return activeSync;
  return {
    appMode: sync.appMode !== undefined ? sync.appMode : activeSync.appMode,
    gatewayUrl: sync.gatewayUrl !== undefined ? sync.gatewayUrl : activeSync.gatewayUrl,
    authToken: sync.authToken !== undefined ? sync.authToken : activeSync.authToken,
  };
}

export function useClipboardHistory(): ClipboardEntry[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export async function hydrateClipboardHistory(
  sync?: ClipboardSyncOptions,
): Promise<ClipboardEntry[]> {
  ensureInitialized();
  if (sync) {
    activeSync = { ...activeSync, ...sync };
  }
  const effective = resolveSync(sync);
  if (effective.appMode === 'gateway' && effective.gatewayUrl !== undefined) {
    try {
      const remote = await fetchClipboardEntries(
        effective.gatewayUrl,
        effective.authToken ?? '',
      );
      const merged = upsertClipboardEntries(stateEntries, remote, MAX_CLIPBOARD_ENTRIES);
      setEntries(merged);
    } catch {
      // Fall back to local cache when gateway is unreachable
    }
  }
  return stateEntries;
}

export async function recordClipboardEntry(
  input: RecordClipboardInput,
  sync?: ClipboardSyncOptions,
): Promise<ClipboardEntry | null> {
  ensureInitialized();
  const normalized = normalizeEntry(input);
  if (!normalized) return null;

  const localNext = upsertClipboardEntries(stateEntries, normalized, MAX_CLIPBOARD_ENTRIES);
  setEntries(localNext);

  const effective = resolveSync(sync);
  if (effective.appMode === 'gateway' && effective.gatewayUrl !== undefined) {
    try {
      const saved = await postClipboardEntry(effective.gatewayUrl, effective.authToken ?? '', {
        text: normalized.text,
        deviceId: normalized.deviceId,
        deviceLabel: normalized.deviceLabel,
        deviceIcon: normalized.deviceIcon,
        source: normalized.source,
      });
      if (saved) {
        // Reconcile optimistic local id with authoritative server id
        const withoutOptimistic = stateEntries.filter((e) => e.id !== normalized.id);
        const reconciled = upsertClipboardEntries(
          withoutOptimistic,
          saved,
          MAX_CLIPBOARD_ENTRIES,
        );
        setEntries(reconciled);
        return saved;
      }
    } catch {
      // Keep local entry if gateway sync fails
    }
  }

  return normalized;
}

export async function togglePinClipboardEntry(
  id: string,
  sync?: ClipboardSyncOptions,
): Promise<ClipboardEntry | null> {
  ensureInitialized();
  const target = stateEntries.find((e) => e.id === id);
  if (!target) return null;

  const updatedLocal: ClipboardEntry = { ...target, pinned: !target.pinned };
  setEntries(
    sortEntries(stateEntries.map((e) => (e.id === id ? updatedLocal : e))),
  );

  const effective = resolveSync(sync);
  if (effective.appMode === 'gateway' && effective.gatewayUrl !== undefined) {
    try {
      const remote = await pinClipboardEntryApi(
        effective.gatewayUrl,
        effective.authToken ?? '',
        id,
      );
      if (remote) {
        setEntries(upsertClipboardEntries(stateEntries, remote, MAX_CLIPBOARD_ENTRIES));
        return remote;
      }
    } catch {
      // Keep optimistic toggle on error
    }
  }

  return updatedLocal;
}

export async function deleteClipboardEntry(
  id: string,
  sync?: ClipboardSyncOptions,
): Promise<void> {
  ensureInitialized();
  const next = stateEntries.filter((e) => e.id !== id);
  if (next.length !== stateEntries.length) {
    setEntries(next);
  }

  const effective = resolveSync(sync);
  if (effective.appMode === 'gateway' && effective.gatewayUrl !== undefined) {
    try {
      await deleteClipboardEntryApi(effective.gatewayUrl, effective.authToken ?? '', id);
    } catch {
      // Ignore network error; local entry already removed
    }
  }
}

export async function clearClipboardEntries(
  opts?: string | { deviceId?: string; keepPinned?: boolean },
  sync?: ClipboardSyncOptions,
): Promise<void> {
  ensureInitialized();
  const deviceId =
    typeof opts === 'string' ? opts : opts?.deviceId;
  const keepPinned =
    typeof opts === 'string' ? true : opts?.keepPinned !== false;
  const dev = (deviceId ?? '').trim();
  const filterByDevice = Boolean(dev) && dev !== 'all';

  const next = stateEntries.filter((entry) => {
    const matchesDevice = !filterByDevice || entry.deviceId === dev;
    const canRemove = matchesDevice && (!keepPinned || !entry.pinned);
    return !canRemove;
  });
  setEntries(next);

  const effective = resolveSync(sync);
  if (effective.appMode === 'gateway' && effective.gatewayUrl !== undefined) {
    try {
      await clearClipboardEntriesApi(
        effective.gatewayUrl,
        effective.authToken ?? '',
        filterByDevice ? dev : undefined,
      );
    } catch {
      // Ignore network error
    }
  }
}

/** Internal test helper to reset in-memory store state between tests. */
export function _resetClipboardStoreForTest(): void {
  stateEntries = [];
  initialized = false;
  activeSync = {};
}
