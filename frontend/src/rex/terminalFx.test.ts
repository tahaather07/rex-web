// @ts-ignore - bun:test types are provided at runtime by Bun
import { beforeEach, describe, expect, test } from 'bun:test';
import { installTerminalFx } from './terminalFx';

// ---- minimal DOM / canvas fakes -----------------------------------------------------------
type Calls = string[];

function makeCtx(calls: Calls) {
  const noop = () => {};
  return {
    clearRect: noop,
    save: noop,
    restore: noop,
    beginPath: noop,
    rect: noop,
    clip: noop,
    moveTo: noop,
    lineTo: noop,
    closePath: noop,
    fillRect: () => calls.push('fillRect'),
    drawImage: () => calls.push('drawImage'),
    fill: () => calls.push('fill'),
    fillStyle: '',
    globalAlpha: 1,
    shadowColor: '',
    shadowBlur: 0,
    globalCompositeOperation: 'source-over',
  };
}

let rafQueue: Array<(t: number) => void> = [];
function flushFrames(startAt: number, frames: number, stepMs = 16) {
  for (let i = 0; i < frames; i++) {
    const q = rafQueue;
    rafQueue = [];
    for (const cb of q) cb(startAt + i * stepMs);
    if (rafQueue.length === 0) break;
  }
}

const COLS = 20;
const ROWS = 10;
const INVERSE = 16;

function row(id: number, inverseAt = -1) {
  return Array.from({ length: COLS }, (_, x) => ({
    codepoint: 65 + id,
    flags: x === inverseAt ? INVERSE : 0,
    fg_r: 200,
    bg_r: 0,
  }));
}

function setup(opts: { enabled?: () => boolean } = {}) {
  const calls: Calls = [];
  const ctx = makeCtx(calls);
  let removed = false;
  const overlay = {
    className: '',
    width: 0,
    height: 0,
    style: {} as Record<string, string>,
    setAttribute() {},
    getContext: () => ctx,
    remove: () => {
      removed = true;
    },
  };
  (globalThis as any).document = { createElement: () => overlay };
  (globalThis as any).requestAnimationFrame = (cb: (t: number) => void) => {
    rafQueue.push(cb);
    return rafQueue.length;
  };
  (globalThis as any).cancelAnimationFrame = () => {};

  const termCanvas = { width: 200, height: 100, style: { width: '200px', height: '100px' } };
  let origRenders = 0;
  const renderer: any = {
    render: (w: any) => {
      origRenders++;
      w?.clearDirty?.(); // the real renderer clears dirty flags at the end of every frame
    },
    getCanvas: () => termCanvas,
    theme: { background: '#000000', cursor: '#ffffff' },
  };
  const origRender = renderer.render;
  const term: any = { renderer, cols: COLS, rows: ROWS, getViewportY: () => 0 };

  const state = {
    cursor: { x: 3, y: 2, visible: true },
    lines: Array.from({ length: ROWS }, (_, y) => row(y)),
    dirty: new Set<number>(),
  };
  const wasm = {
    getCursor: () => state.cursor,
    getLine: (y: number) => state.lines[y],
    isRowDirty: (y: number) => state.dirty.has(y),
    clearDirty: () => {},
  };

  const fx = installTerminalFx(term, { appendChild() {} } as any, { enabled: opts.enabled ?? (() => true) });
  const render = (force = false) => renderer.render(wasm, force, 0, term);
  return { fx, state, render, renderer, origRender, calls, overlay, get origRenders() { return origRenders; }, get removed() { return removed; } };
}

beforeEach(() => {
  rafQueue = [];
});

describe('synchronized output hold (DEC 2026)', () => {
  test('skips rendering between BSU and ESU, resumes after', () => {
    const t = setup();
    t.render(); // baseline
    expect(t.origRenders).toBe(1);

    t.fx.scanOutput(new TextEncoder().encode('\x1b[?2026h partial frame'));
    t.render();
    t.render();
    expect(t.origRenders).toBe(1); // held

    t.fx.scanOutput(new TextEncoder().encode('rest\x1b[?2026l'));
    t.render();
    expect(t.origRenders).toBe(2); // released
  });

  test('detects a sequence split across chunks', () => {
    const t = setup();
    t.fx.scanOutput(new TextEncoder().encode('abc\x1b[?20'));
    t.fx.scanOutput(new TextEncoder().encode('26hmore'));
    t.render();
    expect(t.origRenders).toBe(0);
  });

  test('forced renders (hydrate / theme) are never held', () => {
    const t = setup();
    t.fx.scanOutput(new TextEncoder().encode('\x1b[?2026h'));
    t.render(true);
    expect(t.origRenders).toBe(1);
  });

  test('a lost ESU cannot freeze the screen forever', () => {
    const t = setup();
    t.fx.scanOutput(new TextEncoder().encode('\x1b[?2026h'));
    t.render();
    expect(t.origRenders).toBe(0);
    const realNow = performance.now.bind(performance);
    (performance as any).now = () => realNow() + 1000;
    try {
      t.render();
      expect(t.origRenders).toBe(1);
    } finally {
      (performance as any).now = realNow;
    }
  });
});

