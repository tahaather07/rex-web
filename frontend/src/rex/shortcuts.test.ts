// @ts-ignore - bun:test types are provided at runtime by Bun
import { describe, expect, test } from 'bun:test';
import { formatShortcut, getShortcutKeys } from './shortcuts';
import { computeTooltipPosition } from '../components/Tooltip';

describe('app shortcuts registry', () => {
  test('returns macOS symbol keycaps when isMac=true', () => {
    expect(getShortcutKeys('commandPalette', true)).toEqual(['⌘', 'K']);
    expect(getShortcutKeys('toggleSidebar', true)).toEqual(['⌘', 'B']);
    expect(getShortcutKeys('newWindow', true)).toEqual(['⌘', 'T']);
    expect(getShortcutKeys('splitRight', true)).toEqual(['⌘', 'D']);
    expect(getShortcutKeys('splitDown', true)).toEqual(['⇧', '⌘', 'D']);
    expect(getShortcutKeys('zoomPane', true)).toEqual(['⇧', '⌘', '↵']);
    expect(getShortcutKeys('closePane', true)).toEqual(['⌘', 'W']);
    expect(getShortcutKeys('closeWindow', true)).toEqual(['⇧', '⌘', 'W']);
    expect(getShortcutKeys('undoClose', true)).toEqual(['⇧', '⌘', 'T']);
    expect(getShortcutKeys('clipboardHistory', true)).toEqual(['⇧', '⌘', 'V']);
    expect(getShortcutKeys('togglePreview', true)).toEqual(['⇧', '⌘', 'P']);
    expect(getShortcutKeys('nextPane', true)).toEqual(['⌘', ']']);
    expect(getShortcutKeys('prevPane', true)).toEqual(['⌘', '[']);
    expect(getShortcutKeys('clearTerminal', true)).toEqual(['⌘', 'L']);
    expect(formatShortcut('splitDown', true)).toBe('⇧⌘D');
    expect(formatShortcut('undoClose', true)).toBe('⇧⌘T');
    expect(formatShortcut('clipboardHistory', true)).toBe('⇧⌘V');
  });

  test('returns Ctrl+Shift keycaps on Linux/Windows when isMac=false', () => {
    expect(getShortcutKeys('commandPalette', false)).toEqual(['Ctrl', 'Shift', 'K']);
    expect(getShortcutKeys('toggleSidebar', false)).toEqual(['Ctrl', 'Shift', 'B']);
    expect(getShortcutKeys('newWindow', false)).toEqual(['Ctrl', 'Shift', 'T']);
    expect(getShortcutKeys('splitRight', false)).toEqual(['Ctrl', 'Shift', 'D']);
    expect(getShortcutKeys('splitDown', false)).toEqual(['Ctrl', 'Shift', 'O']);
    expect(getShortcutKeys('zoomPane', false)).toEqual(['Ctrl', 'Shift', 'Z']);
    expect(getShortcutKeys('closePane', false)).toEqual(['Ctrl', 'Shift', 'W']);
    expect(getShortcutKeys('undoClose', false)).toEqual(['Ctrl', 'Shift', 'U']);
    expect(getShortcutKeys('clipboardHistory', false)).toEqual(['Ctrl', 'Shift', 'Y']);
    expect(getShortcutKeys('togglePreview', false)).toEqual(['Ctrl', 'Shift', 'P']);
    expect(getShortcutKeys('nextPane', false)).toEqual(['Ctrl', 'Shift', ']']);
    expect(getShortcutKeys('prevPane', false)).toEqual(['Ctrl', 'Shift', '[']);
    expect(getShortcutKeys('clearTerminal', false)).toEqual(['Ctrl', 'Shift', 'L']);
    expect(formatShortcut('splitRight', false)).toBe('Ctrl+Shift+D');
    expect(formatShortcut('undoClose', false)).toBe('Ctrl+Shift+U');
    expect(formatShortcut('clipboardHistory', false)).toBe('Ctrl+Shift+Y');
  });
});

describe('computeTooltipPosition', () => {
  test('centers below anchor when preferredSide=bottom and space permits', () => {
    const pos = computeTooltipPosition(
      { left: 400, top: 20, right: 428, bottom: 48, width: 28, height: 28 },
      120,
      30,
      'bottom',
      1200,
      800,
    );
    expect(pos.resolvedSide).toBe('bottom');
    expect(pos.left).toBe(354);
    expect(pos.top).toBe(55);
  });

  test('flips from bottom to top near viewport bottom edge', () => {
    const pos = computeTooltipPosition(
      { left: 200, top: 760, right: 228, bottom: 788, width: 28, height: 28 },
      120,
      34,
      'bottom',
      1200,
      800,
    );
    expect(pos.resolvedSide).toBe('top');
    expect(pos.top).toBe(719);
  });

  test('flips from top to bottom near viewport top edge', () => {
    const pos = computeTooltipPosition(
      { left: 200, top: 8, right: 228, bottom: 36, width: 28, height: 28 },
      120,
      34,
      'top',
      1200,
      800,
    );
    expect(pos.resolvedSide).toBe('bottom');
    expect(pos.top).toBe(43);
  });

  test('clamps horizontally inside viewport near right edge (e.g. pane close button)', () => {
    const pos = computeTooltipPosition(
      { left: 1164, top: 16, right: 1192, bottom: 42, width: 28, height: 26 },
      160,
      32,
      'bottom',
      1200,
      800,
    );
    expect(pos.resolvedSide).toBe('bottom');
    expect(pos.left).toBe(1032); // 1200 - 160 - 8
  });

  test('flips from right to left when anchored near right viewport edge', () => {
    const pos = computeTooltipPosition(
      { left: 1120, top: 300, right: 1190, bottom: 328, width: 70, height: 28 },
      140,
      32,
      'right',
      1200,
      800,
    );
    expect(pos.resolvedSide).toBe('left');
    expect(pos.left).toBe(973); // 1120 - 7 - 140
  });
});
