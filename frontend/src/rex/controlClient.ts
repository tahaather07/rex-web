import { toDirectRexWebSocketUrl, toWebSocketUrl } from '../config';
import type {
  ConnectionState,
  DataTicket,
  DownloadBeginResult,
  ListDirResult,
  RexEventEnvelope,
  RexServerStatus,
  RexWelcome,
  SessionSummary,
  SessionView,
  TerminalBlockMeta,
  TerminalPort,
  UndoCloseResult,
  UploadBeginResult,
} from './types';

export function isAutoWindowLabel(label?: string): boolean {
  const trimmed = label?.trim() ?? '';
  if (!trimmed) return true;
  return /^Window [0-9a-f]{4,}$/i.test(trimmed);
}

export function resolveWindowTitle(
  win: { label?: string },
  primaryBlock: { label?: string } | undefined,
  meta: TerminalBlockMeta | undefined,
): string {
  const statusMessage = meta?.statusMessage?.trim();
  if (statusMessage) return statusMessage;

  const winLabel = win.label?.trim();
  if (winLabel && !isAutoWindowLabel(winLabel)) return winLabel;

  const metaTitle = meta?.title?.trim();
  if (metaTitle) return metaTitle;

  const blockLabel = primaryBlock?.label?.trim();
  if (blockLabel && blockLabel.toLowerCase() !== 'shell') return blockLabel;

  const processName = meta?.processName?.trim();
  if (processName) return processName;

  return winLabel || blockLabel || 'Shell';
}

interface RawTerminalPortsResponse {
  ports?: Array<{
    port: number;
    address?: string;
    protocol?: string;
    first_seen_at?: string;
    pid?: number;
    process_name?: string;
    processName?: string;
  }>;
  processes?:
    | Array<{ pid?: number; name?: string }>
    | Record<string, { name?: string } | string>;
}

function normalizeTerminalPorts(
  res: RawTerminalPortsResponse | undefined,
  extraProcesses?: Array<{ pid?: number; name?: string }>,
): TerminalPort[] {
  if (!res || !Array.isArray(res.ports)) return [];
  const pidMap = new Map<number, string>();
  if (Array.isArray(extraProcesses)) {
    for (const p of extraProcesses) {
      if (typeof p?.pid === 'number' && p.name) {
        pidMap.set(p.pid, p.name);
      }
    }
  }
  if (Array.isArray(res.processes)) {
    for (const p of res.processes) {
      if (typeof p?.pid === 'number' && p.name) {
        pidMap.set(p.pid, p.name);
      }
    }
  } else if (res.processes && typeof res.processes === 'object') {
    for (const [k, v] of Object.entries(res.processes)) {
      const pidNum = Number(k);
      const name = typeof v === 'string' ? v : v?.name;
      if (Number.isFinite(pidNum) && name) {
        pidMap.set(pidNum, name);
      }
    }
  }

  return res.ports
    .filter((p) => typeof p?.port === 'number')
    .map((p) => {
      const processName =
        p.processName ||
        p.process_name ||
        (typeof p.pid === 'number' ? pidMap.get(p.pid) : undefined);
      const item: TerminalPort = {
        port: p.port,
        address: p.address ?? '127.0.0.1',
        protocol: p.protocol ?? 'tcp',
      };
      if (p.first_seen_at !== undefined) item.first_seen_at = p.first_seen_at;
      if (p.pid !== undefined) item.pid = p.pid;
      if (processName) item.processName = processName;
      return item;
    });
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  sentAt: number;
  method: string;
}

export interface RexControlCallbacks {
  onStateChange?: (state: ConnectionState, error?: string) => void;
  onWelcome?: (welcome: RexWelcome) => void;
  onEvent?: (ev: RexEventEnvelope) => void;
  onRtt?: (rttMs: number) => void;
  onDirectFailed?: () => void;
}

function normalizeView(view: SessionView): SessionView {
  return {
    ...view,
    windows: Array.isArray(view.windows) ? view.windows : [],
  };
}

export interface RexControlClientOptions {
  directEndpoint?: string;
}

function stripOsc8Hyperlinks(vt: string): string {
  // ghostty-web@0.4.0's WASM hyperlink table throws `error.StringAllocOutOfMemory`
  // on dense agent/TUI snapshots and corrupts style/cell pages on resize/resync.
  // Stripping OSC 8 preserves all text, colors, scrollback, and modes; ghostty-web's
  // own LinkDetector still detects URLs directly from cell text.
  return vt.replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
}

export class RexControlClient {
  readonly hostId: string;
  private gatewayUrl: string;
  private token: string;
  private callbacks: RexControlCallbacks;
  private directEndpoint?: string;