describe('cursor trail', () => {
  test('moving the cursor draws a trail and an ink-in for the typed glyph', () => {
    const t = setup();
    t.render(true); // establish position
    t.state.cursor = { x: 4, y: 2, visible: true };
    t.state.dirty = new Set([2]);
    t.render();
    expect(rafQueue.length).toBe(1);
    flushFrames(performance.now(), 3, 16);
    expect(t.calls).toContain('fill'); // trail polygon
    expect(t.calls).not.toContain('fillRect'); // no ink-in GPU stall cover on typing
  });

  test('trail re-blends the terminal image so glyphs are not washed out', () => {
    const t = setup();
    t.render(true);
    t.state.cursor = { x: 5, y: 2, visible: true };
    t.state.dirty = new Set([2]);
    t.render();
    flushFrames(performance.now(), 2, 16);
    const drawImages = t.calls.filter((c) => c === 'drawImage').length;
    expect(drawImages).toBeGreaterThan(0); // terminal pixels drawn back over the trail
  });

  test('trail finishes and stops scheduling frames', () => {
    const t = setup();
    t.render(true);
    t.state.cursor = { x: 5, y: 2, visible: true };
    t.state.dirty = new Set([2]);
    t.render();
    flushFrames(performance.now() + 1000, 5, 16); // far in the future: everything expired
    expect(rafQueue.length).toBe(0);
  });

  test('huge jumps are not smeared across the screen', () => {
    const t = setup();
    t.render(true);
    t.state.cursor = { x: 3, y: 9, visible: true }; // 7 rows away
    t.state.dirty = new Set([9]);
    t.render();
    expect(rafQueue.length).toBe(0);
  });

  test('disabled: renders pass through and nothing animates', () => {
    const t = setup({ enabled: () => false });
    t.render(true);
    t.state.cursor = { x: 4, y: 2, visible: true };
    t.state.dirty = new Set([2]);
    t.render();
    expect(t.origRenders).toBe(2);
    expect(rafQueue.length).toBe(0);
  });
});

describe('virtual cursor (TUIs that hide the real cursor)', () => {
  test('tracks a single inverse cell and trails it', () => {
    const t = setup();
    t.state.cursor = { x: 0, y: 0, visible: false };
    t.state.lines[5] = row(5, 3);
    t.render(true);
    t.state.dirty = new Set([5]);
    t.render(); // finds virtual cursor at (3,5), no trail yet (first sighting)
    expect(rafQueue.length).toBe(0);

    t.state.lines[5] = row(5, 4);
    t.state.dirty = new Set([5]);
    t.render();
    expect(rafQueue.length).toBe(1);
    flushFrames(performance.now(), 2, 16);
    expect(t.calls).toContain('fill');
  });

  test('ignores long inverse runs such as selected menu rows', () => {
    const t = setup();
    t.state.cursor = { x: 0, y: 0, visible: false };
    t.state.lines[4] = Array.from({ length: COLS }, () => ({ codepoint: 70, flags: INVERSE, fg_r: 1, bg_r: 1 }));
    t.render(true);
    t.state.dirty = new Set([4]);
    t.render();
    t.state.lines[4] = Array.from({ length: COLS }, () => ({ codepoint: 71, flags: INVERSE, fg_r: 1, bg_r: 1 }));
    t.render();
    expect(rafQueue.length).toBe(0);
  });
});

describe('scroll slide', () => {
  const shifted = (t: ReturnType<typeof setup>, by: number) => {
    // new[i] = old[i + by]; rows that scrolled in get fresh ids
    const old = t.state.lines.map((l) => l);
    t.state.lines = Array.from({ length: ROWS }, (_, i) => (i + by < ROWS && i + by >= 0 ? old[i + by] : row(100 + i)));
    t.state.dirty = new Set(Array.from({ length: ROWS }, (_, i) => i));
  };

  test('slides when rows shift right after user scroll input', () => {
    const t = setup();
    t.render(true);
    t.fx.noteUserScroll();
    t.state.dirty = new Set([0]);
    t.render(); // records the first signature
    shifted(t, 2);
    t.render();
    expect(rafQueue.length).toBe(1);
    flushFrames(performance.now(), 2, 16);
    expect(t.calls).toContain('drawImage'); // displaced copy of the region
  });

  test('even the first step of a scroll gesture animates (baseline taken at scroll start)', () => {
    const t = setup();
    t.render(true); // gives the effects the terminal handle
    t.fx.noteUserScroll(); // gesture starts: baseline captured here
    shifted(t, 3);
    t.render();
    expect(rafQueue.length).toBe(1);
    flushFrames(performance.now(), 2, 16);
    expect(t.calls).toContain('drawImage');
  });

  test('does not animate streaming output (no recent user scroll)', () => {
    const t = setup();
    t.render(true);
    t.state.dirty = new Set([0]);
    t.render();
    shifted(t, 2);
    t.render();
    expect(rafQueue.length).toBe(0);
  });

  test('plain typing (no row shift) does not trigger a slide', () => {
    const t = setup();
    t.render(true);
    t.fx.noteUserScroll();
    t.state.dirty = new Set([0]);
    t.render();
    t.state.lines[3] = row(50);
    t.state.dirty = new Set([3]);
    t.render();
    expect(rafQueue.length).toBe(0);
  });
});

