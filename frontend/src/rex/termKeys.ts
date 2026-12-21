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
