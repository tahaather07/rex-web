import type { LayoutNode } from './types';

/** A length as `p * 100%` of the stage plus `px` pixels, so gutters stay exactly 8px at any size. */
export interface Len {
  p: number;
  px: number;
}

export interface PaneRect {
  x: Len;
  y: Len;
  w: Len;
  h: Len;
}

export interface PanePlacement {
  blockId: string;
  rect: PaneRect;
}

export interface DividerPlacement {
  /** 'horizontal' = panes side by side (a vertical bar), 'vertical' = panes stacked. */
  direction: 'horizontal' | 'vertical';
  beforeBlockId: string;
  afterBlockId: string;
  /** Bar rectangle. */
  rect: PaneRect;
  /** The whole split's rectangle, used to turn a pointer position into a ratio. */
  parent: PaneRect;
}

export const GUTTER_PX = 8;

const len = (p: number, px: number): Len => ({ p, px });
const add = (a: Len, b: Len): Len => len(a.p + b.p, a.px + b.px);
const scale = (a: Len, k: number): Len => len(a.p * k, a.px * k);

export const FULL_RECT: PaneRect = { x: len(0, 0), y: len(0, 0), w: len(1, 0), h: len(1, 0) };

export function firstBlockId(node: LayoutNode): string | null {
  if (node.block_id) return node.block_id;
  if (node.split) return firstBlockId(node.split.before) || firstBlockId(node.split.after);
  return null;
}

export function findSplitRatio(root: LayoutNode | null | undefined, key: string): number | null {
  if (!root || !root.split) return null;
  const b = firstBlockId(root.split.before);
  const a = firstBlockId(root.split.after);
  if (b && a && `${b}|${a}` === key) return root.split.ratio;
  return findSplitRatio(root.split.before, key) ?? findSplitRatio(root.split.after, key);
}

export function computeLayout(
  root: LayoutNode,
  gutter: number = GUTTER_PX,
  ratioOverrides?: Record<string, number>,
): { panes: PanePlacement[]; dividers: DividerPlacement[] } {
  const panes: PanePlacement[] = [];
  const dividers: DividerPlacement[] = [];

  const walk = (node: LayoutNode, rect: PaneRect) => {
    if (node.block_id) {
      panes.push({ blockId: node.block_id, rect });
      return;
    }
    const split = node.split;
    if (!split) return;
    const b = firstBlockId(split.before);
    const a = firstBlockId(split.after);
    const overrideKey = b && a ? `${b}|${a}` : null;
    const rawRatio =
      overrideKey && ratioOverrides && overrideKey in ratioOverrides
        ? ratioOverrides[overrideKey]
        : split.ratio;
    const ratio = Math.min(0.97, Math.max(0.03, rawRatio));
    const horizontal = split.direction === 'horizontal';

    if (horizontal) {
      const usable = add(rect.w, len(0, -gutter));
      const bw = scale(usable, ratio);
      const aw = scale(usable, 1 - ratio);
      const before: PaneRect = { x: rect.x, y: rect.y, w: bw, h: rect.h };
      const bar: PaneRect = { x: add(rect.x, bw), y: rect.y, w: len(0, gutter), h: rect.h };
      const after: PaneRect = { x: add(add(rect.x, bw), len(0, gutter)), y: rect.y, w: aw, h: rect.h };
      if (b && a) dividers.push({ direction: 'horizontal', beforeBlockId: b, afterBlockId: a, rect: bar, parent: rect });
      walk(split.before, before);
      walk(split.after, after);
    } else {
      const usable = add(rect.h, len(0, -gutter));
      const bh = scale(usable, ratio);
      const ah = scale(usable, 1 - ratio);
      const before: PaneRect = { x: rect.x, y: rect.y, w: rect.w, h: bh };
      const bar: PaneRect = { x: rect.x, y: add(rect.y, bh), w: rect.w, h: len(0, gutter) };
      const after: PaneRect = { x: rect.x, y: add(add(rect.y, bh), len(0, gutter)), w: rect.w, h: ah };
      if (b && a) dividers.push({ direction: 'vertical', beforeBlockId: b, afterBlockId: a, rect: bar, parent: rect });
      walk(split.before, before);
      walk(split.after, after);
    }
  };

  walk(root, FULL_RECT);
  return { panes, dividers };
}

const css = (l: Len): string => `calc(${(l.p * 100).toFixed(4)}% + ${l.px.toFixed(3)}px)`;

export function rectToStyle(r: PaneRect): { left: string; top: string; width: string; height: string } {
  return { left: css(r.x), top: css(r.y), width: css(r.w), height: css(r.h) };
}

/** Resolve a rect to pixels for a stage of the given size (used for drag maths). */
export function resolveRect(r: PaneRect, stageW: number, stageH: number) {
  const px = (l: Len, total: number) => l.p * total + l.px;
  return { x: px(r.x, stageW), y: px(r.y, stageH), w: px(r.w, stageW), h: px(r.h, stageH) };
}

/** Pointer offset inside a split (in px from its start edge) -> ratio, accounting for the gutter. */
export function pointerToRatio(offsetPx: number, splitSizePx: number, gutter: number = GUTTER_PX): number {
  const usable = Math.max(1, splitSizePx - gutter);
  return Math.min(0.88, Math.max(0.12, (offsetPx - gutter / 2) / usable));
}
