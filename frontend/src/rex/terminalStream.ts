/**
 * Native `rex.data.terminal.v1` binary WebSocket stream client.
 *
 * Implements the exact Rex Data Connection specification:
 *  - HELLO:  17 bytes = [0x01, ...16-byte ticket decoded from base64url]
 *  - RESUME: 25 bytes = [0x02, ...16-byte reconnect token, u64le bytes_received]
 *  - WELCOME: 32 bytes = [0x81, ...16-byte reconnect token, 3 zero bytes, u32le resume_ms, u64le nonce]
 *  - REJECT: 2 bytes = [0x82, reason_code]
 *
 * Initial Snapshot Boundary:
 *  - Rex begins every terminal stream with a Ghostty binary snapshot (`GHOSTSNP...`),
 *    immediately followed by an authenticated APC control message:
 *      ESC _ rex1;<nonce>;{"type":"resize",...} ESC \
 *  - We deterministically skip the `GHOSTSNP` binary prefix up to `ESC _ rex1;<nonce>;`,
 *    hydrate the existing screen + scrollback via `com.superlogical.terminal.format(vt)`,
 *    and then stream every raw PTY byte live into xterm.js while cleanly extracting
 *    authenticated `rex1;<nonce>;<json>` control messages (`resize`, `theme`, `child_exited`).
 */

import { toDirectRexWebSocketUrl, toWebSocketUrl } from '../config';
import type { RexControlClient } from './controlClient';

export interface RexResizeMsg {
  type: 'resize';
  cols: number;
  rows: number;
  cell_width_px?: number;
  cell_height_px?: number;
  owner?: string | null;
}

export interface RexThemeMsg {
  type: 'theme';
  foreground?: string;
  background?: string;
  cursor?: string;
  scheme?: 'light' | 'dark';
  palette?: string[];
}

export interface RexChildExitedMsg {
  type: 'child_exited';
  exit_code: number;
}

export type RexStreamControlMsg = RexResizeMsg | RexThemeMsg | RexChildExitedMsg;

type StreamItem =
  | { kind: 'data'; bytes: Uint8Array }
  | { kind: 'control'; msg: RexStreamControlMsg };

export interface RexTerminalStreamCallbacks {
  onHydrate?: (vtContent: string, initialCols?: number, initialRows?: number) => void;
  onData: (bytes: Uint8Array) => void;
  onControl?: (msg: RexStreamControlMsg) => void;
  onStateChange?: (state: 'connecting' | 'streaming' | 'resuming' | 'closed' | 'error', detail?: string) => void;
}

