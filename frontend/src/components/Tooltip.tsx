import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export type TooltipSide = 'top' | 'bottom' | 'left' | 'right';

export interface TooltipProps {
  /** Primary short title describing what this element is or does. */
  label: string;
  /** Optional secondary line (status, server details, full path, current mode, etc.). */
  description?: string;
  /** Optional keyboard shortcut keycaps, e.g. ['⌘', 'D'] or ['Ctrl', 'Shift', 'D']. */
  shortcut?: readonly string[];
  /** Preferred side relative to the trigger; automatically flips if clipped by viewport. */
  side?: TooltipSide;
  /** Disable tooltip rendering (e.g. while dragging a divider). */
  disabled?: boolean;
  /** Delay in ms before first tooltip opens (switches instantly while hover group is warm). */
  delayMs?: number;
  children: React.ReactElement<Record<string, unknown>>;
}

export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface TooltipPosition {
  left: number;
  top: number;
  resolvedSide: TooltipSide;
}

const GAP_PX = 7;
const VIEWPORT_MARGIN_PX = 8;
const DEFAULT_DELAY_MS = 260;
const WARM_DELAY_MS = 40;
const WARM_WINDOW_MS = 450;

/**
 * Pure positioning math: places a tooltip of size (tipW, tipH) next to `anchor`,
 * flips to the opposite side if clipped, and clamps within the viewport.
 */
export function computeTooltipPosition(
  anchor: RectLike,
  tipW: number,
  tipH: number,
  preferredSide: TooltipSide,
  viewportW: number,
  viewportH: number,
): TooltipPosition {
  const fitsTop = anchor.top - GAP_PX - tipH >= VIEWPORT_MARGIN_PX;
  const fitsBottom = anchor.bottom + GAP_PX + tipH <= viewportH - VIEWPORT_MARGIN_PX;
  const fitsLeft = anchor.left - GAP_PX - tipW >= VIEWPORT_MARGIN_PX;
  const fitsRight = anchor.right + GAP_PX + tipW <= viewportW - VIEWPORT_MARGIN_PX;

  let side: TooltipSide = preferredSide;
  if (side === 'top' && !fitsTop && fitsBottom) side = 'bottom';
  else if (side === 'bottom' && !fitsBottom && fitsTop) side = 'top';
  else if (side === 'left' && !fitsLeft && fitsRight) side = 'right';
  else if (side === 'right' && !fitsRight && fitsLeft) side = 'left';

  let left = 0;
  let top = 0;

  if (side === 'top' || side === 'bottom') {
    left = anchor.left + anchor.width / 2 - tipW / 2;
    top = side === 'top' ? anchor.top - GAP_PX - tipH : anchor.bottom + GAP_PX;
  } else {
    left = side === 'left' ? anchor.left - GAP_PX - tipW : anchor.right + GAP_PX;
    top = anchor.top + anchor.height / 2 - tipH / 2;
  }

  const maxLeft = Math.max(VIEWPORT_MARGIN_PX, viewportW - tipW - VIEWPORT_MARGIN_PX);
  const maxTop = Math.max(VIEWPORT_MARGIN_PX, viewportH - tipH - VIEWPORT_MARGIN_PX);
  left = Math.min(Math.max(VIEWPORT_MARGIN_PX, left), maxLeft);
  top = Math.min(Math.max(VIEWPORT_MARGIN_PX, top), maxTop);

  return {
    left: Math.round(left),
    top: Math.round(top),
    resolvedSide: side,
  };
}

// Global hover-group controller: ensures only one tooltip is open or pending at a time
// and enables instant switching when gliding across adjacent toolbar/pane icons.
type DismissFn = () => void;
let activeId: string | null = null;
let activeDismiss: DismissFn | null = null;
let activeVisible = false;
let lastShownAt = 0;
let globalListenersAttached = false;

function dismissActiveTooltip(): void {
  const fn = activeDismiss;
  const wasVis = activeVisible;
  activeId = null;
  activeDismiss = null;
  activeVisible = false;
  if (wasVis) {
    lastShownAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  }
  fn?.();
}

function attachGlobalDismissListeners(): void {
  if (globalListenersAttached || typeof window === 'undefined') return;
  globalListenersAttached = true;
  const dismiss = () => {
    if (activeId !== null) {
      dismissActiveTooltip();
    }
  };
  window.addEventListener('pointerdown', dismiss, true);
  window.addEventListener('scroll', dismiss, true);
  window.addEventListener('resize', dismiss);
  window.addEventListener('blur', dismiss);
  window.addEventListener('keydown', dismiss, true);
}

function claimTooltip(id: string, dismiss: DismissFn): void {
  attachGlobalDismissListeners();
  if (activeId !== null && activeId !== id) {
    const prevDismiss = activeDismiss;
    const wasVis = activeVisible;
    activeId = null;
    activeDismiss = null;
    activeVisible = false;
    if (wasVis) {
      lastShownAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    }
    prevDismiss?.();
  }
  activeId = id;
  activeDismiss = dismiss;
  activeVisible = false;
}

function markTooltipVisible(id: string): void {
  if (activeId === id) {
    activeVisible = true;
    lastShownAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  }
}