  private ws: WebSocket | null = null;
  private reconnectToken: string | null = null;
  private clientId: string | null = null;
  private apiRevision = 31;
  private reqCounter = 0;
  private pending = new Map<string, PendingRequest>();
  private writeBuffers = new Map<string, { inFlight: boolean; pending: string }>();

  private closedByUser = false;
  private reconnectTimer: number | null = null;
  private reconnectAttempt = 0;
  private state: ConnectionState = 'disconnected';
  private readyPromise: Promise<RexWelcome> | null = null;
  private resolveReady: ((w: RexWelcome) => void) | null = null;
  private rejectReady: ((e: Error) => void) | null = null;
  private smoothedRttMs: number | null = null;
  private hasWelcomed = false;

  constructor(
    hostId: string,
    gatewayUrl: string,
    token: string,
    callbacks: RexControlCallbacks = {},
    options: RexControlClientOptions = {},
  ) {
    this.hostId = hostId;
    this.gatewayUrl = gatewayUrl;
    this.token = token;
    this.callbacks = callbacks;
    this.directEndpoint = options.directEndpoint?.trim() || undefined;
  }

  getDirectEndpoint(): string | undefined {
    return this.directEndpoint;
  }

  isDirect(): boolean {
    return Boolean(this.directEndpoint);
  }

  getClientId(): string | null {
    return this.clientId;
  }

  getApiRevision(): number {
    return this.apiRevision;
  }

  getState(): ConnectionState {
    return this.state;
  }

  private setState(next: ConnectionState, err?: string): void {
    this.state = next;
    this.callbacks.onStateChange?.(next, err);
  }

  connect(): Promise<RexWelcome> {
    this.closedByUser = false;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    return this.openSocket();
  }

  private openSocket(): Promise<RexWelcome> {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      if (this.readyPromise) return this.readyPromise;
    }

