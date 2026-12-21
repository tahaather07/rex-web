// @ts-ignore - bun:test types are provided at runtime by Bun
import { afterEach, describe, expect, test } from 'bun:test';
import { RexTerminalStream, type RexStreamControlMsg } from './terminalStream';
import type { RexControlClient } from './controlClient';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  binaryType = 'blob';
  sent: Uint8Array[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: ArrayBuffer }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;

  constructor(
    public url: string,
    public protocols?: string[],
  ) {
    FakeWebSocket.instances.push(this);
  }

  send(data: Uint8Array): void {
    this.sent.push(data);
  }

  close(_code?: number, _reason?: string): void {
    // noop
  }

  emitBinary(bytes: Uint8Array): void {
    const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    this.onmessage?.({ data: ab as ArrayBuffer });
  }
}

function makeWelcomeFrame(nonce: bigint): Uint8Array {
  const frame = new Uint8Array(32);
  frame[0] = 0x81;
  for (let i = 1; i < 17; i++) frame[i] = i;
  const dv = new DataView(frame.buffer);
  dv.setUint32(20, 30000, true);
  dv.setBigUint64(24, nonce, true);
  return frame;
}

function makeApc(nonce: bigint, msg: RexStreamControlMsg): Uint8Array {
  return encoder.encode(`\x1b_rex1;${nonce.toString()};${JSON.stringify(msg)}\x1b\\`);
}

function concatAll(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

const origWebSocket = globalThis.WebSocket;
const origWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  FakeWebSocket.instances = [];
  globalThis.WebSocket = origWebSocket;
  (globalThis as { window?: unknown }).window = origWindow;
});

