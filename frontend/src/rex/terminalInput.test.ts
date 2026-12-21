// @ts-ignore - bun:test types are provided at runtime by Bun
import { describe, expect, test } from 'bun:test';
import { computeCompositionDelta } from './mobileInput';
import { applyLatchedModifiers, classifyTerminalData, encodeTermKey } from './termKeys';
import { createAppShortcutPassthrough } from './keyRouting';

function makeKeyEvent(
  init: Partial<Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey'>>,
): KeyboardEvent {
  return {
    key: init.key ?? '',
    ctrlKey: init.ctrlKey ?? false,
    shiftKey: init.shiftKey ?? false,
    altKey: init.altKey ?? false,
    metaKey: init.metaKey ?? false,
  } as KeyboardEvent;
}

describe('computeCompositionDelta', () => {
  test('streams incremental ASCII additions', () => {
    expect(computeCompositionDelta('', 'g')).toBe('g');
    expect(computeCompositionDelta('g', 'gi')).toBe('i');
    expect(computeCompositionDelta('gi', 'git')).toBe('t');
  });

  test('computes minimal backspace + suffix for autocorrect / edits', () => {
    expect(computeCompositionDelta('teh', 'the')).toBe('\x7f\x7fhe');
    expect(computeCompositionDelta('helo', 'hello')).toBe('\x7flo');
    expect(computeCompositionDelta('hello', 'hello')).toBe('');
    expect(computeCompositionDelta('hello', 'hel')).toBe('\x7f\x7f');
    expect(computeCompositionDelta('ab', '')).toBe('\x7f\x7f');
  });

  test('uses Unicode code points for emoji and astral characters', () => {
    // Each emoji is 2 UTF-16 code units, so naive .length would emit 2 backspaces instead of 1
    expect(computeCompositionDelta('hi😀', 'hi🎉')).toBe('\x7f🎉');
    expect(computeCompositionDelta('😀😁', '😀')).toBe('\x7f');
    expect(computeCompositionDelta('🚀a', '🚀b')).toBe('\x7fb');
    expect(computeCompositionDelta('', '🔥')).toBe('🔥');
  });

  test('handles CJK IME conversions cleanly', () => {
    expect(computeCompositionDelta('にほん', '日本')).toBe('\x7f\x7f\x7f日本');
    expect(computeCompositionDelta('日本', '日本語')).toBe('語');
  });
});

describe('encodeTermKey', () => {
  test('encodes arrow keys in normal and DECCKM modes', () => {
    expect(encodeTermKey('up', {}, false)).toBe('\x1b[A');
    expect(encodeTermKey('down', {}, false)).toBe('\x1b[B');
    expect(encodeTermKey('right', {}, false)).toBe('\x1b[C');
    expect(encodeTermKey('left', {}, false)).toBe('\x1b[D');

    expect(encodeTermKey('up', {}, true)).toBe('\x1bOA');
    expect(encodeTermKey('down', {}, true)).toBe('\x1bOB');
    expect(encodeTermKey('right', {}, true)).toBe('\x1bOC');
    expect(encodeTermKey('left', {}, true)).toBe('\x1bOD');
  });

  test('encodes modified arrow keys using CSI 1;m format even when DECCKM is on', () => {
    expect(encodeTermKey('up', { shift: true }, false)).toBe('\x1b[1;2A');
    expect(encodeTermKey('right', { alt: true }, true)).toBe('\x1b[1;3C');
    expect(encodeTermKey('left', { shift: true, alt: true }, false)).toBe('\x1b[1;4D');
    expect(encodeTermKey('left', { ctrl: true }, true)).toBe('\x1b[1;5D');
    expect(encodeTermKey('down', { ctrl: true, shift: true }, false)).toBe('\x1b[1;6B');
    expect(encodeTermKey('up', { ctrl: true, alt: true }, false)).toBe('\x1b[1;7A');
    expect(encodeTermKey('up', { shift: true, alt: true, ctrl: true }, true)).toBe('\x1b[1;8A');
  });

  test('encodes home, end, pageup, pagedown, and delete', () => {
    expect(encodeTermKey('home', {}, false)).toBe('\x1b[H');
    expect(encodeTermKey('end', {}, false)).toBe('\x1b[F');
    expect(encodeTermKey('home', {}, true)).toBe('\x1bOH');
    expect(encodeTermKey('end', {}, true)).toBe('\x1bOF');
    expect(encodeTermKey('home', { ctrl: true }, true)).toBe('\x1b[1;5H');
    expect(encodeTermKey('end', { shift: true }, false)).toBe('\x1b[1;2F');

    expect(encodeTermKey('pageup', {}, false)).toBe('\x1b[5~');
    expect(encodeTermKey('pagedown', {}, false)).toBe('\x1b[6~');
    expect(encodeTermKey('pageup', { ctrl: true }, false)).toBe('\x1b[5;5~');
    expect(encodeTermKey('pagedown', { shift: true }, false)).toBe('\x1b[6;2~');

    expect(encodeTermKey('delete', {}, false)).toBe('\x1b[3~');
    expect(encodeTermKey('delete', { ctrl: true }, false)).toBe('\x1b[3;5~');
  });

  test('encodes tab, esc, backspace, and enter with modifiers', () => {
    expect(encodeTermKey('tab', {}, false)).toBe('\t');
    expect(encodeTermKey('tab', { shift: true }, false)).toBe('\x1b[Z');
    expect(encodeTermKey('esc', {}, false)).toBe('\x1b');
    expect(encodeTermKey('backspace', {}, false)).toBe('\x7f');
    expect(encodeTermKey('backspace', { ctrl: true }, false)).toBe('\x08');
    expect(encodeTermKey('backspace', { alt: true }, false)).toBe('\x1b\x7f');
    expect(encodeTermKey('backspace', { ctrl: true, alt: true }, false)).toBe('\x1b\x08');
    expect(encodeTermKey('enter', {}, false)).toBe('\r');
    expect(encodeTermKey('enter', { alt: true }, false)).toBe('\x1b\r');
  });
});

