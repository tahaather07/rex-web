// @ts-ignore - bun:test types are provided at runtime by Bun
import { describe, expect, test } from 'bun:test';
import { computeLayout, pointerToRatio, resolveRect, rectToStyle } from './paneLayout';
import type { LayoutNode } from './types';

const leaf = (id: string): LayoutNode => ({ rect: [0, 0, 0, 0], block_id: id });
const split = (direction: 'horizontal' | 'vertical', ratio: number, before: LayoutNode, after: LayoutNode): LayoutNode => ({
  rect: [0, 0, 0, 0],
  split: { direction, ratio, before, after } as any,
});

describe('computeLayout', () => {
  test('single pane fills the stage', () => {
    const { panes, dividers } = computeLayout(leaf('a'));
    expect(panes.length).toBe(1);
    expect(dividers.length).toBe(0);
    expect(resolveRect(panes[0].rect, 1000, 600)).toEqual({ x: 0, y: 0, w: 1000, h: 600 });
  });

  test('side-by-side split leaves exactly an 8px gutter and no overlap', () => {
    const { panes, dividers } = computeLayout(split('horizontal', 0.5, leaf('a'), leaf('b')));
    const a = resolveRect(panes[0].rect, 1008, 500);
    const b = resolveRect(panes[1].rect, 1008, 500);
    const bar = resolveRect(dividers[0].rect, 1008, 500);
    expect(a.w).toBe(500);
    expect(b.w).toBe(500);
    expect(a.x + a.w).toBe(bar.x);
    expect(bar.w).toBe(8);
    expect(bar.x + bar.w).toBe(b.x);
    expect(a.h).toBe(500);
  });

  test('stacked split respects the ratio', () => {
    const { panes } = computeLayout(split('vertical', 0.25, leaf('a'), leaf('b')));
    const a = resolveRect(panes[0].rect, 800, 808);
    const b = resolveRect(panes[1].rect, 800, 808);
    expect(a.h).toBe(200);
    expect(b.h).toBe(600);
    expect(b.y).toBe(208);
  });

  test('nested splits tile the stage completely', () => {
    const tree = split('horizontal', 0.5, leaf('a'), split('vertical', 0.5, leaf('b'), leaf('c')));
    const { panes, dividers } = computeLayout(tree);
    expect(panes.map((p) => p.blockId)).toEqual(['a', 'b', 'c']);
    expect(dividers.length).toBe(2);
    const W = 1008;
    const H = 508;
    const r = panes.map((p) => resolveRect(p.rect, W, H));
    expect(r[1].x).toBe(r[2].x);
    expect(r[1].w).toBe(r[0].w); // right column equals the left pane width
    expect(r[1].y + r[1].h + 8).toBe(r[2].y);
    expect(r[2].y + r[2].h).toBe(H);
  });

  test('css output uses calc with a percentage and a pixel part', () => {
    const { panes } = computeLayout(split('horizontal', 0.5, leaf('a'), leaf('b')));
    expect(rectToStyle(panes[1].rect).left).toMatch(/^calc\(50\.0000% \+ 4\.000px\)$/);
  });
});

describe('pointerToRatio', () => {
  test('centre of the gutter maps back to the ratio that produced it', () => {
    const size = 1008;
    const ratio = 0.3;
    const gutterCentre = ratio * (size - 8) + 4;
    expect(pointerToRatio(gutterCentre, size)).toBeCloseTo(ratio, 6);
  });
  test('clamps to a usable range', () => {
    expect(pointerToRatio(-50, 1000)).toBe(0.12);
    expect(pointerToRatio(5000, 1000)).toBe(0.88);
  });
});