function installGlobals(): void {
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  (globalThis as { window?: unknown }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
}

describe('RexTerminalStream in-band ordering', () => {
  test('emits data and resize APC control messages in exact byte order within a single chunk', async () => {
    installGlobals();
    const nonce = 123456789n;
    const events: Array<string> = [];

    const control = {
      getDirectEndpoint: () => undefined,
      formatTerminalVt: async () => 'HYDRATE_VT',
    } as unknown as RexControlClient;

    // 16-byte ticket base64url encoded ("0123456789abcdef")
    const ticket = btoa('0123456789abcdef').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

    const stream = new RexTerminalStream({
      hostId: 'host-1',
      sessionId: 'sess-1',
      blockId: 'blk-1',
      gatewayUrl: 'http://localhost:8080',
      token: 'tok',
      control,
      initialTicket: ticket,
      callbacks: {
        onHydrate: (vt, cols, rows) => {
          events.push(`hydrate:${vt}:${cols}x${rows}`);
        },
        onData: (bytes) => {
          events.push(`data:${decoder.decode(bytes)}`);
        },
        onControl: (msg) => {
          if (msg.type === 'resize') {
            events.push(`resize:${msg.cols}x${msg.rows}`);
          } else if (msg.type === 'child_exited') {
            events.push(`exit:${msg.exit_code}`);
          } else {
            events.push(`control:${msg.type}`);
          }
        },
      },
    });

    stream.start();
    const ws = FakeWebSocket.instances[0];
    expect(ws).toBeDefined();
    ws.onopen?.();
    ws.emitBinary(makeWelcomeFrame(nonce));

    // Snapshot prefix + initial resize triggers hydration
    ws.emitBinary(
      concatAll([
        encoder.encode('GHOSTSNP\x00\x01\x02binary-snapshot-bytes'),
        makeApc(nonce, { type: 'resize', cols: 80, rows: 24 }),
      ]),
    );

    // Wait for hydration promise to settle
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual(['hydrate:HYDRATE_VT:80x24']);

    // Now send interleaved data + resize + data + resize + data + child_exited in ONE chunk
    ws.emitBinary(
      concatAll([
        encoder.encode('BEFORE_RESIZE_1'),
        makeApc(nonce, { type: 'resize', cols: 120, rows: 40 }),
        encoder.encode('BETWEEN_RESIZES'),
        makeApc(nonce, { type: 'resize', cols: 100, rows: 30 }),
        encoder.encode('AFTER_RESIZE_2'),
        makeApc(nonce, { type: 'child_exited', exit_code: 0 }),
      ]),
    );

    expect(events).toEqual([
      'hydrate:HYDRATE_VT:80x24',
      'data:BEFORE_RESIZE_1',
      'resize:120x40',
      'data:BETWEEN_RESIZES',
      'resize:100x30',
      'data:AFTER_RESIZE_2',
      'exit:0',
    ]);

    stream.close();
  });

  test('buffers both data and subsequent control messages in strict FIFO order during hydration', async () => {
    installGlobals();
    const nonce = 987654321n;
    const events: Array<string> = [];

    let resolveHydrate!: (vt: string) => void;
    const control = {
      getDirectEndpoint: () => undefined,
      formatTerminalVt: () =>
        new Promise<string>((resolve) => {
          resolveHydrate = resolve;
        }),
    } as unknown as RexControlClient;

    const ticket = btoa('0123456789abcdef').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

    const stream = new RexTerminalStream({
      hostId: 'host-1',
      sessionId: 'sess-1',
      blockId: 'blk-1',
      gatewayUrl: 'http://localhost:8080',
      token: 'tok',
      control,
      initialTicket: ticket,
      callbacks: {
        onHydrate: (vt, cols, rows) => {
          events.push(`hydrate:${vt}:${cols}x${rows}`);
        },
        onData: (bytes) => {
          events.push(`data:${decoder.decode(bytes)}`);
        },
        onControl: (msg) => {
          if (msg.type === 'resize') {
            events.push(`resize:${msg.cols}x${msg.rows}`);
          } else {
            events.push(`control:${msg.type}`);
          }
        },
      },
    });

    stream.start();
    const ws = FakeWebSocket.instances[0];
    ws.onopen?.();
    ws.emitBinary(makeWelcomeFrame(nonce));

    // Snapshot + initial resize + live data + second resize + more data all arrive BEFORE formatTerminalVt resolves
    ws.emitBinary(
      concatAll([
        encoder.encode('GHOSTSNP_HEADER'),
        makeApc(nonce, { type: 'resize', cols: 80, rows: 24 }),
        encoder.encode('OLD_GRID_BYTES'),
        makeApc(nonce, { type: 'resize', cols: 132, rows: 43 }),
        encoder.encode('NEW_GRID_BYTES'),
      ]),
    );

    // Nothing emitted yet while hydrating
    expect(events).toEqual([]);

    // Resolve hydration -> hydrate runs first, then buffered items flush in exact FIFO order
    resolveHydrate('SNAP_VT');
    await new Promise((r) => setTimeout(r, 10));

    expect(events).toEqual([
      'hydrate:SNAP_VT:80x24',
      'data:OLD_GRID_BYTES',
      'resize:132x43',
      'data:NEW_GRID_BYTES',
    ]);

    stream.close();
  });

  test('preserves exact order when APC sequences are split across arbitrary byte boundaries', async () => {
    installGlobals();
    const nonce = 42n;
    const events: Array<string> = [];

    const control = {
      getDirectEndpoint: () => undefined,
      formatTerminalVt: async () => '',
    } as unknown as RexControlClient;

    const ticket = btoa('0123456789abcdef').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

    const stream = new RexTerminalStream({
      hostId: 'host-1',
      sessionId: 'sess-1',
      blockId: 'blk-1',
      gatewayUrl: 'http://localhost:8080',
      token: 'tok',
      control,
      initialTicket: ticket,
      callbacks: {
        onHydrate: (_vt, cols, rows) => {
          events.push(`hydrate:${cols}x${rows}`);
        },
        onData: (bytes) => {
          const text = decoder.decode(bytes);
          const prev = events[events.length - 1];
          if (prev?.startsWith('data:')) {
            events[events.length - 1] = prev + text;
          } else {
            events.push(`data:${text}`);
          }
        },
        onControl: (msg) => {
          if (msg.type === 'resize') {
            events.push(`resize:${msg.cols}x${msg.rows}`);
          }
        },
      },
    });

    stream.start();
    const ws = FakeWebSocket.instances[0];
    ws.onopen?.();
    ws.emitBinary(makeWelcomeFrame(nonce));
    ws.emitBinary(
      concatAll([
        encoder.encode('GHOSTSNP'),
        makeApc(nonce, { type: 'resize', cols: 80, rows: 24 }),
      ]),
    );
    await new Promise((r) => setTimeout(r, 10));

    // Stream 1 byte at a time across prefix, JSON payload, and ESC \ terminator
    const payload = concatAll([
      encoder.encode('PART_A'),
      makeApc(nonce, { type: 'resize', cols: 111, rows: 33 }),
      encoder.encode('PART_B'),
    ]);
    for (let i = 0; i < payload.length; i++) {
      ws.emitBinary(payload.subarray(i, i + 1));
    }

    expect(events).toEqual([
      'hydrate:80x24',
      'data:PART_A',
      'resize:111x33',
      'data:PART_B',
    ]);

    stream.close();
  });
});