describe('applyLatchedModifiers', () => {
  test('supports LatchState off, once, lock and legacy booleans', () => {
    expect(applyLatchedModifiers('c', { ctrl: 'off', alt: 'off' })).toEqual({
      out: 'c',
      consumed: false,
    });
    expect(applyLatchedModifiers('c', { ctrl: 'once', alt: 'off' })).toEqual({
      out: '\x03',
      consumed: true,
    });
    expect(applyLatchedModifiers('c', { ctrl: 'lock', alt: 'off' })).toEqual({
      out: '\x03',
      consumed: false,
    });
    expect(applyLatchedModifiers('c', { ctrl: 'lock', alt: 'once' })).toEqual({
      out: '\x1b\x03',
      consumed: true,
    });
    expect(applyLatchedModifiers('f', { ctrl: false, alt: true })).toEqual({
      out: '\x1bf',
      consumed: true,
    });
    expect(applyLatchedModifiers(' ', { ctrl: 'once', alt: 'off' })).toEqual({
      out: '\x00',
      consumed: true,
    });
    expect(applyLatchedModifiers('/', { ctrl: 'once', alt: 'off' })).toEqual({
      out: '\x1f',
      consumed: true,
    });
    expect(applyLatchedModifiers('\x1b[A', { ctrl: 'once', alt: 'off' })).toEqual({
      out: '\x1b[A',
      consumed: false,
    });
  });
});

