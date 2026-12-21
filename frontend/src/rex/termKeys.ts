export type LatchState = 'off' | 'once' | 'lock';

export interface ModifierLatch {
  ctrl: LatchState;
  alt: LatchState;
}

export type ModifierLatchLike = {
  ctrl: LatchState | boolean;
  alt: LatchState | boolean;
};

export type TermKeyName =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'home'
  | 'end'
  | 'pageup'
  | 'pagedown'
  | 'tab'
  | 'esc'
  | 'backspace'
  | 'enter'
  | 'delete';

export type TermInput =
  | string
  | { key: TermKeyName; shift?: boolean; ctrl?: boolean; alt?: boolean }
  | { paste: string };

export function isLatchActive(state: LatchState | boolean): boolean {
  return state === true || state === 'once' || state === 'lock';
}

export function isLatchOneShot(state: LatchState | boolean): boolean {
  return state === true || state === 'once';
}

export function encodeTermKey(
  key: TermKeyName,
  mods: { shift?: boolean; ctrl?: boolean; alt?: boolean } = {},
  decckm = false,
): string {
  const shift = Boolean(mods.shift);
  const ctrl = Boolean(mods.ctrl);
  const alt = Boolean(mods.alt);
  const hasMods = shift || ctrl || alt;
  const m = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0);

  switch (key) {
    case 'up':
      if (hasMods) return `\x1b[1;${m}A`;
      return decckm ? '\x1bOA' : '\x1b[A';
    case 'down':
      if (hasMods) return `\x1b[1;${m}B`;
      return decckm ? '\x1bOB' : '\x1b[B';
    case 'right':
      if (hasMods) return `\x1b[1;${m}C`;
      return decckm ? '\x1bOC' : '\x1b[C';
    case 'left':
      if (hasMods) return `\x1b[1;${m}D`;
      return decckm ? '\x1bOD' : '\x1b[D';
    case 'home':
      if (hasMods) return `\x1b[1;${m}H`;
      return decckm ? '\x1bOH' : '\x1b[H';
    case 'end':
      if (hasMods) return `\x1b[1;${m}F`;
      return decckm ? '\x1bOF' : '\x1b[F';
    case 'pageup':
      return hasMods ? `\x1b[5;${m}~` : '\x1b[5~';
    case 'pagedown':
      return hasMods ? `\x1b[6;${m}~` : '\x1b[6~';
    case 'tab':
      if (shift) return '\x1b[Z';
      return alt ? '\x1b\t' : '\t';
    case 'esc':
      return '\x1b';
    case 'backspace':
      if (ctrl && alt) return '\x1b\x08';
      if (ctrl) return '\x08';
      if (alt) return '\x1b\x7f';
      return '\x7f';
    case 'enter':
      return alt ? '\x1b\r' : '\r';
    case 'delete':
      return hasMods ? `\x1b[3;${m}~` : '\x1b[3~';
  }
}

export function applyLatchedModifiers(
  data: string,
  latch: { ctrl: LatchState | boolean; alt: LatchState | boolean },
): { out: string; consumed: boolean } {
  const ctrlOn = isLatchActive(latch.ctrl);
  const altOn = isLatchActive(latch.alt);
  if (!ctrlOn && !altOn) return { out: data, consumed: false };
  if (data.length !== 1) return { out: data, consumed: false };

  let out = data;
  if (ctrlOn) {
    const ch = data.toUpperCase().charCodeAt(0);
    if (ch >= 64 && ch <= 95) {
      out = String.fromCharCode(ch - 64);
    } else if (data === ' ') {
      out = '\x00';
    } else if (data === '/') {
      out = '\x1f';
    } else if (data === '?') {
      out = '\x7f';
    } else if (data === '\x7f') {
      out = '\x08';
    }
  }
  if (altOn) {
    out = `\x1b${out}`;
  }
  const consumed = (ctrlOn && isLatchOneShot(latch.ctrl)) || (altOn && isLatchOneShot(latch.alt));
  return { out, consumed };
}

export type TerminalDataKind = 'user' | 'focus' | 'mouse' | 'vt-response';

// Automatic VT responses synthesized by libghostty/ghostty-web (Mode 2048 resize reports,
// DA1/DA2/DA3, DSR/CPR, DECRQM, Kitty keyboard query, XTVERSION/DCS, OSC 4/10/11/12).
// Rex server runs its own VT emulator on the host and answers these natively; forwarding
// browser-synthesized replies duplicates responses and triggers multi-client resize loops.
const VT_RESPONSE_RE =
  /^(?:\x1b\[48;\d+;\d+(?:;\d+;\d+)?t|\x1b\[[?>=][\d;]*c|\x1b\[\??\d+(?:;\d+)?[Rn]|\x1b\[\??\d+;\d+\$y|\x1b\[\?\d+u|\x1bP[^\x1b]*\x1b\\|\x1b\](?:4;\d+;|1[012];)[^\x07\x1b]*(?:\x07|\x1b\\))$/;

const SGR_MOUSE_RE = /^\x1b\[<\d+;\d+;\d+[Mm]$/;

export function classifyTerminalData(data: string): TerminalDataKind {
  if (!data) return 'user';
  if (data === '\x1b[I' || data === '\x1b[O') return 'focus';
  if (SGR_MOUSE_RE.test(data) || (data.length === 6 && data.startsWith('\x1b[M'))) {
    return 'mouse';
  }
  if (VT_RESPONSE_RE.test(data)) return 'vt-response';
  return 'user';
}
