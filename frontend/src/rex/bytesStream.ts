/**
 * Native `rex.data.bytes.v1` binary WebSocket transfer client.
 *
 * Implements Rex's binary data-stream framing for file downloads and uploads:
 *  - Subprotocol: `rex.data.bytes.v1`
 *  - HELLO:   17 bytes = [0x01, ...16-byte ticket decoded from base64url]
 *  - WELCOME: 32 bytes = [0x81, ...31 bytes]
 *  - REJECT:  >=2 bytes = [0x82, reason_code, ...]
 *  - Data:    arbitrary non-empty binary WebSocket frames
 *  - EOF:     0-byte binary WebSocket frame (or normal WS close 1000)
 */

import { toDirectRexWebSocketUrl, toWebSocketUrl } from '../config';
import type { RexControlClient } from './controlClient';
import type { DownloadBeginResult } from './types';

const UPLOAD_CHUNK_BYTES = 64 * 1024;

export interface UploadFileInput {
  name: string;
  size: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export interface DownloadTerminalFileOptions {
  hostId: string;
  sessionId: string;
  blockId: string;
  path: string;
  gatewayUrl: string;
  authToken: string;
  control: RexControlClient;
  directEndpoint?: string;
  ifNoneMatch?: string;
  onProgress?: (loaded: number, total: number) => void;
}

export interface DownloadTerminalFileResult {
  bytes: Uint8Array;
  meta: DownloadBeginResult;
}

export interface UploadProgressEvent {
  fileIndex: number;
  fileCount: number;
  fileName: string;
  loaded: number;
  total: number;
}

export interface UploadTerminalFilesOptions {
  hostId: string;
  sessionId: string;
  blockId: string;
  files: ReadonlyArray<UploadFileInput> | FileList;
  gatewayUrl: string;
  authToken: string;
  control: RexControlClient;
  directEndpoint?: string;
  onProgress?: (progress: UploadProgressEvent) => void;
}

export function decodeBase64Url(str: string): Uint8Array {
  const b64 = str.trim().replace(/-/g, '+').replace(/_/g, '/');
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(b64 + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function generateUuidV4(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function encodeHelloFrame(ticket: string): Uint8Array {
  const ticketBytes = decodeBase64Url(ticket);
  if (ticketBytes.length !== 16) {
    throw new Error(`Invalid Rex data ticket length: expected 16 bytes, got ${ticketBytes.length}`);
  }
  const frame = new Uint8Array(17);
  frame[0] = 0x01;
  frame.set(ticketBytes, 1);
  return frame;
}

export function isWelcomeFrame(bytes: Uint8Array): boolean {
  return bytes.length === 32 && bytes[0] === 0x81;
}

export function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0].slice();
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function resolveDataWsUrl(
  hostId: string,
  gatewayUrl: string,
  authToken: string,
  directEndpoint?: string,
  control?: RexControlClient,
): string {
  const direct = directEndpoint?.trim() || control?.getDirectEndpoint?.() || undefined;
  return direct
    ? toDirectRexWebSocketUrl(direct, '/api/data')
    : toWebSocketUrl(gatewayUrl, `/ws/hosts/${encodeURIComponent(hostId)}/data`, authToken);
}

function rejectReasonMessage(bytes: Uint8Array): string {
  const reason = bytes.length >= 2 ? `0x${bytes[1].toString(16)}` : 'unknown';
  return `Rex bytes stream handshake rejected (${reason})`;
}

export async function downloadTerminalFile(
  opts: DownloadTerminalFileOptions,
): Promise<DownloadTerminalFileResult> {
  const {
    hostId,
    sessionId,
    blockId,
    path,
    gatewayUrl,
    authToken,
    control,
    directEndpoint,
    ifNoneMatch,
    onProgress,
  } = opts;

  const ref = `download:${generateUuidV4()}`;
  const meta = await control.downloadBegin(sessionId, blockId, ref, path, ifNoneMatch);
  if (!meta.ticket) {
    if (meta.not_modified) {
      return { bytes: new Uint8Array(0), meta };
    }
    throw new Error('Download did not return a data ticket');
  }

  const helloFrame = encodeHelloFrame(meta.ticket);
  const url = resolveDataWsUrl(hostId, gatewayUrl, authToken, directEndpoint, control);

  return new Promise<DownloadTerminalFileResult>((resolve, reject) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, ['rex.data.bytes.v1']);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    ws.binaryType = 'arraybuffer';

    let settled = false;
    let awaitingWelcome = true;
    const chunks: Uint8Array[] = [];
    let loaded = 0;

    const finishOk = () => {
      if (settled) return;
      settled = true;
      resolve({ bytes: concatChunks(chunks), meta });
      try {
        ws.close(1000, 'eof');
      } catch {
        // ignore close errors
      }
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
      try {
        ws.close(1000, 'error');
      } catch {
        // ignore close errors
      }
    };

    ws.onopen = () => {
      try {
        ws.send(helloFrame);
      } catch (err) {
        finishErr(err instanceof Error ? err : new Error(String(err)));
      }
    };

    ws.onmessage = (ev) => {
      if (settled) return;
      const bytes = toUint8Array(ev.data);
      if (!bytes) return;

      if (awaitingWelcome) {
        awaitingWelcome = false;
        if (isWelcomeFrame(bytes)) {
          return;
        }
        if (bytes.length >= 1 && bytes[0] === 0x82) {
          finishErr(new Error(rejectReasonMessage(bytes)));
          return;
        }
        finishErr(new Error('Unexpected Rex bytes stream WELCOME frame'));
        return;
      }

      if (bytes.length === 0) {
        finishOk();
        return;
      }

      chunks.push(bytes);
      loaded += bytes.length;
      onProgress?.(loaded, meta.size);
    };

    ws.onerror = () => {
      // onclose handles rejection with the close code
    };

    ws.onclose = (ev) => {
      if (settled) return;
      if (!awaitingWelcome && ev.code === 1000) {
        settled = true;
        resolve({ bytes: concatChunks(chunks), meta });
        return;
      }
      const detail = ev.reason || `code ${ev.code}`;
      finishErr(new Error(`Download stream closed before EOF (${detail})`));
    };
  });
}

async function uploadSingleFile(opts: {
  url: string;
  ticket: string;
  file: UploadFileInput;
  fileIndex: number;
  fileCount: number;
  onProgress?: (progress: UploadProgressEvent) => void;
}): Promise<void> {
  const { url, ticket, file, fileIndex, fileCount, onProgress } = opts;
  const helloFrame = encodeHelloFrame(ticket);

  return new Promise<void>((resolve, reject) => {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, ['rex.data.bytes.v1']);
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    ws.binaryType = 'arraybuffer';

    let settled = false;
    let awaitingWelcome = true;
    let eofSent = false;

    const finishOk = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
      try {
        ws.close(1000, 'error');
      } catch {
        // ignore close errors
      }
    };

    ws.onopen = () => {
      try {
        ws.send(helloFrame);
      } catch (err) {
        finishErr(err instanceof Error ? err : new Error(String(err)));
      }
    };

    ws.onmessage = (ev) => {
      if (settled || !awaitingWelcome) return;
      const bytes = toUint8Array(ev.data);
      if (!bytes) return;

      awaitingWelcome = false;
      if (bytes.length >= 1 && bytes[0] === 0x82) {
        finishErr(new Error(rejectReasonMessage(bytes)));
        return;
      }
      if (!isWelcomeFrame(bytes)) {
        finishErr(new Error('Unexpected Rex bytes stream WELCOME frame'));
        return;
      }

      void (async () => {
        try {
          const arrayBuffer = await file.arrayBuffer();
          if (settled) return;
          const payload = new Uint8Array(arrayBuffer);
          const total = payload.length;

          if (total === 0) {
            onProgress?.({
              fileIndex,
              fileCount,
              fileName: file.name,
              loaded: 0,
              total: 0,
            });
          } else {
            let sent = 0;
            for (let offset = 0; offset < total; offset += UPLOAD_CHUNK_BYTES) {
              if (settled) return;
              const end = Math.min(offset + UPLOAD_CHUNK_BYTES, total);
              ws.send(payload.subarray(offset, end));
              sent = end;
              onProgress?.({
                fileIndex,
                fileCount,
                fileName: file.name,
                loaded: sent,
                total,
              });
            }
          }

          if (settled) return;
          ws.send(new Uint8Array(0));
          eofSent = true;
        } catch (err) {
          finishErr(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    };

    ws.onerror = () => {
      // onclose handles rejection with the close code
    };

    ws.onclose = (ev) => {
      if (settled) return;
      if (!awaitingWelcome && eofSent && ev.code === 1000) {
        finishOk();
        return;
      }
      const detail = ev.reason || `code ${ev.code}`;
      finishErr(new Error(`Upload stream closed unexpectedly (${detail})`));
    };
  });
}

export async function uploadTerminalFiles(opts: UploadTerminalFilesOptions): Promise<void> {
  const {
    hostId,
    sessionId,
    blockId,
    files,
    gatewayUrl,
    authToken,
    control,
    directEndpoint,
    onProgress,
  } = opts;

  const fileList = Array.from(files);
  if (fileList.length === 0) return;

  const batch = fileList.length > 1 ? generateUuidV4() : undefined;
  const url = resolveDataWsUrl(hostId, gatewayUrl, authToken, directEndpoint, control);

  for (let i = 0; i < fileList.length; i++) {
    const file = fileList[i];
    const begin = await control.uploadBegin(sessionId, blockId, {
      ref: `upload:${generateUuidV4()}`,
      name: file.name,
      size: file.size,
      ...(batch ? { batch, index: i, count: fileList.length } : {}),
    });
    if (!begin?.ticket) {
      throw new Error(`Upload did not return a data ticket for ${file.name}`);
    }
    await uploadSingleFile({
      url,
      ticket: begin.ticket,
      file,
      fileIndex: i,
      fileCount: fileList.length,
      onProgress,
    });
  }
}
