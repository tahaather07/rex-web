/**
 * Terminal motion layer (port of native Rex's cursor-trail feel to the canvas renderer).
 *
 *  - Cursor trail: when the cursor moves, a quad whose leading corners snap quickly and trailing
 *    corners lag (ease-out), like Ghostty/Rex "cursor trails". The real cursor is still drawn
 *    instantly by the renderer, so this adds zero input latency.
 *  - Ink-in: a freshly typed glyph fades in over ~110ms.
 *  - Virtual cursor: TUIs such as Claude Code hide the real cursor and draw an inverse-video
 *    cell instead. We track that cell so trails work there too.
 *  - Scroll slide: when a block of rows shifts vertically (an app scrolling its own transcript),
 *    the shifted region slides to its new position instead of jumping. Only runs right after user
 *    scroll input, so streaming output is never animated.
 *  - Synchronized output (DEC 2026): rendering is held between BSU/ESU so half-drawn frames are
 *    never painted. ghostty-web does not implement this, and it is a major source of flicker.
 *
 * Everything draws on an overlay canvas above the terminal canvas (pointer-events: none).
 */
import type { Terminal } from 'ghostty-web';

export interface TerminalFxOptions {
  /** Called every frame; return false to disable all effects (settings toggle / reduced motion). */
  enabled: () => boolean;
  /** Optional style hook ('snappy' vs 'natural') to tighten trail/scroll durations. */
  style?: () => 'snappy' | 'natural' | 'off';
  /** Optional predicted cursor position (local echo) so trails follow keystrokes immediately. */
  getCursorOverride?: () => { x: number; y: number } | null;
}

export interface TerminalFx {
  /** Tell the effects the user just scrolled (wheel / touch / keys), so row shifts animate. */
  noteUserScroll(): void;
  /** Mark the next forced render as a local-echo repaint so cursor trails stay continuous. */
  noteInlineEcho(): void;
  /** Snapshot the current canvas before a grid resize so half-erased SIGWINCH frames stay hidden. */
  holdResizeSnapshot(live?: boolean): void;
  /** True once the last resize has finished redrawing and dissolving (paces live drag resizes). */
  isResizeSettled(): boolean;
  /** Note PTY output arriving during a resize hold so we wait for the TUI redraw to settle. */
  noteResizeOutput(): void;
  /** Immediately clear any active resize snapshot hold (e.g. on user keypress). */
  releaseResizeHold(): void;
  /** Feed raw output bytes so DEC 2026 synchronized-output hold can be tracked. */
  scanOutput(bytes: Uint8Array): void;
  dispose(): void;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Trail {
  from: Rect;
  to: Rect;
  t0: number;
  durLead: number;
  durTrail: number;
  lead: boolean[]; // per corner: moves with the direction of travel
}

interface Ink {
  rect: Rect;
  t0: number;
  /** Real background colour of the cell, sampled from the terminal canvas (falls back to the theme). */
  bg: string | null;
}

interface CellLike {
  codepoint?: number;
  flags?: number;
  fg_r?: number;
  bg_r?: number;
  bg_g?: number;
  bg_b?: number;
}

interface WasmLike {
  getCursor(): { x: number; y: number; visible: boolean };
  getLine(y: number): CellLike[] | null;
  isRowDirty(y: number): boolean;
  clearDirty?: () => void;
  getRenderView?: () => unknown;
  getPresentation?: () => unknown;
  isPresentationHeld?: () => boolean;
}

interface PaintedRange {
  start: number;
  end: number;
}

interface RendererLike {
  render: (...args: unknown[]) => PaintedRange | undefined | void;
  getCanvas(): HTMLCanvasElement;
  theme?: { background?: string; cursor?: string };
}

const INVERSE = 16;
const INK_MS = 110;
const TRAIL_LEAD_MS = 55;
const TRAIL_LAG_MS = 190;
const SCROLL_TAU_MS = 55;
const SCROLL_GATE_MS = 450;
const SYNC_HOLD_MAX_MS = 64;
const RESIZE_HOLD_QUIET_MS = 60;
const RESIZE_HOLD_IDLE_MS = 135;
const RESIZE_HOLD_MAX_MS = 450;
/** Dissolve from the pre-resize image into the reflowed one; a hard cut reads as a full-pane flash. */
const RESIZE_FADE_MS = 160;
/** Shorter dissolve between the steps of a live divider drag. */
const RESIZE_FADE_LIVE_MS = 80;
const MAX_TRAILS = 6;
const TRAIL_ALPHA = 0.32;
const MAX_JUMP_COLS = 60;
const MAX_JUMP_ROWS = 4;

function isDark(css: string): boolean {
  const m = /^#?([0-9a-f]{6})$/i.exec(css.trim());
  if (!m) return true;
  const n = parseInt(m[1], 16);
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum < 0.5;
}

const easeOutCubic = (t: number): number => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3);

