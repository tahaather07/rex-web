// @ts-ignore - bun:test types are provided at runtime by Bun
import { afterEach, describe, expect, test } from 'bun:test';
import {
  concatChunks,
  downloadTerminalFile,
  encodeHelloFrame,
  isWelcomeFrame,
  uploadTerminalFiles,
} from './bytesStream';
import { isAutoWindowLabel, resolveWindowTitle, type RexControlClient } from './controlClient';
import { buildPortProxyUrl } from './api';
import type { DownloadBeginResult, UploadBeginResult } from './types';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function makeWelcomeFrame(): Uint8Array {
  const frame = new Uint8Array(32);
  frame[0] = 0x81;
  for (let i = 1; i < 32; i++) frame[i] = i;
  return frame;
}

class FakeBytesWebSocket {
  static instances: FakeBytesWebSocket[] = [];
  binaryType = 'blob';
  sent: Uint8Array[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;

  constructor(
    public url: string,
    public protocols?: string[],
  ) {
    FakeBytesWebSocket.instances.push(this);
  }

  send(data: Uint8Array): void {
    this.sent.push(new Uint8Array(data));
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
  }

  emitBinary(bytes: Uint8Array): void {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    this.onmessage?.({ data: ab as ArrayBuffer });
  }

  emitClose(code: number, reason = ''): void {
    this.onclose?.({ code, reason });
  }
}

const origWebSocket = globalThis.WebSocket;

afterEach(() => {
  FakeBytesWebSocket.instances = [];
  globalThis.WebSocket = origWebSocket;
});

describe('bytesStream pure helpers', () => {
  test('encodeHelloFrame builds 17-byte [0x01, ...16-byte ticket] from base64url', () => {
    const raw = new Uint8Array([0xfb, 0xff, 0x00, 0x10, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const ticket = toBase64Url(raw);
    expect(ticket).toMatch(/[-_]/); // exercises base64url chars

    const frame = encodeHelloFrame(ticket);
    expect(frame.length).toBe(17);
    expect(frame[0]).toBe(0x01);
    expect(Array.from(frame.slice(1))).toEqual(Array.from(raw));
  });

  test('encodeHelloFrame rejects tickets that do not decode to 16 bytes', () => {
    expect(() => encodeHelloFrame(toBase64Url(new Uint8Array([1, 2, 3])))).toThrow();
  });

  test('isWelcomeFrame recognizes 32-byte 0x81 WELCOME frames and rejects others', () => {
    expect(isWelcomeFrame(makeWelcomeFrame())).toBe(true);
    expect(isWelcomeFrame(new Uint8Array([0x82, 0x01]))).toBe(false);
    expect(isWelcomeFrame(new Uint8Array([0x81, 0x00]))).toBe(false);
    expect(isWelcomeFrame(new Uint8Array(32))).toBe(false);
  });

  test('concatChunks concatenates empty, single, and multiple chunks cleanly', () => {
    expect(concatChunks([]).length).toBe(0);
    const a = encoder.encode('hello ');
    const b = encoder.encode('rex');
    const c = encoder.encode('!');
    expect(decoder.decode(concatChunks([a]))).toBe('hello ');
    expect(decoder.decode(concatChunks([a, b, c]))).toBe('hello rex!');
  });
});

describe('downloadTerminalFile', () => {
  test('downloads multi-chunk file over rex.data.bytes.v1 and stops on 0-byte EOF', async () => {
    globalThis.WebSocket = FakeBytesWebSocket as unknown as typeof WebSocket;

    const ticketBytes = encoder.encode('0123456789abcdef');
    const ticket = toBase64Url(ticketBytes);
    let capturedRef = '';
    const meta: DownloadBeginResult = {
      ticket,
      expires_in_ms: 15000,
      path: '/tmp/notes.txt',
      name: 'notes.txt',
      size: 11,
      modified_at: '2026-12-18T00:00:00Z',
    };
    const control = {
      getDirectEndpoint: () => undefined,
      downloadBegin: async (_s: string, _b: string, ref: string, _path: string) => {
        capturedRef = ref;
        return meta;
      },
    } as unknown as RexControlClient;

    const progress: Array<[number, number]> = [];
    const promise = downloadTerminalFile({
      hostId: 'local-host',
      sessionId: 'sess-1',
      blockId: 'blk-1',
      path: '/tmp/notes.txt',
      gatewayUrl: 'http://localhost:8090',
      authToken: 'secret',
      control,
      onProgress: (loaded, total) => progress.push([loaded, total]),
    });

    await new Promise((r) => setTimeout(r, 0));
    expect(capturedRef.startsWith('download:')).toBe(true);
    const ws = FakeBytesWebSocket.instances[0];
    expect(ws).toBeDefined();
    expect(ws.protocols).toEqual(['rex.data.bytes.v1']);
    expect(ws.binaryType).toBe('arraybuffer');
    expect(ws.url).toBe('ws://localhost:8090/ws/hosts/local-host/data?token=secret');

    ws.onopen?.();
    expect(ws.sent.length).toBe(1);
    expect(ws.sent[0].length).toBe(17);
    expect(ws.sent[0][0]).toBe(0x01);

    ws.emitBinary(makeWelcomeFrame());
    ws.emitBinary(encoder.encode('hello '));
    ws.emitBinary(encoder.encode('world'));
    ws.emitBinary(new Uint8Array(0)); // EOF

    const res = await promise;
    expect(decoder.decode(res.bytes)).toBe('hello world');
    expect(res.meta).toEqual(meta);
    expect(progress).toEqual([
      [6, 11],
      [11, 11],
    ]);
  });

  test('returns empty bytes without opening WebSocket when not_modified is true', async () => {
    globalThis.WebSocket = FakeBytesWebSocket as unknown as typeof WebSocket;

    const meta: DownloadBeginResult = {
      not_modified: true,
      path: '/tmp/a.txt',
      name: 'a.txt',
      size: 100,
      modified_at: '2026-12-18T00:00:00Z',
    };
    const control = {
      getDirectEndpoint: () => undefined,
      downloadBegin: async () => meta,
    } as unknown as RexControlClient;

    const res = await downloadTerminalFile({
      hostId: 'host-1',
      sessionId: 's',
      blockId: 'b',
      path: '/tmp/a.txt',
      gatewayUrl: 'http://localhost:8090',
      authToken: '',
      control,
    });
    expect(res.bytes.length).toBe(0);
    expect(res.meta.not_modified).toBe(true);
    expect(FakeBytesWebSocket.instances.length).toBe(0);
  });

  test('rejects on 0x82 REJECT frame or non-1000 close before EOF', async () => {
    globalThis.WebSocket = FakeBytesWebSocket as unknown as typeof WebSocket;
    const ticket = toBase64Url(encoder.encode('abcdef0123456789'));
    const control = {
      getDirectEndpoint: () => undefined,
      downloadBegin: async (): Promise<DownloadBeginResult> => ({
        ticket,
        path: '/tmp/x',
        name: 'x',
        size: 10,
        modified_at: '2026-12-18T00:00:00Z',
      }),
    } as unknown as RexControlClient;

    const p1 = downloadTerminalFile({
      hostId: 'h',
      sessionId: 's',
      blockId: 'b',
      path: '/tmp/x',
      gatewayUrl: 'http://localhost:8090',
      authToken: '',
      control,
    });
    await new Promise((r) => setTimeout(r, 0));
    FakeBytesWebSocket.instances[0].onopen?.();
    FakeBytesWebSocket.instances[0].emitBinary(new Uint8Array([0x82, 0x03]));
    await expect(p1).rejects.toThrow(/rejected/i);

    const p2 = downloadTerminalFile({
      hostId: 'h',
      sessionId: 's',
      blockId: 'b',
      path: '/tmp/x',
      gatewayUrl: 'http://localhost:8090',
      authToken: '',
      control,
    });
    await new Promise((r) => setTimeout(r, 0));
    const ws2 = FakeBytesWebSocket.instances[1];
    ws2.onopen?.();
    ws2.emitBinary(makeWelcomeFrame());
    ws2.emitBinary(encoder.encode('part'));
    ws2.emitClose(1006, 'dropped');
    await expect(p2).rejects.toThrow(/dropped/);
  });
});

describe('uploadTerminalFiles', () => {
  test('uploads multiple files with shared batch UUID, 64 KiB chunking, and 0-byte EOF', async () => {
    globalThis.WebSocket = FakeBytesWebSocket as unknown as typeof WebSocket;

    const bigData = new Uint8Array(70_000);
    bigData.fill(0x61);
    const smallData = encoder.encode('hi');

    const beginCalls: Array<Record<string, unknown>> = [];
    const control = {
      getDirectEndpoint: () => 'wss://rex-mac.tail.ts.net',
      uploadBegin: async (
        _s: string,
        _b: string,
        opts: Record<string, unknown>,
      ): Promise<UploadBeginResult> => {
        beginCalls.push(opts);
        return {
          ticket: toBase64Url(encoder.encode('0123456789abcdef')),
          expires_in_ms: 15000,
        };
      },
    } as unknown as RexControlClient;

    const progressEvents: Array<{ fileIndex: number; loaded: number; total: number }> = [];
    const promise = uploadTerminalFiles({
      hostId: 'mac',
      sessionId: 's1',
      blockId: 'b1',
      files: [
        { name: 'big.bin', size: bigData.length, arrayBuffer: async () => bigData.buffer },
        { name: 'small.txt', size: smallData.length, arrayBuffer: async () => smallData.buffer },
      ],
      gatewayUrl: '',
      authToken: '',
      control,
      onProgress: (ev) =>
        progressEvents.push({ fileIndex: ev.fileIndex, loaded: ev.loaded, total: ev.total }),
    });

    // Drive first file WS
    await new Promise((r) => setTimeout(r, 0));
    const ws1 = FakeBytesWebSocket.instances[0];
    expect(ws1.url).toBe('wss://rex-mac.tail.ts.net/api/data');
    expect(ws1.protocols).toEqual(['rex.data.bytes.v1']);
    ws1.onopen?.();
    ws1.emitBinary(makeWelcomeFrame());
    await new Promise((r) => setTimeout(r, 5));
    // HELLO (17) + chunk1 (65536) + chunk2 (4464) + EOF (0)
    expect(ws1.sent.map((b) => b.length)).toEqual([17, 65536, 4464, 0]);
    ws1.emitClose(1000);

    // Drive second file WS
    await new Promise((r) => setTimeout(r, 5));
    const ws2 = FakeBytesWebSocket.instances[1];
    ws2.onopen?.();
    ws2.emitBinary(makeWelcomeFrame());
    await new Promise((r) => setTimeout(r, 5));
    expect(ws2.sent.map((b) => b.length)).toEqual([17, 2, 0]);
    ws2.emitClose(1000);

    await promise;

    expect(beginCalls.length).toBe(2);
    expect(typeof beginCalls[0].batch).toBe('string');
    expect(beginCalls[0].batch).toBe(beginCalls[1].batch);
    expect(beginCalls[0].index).toBe(0);
    expect(beginCalls[0].count).toBe(2);
    expect(beginCalls[1].index).toBe(1);
    expect(beginCalls[1].count).toBe(2);
    expect(progressEvents).toEqual([
      { fileIndex: 0, loaded: 65536, total: 70000 },
      { fileIndex: 0, loaded: 70000, total: 70000 },
      { fileIndex: 1, loaded: 2, total: 2 },
    ]);
  });

  test('returns immediately when files list is empty', async () => {
    globalThis.WebSocket = FakeBytesWebSocket as unknown as typeof WebSocket;
    let called = false;
    const control = {
      getDirectEndpoint: () => undefined,
      uploadBegin: async () => {
        called = true;
        return { ticket: '', expires_in_ms: 0 };
      },
    } as unknown as RexControlClient;

    await uploadTerminalFiles({
      hostId: 'h',
      sessionId: 's',
      blockId: 'b',
      files: [],
      gatewayUrl: 'http://localhost:8090',
      authToken: '',
      control,
    });
    expect(called).toBe(false);
    expect(FakeBytesWebSocket.instances.length).toBe(0);
  });
});

describe('window title resolution & port proxy URL', () => {
  test('isAutoWindowLabel detects empty and auto-generated hex labels', () => {
    expect(isAutoWindowLabel(undefined)).toBe(true);
    expect(isAutoWindowLabel('')).toBe(true);
    expect(isAutoWindowLabel('Window 1a2b')).toBe(true);
    expect(isAutoWindowLabel('window deadbeef')).toBe(true);
    expect(isAutoWindowLabel('Backend Dev')).toBe(false);
    expect(isAutoWindowLabel('Window 1')).toBe(false);
  });

  test('resolveWindowTitle follows exact priority order', () => {
    expect(
      resolveWindowTitle(
        { label: 'Custom Win' },
        { label: 'Custom Block' },
        { statusMessage: 'Building...', title: 'vim', processName: 'nvim' },
      ),
    ).toBe('Building...');

    expect(
      resolveWindowTitle(
        { label: 'Custom Win' },
        { label: 'Custom Block' },
        { title: 'vim', processName: 'nvim' },
      ),
    ).toBe('Custom Win');

    expect(
      resolveWindowTitle(
        { label: 'Window a1b2c3' },
        { label: 'Custom Block' },
        { title: '~/dev/rex-web', processName: 'zsh' },
      ),
    ).toBe('~/dev/rex-web');

    expect(
      resolveWindowTitle(
        { label: 'Window a1b2c3' },
        { label: 'Logs' },
        { processName: 'tail' },
      ),
    ).toBe('Logs');

    expect(
      resolveWindowTitle(
        { label: 'Window a1b2c3' },
        { label: 'shell' },
        { processName: 'node' },
      ),
    ).toBe('node');

    expect(resolveWindowTitle({ label: 'Window a1b2c3' }, { label: 'shell' }, undefined)).toBe(
      'Window a1b2c3',
    );
    expect(resolveWindowTitle({}, undefined, undefined)).toBe('Shell');
  });

  test('buildPortProxyUrl constructs gateway port proxy URLs with optional token and subpath', () => {
    expect(buildPortProxyUrl('https://gw.example.ts.net:8443/', 'local-host', 3000)).toBe(
      'https://gw.example.ts.net:8443/api/hosts/local-host/port/3000/',
    );
    expect(buildPortProxyUrl('', 'my host', 5173, 'tok123', 'dashboard?tab=1')).toBe(
      '/api/hosts/my%20host/port/5173/dashboard?tab=1&token=tok123',
    );
    expect(buildPortProxyUrl('http://127.0.0.1:8090', 'h1', 8080, 'abc')).toBe(
      'http://127.0.0.1:8090/api/hosts/h1/port/8080/?token=abc',
    );
  });
});
