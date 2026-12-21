// @ts-ignore - bun:test types are provided at runtime by Bun
import { afterEach, describe, expect, test } from 'bun:test';
import {
  _resetClipboardStoreForTest,
  clearClipboardEntries,
  CLIPBOARD_STORAGE_KEY,
  deleteClipboardEntry,
  filterClipboardEntries,
  getClipboardDevices,
  getLocalDeviceInfo,
  hydrateClipboardHistory,
  recordClipboardEntry,
  togglePinClipboardEntry,
  upsertClipboardEntries,
} from './clipboardStore';
import type { ClipboardEntry } from './types';

function makeEntry(overrides: Partial<ClipboardEntry> = {}): ClipboardEntry {
  return {
    id: overrides.id ?? 'e1',
    text: overrides.text ?? 'hello',
    deviceId: overrides.deviceId ?? 'mac',
    deviceLabel: overrides.deviceLabel ?? 'MacBook Air',
    deviceIcon: overrides.deviceIcon ?? 'laptop',
    source: overrides.source ?? 'local',
    pinned: overrides.pinned ?? false,
    createdAt: overrides.createdAt ?? 1000,
  };
}

class MemoryStorage {
  private map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  clear(): void {
    this.map.clear();
  }
}

const origLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
const origFetch = globalThis.fetch;
const origWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  _resetClipboardStoreForTest();
  (globalThis as { localStorage?: unknown }).localStorage = origLocalStorage;
  globalThis.fetch = origFetch;
  (globalThis as { window?: unknown }).window = origWindow;
});

describe('clipboardStore pure helpers', () => {
  test('upsertClipboardEntries sorts pinned first, then newest createdAt, and deduplicates per device', () => {
    let entries: ClipboardEntry[] = [];
    entries = upsertClipboardEntries(entries, makeEntry({ id: 'a', text: 'first', createdAt: 1000 }));
    entries = upsertClipboardEntries(
      entries,
      makeEntry({ id: 'b', text: 'second', createdAt: 2000, pinned: true }),
    );
    entries = upsertClipboardEntries(entries, makeEntry({ id: 'c', text: 'third', createdAt: 3000 }));

    expect(entries.map((e) => e.id)).toEqual(['b', 'c', 'a']);

    // Duplicate of latest text on same device bumps timestamp instead of duplicating
    entries = upsertClipboardEntries(entries, makeEntry({ id: 'c2', text: 'third', createdAt: 4000 }));
    expect(entries.length).toBe(3);
    expect(entries.find((e) => e.text === 'third')?.createdAt).toBe(4000);

    // Same text on a DIFFERENT device is kept as its own entry
    entries = upsertClipboardEntries(
      entries,
      makeEntry({
        id: 'd',
        text: 'third',
        deviceId: 'desktop',
        deviceLabel: 'desktop-pc',
        createdAt: 4500,
      }),
    );
    expect(entries.length).toBe(4);

    // Empty / whitespace text is ignored
    entries = upsertClipboardEntries(entries, makeEntry({ id: 'empty', text: '   \n\t ' }));
    expect(entries.length).toBe(4);
  });

  test('upsertClipboardEntries enforces maxEntries by evicting oldest unpinned items first', () => {
    const initial = [
      makeEntry({ id: 'pin-old', text: 'pinned', pinned: true, createdAt: 10 }),
      makeEntry({ id: 'old-1', text: 'one', createdAt: 100 }),
      makeEntry({ id: 'old-2', text: 'two', createdAt: 200 }),
    ];
    const next = upsertClipboardEntries(
      initial,
      makeEntry({ id: 'new-3', text: 'three', createdAt: 300 }),
      3,
    );
    expect(next.map((e) => e.id)).toEqual(['pin-old', 'new-3', 'old-2']);
  });

  test('filterClipboardEntries filters by deviceId, query, and pinnedOnly', () => {
    const entries = [
      makeEntry({ id: '1', text: 'git status', deviceId: 'mac', deviceLabel: 'Mac', createdAt: 100 }),
      makeEntry({
        id: '2',
        text: 'docker compose up',
        deviceId: 'desktop',
        deviceLabel: 'Desktop',
        pinned: true,
        createdAt: 200,
      }),
      makeEntry({ id: '3', text: 'git diff HEAD', deviceId: 'desktop', deviceLabel: 'Desktop', createdAt: 300 }),
    ];

    expect(filterClipboardEntries(entries, { deviceId: 'all' }).length).toBe(3);
    expect(filterClipboardEntries(entries, { deviceId: 'desktop' }).map((e) => e.id)).toEqual(['2', '3']);
    expect(filterClipboardEntries(entries, { query: 'GIT' }).map((e) => e.id)).toEqual(['3', '1']);
    expect(filterClipboardEntries(entries, { pinnedOnly: true }).map((e) => e.id)).toEqual(['2']);
  });

  test('getClipboardDevices aggregates unique devices sorted by most recently seen', () => {
    const entries = [
      makeEntry({ id: '1', deviceId: 'mac', deviceLabel: 'MacBook', deviceIcon: 'laptop', createdAt: 100 }),
      makeEntry({ id: '2', deviceId: 'desktop', deviceLabel: 'desktop-pc', deviceIcon: 'desktop', createdAt: 500 }),
      makeEntry({ id: '3', deviceId: 'mac', deviceLabel: 'MacBook Air', deviceIcon: 'laptop', createdAt: 300 }),
    ];
    const devices = getClipboardDevices(entries);
    expect(devices).toEqual([
      { deviceId: 'desktop', deviceLabel: 'desktop-pc', deviceIcon: 'desktop', count: 1, lastSeenAt: 500 },
      { deviceId: 'mac', deviceLabel: 'MacBook Air', deviceIcon: 'laptop', count: 2, lastSeenAt: 300 },
    ]);
  });

  test('getLocalDeviceInfo returns valid device metadata', () => {
    const info = getLocalDeviceInfo();
    expect(info.deviceId.length).toBeGreaterThan(0);
    expect(info.deviceLabel.length).toBeGreaterThan(0);
    expect(info.deviceIcon.length).toBeGreaterThan(0);
  });
});