function corners(r: Rect): Array<[number, number]> {
  return [
    [r.x, r.y],
    [r.x + r.w, r.y],
    [r.x + r.w, r.y + r.h],
    [r.x, r.y + r.h],
  ];
}

export function installTerminalFx(term: Terminal, host: HTMLElement, opts: TerminalFxOptions): TerminalFx {
  const renderer = term.renderer as unknown as RendererLike | undefined;
  if (!renderer || typeof renderer.render !== 'function') {
    return {
      noteUserScroll() {},
      noteInlineEcho() {},
      holdResizeSnapshot() {},
      isResizeSettled: () => true,
      noteResizeOutput() {},
      releaseResizeHold() {},
      scanOutput() {},
      dispose() {},
    };
  }

  const termCanvas = renderer.getCanvas();
  const overlay = document.createElement('canvas');
  overlay.className = 'rex-fx-canvas';
  overlay.setAttribute('aria-hidden', 'true');
  host.appendChild(overlay);
  const ctx = overlay.getContext('2d');

  let disposed = false;
  let raf: number | null = null;

  // --- cursor / trail state -----------------------------------------------------------------
  let lastCell: { x: number; y: number } | null = null;
  let virtualCell: { x: number; y: number } | null = null;
  let nextForceIsInlineEcho = false;
  const trails: Trail[] = [];
  const inks: Ink[] = [];

  // --- scroll slide state -------------------------------------------------------------------
  let lastUserScrollAt = Number.NEGATIVE_INFINITY;
  let prevSig: Uint32Array | null = null;
  let scrollOff = 0; // px (backing store) the region is currently displaced by
  let scrollRegion: { y0: number; y1: number } | null = null;
  let lastTick = 0;
  let lastWasm: WasmLike | null = null;

  // --- synchronized output ------------------------------------------------------------------
  let holdUntil = 0;
  let sawBsu = false;
  let tail = new Uint8Array(0);

  // --- post-resize snapshot hold (hides TUI SIGWINCH erase -> redraw flash) -----------------
  let snapCanvas: HTMLCanvasElement | null = null;
  let snapCtx: CanvasRenderingContext2D | null = null;
  let resizeHoldActive = false;
  let resizeHoldStartedAt = 0;
  let resizeHoldReleaseAt = 0;
  let resizeHoldPreNonBlank = 0;
  let resizeHoldTimer: number | null = null;
  let resizeFadeStartedAt: number | null = null;
  let resizeFadeMs = RESIZE_FADE_MS;

  const enabled = (): boolean => {
    try {
      return opts.enabled();
    } catch {
      return false;
    }
  };

  const syncOverlaySize = () => {
    if (overlay.width !== termCanvas.width) overlay.width = termCanvas.width;
    if (overlay.height !== termCanvas.height) overlay.height = termCanvas.height;
    if (overlay.style.width !== termCanvas.style.width) overlay.style.width = termCanvas.style.width;
    if (overlay.style.height !== termCanvas.style.height) overlay.style.height = termCanvas.style.height;
  };

  const cellSize = () => ({
    cw: termCanvas.width / Math.max(1, term.cols),
    ch: termCanvas.height / Math.max(1, term.rows),
  });

  const cellRect = (x: number, y: number): Rect => {
    const { cw, ch } = cellSize();
    return { x: x * cw, y: y * ch, w: cw, h: ch };
  };

  // --- cursor tracking ----------------------------------------------------------------------
  const findVirtualCursor = (wasm: WasmLike, dirtyRows: number[] | null): { x: number; y: number } | null => {
    // Only look at rows that changed; reading all rows every frame would allocate a lot.
    if (!dirtyRows || dirtyRows.length === 0 || dirtyRows.length > 24) return virtualCell;
    const candidates: Array<{ x: number; y: number }> = [];
    for (const y of dirtyRows) {
      const line = wasm.getLine(y);
      if (!line) continue;
      let run = 0;
      for (let x = 0; x <= line.length; x++) {
        const inv = x < line.length && ((line[x].flags ?? 0) & INVERSE) !== 0;
        if (inv) {
          run++;
        } else {
          if (run === 1) candidates.push({ x: x - 1, y });
          run = 0;
        }
      }
    }
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1 && virtualCell) {
      const prev = virtualCell;
      candidates.sort(
        (a, b) => Math.abs(a.x - prev.x) + Math.abs(a.y - prev.y) * 8 - (Math.abs(b.x - prev.x) + Math.abs(b.y - prev.y) * 8),
      );
      return candidates[0];
    }
    return virtualCell;
  };

  const isSnappy = (): boolean => {
    try {
      return opts.style?.() === 'snappy';
    } catch {
      return false;
    }
  };

  const startTrail = (fromCell: { x: number; y: number }, toCell: { x: number; y: number }, now: number) => {
    const from = cellRect(fromCell.x, fromCell.y);
    const to = cellRect(toCell.x, toCell.y);
    const dx = to.x + to.w / 2 - (from.x + from.w / 2);
    const dy = to.y + to.h / 2 - (from.y + from.h / 2);
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const cx = from.x + from.w / 2;
    const cy = from.y + from.h / 2;
    const lead = corners(from).map(([px, py]) => (px - cx) * ux + (py - cy) * uy > 0);
    const cells = Math.hypot(toCell.x - fromCell.x, toCell.y - fromCell.y);
    const scale = isSnappy() ? 0.65 : 1;
    trails.push({
      from,
      to,
      t0: now,
      durLead: Math.round((TRAIL_LEAD_MS + Math.min(40, cells * 4)) * scale),
      durTrail: Math.round((TRAIL_LAG_MS + Math.min(120, cells * 8)) * scale),
      lead,
    });
    if (trails.length > MAX_TRAILS) trails.shift();
    // Skip per-keystroke ink-in fade + synchronous getImageData() GPU readback:
    // on hardware-accelerated canvases it stalls typing and makes fresh glyphs feel mushy.
  };

  const trackCursor = (wasm: WasmLike, dirtyRows: number[] | null, now: number) => {
    let cell: { x: number; y: number } | null = null;
    if (term.getViewportY() === 0) {
      const override = opts.getCursorOverride?.() ?? null;
      if (override) {
        cell = override;
        virtualCell = null;
      } else {
        const cur = wasm.getCursor();
        if (cur.visible) {
          cell = { x: cur.x, y: cur.y };
          virtualCell = null;
        } else {
          virtualCell = findVirtualCursor(wasm, dirtyRows);
          cell = virtualCell;
        }
      }
    }
    if (!cell) {
      lastCell = null;
      return;
    }
    if (lastCell && (lastCell.x !== cell.x || lastCell.y !== cell.y)) {
      const dCols = Math.abs(cell.x - lastCell.x);
      const dRows = Math.abs(cell.y - lastCell.y);
      if (dCols <= MAX_JUMP_COLS && dRows <= MAX_JUMP_ROWS) startTrail(lastCell, cell, now);
    }
    lastCell = cell;
  };

  // --- scroll slide -------------------------------------------------------------------------
  const rowSignatures = (wasm: WasmLike, rows: number): { sig: Uint32Array; nonBlank: Uint8Array } => {
    const sig = new Uint32Array(rows);
    const nonBlank = new Uint8Array(rows);
    for (let y = 0; y < rows; y++) {
      const line = wasm.getLine(y);
      if (!line) continue;
      let h = 2166136261;
      let any = 0;
      for (let x = 0; x < line.length; x++) {
        const c = line[x];
        const cp = c.codepoint ?? 0;
        if (cp !== 0 && cp !== 32) any = 1;
        h = Math.imul(h ^ cp, 16777619);
        h = Math.imul(h ^ (c.flags ?? 0), 16777619);
        h = Math.imul(h ^ (c.fg_r ?? 0), 16777619);
        h = Math.imul(h ^ (c.bg_r ?? 0), 16777619);
      }
      sig[y] = any ? h >>> 0 || 1 : 0;
      nonBlank[y] = any;
    }
    return { sig, nonBlank };
  };

  const detectScroll = (wasm: WasmLike, now: number) => {
    const rows = term.rows;
    if (rows < 6 || term.getViewportY() !== 0) {
      prevSig = null;
      return;
    }
    const gated = now - lastUserScrollAt < SCROLL_GATE_MS;
    if (!gated) {
      prevSig = null; // never carry stale signatures across idle gaps
      return;
    }
    const { sig } = rowSignatures(wasm, rows);
    const prev = prevSig;
    prevSig = sig;
    if (!prev || prev.length !== rows) return;

    const maxK = Math.min(8, Math.floor(rows / 2));
    let baseline = 0;
    for (let i = 0; i < rows; i++) if (sig[i] !== 0 && sig[i] === prev[i]) baseline++;

    let bestK = 0;
    let bestScore = 0;
    for (let k = -maxK; k <= maxK; k++) {
      if (k === 0) continue;
      let score = 0;
      for (let i = 0; i < rows; i++) {
        const j = i + k;
        if (j < 0 || j >= rows) continue;
        if (sig[i] !== 0 && sig[i] === prev[j]) score++;
      }
      if (score > bestScore) {
        bestScore = score;
        bestK = k;
      }
    }
    if (bestK === 0 || bestScore < 4 || bestScore <= baseline + 1) return;

    // Matched span in the new frame; extend by the rows that just entered.
    let a = rows;
    let b = -1;
    for (let i = 0; i < rows; i++) {
      const j = i + bestK;
      if (j >= 0 && j < rows && sig[i] !== 0 && sig[i] === prev[j]) {
        if (i < a) a = i;
        if (i > b) b = i;
      }
    }
    b += 1;
    const k = bestK;
    let r0 = a;
    let r1 = b;
    if (k > 0) r1 = Math.min(rows, b + k);
    else r0 = Math.max(0, a + k);
    // Do not swallow a fixed footer/header that did not move. Unchanged blank rows count too: a
    // blank spacer under a fixed input box would otherwise stop the trim and drag the footer along.
    while (r1 > r0 && r1 > b && sig[r1 - 1] === prev[r1 - 1]) r1--;
    while (r0 < r1 && r0 < a && sig[r0] === prev[r0]) r0++;
    if (r1 - r0 < 3) return;

    const { ch } = cellSize();
    const y0 = r0 * ch;
    const y1 = r1 * ch;
    if (scrollRegion && (Math.abs(scrollRegion.y0 - y0) > ch || Math.abs(scrollRegion.y1 - y1) > ch)) scrollOff = 0;
    scrollRegion = { y0, y1 };
    // Content moved up by k rows (k>0) => draw the new frame displaced down so it starts where
    // the old content was, then let it slide home.
    scrollOff += k * ch;
    const cap = 4 * ch;
    if (scrollOff > cap) scrollOff = cap;
    if (scrollOff < -cap) scrollOff = -cap;
  };

  // --- drawing ------------------------------------------------------------------------------
  const themeBg = (): string => renderer.theme?.background ?? '#000000';
  const themeCursor = (): string => renderer.theme?.cursor ?? '#ffffff';

  const paintSnapshot = (alpha: number) => {
    if (!ctx || !snapCanvas) return;
    const w = snapCanvas.width;
    const h = snapCanvas.height;
    ctx.globalAlpha = alpha;
    // Cover only the area outside the snapshot, so no pixel is blended twice while fading.
    ctx.fillStyle = themeBg();
    if (overlay.width > w) ctx.fillRect(w, 0, overlay.width - w, overlay.height);
    if (overlay.height > h) ctx.fillRect(0, h, Math.min(w, overlay.width), overlay.height - h);
    ctx.drawImage(snapCanvas, 0, 0);
    ctx.globalAlpha = 1;
  };

  const beginResizeFade = (now: number) => {
    clearResizeHoldTimer();
    resizeHoldActive = false;
    resizeFadeStartedAt = enabled() ? now : null;
  };

  const draw = (now: number): boolean => {
    if (!ctx) return false;
    syncOverlaySize();
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    let active = false;

    // Post-resize snapshot hold: paint the crisp 1:1 pre-resize image over termCanvas
    // while the remote TUI finishes its SIGWINCH erase -> redraw sequence.
    if (resizeHoldActive && snapCanvas && snapCanvas.width > 0 && snapCanvas.height > 0) {
      const hitMax = now - resizeHoldStartedAt >= RESIZE_HOLD_MAX_MS;
      const readyByTime = now >= resizeHoldReleaseAt;
      const looksErased = !hitMax && readyByTime && isScreenMidErase();
      if (hitMax || (readyByTime && !looksErased)) {
        beginResizeFade(now);
      } else {
        paintSnapshot(1);
        return true;
      }
    }
    if (resizeFadeStartedAt !== null) {
      const p = (now - resizeFadeStartedAt) / resizeFadeMs;
      if (p >= 1) {
        resizeFadeStartedAt = null;
      } else {
        paintSnapshot(1 - easeOutCubic(p));
        active = true;
      }
    }

    // scroll slide
    if (scrollRegion && Math.abs(scrollOff) > 0.4) {
      const dt = Math.min(64, Math.max(1, now - lastTick));
      const tau = isSnappy() ? SCROLL_TAU_MS * 0.65 : SCROLL_TAU_MS;
      scrollOff *= Math.exp(-dt / tau);
      if (Math.abs(scrollOff) < 0.4) {
        scrollOff = 0;
      } else {
        const { y0, y1 } = scrollRegion;
        const h = y1 - y0;
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, y0, overlay.width, h);
        ctx.clip();
        ctx.fillStyle = themeBg();
        ctx.fillRect(0, y0, overlay.width, h);
        ctx.drawImage(termCanvas, 0, y0, termCanvas.width, h, 0, y0 + scrollOff, termCanvas.width, h);
        ctx.restore();
        active = true;
      }
    }

    // ink-in for typed glyphs
    for (let i = inks.length - 1; i >= 0; i--) {
      const p = (now - inks[i].t0) / INK_MS;
      if (p >= 1) {
        inks.splice(i, 1);
        continue;
      }
      const r = inks[i].rect;
      ctx.globalAlpha = 1 - easeOutCubic(p);
      ctx.fillStyle = inks[i].bg ?? themeBg();
      ctx.fillRect(r.x, r.y, r.w, r.h);
      ctx.globalAlpha = 1;
      active = true;
    }

    // cursor trails
    if (trails.length > 0) {
      const color = themeCursor();
      const bgDark = isDark(themeBg());
      for (let i = trails.length - 1; i >= 0; i--) {
        const t = trails[i];
        const elapsed = now - t.t0;
        const maxDur = Math.max(t.durLead, t.durTrail);
        if (elapsed >= maxDur) {
          trails.splice(i, 1);
          continue;
        }
        const f = corners(t.from);
        const g = corners(t.to);
        const pts: Array<[number, number]> = [];
        for (let c = 0; c < 4; c++) {
          const dur = t.lead[c] ? t.durLead : t.durTrail;
          const p = easeOutCubic(elapsed / dur);
          pts.push([f[c][0] + (g[c][0] - f[c][0]) * p, f[c][1] + (g[c][1] - f[c][1]) * p]);
        }
        const alpha = TRAIL_ALPHA * (1 - elapsed / maxDur);
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(pts[0][0], pts[0][1]);
        for (let c = 1; c < 4; c++) ctx.lineTo(pts[c][0], pts[c][1]);
        ctx.closePath();
        ctx.clip();
        ctx.globalAlpha = alpha;
        ctx.fillStyle = color;
        ctx.fill();
        // Re-blend the terminal image through the trail so glyphs stay crisp instead of being
        // washed by a translucent box: lighten on dark themes, darken on light themes.
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = bgDark ? 'lighten' : 'darken';
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const [px, py] of pts) {
          if (px < minX) minX = px;
          if (py < minY) minY = py;
          if (px > maxX) maxX = px;
          if (py > maxY) maxY = py;
        }
        const bx = Math.max(0, Math.floor(minX) - 1);
        const by = Math.max(0, Math.floor(minY) - 1);
        const bw = Math.min(termCanvas.width - bx, Math.ceil(maxX - minX) + 3);
        const bh = Math.min(termCanvas.height - by, Math.ceil(maxY - minY) + 3);
        if (bw > 0 && bh > 0) ctx.drawImage(termCanvas, bx, by, bw, bh, bx, by, bw, bh);
        ctx.restore();
        active = true;
      }
    }
    return active;
  };

  const tick = (now: number) => {
    raf = null;
    if (disposed) return;
    const active = draw(now);
    lastTick = now;
    if (active) raf = requestAnimationFrame(tick);
  };

  const countNonBlankRows = (wasm: WasmLike | null): number => {
    if (!wasm) return 0;
    let count = 0;
    try {
      for (let y = 0; y < term.rows; y++) {
        const line = wasm.getLine(y);
        if (!line) continue;
        for (let x = 0; x < line.length; x++) {
          const cp = line[x].codepoint ?? 0;
          if (cp !== 0 && cp !== 32) {
            count++;
            break;
          }
        }
      }
    } catch {
      return 0;
    }
    return count;
  };

  const isScreenMidErase = (): boolean => {
    if (resizeHoldPreNonBlank < 3 || !lastWasm) return false;
    const cur = countNonBlankRows(lastWasm);
    return cur <= Math.max(1, Math.floor(resizeHoldPreNonBlank * 0.4));
  };

  const clearResizeHoldTimer = () => {
    if (resizeHoldTimer !== null) {
      clearTimeout(resizeHoldTimer);
      resizeHoldTimer = null;
    }
  };

  const releaseResizeHold = () => {
    clearResizeHoldTimer();
    if (!resizeHoldActive && resizeFadeStartedAt === null) return;
    resizeHoldActive = false;
    resizeFadeStartedAt = null;
    if (ctx && !disposed) {
      syncOverlaySize();
      ctx.clearRect(0, 0, overlay.width, overlay.height);
    }
    if (trails.length || inks.length || Math.abs(scrollOff) > 0.4) kick();
  };

  const scheduleResizeHoldRelease = (now: number) => {
    clearResizeHoldTimer();
    if (!resizeHoldActive || disposed) return;
    const maxAt = resizeHoldStartedAt + RESIZE_HOLD_MAX_MS;
    const targetAt = Math.min(resizeHoldReleaseAt, maxAt);
    const delay = Math.max(0, Math.ceil(targetAt - now));
    resizeHoldTimer = setTimeout(() => {
      resizeHoldTimer = null;
      const t = performance.now();
      if (resizeHoldActive && t < resizeHoldStartedAt + RESIZE_HOLD_MAX_MS && isScreenMidErase()) {
        // Screen is currently wiped by TUI erase-before-redraw; wait a bit longer for content.
        resizeHoldReleaseAt = Math.min(resizeHoldStartedAt + RESIZE_HOLD_MAX_MS, t + 60);
        scheduleResizeHoldRelease(t);
        return;
      }
      beginResizeFade(t);
      kick(); // the next frame paints the fade, or clears the overlay when animations are off
    }, delay) as unknown as number;
  };

  const holdResizeSnapshot = (live = false) => {
    if (disposed || !ctx) return;
    if (termCanvas.width <= 0 || termCanvas.height <= 0) return;
    try {
      if (!snapCanvas) {
        snapCanvas = document.createElement('canvas');
        snapCtx = snapCanvas.getContext('2d');
      }
      if (!snapCtx) return;
      if (snapCanvas.width !== termCanvas.width) snapCanvas.width = termCanvas.width;
      if (snapCanvas.height !== termCanvas.height) snapCanvas.height = termCanvas.height;
      snapCtx.clearRect(0, 0, snapCanvas.width, snapCanvas.height);
      snapCtx.drawImage(termCanvas, 0, 0);
      const now = performance.now();
      resizeHoldActive = true;
      resizeFadeMs = live ? RESIZE_FADE_LIVE_MS : RESIZE_FADE_MS;
      resizeFadeStartedAt = null;
      resizeHoldStartedAt = now;
      resizeHoldPreNonBlank = countNonBlankRows(lastWasm);
      resizeHoldReleaseAt = now + RESIZE_HOLD_IDLE_MS;
      // Paint immediately onto the overlay before term.resize() mutates termCanvas.
      syncOverlaySize();
      paintSnapshot(1);
      scheduleResizeHoldRelease(now);
      kick();
    } catch {
      resizeHoldActive = false;
    }
  };

  const noteResizeOutput = () => {
    if (!resizeHoldActive || disposed) return;
    const now = performance.now();
    const maxAt = resizeHoldStartedAt + RESIZE_HOLD_MAX_MS;
    resizeHoldReleaseAt = Math.min(maxAt, now + RESIZE_HOLD_QUIET_MS);
    if (now >= maxAt) {
      beginResizeFade(now);
      kick();
      return;
    }
    scheduleResizeHoldRelease(now);
  };

  const kick = () => {
    if (raf === null && !disposed) {
      lastTick = performance.now();
      raf = requestAnimationFrame(tick);
    }
  };

  // --- render hook --------------------------------------------------------------------------
  const rawRender = renderer.render;
  const origRender = rawRender.bind(renderer);
  renderer.render = (...args: unknown[]) => {
    const wasm = args[0] as WasmLike | undefined;
    if (wasm) lastWasm = wasm;
    const force = Boolean(args[1]);
    const now = performance.now();
    const hasNativeRenderView = Boolean(wasm && typeof wasm.getRenderView === 'function');
    const hasNativeSyncOutput = Boolean(
      wasm && (typeof wasm.getPresentation === 'function' || typeof wasm.isPresentationHeld === 'function'),
    );

    if (!force && !hasNativeSyncOutput && holdUntil !== 0) {
      if (now < holdUntil) return undefined; // between BSU and ESU: keep showing the last complete frame
      holdUntil = 0;
    }

    // Read which rows are dirty.
    // - On ghostty-web@0.4.0-next+, CanvasRenderer unwraps `wasm.getRenderView()` and returns
    //   the exact inclusive repainted row range `{ start, end } | undefined` (never calling
    //   `wasm.clearDirty()` directly).
    // - On legacy 0.4.0 (or mocks without `getRenderView`), hook `wasm.clearDirty()` at the
    //   moment the renderer clears dirty flags.
    let dirtyRows: number[] | null = [];
    let restoreClear: (() => void) | null = null;
    let captured: number[] | null | undefined;
    if (wasm && enabled() && !hasNativeRenderView && typeof wasm.clearDirty === 'function') {
      const protoClear = wasm.clearDirty;
      const hadOwn = Object.prototype.hasOwnProperty.call(wasm, 'clearDirty');
      (wasm as unknown as { clearDirty: () => void }).clearDirty = function () {
        try {
          if (force) {
            captured = null;
          } else {
            const rows: number[] = [];
            for (let y = 0; y < term.rows; y++) if (wasm.isRowDirty(y)) rows.push(y);
            captured = rows.length >= term.rows ? null : rows;
          }
        } catch {
          captured = undefined;
        }
        return protoClear.call(wasm);
      };
      restoreClear = () => {
        const target = wasm as unknown as { clearDirty?: () => void };
        if (hadOwn) target.clearDirty = protoClear;
        else delete target.clearDirty; // falls back to the prototype method
      };
    }

    let painted: PaintedRange | undefined | void;
    try {
      painted = origRender(...args);
    } finally {
      restoreClear?.();
    }

    if (painted && typeof painted === 'object' && typeof painted.start === 'number' && typeof painted.end === 'number') {
      const start = Math.max(0, painted.start);
      const end = Math.min(term.rows - 1, painted.end);
      if (force || end - start + 1 >= term.rows) {
        dirtyRows = null;
      } else {
        const rows: number[] = [];
        for (let y = start; y <= end; y++) rows.push(y);
        dirtyRows = rows;
      }
    } else if (captured !== undefined) {
      dirtyRows = captured;
    } else if (force) {
      dirtyRows = null;
    }

    if (!wasm || !enabled()) {
      if (ctx && !resizeHoldActive && (trails.length || inks.length || scrollOff)) {
        trails.length = 0;
        inks.length = 0;
        scrollOff = 0;
        ctx.clearRect(0, 0, overlay.width, overlay.height);
      }
      if (resizeHoldActive) {
        draw(now);
        kick();
      }
      return painted;
    }
    if (resizeHoldActive) {
      // Keep the snapshot painted synchronously right after term.resize() / SIGWINCH repaints
      // so the browser never composites an intermediate erased frame before the next rAF.
      draw(now);
      kick();
    }
    if (hasNativeSyncOutput && !force && wasm.isPresentationHeld?.()) {
      return painted;
    }
    const isInlineEchoRepaint = force && nextForceIsInlineEcho;
    nextForceIsInlineEcho = false;
    if (force && !isInlineEchoRepaint) {
      // hydrate / theme change / resize: reposition without animating
      lastCell = null;
      prevSig = null;
      scrollOff = 0;
    }
    try {
      const changed = dirtyRows === null || dirtyRows.length > 0;
      if (changed || force) trackCursor(wasm, dirtyRows, now);
      if (!force && changed) detectScroll(wasm, now);
    } catch {
      // Effects must never break rendering.
    }
    if (trails.length || inks.length || Math.abs(scrollOff) > 0.4) kick();
    return painted;
  };

  const scanOutput = (bytes: Uint8Array) => {
    // Look for ESC [ ? 2 0 2 6 (h|l), including across chunk boundaries.
    const buf = new Uint8Array(tail.length + bytes.length);
    buf.set(tail, 0);
    buf.set(bytes, tail.length);
    for (let i = 0; i + 7 < buf.length + 0; i++) {
      if (
        buf[i] === 0x1b &&
        buf[i + 1] === 0x5b &&
        buf[i + 2] === 0x3f &&
        buf[i + 3] === 0x32 &&
        buf[i + 4] === 0x30 &&
        buf[i + 5] === 0x32 &&
        buf[i + 6] === 0x36
      ) {
        const fin = buf[i + 7];
        if (fin === 0x68) {
          sawBsu = true;
          holdUntil = performance.now() + SYNC_HOLD_MAX_MS;
        } else if (fin === 0x6c) {
          sawBsu = false;
          holdUntil = 0;
        }
      }
    }
    tail = buf.slice(Math.max(0, buf.length - 7));
  };

  return {
    noteUserScroll() {
      const now = performance.now();
      const gestureStart = now - lastUserScrollAt >= SCROLL_GATE_MS;
      lastUserScrollAt = now;
      // Capture the baseline now so even the first step of a gesture can be compared.
      if (gestureStart && lastWasm && enabled() && term.getViewportY() === 0) {
        try {
          prevSig = rowSignatures(lastWasm, term.rows).sig;
        } catch {
          prevSig = null;
        }
      }
    },
    noteInlineEcho() {
      nextForceIsInlineEcho = true;
    },
    holdResizeSnapshot,
    isResizeSettled: () => !resizeHoldActive && resizeFadeStartedAt === null,
    noteResizeOutput,
    releaseResizeHold,
    scanOutput(bytes) {
      if (enabled() || sawBsu) scanOutput(bytes);
    },
    dispose() {
      disposed = true;
      clearResizeHoldTimer();
      resizeHoldActive = false;
      snapCanvas = null;
      snapCtx = null;
      if (raf !== null) cancelAnimationFrame(raf);
      renderer.render = rawRender;
      overlay.remove();
    },
  };
}
