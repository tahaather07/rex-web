export type HapticKind = 'tap' | 'latch' | 'repeat' | 'select' | 'success' | 'warning';

const STORAGE_KEY = 'rex_web_haptics';

const HAPTIC_PATTERNS: Record<HapticKind, number | number[]> = {
  tap: 8,
  latch: 12,
  repeat: 4,
  select: [6, 30, 6],
  success: [10, 40, 14],
  warning: [18, 60, 18],
};

export function isHapticsEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined') return true;
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'false' || saved === '0') return false;
    return true;
  } catch {
    return true;
  }
}

export function setHapticsEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(STORAGE_KEY, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function haptic(kind: HapticKind): void {
  if (!isHapticsEnabled()) return;
  if (typeof navigator === 'undefined' || !('vibrate' in navigator)) return;
  if (typeof navigator.vibrate !== 'function') return;
  try {
    navigator.vibrate(HAPTIC_PATTERNS[kind]);
  } catch {
    // Ignore browsers that block vibration outside user activation
  }
}