describe('createAppShortcutPassthrough', () => {
  test('macOS passes app shortcuts to App while keeping Cmd+C/V and Ctrl+* untouched for terminal', () => {
    const handler = createAppShortcutPassthrough(true);

    for (const k of ['k', 'b', 't', 'd', 'w', 'l', '[', ']', 'K', 'D', 'L']) {
      expect(handler(makeKeyEvent({ key: k, metaKey: true }))).toBe(true);
    }
    expect(handler(makeKeyEvent({ key: 'D', metaKey: true, shiftKey: true }))).toBe(true);
    expect(handler(makeKeyEvent({ key: 'T', metaKey: true, shiftKey: true }))).toBe(true);
    expect(handler(makeKeyEvent({ key: 'V', metaKey: true, shiftKey: true }))).toBe(true);
    expect(handler(makeKeyEvent({ key: 'P', metaKey: true, shiftKey: true }))).toBe(true);
    expect(handler(makeKeyEvent({ key: 'Enter', metaKey: true, shiftKey: true }))).toBe(true);
    expect(handler(makeKeyEvent({ key: 'Enter', metaKey: true, shiftKey: false }))).toBe(false);

    // Ctrl shortcuts (including Ctrl+L, Ctrl+C, Ctrl+V) must reach the shell on macOS
    for (const k of ['d', 'k', 'b', 't', 'c', 'w', 'z', 'l', 'v']) {
      expect(handler(makeKeyEvent({ key: k, ctrlKey: true }))).toBe(false);
    }
    // Cmd+C / Cmd+V / plain Cmd+P should not be hijacked as app shortcuts
    expect(handler(makeKeyEvent({ key: 'c', metaKey: true }))).toBe(false);
    expect(handler(makeKeyEvent({ key: 'v', metaKey: true }))).toBe(false);
    expect(handler(makeKeyEvent({ key: 'p', metaKey: true }))).toBe(false);
    // Cmd+Alt+K should not pass through
    expect(handler(makeKeyEvent({ key: 'k', metaKey: true, altKey: true }))).toBe(false);
  });

  test('Linux/Windows passes Ctrl+Shift app shortcuts to App and keeps plain Ctrl+* untouched for terminal', () => {
    const handler = createAppShortcutPassthrough(false);

    for (const k of ['k', 'b', 't', 'd', 'e', 'o', 'w', 'z', 'u', 'y', 'p', 'l', '[', ']', '{', '}', 'K', 'D', 'Z', 'U', 'Y', 'P', 'L']) {
      expect(handler(makeKeyEvent({ key: k, ctrlKey: true, shiftKey: true }))).toBe(true);
    }

    // Plain Ctrl+* (including Ctrl+L, Ctrl+C, Ctrl+V) MUST reach the terminal shell!
    for (const k of ['d', 'k', 'b', 't', 'c', 'e', 'o', 'w', 'z', 'l', 'v', 'u', 'y', 'p']) {
      expect(handler(makeKeyEvent({ key: k, ctrlKey: true, shiftKey: false }))).toBe(false);
    }

    // Ctrl+Shift+C / Ctrl+Shift+V remain untouched for copy/paste
    expect(handler(makeKeyEvent({ key: 'c', ctrlKey: true, shiftKey: true }))).toBe(false);
    expect(handler(makeKeyEvent({ key: 'v', ctrlKey: true, shiftKey: true }))).toBe(false);

    // Meta+K or Ctrl+Shift+Alt+K or unmapped Ctrl+Shift+X should NOT pass through
    expect(handler(makeKeyEvent({ key: 'k', metaKey: true }))).toBe(false);
    expect(handler(makeKeyEvent({ key: 'k', ctrlKey: true, shiftKey: true, altKey: true }))).toBe(false);
    expect(handler(makeKeyEvent({ key: 'x', ctrlKey: true, shiftKey: true }))).toBe(false);
  });
});

describe('classifyTerminalData', () => {
  test('identifies synthetic VT/query/Mode 2048 responses so they can be suppressed', () => {
    expect(classifyTerminalData('\x1b[48;45;56;720;448t')).toBe('vt-response');
    expect(classifyTerminalData('\x1b[48;50;65t')).toBe('vt-response');
    expect(classifyTerminalData('\x1b[?62;22c')).toBe('vt-response');
    expect(classifyTerminalData('\x1b[>1;10;0c')).toBe('vt-response');
    expect(classifyTerminalData('\x1b[12;34R')).toBe('vt-response');
    expect(classifyTerminalData('\x1b[?2048;1$y')).toBe('vt-response');
    expect(classifyTerminalData('\x1b[?0u')).toBe('vt-response');
    expect(classifyTerminalData('\x1bP>|ghostty 1.0\x1b\\')).toBe('vt-response');
    expect(classifyTerminalData('\x1b]11;rgb:0c0c/0c0c/0c0c\x1b\\')).toBe('vt-response');
  });

  test('separates Mode 1004 focus and mouse reports from human typing', () => {
    expect(classifyTerminalData('\x1b[I')).toBe('focus');
    expect(classifyTerminalData('\x1b[O')).toBe('focus');
    expect(classifyTerminalData('\x1b[<0;12;5M')).toBe('mouse');
    expect(classifyTerminalData('\x1b[<64;12;5M')).toBe('mouse');
    expect(classifyTerminalData('a')).toBe('user');
    expect(classifyTerminalData('\x1b[A')).toBe('user');
    expect(classifyTerminalData('\r')).toBe('user');
  });
});