function decodeBase64Url(str: string): Uint8Array {
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function findSequence(haystack: Uint8Array, needle: Uint8Array, start = 0): number {
  const limit = haystack.length - needle.length;
  if (limit < start) return -1;
  outer: for (let i = start; i <= limit; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');
const ST_BYTES = new Uint8Array([0x1b, 0x5c]); // ESC \

export class RexTerminalStream {
  private hostId: string;
  private sessionId: string;
  private blockId: string;
  private gatewayUrl: string;
  private token: string;
  private directEndpoint?: string;
  private control: RexControlClient;
  private callbacks: RexTerminalStreamCallbacks;

  private ws: WebSocket | null = null;
  private initialTicket: string | null;
  private reconnectToken: Uint8Array | null = null;
  private channelNonce: bigint = 0n;
  private apcPrefixBytes: Uint8Array = new Uint8Array(0);
  private streamBytesReceived: bigint = 0n;

  private awaitingWelcome = true;
  private pastSnapshot = false;
  private snapshotTail = new Uint8Array(0);
  private parseCarry = new Uint8Array(0);

  private hydrating = false;
  private hydrated = false;
  private initialResizeSeen = false;
  private hydrationFallbackTimer: number | null = null;
  private bufferedItems: StreamItem[] = [];

  private closedByUser = false;
  private retryTimer: number | null = null;
  private retryAttempt = 0;

  constructor(opts: {
    hostId: string;
    sessionId: string;
    blockId: string;
    gatewayUrl: string;
    token: string;
    directEndpoint?: string;
    control: RexControlClient;
    initialTicket?: string;
    callbacks: RexTerminalStreamCallbacks;
  }) {
    this.hostId = opts.hostId;
    this.sessionId = opts.sessionId;
    this.blockId = opts.blockId;
    this.gatewayUrl = opts.gatewayUrl;
    this.token = opts.token;
    this.directEndpoint = opts.directEndpoint?.trim() || opts.control.getDirectEndpoint() || undefined;
    this.control = opts.control;
    this.initialTicket = opts.initialTicket ?? null;
    this.callbacks = opts.callbacks;
  }

  start(): void {
    this.closedByUser = false;
    void this.connectInternal(false);
  }

  close(): void {
    this.closedByUser = true;
    this.clearHydrationFallback();
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'client closed');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.callbacks.onStateChange?.('closed');
  }

  private clearHydrationFallback(): void {
    if (this.hydrationFallbackTimer !== null) {
      window.clearTimeout(this.hydrationFallbackTimer);
      this.hydrationFallbackTimer = null;
    }
  }

  private async connectInternal(isResume: boolean): Promise<void> {
    if (this.closedByUser) return;
    this.callbacks.onStateChange?.(isResume ? 'resuming' : 'connecting');

    let handshakeFrame: Uint8Array;
    if (isResume && this.reconnectToken && this.streamBytesReceived > 0n) {
      // 25-byte RESUME: 0x02 + 16-byte token + u64le bytes_received
      handshakeFrame = new Uint8Array(25);
      handshakeFrame[0] = 0x02;
      handshakeFrame.set(this.reconnectToken, 1);
      const dv = new DataView(handshakeFrame.buffer);
      dv.setBigUint64(17, this.streamBytesReceived, true);
    } else {
      isResume = false;
      this.reconnectToken = null;
      this.streamBytesReceived = 0n;
      this.pastSnapshot = false;
      this.snapshotTail = new Uint8Array(0);
      this.parseCarry = new Uint8Array(0);
      this.hydrating = false;
      this.hydrated = false;
      this.initialResizeSeen = false;
      this.clearHydrationFallback();
      this.bufferedItems = [];

      let ticketStr = this.initialTicket;
      this.initialTicket = null;
      if (!ticketStr) {
        try {
          const t = await this.control.requestDataTicket(this.sessionId, this.blockId);
          ticketStr = t.ticket;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.callbacks.onStateChange?.('error', msg);
          this.scheduleRetry(false);
          return;
        }
      }
      if (this.closedByUser) return;

      const ticketBytes = decodeBase64Url(ticketStr);
      if (ticketBytes.length !== 16) {
        this.callbacks.onStateChange?.('error', 'Invalid Rex data ticket length');
        return;
      }
      // 17-byte HELLO: 0x01 + 16-byte ticket
      handshakeFrame = new Uint8Array(17);
      handshakeFrame[0] = 0x01;
      handshakeFrame.set(ticketBytes, 1);
    }

    const url = this.directEndpoint
      ? toDirectRexWebSocketUrl(this.directEndpoint, '/api/data')
      : toWebSocketUrl(this.gatewayUrl, `/ws/hosts/${encodeURIComponent(this.hostId)}/data`, this.token);
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, ['rex.data.terminal.v1']);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onStateChange?.('error', msg);
      this.scheduleRetry(false);
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.awaitingWelcome = true;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      ws.send(handshakeFrame);
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws || !(ev.data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(ev.data);

      if (this.awaitingWelcome) {
        this.awaitingWelcome = false;
        if (bytes.length === 32 && bytes[0] === 0x81) {
          this.reconnectToken = bytes.slice(1, 17);
          const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          this.channelNonce = dv.getBigUint64(24, true);
          this.apcPrefixBytes = textEncoder.encode(`\x1b_rex1;${this.channelNonce.toString()};`);
          this.retryAttempt = 0;
          this.callbacks.onStateChange?.('streaming');

          if (!isResume) {
            // Wait for GHOSTSNP + first `resize` APC so hydration matches the exact server grid,
            // with a 6000ms safety fallback so high-RTT resumes never replay wide VT into 80x24.
            this.clearHydrationFallback();
            this.hydrationFallbackTimer = window.setTimeout(() => {
              this.hydrationFallbackTimer = null;
              if (!this.closedByUser && !this.hydrating && !this.hydrated) {
                this.startHydration();
              }
            }, 6000);
          }
          return;
        }
        if (bytes.length >= 2 && bytes[0] === 0x82) {
          const reason = bytes[1];
          this.callbacks.onStateChange?.('error', `Data handshake rejected (0x${reason.toString(16)})`);
          // Rejected RESUME -> fall back to fresh HELLO with new ticket
          if (isResume) {
            this.reconnectToken = null;
          }
          return;
        }
        this.callbacks.onStateChange?.('error', 'Unexpected data WELCOME frame');
        return;
      }

      // Every byte after WELCOME counts toward RESUME byte offset
      this.streamBytesReceived += BigInt(bytes.length);
      this.processStreamChunk(bytes);
    };

    ws.onclose = (ev) => {
      if (this.ws === ws) this.ws = null;
      if (this.closedByUser) return;
      if (ev.code === 4000) {
        // Block closed permanently
        this.callbacks.onStateChange?.('closed', 'Block closed');
        return;
      }
      const canResume = Boolean(this.reconnectToken && this.streamBytesReceived > 0n && ev.code !== 1013);
      this.scheduleRetry(canResume);
    };
  }

  private emitItem(item: StreamItem): void {
    if (item.kind === 'data' && item.bytes.length === 0) return;
    if (!this.hydrated) {
      this.bufferedItems.push(item);
      return;
    }
    if (item.kind === 'data') {
      this.callbacks.onData(item.bytes);
    } else {
      this.callbacks.onControl?.(item.msg);
    }
  }

  private flushBufferedItems(dropStaleData = false): void {
    if (this.bufferedItems.length === 0) return;
    const pending = this.bufferedItems;
    this.bufferedItems = [];
    for (const item of pending) {
      if (this.closedByUser) return;
      if (item.kind === 'data') {
        if (!dropStaleData) {
          this.callbacks.onData(item.bytes);
        }
      } else {
        this.callbacks.onControl?.(item.msg);
      }
    }
  }

  private startHydration(initialCols?: number, initialRows?: number): void {
    if (this.hydrating || this.hydrated) return;
    this.hydrating = true;
    this.clearHydrationFallback();
    void this.control
      .formatTerminalVt(this.sessionId, this.blockId)
      .then((vt) => {
        if (this.closedByUser) return;
        this.hydrating = false;
        this.hydrated = true;
        this.callbacks.onHydrate?.(vt, initialCols, initialRows);
        // `formatTerminalVt` reflects the live server buffer at response time, which is
        // NEWER than any data chunks buffered while the RPC was in flight. Replaying those
        // older ConPTY cursor-addressed patches on top of `vt` stamps stale text onto newer rows.
        // Always flush control messages (resize/theme/child_exited), but drop stale data bytes.
        this.flushBufferedItems(Boolean(vt));
      })
      .catch(() => {
        if (this.closedByUser) return;
        this.hydrating = false;
        this.hydrated = true;
        this.callbacks.onHydrate?.('', initialCols, initialRows);
        this.flushBufferedItems(false);
      });
  }

  private processStreamChunk(chunk: Uint8Array): void {
    if (!this.pastSnapshot) {
      // Combine with just enough tail to catch `ESC _ rex1;<nonce>;` across chunk boundaries
      const combined = concatBytes(this.snapshotTail, chunk);
      const markerIdx = findSequence(combined, this.apcPrefixBytes, 0);
      if (markerIdx === -1) {
        const keep = Math.min(combined.length, this.apcPrefixBytes.length);
        this.snapshotTail = combined.slice(combined.length - keep);
        return;
      }
      this.pastSnapshot = true;
      this.snapshotTail = new Uint8Array(0);
      const liveStart = combined.slice(markerIdx);
      this.extractApcAndEmit(liveStart);
      return;
    }

    this.extractApcAndEmit(chunk);
  }

  private extractApcAndEmit(chunk: Uint8Array): void {
    const data = concatBytes(this.parseCarry, chunk);
    this.parseCarry = new Uint8Array(0);

    let cursor = 0;
    const prefix = this.apcPrefixBytes;

    while (cursor < data.length) {
      const idx = findSequence(data, prefix, cursor);
      if (idx === -1) {
        // Check if tail of `data` could be a partial prefix match
        let partialLen = 0;
        const maxCheck = Math.min(prefix.length - 1, data.length - cursor);
        for (let k = maxCheck; k >= 1; k--) {
          let match = true;
          for (let j = 0; j < k; j++) {
            if (data[data.length - k + j] !== prefix[j]) {
              match = false;
              break;
            }
          }
          if (match) {
            partialLen = k;
            break;
          }
        }
        const safeEnd = data.length - partialLen;
        if (safeEnd > cursor) {
          this.emitItem({ kind: 'data', bytes: data.slice(cursor, safeEnd) });
        }
        if (partialLen > 0) {
          this.parseCarry = data.slice(safeEnd);
        }
        break;
      }

      // Emit everything BEFORE the APC sequence first, preserving exact in-band byte order
      if (idx > cursor) {
        this.emitItem({ kind: 'data', bytes: data.slice(cursor, idx) });
      }

      // Find ESC \ terminator after prefix
      const jsonStart = idx + prefix.length;
      const stIdx = findSequence(data, ST_BYTES, jsonStart);
      if (stIdx === -1) {
        // Incomplete APC message; carry remainder to next chunk
        this.parseCarry = data.slice(idx);
        break;
      }

      const jsonBytes = data.slice(jsonStart, stIdx);
      try {
        const msg = JSON.parse(textDecoder.decode(jsonBytes)) as RexStreamControlMsg;
        if (
          msg.type === 'resize' &&
          !this.initialResizeSeen &&
          !this.hydrated &&
          !this.hydrating
        ) {
          this.initialResizeSeen = true;
          this.clearHydrationFallback();
          this.startHydration(msg.cols, msg.rows);
        } else {
          this.emitItem({ kind: 'control', msg });
        }
      } catch {
        // Ignore malformed control payload
      }
      cursor = stIdx + ST_BYTES.length;
    }
  }

  private scheduleRetry(canResume: boolean): void {
    if (this.closedByUser || this.retryTimer !== null) return;
    const delay = Math.min(8000, 400 * Math.pow(1.6, this.retryAttempt));
    this.retryAttempt += 1;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (!this.closedByUser) {
        void this.connectInternal(canResume);
      }
    }, delay);
  }
}
