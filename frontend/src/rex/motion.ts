import { useSyncExternalStore } from 'react';

/**
 * Animation style, mirroring native Rex's AnimationStyle setting:
 *  - snappy:  short, crisp transitions
 *  - natural: slightly longer, gentle spring
 *  - off:     no motion (also forced when the OS asks for reduced motion)
 */
export type AnimationStyle = 'snappy' | 'natural' | 'off';

const STYLE_KEY = 'rex.animStyle';
const LEGACY_KEY = 'rex.animations'; // earlier on/off switch: '0' meant off
const listeners = new Set<() => void>();

const reducedMq: MediaQueryList | null =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;
reducedMq?.addEventListener?.('change', () => listeners.forEach((l) => l()));

function readUserStyle(): AnimationStyle {
  try {
    const v = localStorage.getItem(STYLE_KEY);
    if (v === 'snappy' || v === 'natural' || v === 'off') return v;
    if (localStorage.getItem(LEGACY_KEY) === '0') return 'off';
  } catch {
    // storage unavailable: fall through to the default
  }
  return 'natural';
}

/** The style actually in effect (reduced motion wins). */
export function getAnimationStyle(): AnimationStyle {
  if (reducedMq?.matches) return 'off';
  return readUserStyle();
}

/** The user's chosen style, even if reduced motion currently overrides it (for the settings UI). */
export function getChosenAnimationStyle(): AnimationStyle {
  return readUserStyle();
}

export function getAnimationsEnabled(): boolean {
  return getAnimationStyle() !== 'off';
}

export function setAnimationStyle(style: AnimationStyle): void {
  try {
    localStorage.setItem(STYLE_KEY, style);
    localStorage.removeItem(LEGACY_KEY);
  } catch {
    // ignore storage failures
  }
  listeners.forEach((l) => l());
}

export function cycleAnimationStyle(): AnimationStyle {
  const order: AnimationStyle[] = ['natural', 'snappy', 'off'];
  const next = order[(order.indexOf(readUserStyle()) + 1) % order.length];
  setAnimationStyle(next);
  return next;
}

function syncDocument(): void {
  if (typeof document === 'undefined') return;
  const style = getAnimationStyle();
  const root = document.documentElement;
  root.dataset.animStyle = style;
  root.classList.toggle('rex-no-anim', style === 'off');
}
listeners.add(syncDocument);
syncDocument();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAnimationStyle(): AnimationStyle {
  return useSyncExternalStore(subscribe, getAnimationStyle, () => 'natural' as AnimationStyle);
}

export function useAnimationsEnabled(): boolean {
  return useAnimationStyle() !== 'off';
}