    this.setState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    this.readyPromise = new Promise<RexWelcome>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });

    const url = this.directEndpoint
      ? toDirectRexWebSocketUrl(this.directEndpoint, '/api/control')
      : toWebSocketUrl(this.gatewayUrl, `/ws/hosts/${encodeURIComponent(this.hostId)}/control`, this.token);
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, ['rex.control.v1']);
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      this.setState('error', e.message);
      this.rejectReady?.(e);
      this.scheduleReconnect();
      return this.readyPromise;
    }
    this.ws = ws;

    ws.onopen = () => {
      const hello: Record<string, unknown> = {
        type: 'hello',
        api_revision: 41,
        api_min_revision: 0,
        client: {
          kind: 'app',
          platform: 'web',
          name: 'Rex Web',
          version: '1.0.0',
        },
      };
      if (this.reconnectToken) {
        hello.reconnect_token = this.reconnectToken;
      }
      ws.send(JSON.stringify(hello));
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }

      const type = msg.type;
      if (type === 'welcome') {
        const welcome = msg as unknown as RexWelcome;
        this.hasWelcomed = true;
        this.reconnectAttempt = 0;
        if (welcome.client?.reconnect_token) {
          this.reconnectToken = welcome.client.reconnect_token;
        }
        if (welcome.client?.id) {
          this.clientId = welcome.client.id;
        }
        if (typeof welcome.api_revision === 'number') {
          this.apiRevision = welcome.api_revision;
        }
        this.setState('connected');
        this.callbacks.onWelcome?.(welcome);
        this.resolveReady?.(welcome);
        this.resolveReady = null;
        this.rejectReady = null;
        return;
      }

      if (type === 'response') {
        const id = String(msg.id ?? '');
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        const rawRtt = Math.max(1, Math.round(performance.now() - entry.sentAt));
        if (
          entry.method !== 'com.superlogical.terminal.format' &&
          entry.method !== 'session.bootstrap' &&
          entry.method !== 'session.attach'
        ) {
          this.smoothedRttMs =
            this.smoothedRttMs === null
              ? rawRtt
              : Math.round(this.smoothedRttMs * 0.7 + rawRtt * 0.3);
          this.callbacks.onRtt?.(this.smoothedRttMs);
        }
        const errObj = msg.error as { code?: string; message?: string; status?: number } | undefined;
        if (errObj) {
          const e = new Error(errObj.message || errObj.code || 'Rex API error');
          (e as Error & { code?: string; status?: number }).code = errObj.code;
          (e as Error & { code?: string; status?: number }).status = errObj.status;
          entry.reject(e);
        } else {
          entry.resolve(msg.payload);
        }
        return;
      }

      if (type === 'event') {
        this.callbacks.onEvent?.(msg as unknown as RexEventEnvelope);
      }
    };

    ws.onerror = () => {
      // onclose handles cleanup & reconnection
    };

    ws.onclose = (ev) => {
      if (this.ws === ws) {
        this.ws = null;
      }
      const reason = ev.reason || (ev.code === 1006 ? 'Connection closed' : `Closed (${ev.code})`);
      const err = new Error(reason);
      for (const [, p] of this.pending) {
        p.reject(err);
      }
      this.pending.clear();

      if (this.rejectReady) {
        this.rejectReady(err);
        this.rejectReady = null;
        this.resolveReady = null;
      }

      if (!this.closedByUser) {
        if (this.directEndpoint && !this.hasWelcomed && this.callbacks.onDirectFailed) {
          this.closedByUser = true;
          this.callbacks.onDirectFailed();
          return;
        }
        this.setState('reconnecting', reason);
        this.scheduleReconnect();
      } else {
        this.setState('disconnected');
      }
    };

    return this.readyPromise;
  }

  private scheduleReconnect(): void {
    if (this.closedByUser || this.reconnectTimer !== null) return;
    const delay = Math.min(10000, 600 * Math.pow(1.6, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.closedByUser) {
        void this.openSocket().catch(() => {});
      }
    }, delay);
  }

  disconnect(): void {
    this.closedByUser = true;
    this.writeBuffers.clear();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close(1000, 'client disconnect');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.setState('disconnected');
  }

  async call<T = Record<string, unknown>>(method: string, payload?: Record<string, unknown>): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      if (this.readyPromise) {
        await this.readyPromise;
      } else {
        throw new Error(`Host ${this.hostId} is not connected`);
      }
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`Host ${this.hostId} socket closed`);
    }

    const id = String(++this.reqCounter);
    const req: Record<string, unknown> = { type: 'request', id, method };
    if (payload !== undefined) req.payload = payload;

    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        sentAt: performance.now(),
        method,
      });
      try {
        this.ws!.send(JSON.stringify(req));
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * High-level Rex API helpers
   */

  async listRexHosts(): Promise<Array<Record<string, unknown>>> {
    const res = await this.call<
      { hosts?: Array<Record<string, unknown>> } | Array<Record<string, unknown>>
    >('hosts.list');
    if (Array.isArray(res)) return res;
    return Array.isArray(res?.hosts) ? res.hosts : [];
  }

  async bootstrap(attachSessionIds?: string[]): Promise<{
    serverStatus: RexServerStatus;
    sessions: SessionSummary[];
    attached: Array<{ session: SessionSummary; view: SessionView }>;
    dataTickets: DataTicket[];
  }> {
    const payload: Record<string, unknown> = {
      event_scope: 'all',
      data_tickets: [
        {
          creator_name: 'com.superlogical.terminal',
          data_ref_id: 'terminal',
          subprotocol: 'rex.data.terminal.v1',
        },
      ],
    };
    if (attachSessionIds && attachSessionIds.length > 0) {
      payload.attach_session_ids = attachSessionIds;
    }
    const res = await this.call<Record<string, unknown>>('session.bootstrap', payload);
    const attachAll = (res.attach_all as { sessions?: SessionSummary[] } | undefined) ?? {};
    const attachedRaw =
      (res.attached_sessions as Array<{ session: SessionSummary; view: SessionView }> | undefined) ?? [];
    const selectedRaw = res.selected_session as { session: SessionSummary; view: SessionView } | undefined;
    const attachedList: Array<{ session: SessionSummary; view: SessionView }> = [];
    const seen = new Set<string>();
    for (const item of attachedRaw) {
      if (item?.session?.session_id && item.view) {
        seen.add(item.session.session_id);
        attachedList.push({ session: item.session, view: normalizeView(item.view) });
      }
    }
    if (selectedRaw?.session?.session_id && selectedRaw.view && !seen.has(selectedRaw.session.session_id)) {
      attachedList.push({ session: selectedRaw.session, view: normalizeView(selectedRaw.view) });
    }
    const serverStatus = (res.server_status as RexServerStatus | undefined) ?? {};
    const dataTickets = (res.data_tickets as DataTicket[] | undefined) ?? [];
    return {
      serverStatus,
      sessions: attachAll.sessions ?? [],
      attached: attachedList,
      dataTickets,
    };
  }

  async attachSession(sessionId: string): Promise<SessionView> {
    const res = await this.call<{ client_id?: string; view?: SessionView } | SessionView>('session.attach', {
      session_id: sessionId,
    });
    const view =
      res && typeof res === 'object' && 'view' in res && res.view
        ? res.view
        : (res as SessionView);
    return normalizeView(view);
  }

  async getSessionView(sessionId: string): Promise<SessionView> {
    const view = await this.call<SessionView>('session.view', { session_id: sessionId });
    return normalizeView(view);
  }

  async createSession(label?: string): Promise<{ session_id: string }> {
    const payload: Record<string, unknown> = {
      initial_windows: [{ layout: { block: { flavor: 'com.superlogical.terminal.shell' } } }],
    };
    if (label && label.trim()) payload.label = label.trim();
    return this.call<{ session_id: string }>('session.create', payload);
  }

  async destroySession(sessionId: string, undoable = true): Promise<void> {
    const payload: Record<string, unknown> = { session_id: sessionId };
    if (undoable) payload.undoable = true;
    await this.call('session.destroy', payload);
  }

  async renameSession(sessionId: string, label: string): Promise<void> {
    await this.call('session.set_label', { session_id: sessionId, label });
  }

  async newWindow(sessionId: string, label?: string): Promise<Record<string, unknown>> {
    const payload: Record<string, unknown> = {
      session_id: sessionId,
      layout: { block: { flavor: 'com.superlogical.terminal.shell' } },
      focus: true,
    };
    if (label) payload.window_label = label;
    return this.call('session.new_window', payload);
  }

  async closeWindow(sessionId: string, windowId: string, undoable = true): Promise<void> {
    const payload: Record<string, unknown> = { session_id: sessionId, window_id: windowId };
    if (undoable) payload.undoable = true;
    await this.call('session.close_window', payload);
  }

  async focusWindow(sessionId: string, windowId: string): Promise<void> {
    await this.call('session.focus_window', { session_id: sessionId, window_id: windowId });
  }

  async newSplit(
    sessionId: string,
    targetBlockId: string,
    side: 'right' | 'left' | 'bottom' | 'top' = 'right',
  ): Promise<Record<string, unknown>> {
    const direction = side === 'left' || side === 'right' ? 'horizontal' : 'vertical';
    const rexSide = side === 'left' || side === 'top' ? 'before' : 'after';
    return this.call('session.new_split', {
      session_id: sessionId,
      anchor_id: targetBlockId,
      direction,
      side: rexSide,
      layout: { block: { flavor: 'com.superlogical.terminal.shell' } },
      focus: true,
    });
  }

  async closeBlock(sessionId: string, blockId: string, undoable = true): Promise<void> {
    const payload: Record<string, unknown> = { session_id: sessionId, block_id: blockId };
    if (undoable) payload.undoable = true;
    await this.call('block.close', payload);
  }

  async undoClose(): Promise<UndoCloseResult> {
    return this.call<UndoCloseResult>('client.undo_close', {});
  }

  async renameWindow(sessionId: string, windowId: string, label: string): Promise<void> {
    await this.call('session.set_window_label', {
      session_id: sessionId,
      window_id: windowId,
      label,
    });
  }

  async renameBlock(sessionId: string, blockId: string, label: string): Promise<void> {
    await this.call('session.set_block_label', {
      session_id: sessionId,
      block_id: blockId,
      label,
    });
  }

  async swapBlocks(sessionId: string, blockId: string, otherBlockId: string): Promise<void> {
    await this.call('session.swap_blocks', {
      session_id: sessionId,
      block_id: blockId,
      other_block_id: otherBlockId,
    });
  }

  async moveWindow(sessionId: string, windowId: string, beforeWindowId?: string): Promise<void> {
    const payload: Record<string, unknown> = { session_id: sessionId, window_id: windowId };
    if (beforeWindowId !== undefined) payload.before_window_id = beforeWindowId;
    await this.call('session.move_window', payload);
  }

  async transferWindow(sessionId: string, windowId: string, toSessionId: string): Promise<void> {
    await this.call('session.transfer_window', {
      session_id: sessionId,
      window_id: windowId,
      to_session_id: toSessionId,
    });
  }

  async focusDirection(sessionId: string, direction: 'left' | 'right' | 'up' | 'down'): Promise<void> {
    await this.call('session.focus_direction', { session_id: sessionId, direction });
  }

  async focusNextPane(sessionId: string): Promise<void> {
    await this.call('session.focus_next_pane', { session_id: sessionId });
  }

  async focusPreviousPane(sessionId: string): Promise<void> {
    await this.call('session.focus_previous_pane', { session_id: sessionId });
  }

  async focusNextWindow(sessionId: string): Promise<void> {
    await this.call('session.focus_next_window', { session_id: sessionId });
  }

  async focusPreviousWindow(sessionId: string): Promise<void> {
    await this.call('session.focus_previous_window', { session_id: sessionId });
  }

  async floatBlock(
    sessionId: string,
    blockId: string,
    bounds: [number, number, number, number],
  ): Promise<{ layer_id?: string }> {
    return this.call<{ layer_id?: string }>('session.float_block', {
      session_id: sessionId,
      block_id: blockId,
      bounds,
    });
  }

  async newFloatingLayer(
    sessionId: string,
    bounds: [number, number, number, number],
  ): Promise<Record<string, unknown>> {
    return this.call('session.new_layer', {
      session_id: sessionId,
      bounds,
      layout: { block: { flavor: 'com.superlogical.terminal.shell' } },
      focus: true,
    });
  }

  async resizeLayer(
    sessionId: string,
    layerId: string,
    bounds: [number, number, number, number],
  ): Promise<void> {
    await this.call('session.resize_layer', {
      session_id: sessionId,
      layer_id: layerId,
      bounds,
    });
  }

  async closeLayer(sessionId: string, layerId: string): Promise<void> {
    await this.call('session.close_layer', {
      session_id: sessionId,
      layer_id: layerId,
    });
  }

  async raiseLayer(sessionId: string, layerId: string): Promise<void> {
    await this.call('session.raise_layer', {
      session_id: sessionId,
      layer_id: layerId,
    });
  }

  async setLayerState(
    sessionId: string,
    layerId: string,
    state: 'normal' | 'minimized',
    focus?: boolean,
  ): Promise<void> {
    const payload: Record<string, unknown> = {
      session_id: sessionId,
      layer_id: layerId,
      state,
    };
    if (focus !== undefined) payload.focus = focus;
    await this.call('session.set_layer_state', payload);
  }

  async replyClientPerform(requestId: string, payload?: Record<string, unknown>): Promise<void> {
    const req: Record<string, unknown> = { request_id: requestId };
    if (payload !== undefined) req.payload = payload;
    await this.call('client.reply', req);
  }

  async focusBlock(sessionId: string, blockId: string): Promise<void> {
    await this.call('session.focus_block', { session_id: sessionId, block_id: blockId });
  }

  async zoomBlock(sessionId: string, blockId: string): Promise<void> {
    await this.call('session.zoom_block', { session_id: sessionId, block_id: blockId });
  }

  async ownBlock(sessionId: string, blockId: string): Promise<void> {
    await this.call('session.own_block', {
      session_id: sessionId,
      block_ids: [blockId],
      mode: 'take',
    });
  }

  async resizePane(
    sessionId: string,
    direction: 'horizontal' | 'vertical',
    beforeBlockId: string,
    afterBlockId: string,
    ratio: number,
  ): Promise<void> {
    await this.call('session.resize_pane', {
      session_id: sessionId,
      direction,
      before_block_id: beforeBlockId,
      after_block_id: afterBlockId,
      ratio: Math.min(0.9, Math.max(0.1, ratio)),
    });
  }

  async requestDataTicket(sessionId: string, blockId: string): Promise<DataTicket> {
    const res = await this.call<{ ticket: string; expires_in_ms?: number }>('data.connect', {
      session_id: sessionId,
      block_id: blockId,
      data_ref_id: 'terminal',
      subprotocol: 'rex.data.terminal.v1',
    });
    return {
      session_id: sessionId,
      block_id: blockId,
      data_ref_id: 'terminal',
      subprotocol: 'rex.data.terminal.v1',
      ticket: res.ticket,
      expires_in_ms: res.expires_in_ms,
    };
  }

  async callBlockMethod<T = Record<string, unknown>>(
    sessionId: string,
    blockId: string,
    method: string,
    args?: Record<string, unknown>,
  ): Promise<T> {
    const payload: Record<string, unknown> = { session_id: sessionId, block_id: blockId };
    if (args !== undefined) payload.args = args;
    return this.call<T>(method, payload);
  }

  /**
   * Zero-stall pipelined terminal input:
   * - Single printable characters, Enter, Backspace, Tab, Esc, and Arrow keys are dispatched
   *   via Rex's server-ordered `block.event` (`type: "key"`), which Rex executes in strict FIFO
   *   arrival order WITHOUT requiring the client to wait for previous round-trip ACKs!
   *   That cuts keystroke latency in half on WAN/Tailscale links and eliminates bursty stalls.
   * - Multi-character / escape / control sequences fall back to coalesced `com.superlogical.terminal.write`.
   */
  writeTerminal(sessionId: string, blockId: string, data: string): void {
    if (!data) return;

    // Fast pipelined path for single keys via server-ordered `block.event` (zero ACK stall!)
    const keyEvent = this.mapToOrderedKeyEvent(data);
    const key = `${sessionId}:${blockId}`;
    const existingBuf = this.writeBuffers.get(key);
    if (keyEvent && (!existingBuf || (!existingBuf.inFlight && !existingBuf.pending))) {
      void this.call('block.event', {
        session_id: sessionId,
        block_id: blockId,
        event: { type: 'key', payload: keyEvent },
      }).catch(() => {
        this.enqueueRawWrite(sessionId, blockId, data);
      });
      return;
    }

    this.enqueueRawWrite(sessionId, blockId, data);
  }

  private mapToOrderedKeyEvent(data: string): Record<string, unknown> | null {
    // Special single keys that map cleanly to W3C snake_case Rex key events
    if (data === '\r') {
      return { key: 'enter', mods: '', consumed_mods: '', text: '', unshifted_codepoint: 13, composing: false, action: 'press' };
    }
    if (data === '\x7f' || data === '\b') {
      return { key: 'backspace', mods: '', consumed_mods: '', text: '', unshifted_codepoint: 8, composing: false, action: 'press' };
    }
    if (data === '\t') {
      return { key: 'tab', mods: '', consumed_mods: '', text: '', unshifted_codepoint: 9, composing: false, action: 'press' };
    }
    if (data === '\x1b') {
      return { key: 'escape', mods: '', consumed_mods: '', text: '', unshifted_codepoint: 27, composing: false, action: 'press' };
    }
    if (data === '\x1b[A') {
      return { key: 'arrow_up', mods: '', consumed_mods: '', text: '', unshifted_codepoint: 0, composing: false, action: 'press' };
    }
    if (data === '\x1b[B') {
      return { key: 'arrow_down', mods: '', consumed_mods: '', text: '', unshifted_codepoint: 0, composing: false, action: 'press' };
    }
    if (data === '\x1b[C') {
      return { key: 'arrow_right', mods: '', consumed_mods: '', text: '', unshifted_codepoint: 0, composing: false, action: 'press' };
    }
    if (data === '\x1b[D') {
      return { key: 'arrow_left', mods: '', consumed_mods: '', text: '', unshifted_codepoint: 0, composing: false, action: 'press' };
    }
    // Single printable character (ASCII or single Unicode code point)
    const cps = Array.from(data);
    if (cps.length === 1) {
      const cp = cps[0].codePointAt(0) ?? 0;
      if (cp >= 0x20 && cp !== 0x7f) {
        return {
          key: 'unidentified',
          mods: '',
          consumed_mods: '',
          text: data,
          unshifted_codepoint: cp,
          composing: false,
          action: 'press',
        };
      }
    }
    return null;
  }

  private enqueueRawWrite(sessionId: string, blockId: string, data: string): void {
    const key = `${sessionId}:${blockId}`;
    let entry = this.writeBuffers.get(key);
    if (!entry) {
      entry = { inFlight: false, pending: '' };
      this.writeBuffers.set(key, entry);
    }
    entry.pending += data;
    if (!entry.inFlight) {
      this.flushTerminalWrites(sessionId, blockId, key, entry);
    }
  }

  private flushTerminalWrites(
    sessionId: string,
    blockId: string,
    key: string,
    entry: { inFlight: boolean; pending: string },
  ): void {
    if (entry.inFlight) return;
    if (!entry.pending) {
      this.writeBuffers.delete(key);
      return;
    }
    if (this.closedByUser || (!this.ws && !this.readyPromise)) {
      entry.pending = '';
      this.writeBuffers.delete(key);
      return;
    }

    const batch = entry.pending;
    entry.pending = '';
    entry.inFlight = true;

    void this.callBlockMethod(sessionId, blockId, 'com.superlogical.terminal.write', { data: batch })
      .catch(() => undefined)
      .finally(() => {
        entry.inFlight = false;
        if (entry.pending && !this.closedByUser) {
          this.flushTerminalWrites(sessionId, blockId, key, entry);
        } else {
          entry.pending = '';
          this.writeBuffers.delete(key);
        }
      });
  }

  /**
   * Ordered paste event via `block.event` (server-ordered, supports bracketed paste cleanly).
   */
  pasteTerminal(sessionId: string, blockId: string, text: string): void {
    if (!text) return;
    void this.call('block.event', {
      session_id: sessionId,
      block_id: blockId,
      event: { type: 'paste', payload: { text } },
    }).catch(() => {
      // Fallback to raw write if block.event paste fails
      this.writeTerminal(sessionId, blockId, text);
    });
  }

  async resizeTerminal(sessionId: string, blockId: string, cols: number, rows: number): Promise<void> {
    if (cols < 2 || rows < 2) return;
    // Rex's schema is `columns`/`rows` with additionalProperties:false. Sending `cols`
    // makes the server reject the call, and the terminal stays at its 80x24 default.
    await this.callBlockMethod(sessionId, blockId, 'com.superlogical.terminal.resize', {
      columns: Math.round(cols),
      rows: Math.round(rows),
    });
  }

  async formatTerminalVt(sessionId: string, blockId: string): Promise<string> {
    const encoder = new TextEncoder();
    const MAX_CHUNK_BYTES = 983040; // Rex server cap (960 KiB)
    const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
    const baseArgs = {
      format: 'vt',
      extra_cursor: true,
      extra_style: true,
      extra_modes: true,
      extra_scrolling_region: true,
      extra_keyboard: true,
      extra_kitty_keyboard: true,
      extra_charsets: true,
      max_bytes: MAX_CHUNK_BYTES,
    };

    const res = await this.callBlockMethod<{
      content: string;
      id?: number;
      eof?: boolean;
      total?: number;
    }>(sessionId, blockId, 'com.superlogical.terminal.format', baseArgs);

    let full = res.content || '';
    if (res.id === undefined || res.eof === true) {
      return stripOsc8Hyperlinks(full);
    }

    // Large agent sessions (truecolor diffs/boxes) exceed a single reply; read the
    // remainder with blob_read so trailing cursor/mode/live-screen sequences are never cut off.
    let offset = encoder.encode(full).length;
    const blobId = res.id;
    try {
      while (offset < MAX_TOTAL_BYTES) {
        const part = await this.callBlockMethod<{
          id: number;
          data: string;
          total: number;
          eof: boolean;
        }>(sessionId, blockId, 'com.superlogical.terminal.blob_read', {
          id: blobId,
          offset,
          max_bytes: MAX_CHUNK_BYTES,
        });
        if (part.data) {
          full += part.data;
          offset += encoder.encode(part.data).length;
        }
        if (part.eof || !part.data) {
          return stripOsc8Hyperlinks(full);
        }
      }
    } catch {
      // Fall through to live-screen-only fallback below
    }

    // Last-resort guarantee: fetch only the active screen so the TUI + cursor stay intact
    try {
      const live = await this.callBlockMethod<{ content: string }>(
        sessionId,
        blockId,
        'com.superlogical.terminal.format',
        {
          ...baseArgs,
          area: { from: { tag: 'active', x: 0, y: 0 } },
        },
      );
      if (live.content) return stripOsc8Hyperlinks(live.content);
    } catch {
      // return whatever partial content we already gathered
    }
    return stripOsc8Hyperlinks(full);
  }

  async listPorts(sessionId: string, blockId: string): Promise<TerminalPort[]> {
    const res = await this.callBlockMethod<RawTerminalPortsResponse>(
      sessionId,
      blockId,
      'com.superlogical.terminal.ports',
    );
    let ports = normalizeTerminalPorts(res);
    const needsProcLookup = ports.some((p) => typeof p.pid === 'number' && !p.processName);
    if (needsProcLookup) {
      try {
        const proc = await this.callBlockMethod<{
          processes?: Array<{ pid?: number; name?: string }>;
        }>(sessionId, blockId, 'com.superlogical.terminal.process');
        if (proc?.processes?.length) {
          ports = normalizeTerminalPorts(res, proc.processes);
        }
      } catch {
        // Ignore fallback process lookup errors
      }
    }
    return ports;
  }

  async listDir(
    sessionId: string,
    blockId: string,
    path?: string,
    files = true,
  ): Promise<ListDirResult> {
    const args: Record<string, unknown> = { files };
    if (path !== undefined && path !== '') args.path = path;
    return this.callBlockMethod<ListDirResult>(
      sessionId,
      blockId,
      'com.superlogical.terminal.list_dir',
      args,
    );
  }

  async downloadBegin(
    sessionId: string,
    blockId: string,
    ref: string,
    path: string,
    ifNoneMatch?: string,
  ): Promise<DownloadBeginResult> {
    const args: Record<string, unknown> = { ref, path };
    if (ifNoneMatch !== undefined) args.if_none_match = ifNoneMatch;
    return this.callBlockMethod<DownloadBeginResult>(
      sessionId,
      blockId,
      'com.superlogical.terminal.download_begin',
      args,
    );
  }

  async uploadBegin(
    sessionId: string,
    blockId: string,
    opts: {
      ref: string;
      name: string;
      size: number;
      batch?: string;
      index?: number;
      count?: number;
    },
  ): Promise<UploadBeginResult> {
    const args: Record<string, unknown> = {
      ref: opts.ref,
      name: opts.name,
      size: opts.size,
    };
    if (opts.batch !== undefined) args.batch = opts.batch;
    if (opts.index !== undefined) args.index = opts.index;
    if (opts.count !== undefined) args.count = opts.count;
    return this.callBlockMethod<UploadBeginResult>(
      sessionId,
      blockId,
      'com.superlogical.terminal.upload_begin',
      args,
    );
  }

  async readClipboard(sessionId: string, blockId: string, id?: number): Promise<string> {
    const MAX_BYTES = 512 * 1024;
    const encoder = new TextEncoder();
    let offset = 0;
    const parts: string[] = [];

    while (offset < MAX_BYTES) {
      const args: Record<string, unknown> = { offset };
      if (id !== undefined) args.id = id;
      const res = await this.callBlockMethod<{
        data?: string;
        content?: string;
        next_offset?: number;
        bytes_read?: number;
        eof?: boolean;
      }>(sessionId, blockId, 'com.superlogical.terminal.clipboard_read', args);
      const chunk = res?.data ?? res?.content ?? '';
      if (chunk) {
        parts.push(chunk);
      }
      if (res?.eof === true) break;
      const chunkBytes = encoder.encode(chunk).length;
      const nextOffset =
        typeof res?.next_offset === 'number'
          ? res.next_offset
          : offset + (typeof res?.bytes_read === 'number' ? res.bytes_read : chunkBytes);
      if (nextOffset <= offset) {
        break;
      }
      offset = nextOffset;
    }

    return parts.join('');
  }

  async clearTerminal(sessionId: string, blockId: string): Promise<void> {
    await this.callBlockMethod(sessionId, blockId, 'com.superlogical.terminal.clear');
  }

  async resetTerminal(sessionId: string, blockId: string): Promise<void> {
    await this.callBlockMethod(sessionId, blockId, 'com.superlogical.terminal.reset');
  }

  async getTerminalMeta(sessionId: string, blockId: string): Promise<{
    title?: string;
    pwd?: string;
    processName?: string;
    status?: string;
    statusMessage?: string;
    echo?: boolean;
    canonical?: boolean;
    altScreen?: boolean;
    ports?: TerminalPort[];
  }> {
    const [titleR, pwdR, procR, statusR, inputR, modesR, portsR] = await Promise.allSettled([
      this.callBlockMethod<{ title?: string }>(sessionId, blockId, 'com.superlogical.terminal.title'),
      this.callBlockMethod<{ pwd?: string }>(sessionId, blockId, 'com.superlogical.terminal.pwd'),
      this.callBlockMethod<{
        foreground?: { pid?: number; name?: string; argv?: string[] };
        processes?: Array<{ pid?: number; name?: string }>;
      }>(sessionId, blockId, 'com.superlogical.terminal.process'),
      this.callBlockMethod<{
        statuses?: Array<{ status?: string; message?: string; text?: string }>;
      }>(sessionId, blockId, 'com.superlogical.terminal.program_status'),
      this.callBlockMethod<{ echo?: boolean; canonical?: boolean }>(
        sessionId,
        blockId,
        'com.superlogical.terminal.input_mode',
      ),
      this.callBlockMethod<{ screen?: string }>(sessionId, blockId, 'com.superlogical.terminal.modes'),
      this.callBlockMethod<RawTerminalPortsResponse>(
        sessionId,
        blockId,
        'com.superlogical.terminal.ports',
      ),
    ]);

    const title = titleR.status === 'fulfilled' ? titleR.value?.title : undefined;
    const pwd = pwdR.status === 'fulfilled' ? pwdR.value?.pwd : undefined;
    let processName: string | undefined;
    let extraProcesses: Array<{ pid?: number; name?: string }> | undefined;
    if (procR.status === 'fulfilled' && procR.value) {
      processName = procR.value.foreground?.name || procR.value.processes?.[0]?.name;
      extraProcesses = procR.value.processes;
      if (procR.value.foreground?.pid !== undefined && procR.value.foreground?.name) {
        extraProcesses = [
          { pid: procR.value.foreground.pid, name: procR.value.foreground.name },
          ...(extraProcesses ?? []),
        ];
      }
    }
    let status: string | undefined;
    let statusMessage: string | undefined;
    if (statusR.status === 'fulfilled' && statusR.value?.statuses?.length) {
      const latest = statusR.value.statuses[statusR.value.statuses.length - 1];
      status = latest?.status;
      statusMessage = latest?.message || latest?.text;
    }
    const echo = inputR.status === 'fulfilled' ? inputR.value?.echo : undefined;
    const canonical = inputR.status === 'fulfilled' ? inputR.value?.canonical : undefined;
    const altScreen = modesR.status === 'fulfilled' ? modesR.value?.screen === 'alternate' : undefined;
    const ports =
      portsR.status === 'fulfilled'
        ? normalizeTerminalPorts(portsR.value, extraProcesses)
        : undefined;

    return { title, pwd, processName, status, statusMessage, echo, canonical, altScreen, ports };
  }
}