describe('clipboardStore persistence & gateway sync', () => {
  test('persists local entries, toggles pins, deletes, and preserves pinned items on clear', async () => {
    const storage = new MemoryStorage();
    (globalThis as { localStorage?: unknown }).localStorage = storage;

    const e1 = await recordClipboardEntry({
      text: 'alpha',
      deviceId: 'mac',
      deviceLabel: 'Mac',
      source: 'osc52',
    });
    const e2 = await recordClipboardEntry({
      text: 'beta',
      deviceId: 'mac',
      deviceLabel: 'Mac',
      source: 'local',
    });
    expect(e1).not.toBeNull();
    expect(e2).not.toBeNull();

    await togglePinClipboardEntry(e1!.id);
    await clearClipboardEntries('mac');

    const storedAfterClear = JSON.parse(storage.getItem(CLIPBOARD_STORAGE_KEY) || '[]') as ClipboardEntry[];
    expect(storedAfterClear.map((e) => e.text)).toEqual(['alpha']);
    expect(storedAfterClear[0].pinned).toBe(true);

    await deleteClipboardEntry(e1!.id);
    const storedAfterDelete = JSON.parse(storage.getItem(CLIPBOARD_STORAGE_KEY) || '[]') as ClipboardEntry[];
    expect(storedAfterDelete).toEqual([]);
  });

  test('hydrates and posts to gateway when appMode is gateway', async () => {
    const storage = new MemoryStorage();
    (globalThis as { localStorage?: unknown }).localStorage = storage;
    (globalThis as { window?: unknown }).window = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };

    const requests: Array<{ url: string; method: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method || 'GET';
      requests.push({ url, method });
      if (method === 'GET' && url.endsWith('/api/clipboard')) {
        return new Response(
          JSON.stringify({
            entries: [
              makeEntry({
                id: 'srv-1',
                text: 'from-desktop',
                deviceId: 'desktop-pc',
                deviceLabel: 'desktop-pc',
                source: 'osc52',
                createdAt: 5000,
              }),
            ],
          }),
          { status: 200 },
        );
      }
      if (method === 'POST' && url.endsWith('/api/clipboard')) {
        const body = JSON.parse(String(init?.body || '{}'));
        return new Response(
          JSON.stringify({
            entry: {
              id: 'srv-2',
              text: body.text,
              deviceId: body.deviceId,
              deviceLabel: body.deviceLabel,
              deviceIcon: body.deviceIcon,
              source: body.source,
              pinned: false,
              createdAt: 6000,
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;

    const hydrated = await hydrateClipboardHistory({
      appMode: 'gateway',
      gatewayUrl: 'http://127.0.0.1:8090',
      authToken: 'tok',
    });
    expect(hydrated.map((e) => e.id)).toEqual(['srv-1']);

    const saved = await recordClipboardEntry({
      text: 'from-browser',
      deviceId: 'browser-macos',
      deviceLabel: 'Mac Browser',
      source: 'paste',
    });
    expect(saved?.id).toBe('srv-2');

    const persisted = JSON.parse(storage.getItem(CLIPBOARD_STORAGE_KEY) || '[]') as ClipboardEntry[];
    expect(persisted.map((e) => e.id)).toEqual(['srv-2', 'srv-1']);
    expect(requests).toEqual([
      { url: 'http://127.0.0.1:8090/api/clipboard', method: 'GET' },
      { url: 'http://127.0.0.1:8090/api/clipboard', method: 'POST' },
    ]);
  });
});
