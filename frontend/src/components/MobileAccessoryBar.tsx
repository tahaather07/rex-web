import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, Clipboard, Keyboard } from 'lucide-react';
import type { LatchState, ModifierLatch, TermInput } from '../rex/termKeys';
import { haptic } from '../rex/haptics';

export interface MobileAccessoryBarProps {
  latch: ModifierLatch;
  onToggleCtrl: () => void;
  onToggleAlt: () => void;
  onSendKey: (input: TermInput) => void;
  onPaste: () => void;
  onHideKeyboard?: () => void;
}

interface ScrollKeyDef {
  label: string;
  input: TermInput;
  repeatable?: boolean;
  ariaLabel?: string;
}

const SCROLL_KEYS: ScrollKeyDef[] = [
  { label: '↑', input: { key: 'up' }, repeatable: true, ariaLabel: 'Up arrow' },
  { label: '↓', input: { key: 'down' }, repeatable: true, ariaLabel: 'Down arrow' },
  { label: '←', input: { key: 'left' }, repeatable: true, ariaLabel: 'Left arrow' },
  { label: '→', input: { key: 'right' }, repeatable: true, ariaLabel: 'Right arrow' },
  { label: '^C', input: '\x03', ariaLabel: 'Ctrl+C' },
  { label: '|', input: '|', ariaLabel: 'Pipe' },
  { label: '~', input: '~', ariaLabel: 'Tilde' },
  { label: '/', input: '/', ariaLabel: 'Slash' },
  { label: '-', input: '-', ariaLabel: 'Hyphen' },
  { label: '^D', input: '\x04', ariaLabel: 'Ctrl+D' },
  { label: '^Z', input: '\x1a', ariaLabel: 'Ctrl+Z' },
  { label: '^L', input: '\x0c', ariaLabel: 'Ctrl+L' },
  { label: 'Home', input: { key: 'home' }, ariaLabel: 'Home' },
  { label: 'End', input: { key: 'end' }, ariaLabel: 'End' },
  { label: 'PgUp', input: { key: 'pageup' }, repeatable: true, ariaLabel: 'Page Up' },
  { label: 'PgDn', input: { key: 'pagedown' }, repeatable: true, ariaLabel: 'Page Down' },
];

const MOVE_CANCEL_PX_SQ = 10 * 10;
const REPEAT_DELAY_MS = 380;
const REPEAT_INTERVAL_MS = 45;

interface PressState {
  active: boolean;
  pointerId: number;
  startX: number;
  startY: number;
  cancelled: boolean;
  repeated: boolean;
  repeatTicks: number;
}

interface KeyButtonProps {
  children: React.ReactNode;
  className?: string;
  title?: string;
  ariaLabel?: string;
  ariaPressed?: boolean;
  hapticKind?: 'tap' | 'latch';
  repeatable?: boolean;
  onTrigger: () => void;
}