describe('ghostty-web next renderView compatibility', () => {
  test('tracks cursor trail and returns painted range when renderer unwraps getRenderView()', () => {
    const calls: Calls = [];
    const ctx = makeCtx(calls);
    const overlay = {
      className: '',
      width: 0,
      height: 0,
      style: {} as Record<string, string>,
      setAttribute() {},
      getContext: () => ctx,
      remove() {},
    };
    (globalThis as any).document = { createElement: () => overlay };
    (globalThis as any).requestAnimationFrame = (cb: (t: number) => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    (globalThis as any).cancelAnimationFrame = () => {};

    const termCanvas = { width: 200, height: 100, style: { width: '200px', height: '100px' } };
    const state = {
      cursor: { x: 2, y: 3, visible: true },
      lines: Array.from({ length: ROWS }, (_, y) => row(y)),
      held: false,
      painted: undefined as { start: number; end: number } | undefined,
    };
    const renderView = {
      isRowDirty: () => false,
      clearDirty: () => {},
    };
    const wasm = {
      getCursor: () => state.cursor,
      getLine: (y: number) => state.lines[y],
      isRowDirty: () => false,
      clearDirty: () => {
        throw new Error('renderer should call renderView.clearDirty, not wasm.clearDirty');
      },
      getRenderView: () => renderView,
      getPresentation: () => (state.held ? renderView : wasm),
      isPresentationHeld: () => state.held,
    };
    const renderer: any = {
      render: () => {
        renderView.clearDirty();
        return state.painted;
      },
      getCanvas: () => termCanvas,
      theme: { background: '#000000', cursor: '#ffffff' },
    };
    const term: any = { renderer, cols: COLS, rows: ROWS, getViewportY: () => 0 };
    const fx = installTerminalFx(term, { appendChild() {} } as any, { enabled: () => true });

    // Baseline forced render
    state.painted = { start: 0, end: ROWS - 1 };
    expect(renderer.render(wasm, true, 0, term)).toEqual({ start: 0, end: ROWS - 1 });

    // Incremental cursor move: return value is preserved AND trail starts
    state.cursor = { x: 6, y: 3, visible: true };
    state.painted = { start: 3, end: 3 };
    expect(renderer.render(wasm, false, 0, term)).toEqual({ start: 3, end: 3 });
    expect(rafQueue.length).toBe(1);
    flushFrames(performance.now(), 2, 16);
    expect(calls).toContain('fill');

    // Native DEC 2026 sync-output: fx.scanOutput BSU does NOT swallow origRender
    fx.scanOutput(new TextEncoder().encode('\x1b[?2026h'));
    state.held = true;
    state.painted = { start: 3, end: 3 };
    expect(renderer.render(wasm, false, 0, term)).toEqual({ start: 3, end: 3 });

    fx.dispose();
  });
});

describe('post-resize snapshot hold', () => {
  test('captures pre-resize canvas and releases cleanly on releaseResizeHold()', () => {
    const t = setup();
    t.fx.holdResizeSnapshot();
    expect(t.calls).toContain('drawImage');
    t.fx.noteResizeOutput();
    t.fx.releaseResizeHold();
    // Subsequent frames stop drawing the snapshot
    const before = t.calls.length;
    flushFrames(performance.now() + 16, 2, 16);
    expect(t.calls.length).toBe(before);
  });

  test('dissolves the snapshot instead of cutting when the hold expires', () => {
    const t = setup();
    t.fx.holdResizeSnapshot();
    const end = performance.now() + 1000; // past the hard cap, so the hold is over
    const before = t.calls.length;
    expect(t.fx.isResizeSettled()).toBe(false);
    flushFrames(end, 1);
    flushFrames(end + 80, 1);
    expect(t.fx.isResizeSettled()).toBe(false);
    expect(t.calls.length).toBeGreaterThan(before); // still blending mid-fade
    flushFrames(end + 200, 1);
    expect(t.fx.isResizeSettled()).toBe(true);
    const done = t.calls.length;
    flushFrames(end + 216, 3);
    expect(t.calls.length).toBe(done); // and then it stops
  });
});

describe('lifecycle', () => {
  test('dispose restores the original render and removes the overlay', () => {
    const t = setup();
    expect(t.renderer.render).not.toBe(t.origRender);
    t.fx.dispose();
    expect(t.renderer.render).toBe(t.origRender);
    expect(t.removed).toBe(true);
  });
});