function releaseTooltip(id: string, wasVisible: boolean): void {
  if (wasVisible) {
    lastShownAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  }
  if (activeId === id) {
    activeId = null;
    activeDismiss = null;
    activeVisible = false;
  }
}

function isWarm(): boolean {
  if (activeVisible) return true;
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return lastShownAt > 0 && now - lastShownAt <= WARM_WINDOW_MS;
}

export const Tooltip: React.FC<TooltipProps> = ({
  label,
  description,
  shortcut,
  side = 'bottom',
  disabled = false,
  delayMs = DEFAULT_DELAY_MS,
  children,
}) => {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<TooltipPosition | null>(null);
  const anchorElRef = useRef<HTMLElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<number | null>(null);
  const openRef = useRef(false);
  openRef.current = open;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const hideNow = useCallback(() => {
    clearTimer();
    const wasOpen = openRef.current;
    openRef.current = false;
    setOpen(false);
    setPos(null);
    releaseTooltip(id, wasOpen);
  }, [clearTimer, id]);

  const scheduleOpen = useCallback(
    (el: HTMLElement, immediate = false) => {
      if (disabled || !label) return;
      anchorElRef.current = el;
      const wait = immediate ? 0 : isWarm() ? WARM_DELAY_MS : delayMs;
      claimTooltip(id, hideNow);
      clearTimer();
      if (wait <= 0) {
        openRef.current = true;
        setOpen(true);
        markTooltipVisible(id);
      } else {
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          if (activeId !== id) return;
          openRef.current = true;
          setOpen(true);
          markTooltipVisible(id);
        }, wait);
      }
    },
    [clearTimer, delayMs, disabled, hideNow, id, label],
  );

  useEffect(() => {
    if (disabled && (openRef.current || timerRef.current !== null)) {
      hideNow();
    }
  }, [disabled, hideNow]);

  useEffect(() => {
    return () => {
      clearTimer();
      releaseTooltip(id, openRef.current);
    };
  }, [clearTimer, id]);

  useLayoutEffect(() => {
    if (!open) return;
    const anchor = anchorElRef.current;
    const tip = tipRef.current;
    if (!anchor || !tip) return;
    const rect = anchor.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      hideNow();
      return;
    }
    const next = computeTooltipPosition(
      rect,
      tip.offsetWidth,
      tip.offsetHeight,
      side,
      window.innerWidth,
      window.innerHeight,
    );
    setPos(next);
  }, [open, label, description, shortcut, side, hideNow]);

  const childProps = children.props as Record<string, unknown>;

  const handlePointerEnter = (e: React.PointerEvent<HTMLElement>) => {
    if (typeof childProps.onPointerEnter === 'function') {
      (childProps.onPointerEnter as (ev: React.PointerEvent<HTMLElement>) => void)(e);
    }
    if (e.pointerType === 'touch') return;
    scheduleOpen(e.currentTarget, false);
  };

  const handlePointerLeave = (e: React.PointerEvent<HTMLElement>) => {
    if (typeof childProps.onPointerLeave === 'function') {
      (childProps.onPointerLeave as (ev: React.PointerEvent<HTMLElement>) => void)(e);
    }
    if (e.pointerType === 'touch') return;
    hideNow();
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if (typeof childProps.onPointerDown === 'function') {
      (childProps.onPointerDown as (ev: React.PointerEvent<HTMLElement>) => void)(e);
    }
    hideNow();
  };

  const handleFocus = (e: React.FocusEvent<HTMLElement>) => {
    if (typeof childProps.onFocus === 'function') {
      (childProps.onFocus as (ev: React.FocusEvent<HTMLElement>) => void)(e);
    }
    try {
      if (!e.currentTarget.matches(':focus-visible')) return;
    } catch {
      return;
    }
    scheduleOpen(e.currentTarget, true);
  };

  const handleBlur = (e: React.FocusEvent<HTMLElement>) => {
    if (typeof childProps.onBlur === 'function') {
      (childProps.onBlur as (ev: React.FocusEvent<HTMLElement>) => void)(e);
    }
    hideNow();
  };

  const cloned = React.cloneElement(children, {
    onPointerEnter: handlePointerEnter,
    onPointerLeave: handlePointerLeave,
    onPointerDown: handlePointerDown,
    onFocus: handleFocus,
    onBlur: handleBlur,
    'aria-describedby': open ? id : (childProps['aria-describedby'] as string | undefined),
  });

  const portal =
    open && typeof document !== 'undefined'
      ? createPortal(
          <div
            ref={tipRef}
            id={id}
            role="tooltip"
            className={`rex-tooltip${pos ? ' ready' : ''}`}
            data-side={pos?.resolvedSide ?? side}
            style={
              pos
                ? { left: `${pos.left}px`, top: `${pos.top}px` }
                : { left: '-9999px', top: '-9999px' }
            }
          >
            <div className="rex-tooltip-row">
              <span className="rex-tooltip-label">{label}</span>
              {shortcut && shortcut.length > 0 && (
                <span className="rex-tooltip-keys" aria-hidden="true">
                  {shortcut.map((k, idx) => (
                    <kbd key={`${k}-${idx}`} className="rex-tooltip-kbd">
                      {k}
                    </kbd>
                  ))}
                </span>
              )}
            </div>
            {description && <div className="rex-tooltip-desc">{description}</div>}
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      {cloned}
      {portal}
    </>
  );
};