const KeyButton: React.FC<KeyButtonProps> = React.memo(
  ({
    children,
    className = '',
    title,
    ariaLabel,
    ariaPressed,
    hapticKind = 'tap',
    repeatable = false,
    onTrigger,
  }) => {
    const [pressed, setPressed] = useState(false);
    const onTriggerRef = useRef(onTrigger);
    onTriggerRef.current = onTrigger;

    const delayTimerRef = useRef<number | null>(null);
    const intervalTimerRef = useRef<number | null>(null);
    const pressRef = useRef<PressState>({
      active: false,
      pointerId: -1,
      startX: 0,
      startY: 0,
      cancelled: false,
      repeated: false,
      repeatTicks: 0,
    });

    const clearTimers = useCallback(() => {
      if (delayTimerRef.current !== null) {
        window.clearTimeout(delayTimerRef.current);
        delayTimerRef.current = null;
      }
      if (intervalTimerRef.current !== null) {
        window.clearInterval(intervalTimerRef.current);
        intervalTimerRef.current = null;
      }
    }, []);

    const cancelPress = useCallback(() => {
      clearTimers();
      pressRef.current.active = false;
      pressRef.current.cancelled = true;
      setPressed(false);
    }, [clearTimers]);

    useEffect(() => clearTimers, [clearTimers]);

    const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      // Keep terminal soft keyboard focused when tapping accessory keys
      e.preventDefault();

      clearTimers();
      pressRef.current = {
        active: true,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        cancelled: false,
        repeated: false,
        repeatTicks: 0,
      };
      setPressed(true);
      haptic(hapticKind);

      if (repeatable) {
        delayTimerRef.current = window.setTimeout(() => {
          delayTimerRef.current = null;
          const st = pressRef.current;
          if (!st.active || st.cancelled) return;

          st.repeated = true;
          st.repeatTicks = 1;
          onTriggerRef.current();

          intervalTimerRef.current = window.setInterval(() => {
            const cur = pressRef.current;
            if (!cur.active || cur.cancelled) {
              clearTimers();
              return;
            }
            cur.repeatTicks += 1;
            onTriggerRef.current();
            if (cur.repeatTicks % 4 === 0) {
              haptic('repeat');
            }
          }, REPEAT_INTERVAL_MS);
        }, REPEAT_DELAY_MS);
      }
    };

    const handlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
      const st = pressRef.current;
      if (!st.active || st.pointerId !== e.pointerId) return;

      const dx = e.clientX - st.startX;
      const dy = e.clientY - st.startY;
      if (dx * dx + dy * dy > MOVE_CANCEL_PX_SQ) {
        cancelPress();
      }
    };

    const handlePointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
      const st = pressRef.current;
      if (!st.active || st.pointerId !== e.pointerId) return;

      clearTimers();
      const shouldFire = !st.cancelled && !st.repeated;
      st.active = false;
      setPressed(false);

      if (shouldFire) {
        onTriggerRef.current();
      }
    };

    const handlePointerCancelOrLeave = (e: React.PointerEvent<HTMLButtonElement>) => {
      const st = pressRef.current;
      if (!st.active || st.pointerId !== e.pointerId) return;
      cancelPress();
    };

    const stopBlur = (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
    };

    const stopContextMenu = (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
    };

    const classes = ['rex-key-btn', className, pressed ? 'pressed' : '']
      .filter(Boolean)
      .join(' ');

    return (
      <button
        type="button"
        className={classes}
        title={title}
        aria-label={ariaLabel}
        aria-pressed={ariaPressed}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancelOrLeave}
        onPointerLeave={handlePointerCancelOrLeave}
        onMouseDown={stopBlur}
        onContextMenu={stopContextMenu}
      >
        {children}
      </button>
    );
  },
);

KeyButton.displayName = 'KeyButton';

function latchClass(state: LatchState): string {
  if (state === 'lock') return 'locked';
  if (state === 'once') return 'latched';
  return '';
}

function latchLabel(name: string, state: LatchState): string {
  if (state === 'lock') return `${name} (locked)`;
  if (state === 'once') return `${name} (next key)`;
  return name;
}

export const MobileAccessoryBar: React.FC<MobileAccessoryBarProps> = ({
  latch,
  onToggleCtrl,
  onToggleAlt,
  onSendKey,
  onPaste,
  onHideKeyboard,
}) => {
  return (
    <div
      className="rex-keybar"
      role="toolbar"
      aria-label="Terminal keys"
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="rex-keybar-pinned-left">
        <KeyButton ariaLabel="Escape" onTrigger={() => onSendKey({ key: 'esc' })}>
          Esc
        </KeyButton>
        <KeyButton ariaLabel="Tab" onTrigger={() => onSendKey({ key: 'tab' })}>
          Tab
        </KeyButton>
        <KeyButton
          className={latchClass(latch.ctrl)}
          ariaLabel={latchLabel('Ctrl', latch.ctrl)}
          ariaPressed={latch.ctrl !== 'off'}
          hapticKind="latch"
          onTrigger={onToggleCtrl}
        >
          Ctrl
        </KeyButton>
        <KeyButton
          className={latchClass(latch.alt)}
          ariaLabel={latchLabel('Alt', latch.alt)}
          ariaPressed={latch.alt !== 'off'}
          hapticKind="latch"
          onTrigger={onToggleAlt}
        >
          Alt
        </KeyButton>
      </div>

      <div className="rex-keybar-scroll">
        {SCROLL_KEYS.map((k) => (
          <KeyButton
            key={k.label}
            ariaLabel={k.ariaLabel ?? k.label}
            repeatable={k.repeatable}
            onTrigger={() => onSendKey(k.input)}
          >
            {k.label}
          </KeyButton>
        ))}
      </div>

      <div className="rex-keybar-pinned-right">
        <KeyButton
          title="Paste clipboard"
          ariaLabel="Paste clipboard"
          onTrigger={onPaste}
        >
          <Clipboard size={14} strokeWidth={1.8} />
        </KeyButton>
        {onHideKeyboard && (
          <KeyButton
            title="Hide keyboard"
            ariaLabel="Hide keyboard"
            onTrigger={onHideKeyboard}
          >
            <span className="rex-key-hide-kb">
              <Keyboard size={14} strokeWidth={1.8} />
              <ChevronDown size={11} strokeWidth={2.2} />
            </span>
          </KeyButton>
        )}
      </div>
    </div>
  );
};
