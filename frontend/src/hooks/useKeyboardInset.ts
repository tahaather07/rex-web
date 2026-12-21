import { useEffect } from 'react';

/**
 * Tracks `window.visualViewport` resize & scroll events and writes
 * `--rex-vvh` and `--rex-kb-inset` directly onto `document.documentElement.style`
 * inside `requestAnimationFrame` with zero React state updates or re-renders
 * during Android/iOS virtual keyboard transitions.
 */
export function useKeyboardInset(enabled: boolean): void {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }

    const root = document.documentElement;

    const cleanupVars = () => {
      root.style.removeProperty('--rex-vvh');
      root.style.removeProperty('--rex-kb-inset');
    };

    if (!enabled) {
      cleanupVars();
      return;
    }

    const vv = window.visualViewport;
    if (!vv) {
      cleanupVars();
      return;
    }

    let rafId = 0;
    let lastVvh = '';
    let lastKbInset = '';

    const apply = () => {
      const vvh = `${Math.round(vv.height)}px`;
      const kbInset = `${Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop))}px`;

      if (vvh !== lastVvh) {
        root.style.setProperty('--rex-vvh', vvh);
        lastVvh = vvh;
      }

      if (kbInset !== lastKbInset) {
        root.style.setProperty('--rex-kb-inset', kbInset);
        lastKbInset = kbInset;
      }

      if (window.scrollY !== 0 || window.scrollX !== 0) {
        window.scrollTo(0, 0);
      }
    };

    const schedule = () => {
      if (rafId !== 0) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        apply();
      });
    };

    apply();

    vv.addEventListener('resize', schedule);
    vv.addEventListener('scroll', schedule);
    window.addEventListener('orientationchange', schedule);

    return () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      vv.removeEventListener('resize', schedule);
      vv.removeEventListener('scroll', schedule);
      window.removeEventListener('orientationchange', schedule);
      cleanupVars();
    };
  }, [enabled]);
}
