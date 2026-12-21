import type { Terminal } from 'ghostty-web';
import { encodeTermKey } from './termKeys';

export interface TouchScrollOptions {
  send(data: string): void;
  onTap(): void;
  onUserScroll(pinnedUp: boolean): void;
}

interface VelocitySample {
  y: number;
  t: number;
}

const SLOP_PX = 8;
const TAP_MAX_MS = 300;
const VELOCITY_WINDOW_MS = 80;
const MIN_MOMENTUM_VELOCITY = 0.02; // px/ms

export function installTouchScroll(
  term: Terminal,
  el: HTMLElement,
  opts: TouchScrollOptions,
): () => void {
  let activePointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let lastY = 0;
  let startTime = 0;
  let mode: 'undecided' | 'scroll' | 'horizontal' = 'undecided';
  let acc = 0;
  let samples: VelocitySample[] = [];
  let suppressTouchEnd = false;
  let momentumRaf: number | null = null;

  const prevTouchAction = el.style.touchAction;
  el.style.touchAction = 'none';

  const getCellMetrics = (): { cellW: number; cellH: number; rect: DOMRect } => {
    const canvas = el.querySelector('canvas');
    const rect = (canvas ?? el).getBoundingClientRect();
    const rawW = term.renderer?.charWidth ?? 0;
    const rawH = term.renderer?.charHeight ?? 0;
    const cellW = Math.max(4, rawW > 0 ? rawW : rect.width / Math.max(1, term.cols) || 8);
    const cellH = Math.max(8, rawH > 0 ? rawH : rect.height / Math.max(1, term.rows) || 18);
    return { cellW, cellH, rect };
  };

  const stopMomentum = () => {
    if (momentumRaf !== null) {
      cancelAnimationFrame(momentumRaf);
      momentumRaf = null;
    }
  };

  const dispatchAltScroll = (lines: number, clientX: number, clientY: number) => {
    const count = Math.min(Math.abs(lines), 10);
    // Positive lines = finger dragged down = reveal older content above (wheel up / arrow up)
    const scrollUp = lines > 0;

    if (term.hasMouseTracking()) {
      const { cellW, cellH, rect } = getCellMetrics();
      const col = Math.max(1, Math.min(term.cols, Math.floor((clientX - rect.left) / cellW) + 1));
      const row = Math.max(1, Math.min(term.rows, Math.floor((clientY - rect.top) / cellH) + 1));
      const btn = scrollUp ? 64 : 65;
      const useSgr = term.getMode(1006);

      for (let i = 0; i < count; i++) {
        if (useSgr) {
          opts.send(`\x1b[<${btn};${col};${row}M`);
        } else {
          // X10 mouse encoding fallback (1-based coordinates clamped to 223 so +32 fits in byte)
          const cx = Math.min(223, col);
          const cy = Math.min(223, row);
          opts.send(`\x1b[M${String.fromCharCode(32 + btn, 32 + cx, 32 + cy)}`);
        }
      }
      return;
    }

    const decckm = term.getMode(1);
    const seq = encodeTermKey(scrollUp ? 'up' : 'down', {}, decckm);
    for (let i = 0; i < count; i++) {
      opts.send(seq);
    }
  };

  const applyScrollLines = (lines: number, clientX: number, clientY: number): boolean => {
    if (lines === 0) return false;
    if (term.buffer.active.type === 'alternate') {
      dispatchAltScroll(lines, clientX, clientY);
      return true;
    }
    const prevY = term.getViewportY();
    // Finger dragging down (+lines) reveals older history -> Ghostty scrollLines(-lines) increases viewportY
    term.scrollLines(-lines);
    const nextY = term.getViewportY();
    opts.onUserScroll(nextY > 0);
    return nextY !== prevY;
  };

  const startMomentum = (initialVelocity: number, initialAcc: number) => {
    stopMomentum();
    let v = initialVelocity;
    let momAcc = initialAcc;
    let lastFrame = performance.now();

    const tick = (now: number) => {
      momentumRaf = null;
      if (term.buffer.active.type === 'alternate') return;

      const dt = Math.max(1, Math.min(48, now - lastFrame));
      lastFrame = now;

      const { cellH } = getCellMetrics();
      momAcc += (v * dt) / cellH;
      const lines = Math.trunc(momAcc);
      if (lines !== 0) {
        momAcc -= lines;
        const prevY = term.getViewportY();
        term.scrollLines(-lines);
        const nextY = term.getViewportY();
        opts.onUserScroll(nextY > 0);
        if (nextY === prevY) {
          // Reached top or bottom boundary
          return;
        }
      }

      v *= Math.pow(0.95, dt / 16.7);
      if (Math.abs(v) < MIN_MOMENTUM_VELOCITY) return;
      momentumRaf = requestAnimationFrame(tick);
    };

    momentumRaf = requestAnimationFrame(tick);
  };

  const computeReleaseVelocity = (now: number): number => {
    const cutoff = now - VELOCITY_WINDOW_MS;
    const recent = samples.filter((s) => s.t >= cutoff);
    if (recent.length < 2) return 0;
    const first = recent[0];
    const last = recent[recent.length - 1];
    const dt = last.t - first.t;
    if (dt < 4) return 0;
    return (last.y - first.y) / dt;
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType !== 'touch') return;
    stopMomentum();
    if (activePointerId !== null) return;

    activePointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    lastY = e.clientY;
    startTime = performance.now();
    mode = 'undecided';
    acc = 0;
    suppressTouchEnd = false;
    samples = [{ y: e.clientY, t: startTime }];

    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture is rejected
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    if (e.pointerType !== 'touch' || e.pointerId !== activePointerId) return;

    const totalDx = e.clientX - startX;
    const totalDy = e.clientY - startY;

    if (mode === 'undecided') {
      if (Math.abs(totalDx) <= SLOP_PX && Math.abs(totalDy) <= SLOP_PX) {
        return;
      }
      if (Math.abs(totalDy) > Math.abs(totalDx)) {
        mode = 'scroll';
        suppressTouchEnd = true;
      } else {
        mode = 'horizontal';
        suppressTouchEnd = true;
        return;
      }
    }

    if (mode !== 'scroll') return;

    const now = performance.now();
    const dy = e.clientY - lastY;
    lastY = e.clientY;

    samples.push({ y: e.clientY, t: now });
    const cutoff = now - VELOCITY_WINDOW_MS * 2;
    while (samples.length > 2 && samples[0].t < cutoff) {
      samples.shift();
    }

    const { cellH } = getCellMetrics();
    acc += dy / cellH;
    const lines = Math.trunc(acc);
    if (lines !== 0) {
      acc -= lines;
      applyScrollLines(lines, e.clientX, e.clientY);
    }
  };

  const finishPointer = (e: PointerEvent, cancelled: boolean) => {
    if (e.pointerType !== 'touch' || e.pointerId !== activePointerId) return;

    try {
      if (el.hasPointerCapture(e.pointerId)) {
        el.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }

    const gestureMode = mode;
    const leftoverAcc = acc;
    activePointerId = null;
    mode = 'undecided';
    acc = 0;

    if (cancelled) {
      samples = [];
      return;
    }

    const now = performance.now();
    if (gestureMode === 'undecided') {
      const dist = Math.hypot(e.clientX - startX, e.clientY - startY);
      if (dist < SLOP_PX && now - startTime < TAP_MAX_MS) {
        suppressTouchEnd = false;
        opts.onTap();
      }
      samples = [];
      return;
    }

    if (gestureMode === 'scroll' && term.buffer.active.type !== 'alternate') {
      const v = computeReleaseVelocity(now);
      if (Math.abs(v) >= MIN_MOMENTUM_VELOCITY) {
        startMomentum(v, leftoverAcc);
      }
    }
    samples = [];
  };

  const onPointerUp = (e: PointerEvent) => finishPointer(e, false);
  const onPointerCancel = (e: PointerEvent) => finishPointer(e, true);

  // Prevent ghostty-web's canvas touchend listener from focusing textarea and popping up the soft keyboard after a swipe
  const onTouchEndCapture = (e: TouchEvent) => {
    if (suppressTouchEnd) {
      suppressTouchEnd = false;
      e.preventDefault();
      e.stopPropagation();
    }
  };

  el.addEventListener('pointerdown', onPointerDown);
  el.addEventListener('pointermove', onPointerMove);
  el.addEventListener('pointerup', onPointerUp);
  el.addEventListener('pointercancel', onPointerCancel);
  el.addEventListener('touchend', onTouchEndCapture, true);

  return () => {
    stopMomentum();
    el.style.touchAction = prevTouchAction;
    el.removeEventListener('pointerdown', onPointerDown);
    el.removeEventListener('pointermove', onPointerMove);
    el.removeEventListener('pointerup', onPointerUp);
    el.removeEventListener('pointercancel', onPointerCancel);
    el.removeEventListener('touchend', onTouchEndCapture, true);
  };
}
