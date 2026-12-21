import React, { useEffect, useRef, useState } from 'react';
import {
  FitAddon,
  Terminal,
  type GhosttyCell,
  type ITheme,
} from 'ghostty-web';
import {
  ArrowLeftRight,
  BookOpen,
  Columns2,
  Maximize2,
  Minimize2,
  PictureInPicture2,
  Rows2,
  Upload,
  X,
} from 'lucide-react';

import type { RexControlClient } from '../rex/controlClient';
import { uploadTerminalFiles } from '../rex/bytesStream';
import { getGhostty } from '../rex/ghosttyInit';
import type { ThemeName } from '../rex/themes';
import { RexTerminalStream, type RexStreamControlMsg } from '../rex/terminalStream';
import {
  LOCAL_ECHO_STALE_MS,
  LOCAL_ECHO_UNDERLINE_DELAY_MS,
  LocalEchoPredictor,
  type LocalEchoMode,
  type MoshPrediction,
} from '../rex/localEcho';
import { resolveBlockVisual, shortenPath } from '../rex/appIcons';
import { haptic } from '../rex/haptics';
import { getShortcutKeys } from '../rex/shortcuts';
import { Tooltip } from './Tooltip';
import { createAppShortcutPassthrough, detectIsMac } from '../rex/keyRouting';
import { installMobileInput, type MobileInputHandle } from '../rex/mobileInput';
import {
  applyLatchedModifiers,
  classifyTerminalData,
  encodeTermKey,
  isLatchActive,
  isLatchOneShot,
  type LatchState,
  type ModifierLatch,
  type ModifierLatchLike,
  type TermInput,
  type TermKeyName,
} from '../rex/termKeys';
import { installTouchScroll } from '../rex/touchScroll';
import { installTerminalFx, type TerminalFx } from '../rex/terminalFx';
import { getAnimationsEnabled, getAnimationStyle } from '../rex/motion';
import type { BlockSummary, PreviewTarget, TerminalBlockMeta } from '../rex/types';

export type { LatchState, ModifierLatch, TermInput, TermKeyName };

const CELL_FLAG_BOLD = 1;
const CELL_FLAG_ITALIC = 2;
const CELL_FLAG_UNDERLINE = 4;
const CELL_FLAG_INVERSE = 16;

interface TerminalPaneProps {
  hostId: string;
  sessionId: string;
  block: BlockSummary;
  meta?: TerminalBlockMeta;
  focused: boolean;
  zoomed: boolean;
  visible?: boolean;
  theme: ThemeName;
  fontSize: number;
  rttMs?: number;
  localEchoMode: LocalEchoMode;
  gatewayUrl: string;
  authToken: string;
  control: RexControlClient;
  initialTicket?: string;
  directEndpoint?: string;
  hideHeader?: boolean;
  isFloating?: boolean;
  isResizing?: boolean;
  canSwap?: boolean;
  modifierLatchRef?: { readonly current: ModifierLatchLike };
  onConsumeModifiers?: () => void;
  onFocus: () => void;
  onSplitRight: () => void;
  onSplitDown: () => void;
  onToggleZoom: () => void;
  onClose: () => void;
  onSwapNext?: () => void;
  onFloatToggle?: () => void;
  onRenameBlock?: (label: string) => void;
  onOpenPreview?: (target: PreviewTarget) => void;
  onCopyCapture?: (text: string, source: 'local' | 'paste') => void;
  onUploadStatus?: (message: string, detail?: string, tone?: 'default' | 'success' | 'error') => void;
  onRegisterInput?: (fn: ((input: TermInput) => void) | null) => void;
}

type RgbTuple = [number, number, number];

const DARK_SURFACE = {
  focusedBg: '#171b24',
  unfocusedBg: '#11151d',
  focusedCursor: '#e4e8f0',
  unfocusedCursor: '#7a8293',
} as const;

const LIGHT_SURFACE = {
  focusedBg: '#fcfcfd',
  unfocusedBg: '#eff0f3',
  focusedCursor: '#1e222a',
  unfocusedCursor: '#8a909e',
} as const;

const DARK_GHOSTTY_THEME: ITheme = {
  background: DARK_SURFACE.focusedBg,
  foreground: '#e4e8f0',
  cursor: DARK_SURFACE.focusedCursor,
  cursorAccent: DARK_SURFACE.focusedBg,
  selectionBackground: 'rgba(76, 141, 255, 0.30)',
  selectionForeground: '#f4f6fa',
  black: '#232834',
  red: '#e56b73',
  green: '#4cc37a',
  yellow: '#e3b35c',
  blue: '#6aa6eb',
  magenta: '#b388f5',
  cyan: '#52c1cf',
  white: '#d8dde8',
  brightBlack: '#525a6b',
  brightRed: '#f28b92',
  brightGreen: '#70d998',
  brightYellow: '#f0c97e',
  brightBlue: '#8fc0f5',
  brightMagenta: '#cba8fa',
  brightCyan: '#78d6e2',
  brightWhite: '#f4f6fa',
};

const BLACK_SURFACE = {
  focusedBg: '#0c0c0c',
  unfocusedBg: '#070707',
  focusedCursor: '#ff8a1f',
  unfocusedCursor: '#7a5230',
} as const;

const BLACK_GHOSTTY_THEME: ITheme = {
  background: BLACK_SURFACE.focusedBg,
  foreground: '#ececec',
  cursor: BLACK_SURFACE.focusedCursor,
  cursorAccent: BLACK_SURFACE.focusedBg,
  selectionBackground: 'rgba(255, 138, 31, 0.32)',
  selectionForeground: '#ffffff',
  black: '#1c1c1c',
  red: '#e5606a',
  green: '#4cc37a',
  yellow: '#f0b450',
  blue: '#6aa6eb',
  magenta: '#c08af5',
  cyan: '#52c1cf',
  white: '#d6d6d6',
  brightBlack: '#5c5c5c',
  brightRed: '#f28b92',
  brightGreen: '#70d998',
  brightYellow: '#ffc876',
  brightBlue: '#8fc0f5',
  brightMagenta: '#d3aefb',
  brightCyan: '#78d6e2',
  brightWhite: '#ffffff',
};

const LIGHT_GHOSTTY_THEME: ITheme = {
  background: LIGHT_SURFACE.focusedBg,
  foreground: '#1e222a',
  cursor: LIGHT_SURFACE.focusedCursor,
  cursorAccent: LIGHT_SURFACE.focusedBg,
  selectionBackground: 'rgba(37, 99, 235, 0.18)',
  selectionForeground: '#1e222a',
  black: '#232730',
  red: '#cb3844',
  green: '#1d8a45',
  yellow: '#b56e0d',
  blue: '#2268d6',
  magenta: '#7c46d4',
  cyan: '#157f8a',
  white: '#d5d8e0',
  brightBlack: '#8e95a5',
  brightRed: '#de515d',
  brightGreen: '#28a154',
  brightYellow: '#cb8217',
  brightBlue: '#3b82f6',
  brightMagenta: '#9360e6',
  brightCyan: '#1e98a6',
  brightWhite: '#fcfcfd',
};

const SURFACES: Record<ThemeName, typeof DARK_SURFACE | typeof LIGHT_SURFACE | typeof BLACK_SURFACE> = {
  dark: DARK_SURFACE,
  black: BLACK_SURFACE,
  light: LIGHT_SURFACE,
};

const GHOSTTY_THEMES: Record<ThemeName, ITheme> = {
  dark: DARK_GHOSTTY_THEME,
  black: BLACK_GHOSTTY_THEME,
  light: LIGHT_GHOSTTY_THEME,
};

function buildGhosttyTheme(
  theme: ThemeName,
  focused: boolean,
  bgOverride?: string,
  cursorOverride?: string,
): ITheme {
  const base = GHOSTTY_THEMES[theme];
  const surface = SURFACES[theme];
  const bg = bgOverride ?? (focused ? surface.focusedBg : surface.unfocusedBg);
  const cursor = cursorOverride ?? (focused ? surface.focusedCursor : surface.unfocusedCursor);
  return {
    ...base,
    background: bg,
    cursor,
    cursorAccent: bg,
  };
}

function parseHexRgb(hex: string): RgbTuple {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function waitForMonoFont(timeoutMs = 400): Promise<void> {
  if (typeof document === 'undefined' || !document.fonts?.load) {
    return Promise.resolve();
  }
  return Promise.race([
    document.fonts.load('400 13px "JetBrains Mono"').then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => {
      window.setTimeout(resolve, timeoutMs);
    }),
  ]);
}

export const TerminalPane: React.FC<TerminalPaneProps> = ({
  hostId,
  sessionId,
  block,
  meta,
  focused,
  zoomed,
  visible = true,
  theme,
  fontSize,
  rttMs,
  localEchoMode,
  gatewayUrl,
  authToken,
  control,
  initialTicket,
  directEndpoint,
  hideHeader = false,
  isFloating = false,
  isResizing = false,
  canSwap = false,
  modifierLatchRef,
  onConsumeModifiers,
  onFocus,
  onSplitRight,
  onSplitDown,
  onToggleZoom,
  onClose,
  onSwapNext,
  onFloatToggle,
  onRenameBlock,
  onOpenPreview,
  onCopyCapture,
  onUploadStatus,
  onRegisterInput,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const mobileInputRef = useRef<MobileInputHandle | null>(null);
  const handleTermInputRef = useRef<((input: TermInput) => void) | null>(null);
  const onRegisterInputRef = useRef(onRegisterInput);
  onRegisterInputRef.current = onRegisterInput;
  const predictorRef = useRef(new LocalEchoPredictor());
  const activePredRef = useRef<MoshPrediction | null>(null);
  const hydratedRef = useRef(false);
  const pinnedUpRef = useRef(false);
  const jumpToLatestRef = useRef<(() => void) | null>(null);
  const liveResizeStepRef = useRef<(() => void) | null>(null);
  const requestServerResizeRef = useRef<((claimOwner?: boolean, immediate?: boolean) => void) | null>(null);
  const applyThemeRef = useRef<((nextTheme: ITheme) => void) | null>(null);
  const echoClearTimerRef = useRef<number | null>(null);
  const echoUnderlineTimerRef = useRef<number | null>(null);

  const [streamState, setStreamState] = useState<'connecting' | 'streaming' | 'resuming' | 'closed' | 'error'>('connecting');
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [pinnedUp, setPinnedUp] = useState<boolean>(false);
  const [isDragOver, setIsDragOver] = useState<boolean>(false);
  const [uploading, setUploading] = useState<boolean>(false);
  const [renaming, setRenaming] = useState<boolean>(false);
  const [renameDraft, setRenameDraft] = useState<string>('');
  const dragCounterRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onCopyCaptureRef = useRef(onCopyCapture);
  onCopyCaptureRef.current = onCopyCapture;
  const onUploadStatusRef = useRef(onUploadStatus);
  onUploadStatusRef.current = onUploadStatus;

  // Keep latest props available inside Ghostty handlers without remounting
  const latestRef = useRef({ rttMs, localEchoMode, meta, focused, visible, theme, fontSize, isResizing });
  latestRef.current = { rttMs, localEchoMode, meta, focused, visible, theme, fontSize, isResizing };

  // Track rendered Ghostty surface colors for smooth focus crossfading
  const renderedSurfaceRef = useRef<{
    theme: ThemeName;
    bg: string;
    cursor: string;
  }>({
    theme,
    bg: focused ? SURFACES[theme].focusedBg : SURFACES[theme].unfocusedBg,
    cursor: focused ? SURFACES[theme].focusedCursor : SURFACES[theme].unfocusedCursor,
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    let cleanup: (() => void) | null = null;
    let fxHandle: TerminalFx | null = null;

    const clearUnderlineTimer = () => {
      if (echoUnderlineTimerRef.current !== null) {
        window.clearTimeout(echoUnderlineTimerRef.current);
        echoUnderlineTimerRef.current = null;
      }
    };

    const clearEchoTimer = () => {
      if (echoClearTimerRef.current !== null) {
        window.clearTimeout(echoClearTimerRef.current);
        echoClearTimerRef.current = null;
      }
      clearUnderlineTimer();
    };

    const clearInlineEcho = (repaint = false) => {
      clearEchoTimer();
      const hadPred = activePredRef.current !== null;
      activePredRef.current = null;
      if (repaint && hadPred) {
        const t = termRef.current;
        if (t?.renderer && t.wasmTerm) {
          fxHandle?.noteInlineEcho();
          t.renderer.render(t.wasmTerm, true, t.viewportY, t);
        }
      }
    };

    void Promise.all([getGhostty(), waitForMonoFont(400)])
      .then(([ghostty]) => {
        if (disposed) return;

        const mountTheme = latestRef.current.theme;
        const mountFocused = latestRef.current.focused;
        const mountFontSize = latestRef.current.fontSize;
        const initialSurface = SURFACES[mountTheme];
        const initialBg = mountFocused ? initialSurface.focusedBg : initialSurface.unfocusedBg;
        const initialCursor = mountFocused ? initialSurface.focusedCursor : initialSurface.unfocusedCursor;
        const initialGhosttyTheme = buildGhosttyTheme(mountTheme, mountFocused, initialBg, initialCursor);
        renderedSurfaceRef.current = { theme: mountTheme, bg: initialBg, cursor: initialCursor };

        const term = new Terminal({
          ghostty,
          fontFamily:
            '"JetBrains Mono", "Symbols Nerd Font Mono", "SF Mono", Menlo, "Cascadia Code", ui-monospace, monospace',
          fontSize: mountFontSize,
          cursorBlink: mountFocused,
          cursorStyle: 'block',
          scrollback: 10000,
          smoothScrollDuration: 120,
          theme: initialGhosttyTheme,
        });

        term.attachCustomKeyEventHandler(createAppShortcutPassthrough(detectIsMac()));

        const fit = new FitAddon();
        term.loadAddon(fit);
        term.open(container);

        // Prevent unfocused or hidden background panes from stealing focus when WASM resolves
        let blurGuardTimer: number | null = null;
        if (!latestRef.current.visible || !latestRef.current.focused) {
          term.blur();
          term.textarea?.blur();
          blurGuardTimer = window.setTimeout(() => {
            blurGuardTimer = null;
            if (!disposed && (!latestRef.current.visible || !latestRef.current.focused)) {
              if (document.activeElement === container || document.activeElement === term.textarea) {
                term.blur();
                term.textarea?.blur();
              }
            }
          }, 0);
        }

        // Keep current bg/fg RGB cached for inline local-echo cell patching; ghostty-web@0.4.0-next+
        // updates default/palette colors natively in WASM via `term.options.theme = nextTheme`.
        const activeThemeRgb = {
          bg: parseHexRgb(initialBg) as RgbTuple,
          fg: parseHexRgb(initialGhosttyTheme.foreground ?? '#e4e8f0') as RgbTuple,
        };

        type RenderLineFn = (cells: GhosttyCell[], y: number, cols: number) => void;
        type RenderCursorFn = (x: number, y: number, style?: unknown) => void;
        const rendererInternal = term.renderer as unknown as {
          renderLine?: RenderLineFn;
          renderCursor?: RenderCursorFn;
        } | undefined;
        if (rendererInternal && typeof rendererInternal.renderLine === 'function') {
          const origRenderLine = rendererInternal.renderLine.bind(rendererInternal);
          rendererInternal.renderLine = (cells: GhosttyCell[], y: number, cols: number) => {
            const pred = activePredRef.current;
            if (
              pred &&
              y === pred.anchorRow &&
              term.buffer.active.type !== 'alternate' &&
              term.getViewportY() === 0
            ) {
              const patched = cells.slice();
              const [defBgR, defBgG, defBgB] = activeThemeRgb.bg;
              let [fgR, fgG, fgB] = activeThemeRgb.fg;
              let baseFlags = 0;

              const promptMinCol = predictorRef.current.getPromptMinCol();
              if (pred.startCol > promptMinCol && pred.startCol - 1 < patched.length) {
                const prev = patched[pred.startCol - 1];
                if (
                  prev &&
                  prev.width > 0 &&
                  prev.codepoint !== 0 &&
                  prev.codepoint !== 32 &&
                  (prev.flags & CELL_FLAG_INVERSE) === 0
                ) {
                  fgR = prev.fg_r;
                  fgG = prev.fg_g;
                  fgB = prev.fg_b;
                  baseFlags = prev.flags & (CELL_FLAG_BOLD | CELL_FLAG_ITALIC);
                }
              }

              const predChars = Array.from(pred.text);
              const paintFlags = baseFlags | (pred.showUnderline ? CELL_FLAG_UNDERLINE : 0);
              const endCol = Math.min(cols, patched.length, pred.startCol + pred.maskCells);

              for (let col = Math.max(0, pred.startCol); col < endCol; col++) {
                const textIdx = col - pred.startCol;
                if (textIdx < predChars.length) {
                  patched[col] = {
                    codepoint: predChars[textIdx].codePointAt(0) ?? 32,
                    fg_r: fgR,
                    fg_g: fgG,
                    fg_b: fgB,
                    bg_r: defBgR,
                    bg_g: defBgG,
                    bg_b: defBgB,
                    flags: paintFlags,
                    width: 1,
                    hyperlink_id: 0,
                    grapheme_len: 0,
                  } as GhosttyCell;
                } else {
                  patched[col] = {
                    codepoint: 32,
                    fg_r: activeThemeRgb.fg[0],
                    fg_g: activeThemeRgb.fg[1],
                    fg_b: activeThemeRgb.fg[2],
                    bg_r: defBgR,
                    bg_g: defBgG,
                    bg_b: defBgB,
                    flags: 0,
                    width: 1,
                    hyperlink_id: 0,
                    grapheme_len: 0,
                  } as GhosttyCell;
                }
              }

              origRenderLine(patched, y, cols);
              return;
            }

            origRenderLine(cells, y, cols);
          };
        }

        if (rendererInternal && typeof rendererInternal.renderCursor === 'function') {
          const origRenderCursor = rendererInternal.renderCursor.bind(rendererInternal);
          rendererInternal.renderCursor = (x: number, y: number, style?: unknown) => {
            const pred = activePredRef.current;
            if (
              pred &&
              term.buffer.active.type !== 'alternate' &&
              term.getViewportY() === 0
            ) {
              const targetCol = Math.max(0, Math.min(term.cols - 1, pred.cursorCol));
              origRenderCursor(targetCol, pred.anchorRow, style);
              return;
            }
            origRenderCursor(x, y, style);
          };
        }

        // Cursor trail / scroll slide (see rex/terminalFx.ts)
        const fx: TerminalFx = installTerminalFx(term, container, {
          enabled: getAnimationsEnabled,
          style: getAnimationStyle,
          getCursorOverride: () => {
            const pred = activePredRef.current;
            if (!pred || term.buffer.active.type === 'alternate' || term.getViewportY() > 0) {
              return null;
            }
            return { x: Math.max(0, Math.min(term.cols - 1, pred.cursorCol)), y: pred.anchorRow };
          },
        });
        fxHandle = fx;

        // Prompt icons (powerlevel10k, starship) use Nerd Font glyphs. Canvas text does not trigger
        // @font-face loading by itself, so load the symbols font explicitly and repaint when ready.
        if (typeof document !== 'undefined' && document.fonts?.load) {
          void document.fonts.load('400 13px "Symbols Nerd Font Mono"', '\ue0b0\ue711\uf43a').then(() => {
            if (disposed || !term.renderer || !term.wasmTerm) return;
            term.renderer.render(term.wasmTerm, true, term.viewportY, term);
          });
        }

        const applyTheme = (nextTheme: ITheme) => {
          activeThemeRgb.bg = parseHexRgb(nextTheme.background ?? initialBg);
          activeThemeRgb.fg = parseHexRgb(nextTheme.foreground ?? initialGhosttyTheme.foreground ?? '#e4e8f0');
          term.options.theme = nextTheme;
        };

        applyThemeRef.current = applyTheme;

        termRef.current = term;
        fitRef.current = fit;
        hydratedRef.current = false;
        pinnedUpRef.current = false;
        setPinnedUp(false);

        // Scroll anchoring: suppress ghostty's auto-snap-to-bottom on incoming data while user scrolled up
        let suppressAutoSnap = false;
        const origScrollToBottom = term.scrollToBottom.bind(term);
        term.scrollToBottom = () => {
          if (suppressAutoSnap) return;
          origScrollToBottom();
        };

        const setPinned = (next: boolean) => {
          if (pinnedUpRef.current !== next) {
            pinnedUpRef.current = next;
            if (!disposed) setPinnedUp(next);
          }
        };

        const jumpToLatest = () => {
          if (pinnedUpRef.current || term.getViewportY() > 0) {
            setPinned(false);
            origScrollToBottom();
          }
        };
        jumpToLatestRef.current = jumpToLatest;

        const scrollDisposable = term.onScroll((y) => {
          if (suppressAutoSnap) return;
          const isAlt = term.buffer.active.type === 'alternate';
          setPinned(!isAlt && y > 0);
        });

        const bufferChangeDisposable = term.buffer.onBufferChange((buf) => {
          if (buf.type === 'alternate') {
            setPinned(false);
          }
        });

        const readBufferLineSlice = (row: number, startCol: number, endCol: number): string => {
          if (endCol <= startCol) return '';
          const buf = term.buffer.active;
          const scrollbackLen = term.getScrollbackLength();
          const line = buf.getLine(scrollbackLen + row);
          if (!line) return '';
          let out = '';
          for (let c = startCol; c < endCol; c++) {
            const ch = line.getCell(c)?.getChars();
            out += ch && ch.length > 0 ? ch : ' ';
          }
          return out;
        };

        const updateInlineEcho = (pred: MoshPrediction | null) => {
          if (!pred || !latestRef.current.visible) {
            clearInlineEcho(true);
            return;
          }
          const activeBuf = term.buffer.active;
          if (activeBuf.type === 'alternate' || term.getViewportY() > 0) {
            predictorRef.current.reset();
            clearInlineEcho(true);
            return;
          }

          activePredRef.current = pred;
          if (term.renderer && term.wasmTerm) {
            fx.noteInlineEcho();
            term.renderer.render(term.wasmTerm, true, term.viewportY, term);
          }

          if (echoClearTimerRef.current !== null) {
            window.clearTimeout(echoClearTimerRef.current);
          }
          echoClearTimerRef.current = window.setTimeout(() => {
            echoClearTimerRef.current = null;
            clearUnderlineTimer();
            predictorRef.current.reset();
            clearInlineEcho(true);
          }, LOCAL_ECHO_STALE_MS);

          if (pred.showUnderline) {
            clearUnderlineTimer();
          } else if (echoUnderlineTimerRef.current === null) {
            const waitMs = Math.max(
              5,
              Math.ceil((predictorRef.current.msUntilUnderline() ?? LOCAL_ECHO_UNDERLINE_DELAY_MS) + 5),
            );
            echoUnderlineTimerRef.current = window.setTimeout(() => {
              echoUnderlineTimerRef.current = null;
              if (disposed) return;
              const latestPred = predictorRef.current.getSnapshot();
              if (latestPred) {
                updateInlineEcho(latestPred);
              } else {
                clearInlineEcho(true);
              }
            }, waitMs);
          }
        };

        let isImeComposing = false;
        let inProgrammaticTermCall = 0;

        const runProgrammaticTerm = <T,>(fn: () => T): T => {
          inProgrammaticTermCall++;
          try {
            return fn();
          } finally {
            inProgrammaticTermCall--;
          }
        };

        // If another Rex client owns the terminal size, our grid can be larger/smaller than
        // this pane. Typing here means we are the active client: take ownership and refit.
        let lastReclaimAt = 0;
        const reclaimSizeIfMismatched = () => {
          if (!latestRef.current.focused) return;
          if (typeof document !== 'undefined') {
            if (document.visibilityState !== 'visible') return;
            if (typeof document.hasFocus === 'function' && !document.hasFocus()) return;
          }
          const now = Date.now();
          if (now - lastReclaimAt < 1500) return;
          let proposed: { cols: number; rows: number } | undefined;
          try {
            proposed = fit.proposeDimensions();
          } catch {
            return;
          }
          if (!proposed) return;
          if (Math.floor(proposed.cols) === term.cols && Math.floor(proposed.rows) === term.rows) return;
          lastReclaimAt = now;
          requestServerResizeRef.current?.(true);
        };

        const dispatchInputPayload = (payload: string) => {
          if (!payload) return;
          fx.releaseResizeHold();
          jumpToLatest();
          reclaimSizeIfMismatched();

          // Immediate zero-stall dispatch to Rex server
          control.writeTerminal(sessionId, block.block_id, payload);

          // Buffer-reconciled Mosh-grade inline local echo (0ms typing + 0ms backspace)
          const cur = latestRef.current;
          const activeBuf = term.buffer.active;
          const isAltScreen =
            activeBuf.type === 'alternate' || cur.meta?.altScreen === true;
          if (
            !isImeComposing &&
            predictorRef.current.shouldPredict({
              mode: cur.localEchoMode,
              rttMs: cur.rttMs,
              echo: cur.meta?.echo,
              altScreen: isAltScreen,
            })
          ) {
            predictorRef.current.setRttMs(cur.rttMs);
            const currentLineText = readBufferLineSlice(activeBuf.cursorY, 0, activeBuf.cursorX);
            const pred = predictorRef.current.feedInput(
              payload,
              activeBuf.cursorY,
              activeBuf.cursorX,
              currentLineText,
            );
            updateInlineEcho(pred);
          } else if (predictorRef.current.hasPending()) {
            predictorRef.current.reset();
            clearInlineEcho(true);
          }
        };

        const sendRawInput = (raw: string) => {
          if (!raw) return;
          let payload = raw;
          if (modifierLatchRef) {
            const latch = modifierLatchRef.current;
            if (isLatchActive(latch.ctrl) || isLatchActive(latch.alt)) {
              const res = applyLatchedModifiers(raw, latch);
              payload = res.out;
              if (res.consumed) onConsumeModifiers?.();
            }
          }
          dispatchInputPayload(payload);
        };

        const isCoarse =
          typeof window !== 'undefined' &&
          (window.matchMedia?.('(pointer: coarse)').matches ?? false);

        const mobileInput = installMobileInput(term, {
          send: sendRawInput,
          isCoarse,
          onComposingChange: (composing) => {
            isImeComposing = composing;
            if (composing) {
              predictorRef.current.reset();
              clearInlineEcho();
            }
          },
        });
        mobileInputRef.current = mobileInput;

        const disposeTouchScroll = installTouchScroll(term, container, {
          send: (data) => {
            if (data) {
              fx.noteUserScroll();
              control.writeTerminal(sessionId, block.block_id, data);
            }
          },
          onTap: () => {
            mobileInput.focus();
          },
          onUserScroll: (pinned) => {
            setPinned(pinned);
          },
        });

        // Mouse wheel / trackpad. ghostty-web turns the wheel into Up/Down arrows on the
        // alternate screen even when the app asked for mouse reports, so Claude Code etc.
        // saw "previous prompt" instead of a scroll. When the app has mouse tracking on,
        // send real wheel reports (like touch scrolling does); otherwise keep the default.
        let wheelAccum = 0;
        term.attachCustomWheelEventHandler((e: WheelEvent) => {
          fx.noteUserScroll();
          if (!term.hasMouseTracking()) return false;
          // Shift = "scroll locally, don't tell the app". On the alternate screen there is no
          // local scrollback, and the default would send arrow keys, so swallow it there.
          if (e.shiftKey) return term.wasmTerm?.isAlternateScreen() ?? false;
          const canvasEl = container.querySelector('canvas');
          const rect = (canvasEl ?? container).getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0 || term.cols <= 0 || term.rows <= 0) return false;
          const cellW = rect.width / term.cols;
          const cellH = rect.height / term.rows;

          let lines: number;
          if (e.deltaMode === WheelEvent.DOM_DELTA_LINE) lines = e.deltaY;
          else if (e.deltaMode === WheelEvent.DOM_DELTA_PAGE) lines = e.deltaY * term.rows;
          else lines = e.deltaY / cellH;
          wheelAccum += lines;
          const whole = Math.trunc(wheelAccum);
          if (whole === 0) return true;
          wheelAccum -= whole;

          const count = Math.min(Math.abs(whole), 10);
          const col = Math.max(1, Math.min(term.cols, Math.floor((e.clientX - rect.left) / cellW) + 1));
          const row = Math.max(1, Math.min(term.rows, Math.floor((e.clientY - rect.top) / cellH) + 1));
          // 64 = wheel up (older content), 65 = wheel down; +4 shift, +8 alt, +16 ctrl
          const btn = (whole < 0 ? 64 : 65) + (e.altKey ? 8 : 0) + (e.ctrlKey ? 16 : 0);
          const useSgr = term.getMode(1006);
          let out = '';
          for (let i = 0; i < count; i++) {
            out += useSgr
              ? `\x1b[<${btn};${col};${row}M`
              : `\x1b[M${String.fromCharCode(32 + btn, 32 + Math.min(223, col), 32 + Math.min(223, row))}`;
          }
          control.writeTerminal(sessionId, block.block_id, out);
          return true;
        });

        const handleTermInput = (input: TermInput) => {
          mobileInput.commit();
          if (typeof input === 'string') {
            sendRawInput(input);
            return;
          }
          if ('paste' in input) {
            jumpToLatest();
            if (input.paste) {
              control.pasteTerminal(sessionId, block.block_id, input.paste);
              onCopyCaptureRef.current?.(input.paste, 'paste');
            }
            return;
          }
          const decckm = term.getMode(1);
          const latch = modifierLatchRef?.current;
          const latchCtrl = latch ? isLatchActive(latch.ctrl) : false;
          const latchAlt = latch ? isLatchActive(latch.alt) : false;
          const seq = encodeTermKey(
            input.key,
            {
              shift: input.shift,
              ctrl: Boolean(input.ctrl || latchCtrl),
              alt: Boolean(input.alt || latchAlt),
            },
            decckm,
          );
          if (
            latch &&
            ((latchCtrl && isLatchOneShot(latch.ctrl)) ||
              (latchAlt && isLatchOneShot(latch.alt)))
          ) {
            onConsumeModifiers?.();
          }
          dispatchInputPayload(seq);
        };

        handleTermInputRef.current = handleTermInput;
        onRegisterInputRef.current?.(handleTermInput);

        const dataDisposable = term.onData((data) => {
          // Drop synthetic VT/Mode 2048 responses triggered synchronously during write/resize/reset;
          // Rex server's host VT emulator already answers terminal queries natively.
          if (inProgrammaticTermCall > 0) return;
          const kind = classifyTerminalData(data);
          if (kind === 'vt-response') return;
          if (kind === 'focus' || kind === 'mouse') {
            // Forward focus/mouse reports without stealing PTY size ownership or snapping scroll.
            control.writeTerminal(sessionId, block.block_id, data);
            return;
          }
          sendRawInput(data);
        });

        // Server-authoritative grid sizing:
        // Never call fit.fit() locally before the Rex server confirms the new grid via
        // an in-band `resize` APC. Otherwise ConPTY / remote PTY absolute cursor moves
        // (`\x1b[row;colH`) render against mismatched local dimensions and overwrite rows.
        let isHydrated = false;
        let lastRequestedCols = 0;
        let lastRequestedRows = 0;
        let pendingClaimOwner = false;
        let resizeTimer: number | null = null;

        const clearResizeLock = () => {
          container.classList.remove('rex-resize-lock');
        };

        const applyServerSize = (cols: number, rows: number) => {
          if (disposed) return;
          if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
          const nextCols = Math.max(2, Math.floor(cols));
          const nextRows = Math.max(2, Math.floor(rows));
          lastRequestedCols = nextCols;
          lastRequestedRows = nextRows;
          const changed = term.cols !== nextCols || term.rows !== nextRows;
          if (changed) {
            if (predictorRef.current.hasPending()) {
              predictorRef.current.reset();
              clearInlineEcho();
            }
            if (hydratedRef.current && latestRef.current.visible) {
              fx.holdResizeSnapshot(latestRef.current.isResizing);
            }
            try {
              // ghostty-web's term.write() feeds wasmTerm synchronously, so applying
              // term.resize() synchronously here executes at the exact in-band byte
              // boundary between pre-resize and post-resize PTY output (and triggers
              // its own full render internally). Keep monospace glyphs 1:1 crisp without
              // non-uniform CSS scale warping.
              runProgrammaticTerm(() => term.resize(nextCols, nextRows));
            } catch {
              fx.releaseResizeHold();
              return;
            }
          }
          if (!latestRef.current.isResizing) {
            clearResizeLock();
          }
        };

        const requestServerResize = (claimOwner = false, immediate = false) => {
          if (disposed || !isHydrated || !latestRef.current.visible) return;
          if (!claimOwner && latestRef.current.isResizing) return;
          if (container.clientWidth < 10 || container.clientHeight < 10) return;
          // Never steal PTY ownership or push a resize from a background/unfocused browser tab
          // (otherwise two clients viewing the same session ping-pong SIGWINCH on every pane click).
          const docVisible = typeof document === 'undefined' || document.visibilityState === 'visible';
          const docFocused = typeof document === 'undefined' || typeof document.hasFocus !== 'function' || document.hasFocus();
          if (!docVisible || (!claimOwner && !docFocused)) return;

          let proposed: { cols: number; rows: number } | undefined;
          try {
            proposed = fit.proposeDimensions();
          } catch {
            return;
          }
          if (!proposed) return;

          const cols = Math.max(2, Math.floor(proposed.cols));
          const rows = Math.max(2, Math.floor(proposed.rows));

          // Server is already at these exact dimensions: never send a redundant resizeTerminal
          // (which would trigger an unnecessary SIGWINCH / TUI redraw). If explicitly claiming
          // ownership via local user interaction, only send ownBlock.
          if (cols === term.cols && rows === term.rows) {
            lastRequestedCols = cols;
            lastRequestedRows = rows;
            if (claimOwner && docFocused) {
              void control.ownBlock(sessionId, block.block_id).catch(() => {});
            }
            return;
          }

          if (cols === lastRequestedCols && rows === lastRequestedRows && !claimOwner) {
            return;
          }

          lastRequestedCols = cols;
          lastRequestedRows = rows;
          pendingClaimOwner = pendingClaimOwner || claimOwner;

          const sendResize = () => {
            const shouldOwn = pendingClaimOwner;
            pendingClaimOwner = false;
            resizeTimer = null;
            if (disposed || !latestRef.current.visible) return;
            if (!shouldOwn && latestRef.current.isResizing) return;
            if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
            if (!shouldOwn && typeof document !== 'undefined' && typeof document.hasFocus === 'function' && !document.hasFocus()) {
              return;
            }
            if (cols === term.cols && rows === term.rows) {
              if (shouldOwn) {
                void control.ownBlock(sessionId, block.block_id).catch(() => {});
              }
              return;
            }
            if (shouldOwn || latestRef.current.focused) {
              void control.ownBlock(sessionId, block.block_id).catch(() => {});
            }
            void control.resizeTerminal(sessionId, block.block_id, cols, rows).catch((err) => {
              console.warn('[rex] terminal.resize rejected', { cols, rows, err });
            });
          };

          if (resizeTimer !== null) window.clearTimeout(resizeTimer);
          if (immediate) {
            sendResize();
          } else {
            resizeTimer = window.setTimeout(sendResize, 60);
          }
        };

        requestServerResizeRef.current = requestServerResize;

        // Live reflow while a divider is dragged. Self-paced: the next size goes out only after the
        // server applied the previous one and the app finished redrawing it, so slow TUIs are never
        // flooded with SIGWINCH while fast shells keep up with the pointer.
        let liveSentAt = Number.NEGATIVE_INFINITY;
        liveResizeStepRef.current = () => {
          if (disposed || !isHydrated || !latestRef.current.visible || !latestRef.current.isResizing) return;
          if (container.clientWidth < 10 || container.clientHeight < 10) return;
          const now = performance.now();
          const inFlight = lastRequestedCols !== term.cols || lastRequestedRows !== term.rows;
          if ((inFlight && now - liveSentAt < 600) || !fx.isResizeSettled()) return;
          let proposed: { cols: number; rows: number } | undefined;
          try {
            proposed = fit.proposeDimensions();
          } catch {
            return;
          }
          if (!proposed) return;
          const cols = Math.max(2, Math.floor(proposed.cols));
          const rows = Math.max(2, Math.floor(proposed.rows));
          if (cols === term.cols && rows === term.rows) return;
          lastRequestedCols = cols;
          lastRequestedRows = rows;
          liveSentAt = now;
          void control.ownBlock(sessionId, block.block_id).catch(() => {});
          void control.resizeTerminal(sessionId, block.block_id, cols, rows).catch(() => {});
        };

        // Remeasure once JetBrains Mono finishes loading via Web Fonts
        if (typeof document !== 'undefined' && document.fonts?.ready) {
          void document.fonts.ready.then(() => {
            if (disposed || !term.renderer) return;
            term.renderer.remeasureFont();
            term.renderer.resize(term.cols, term.rows);
            if (term.wasmTerm) {
              term.renderer.render(term.wasmTerm, true, term.viewportY, term);
            }
            requestServerResize(false);
          });
        }

        let roRaf: number | null = null;
        let roDebounceTimer: number | null = null;
        const scheduleObservedResize = () => {
          if (disposed || latestRef.current.isResizing) return;
          if (roRaf !== null) cancelAnimationFrame(roRaf);
          roRaf = requestAnimationFrame(() => {
            roRaf = null;
            if (disposed || latestRef.current.isResizing) return;
            if (roDebounceTimer !== null) window.clearTimeout(roDebounceTimer);
            // Trailing-edge debounce so slow window/sidebar resizes emit ONE clean SIGWINCH
            // once motion settles instead of starving TUIs with repeated mid-drag redraws.
            roDebounceTimer = window.setTimeout(() => {
              roDebounceTimer = null;
              if (!disposed && !latestRef.current.isResizing) requestServerResize(false, true);
            }, 180);
          });
        };

        const ro = new ResizeObserver(() => {
          scheduleObservedResize();
        });
        ro.observe(container);

        // Native `rex.data.terminal.v1` stream
        const streamOpts = {
          hostId,
          sessionId,
          blockId: block.block_id,
          gatewayUrl,
          token: authToken,
          control,
          initialTicket,
          ...(directEndpoint ? { directEndpoint } : {}),
          callbacks: {
            onStateChange: (st: 'connecting' | 'streaming' | 'resuming' | 'closed' | 'error') => {
              if (!disposed) setStreamState(st);
            },
            onHydrate: (vt: string, serverCols?: number, serverRows?: number) => {
              if (disposed) return;
              let targetCols: number | undefined;
              let targetRows: number | undefined;
              if (
                typeof serverCols === 'number' &&
                typeof serverRows === 'number' &&
                serverCols >= 2 &&
                serverRows >= 2
              ) {
                targetCols = Math.floor(serverCols);
                targetRows = Math.floor(serverRows);
              } else if (container.clientWidth >= 10 && container.clientHeight >= 10) {
                try {
                  const proposed = fit.proposeDimensions();
                  if (proposed && proposed.cols >= 2 && proposed.rows >= 2) {
                    targetCols = Math.floor(proposed.cols);
                    targetRows = Math.floor(proposed.rows);
                  }
                } catch {
                  // ignore
                }
              }
              if (targetCols !== undefined && targetRows !== undefined) {
                try {
                  runProgrammaticTerm(() => {
                    term.resize(targetCols, targetRows);
                    term.renderer?.resize(targetCols, targetRows);
                  });
                } catch {
                  // ignore
                }
              }
              runProgrammaticTerm(() => term.reset());
              setPinned(false);
              // Sync SelectionManager's wasmTerm handle after reset() recreates the WASM terminal
              const termInternal = term as unknown as {
                selectionManager?: { wasmTerm?: unknown };
              };
              if (termInternal.selectionManager && term.wasmTerm) {
                termInternal.selectionManager.wasmTerm = term.wasmTerm;
              }
              const finishHydration = () => {
                if (disposed) return;
                isHydrated = true;
                hydratedRef.current = true;
                lastRequestedCols = term.cols;
                lastRequestedRows = term.rows;
                if (term.renderer && term.wasmTerm) {
                  term.renderer.render(term.wasmTerm, true, term.viewportY, term);
                }
                requestServerResize(false);
              };
              if (vt) {
                runProgrammaticTerm(() => term.write(vt, finishHydration));
              } else {
                queueMicrotask(finishHydration);
              }
            },
            onData: (bytes: Uint8Array) => {
              if (disposed) return;
              fx.scanOutput(bytes);
              fx.noteResizeOutput();
              const isAltBuffer = () => term.buffer.active.type === 'alternate';
              const wasPinned =
                pinnedUpRef.current &&
                !isAltBuffer() &&
                term.getViewportY() > 0;
              const prevScrollback = wasPinned ? term.getScrollbackLength() : 0;

              if (wasPinned) suppressAutoSnap = true;
              try {
                if (predictorRef.current.hasPending()) {
                  runProgrammaticTerm(() =>
                    term.write(bytes, () => {
                      if (disposed) return;
                      const buf = term.buffer.active;
                      if (buf.type === 'alternate') {
                        predictorRef.current.reset();
                        clearInlineEcho();
                        return;
                      }
                      const nextPred = predictorRef.current.reconcileWithBuffer(
                        buf.cursorY,
                        buf.cursorX,
                        readBufferLineSlice,
                      );
                      updateInlineEcho(nextPred);
                    }),
                  );
                } else {
                  runProgrammaticTerm(() => term.write(bytes));
                }
              } finally {
                suppressAutoSnap = false;
              }

              if (wasPinned) {
                if (isAltBuffer()) {
                  setPinned(false);
                  origScrollToBottom();
                } else {
                  const added = term.getScrollbackLength() - prevScrollback;
                  if (added > 0) {
                    term.scrollLines(-added);
                  }
                  setPinned(term.getViewportY() > 0);
                }
              }
            },
            onControl: (msg: RexStreamControlMsg) => {
              if (disposed) return;
              if (msg.type === 'resize') {
                applyServerSize(msg.cols, msg.rows);
              } else if (msg.type === 'child_exited' && typeof msg.exit_code === 'number') {
                setExitCode(msg.exit_code);
              }
            },
          },
        };
        const stream = new RexTerminalStream(streamOpts);
        stream.start();

        cleanup = () => {
          onRegisterInputRef.current?.(null);
          handleTermInputRef.current = null;
          mobileInputRef.current = null;
          jumpToLatestRef.current = null;
          if (blurGuardTimer !== null) window.clearTimeout(blurGuardTimer);
          if (roRaf !== null) cancelAnimationFrame(roRaf);
          if (roDebounceTimer !== null) window.clearTimeout(roDebounceTimer);
          disposeTouchScroll();
          fx.dispose();
          fxHandle = null;
          mobileInput.dispose();
          scrollDisposable.dispose();
          bufferChangeDisposable.dispose();
          requestServerResizeRef.current = null;
          liveResizeStepRef.current = null;
          applyThemeRef.current = null;
          hydratedRef.current = false;
          pinnedUpRef.current = false;
          clearEchoTimer();
          if (resizeTimer !== null) window.clearTimeout(resizeTimer);
          clearResizeLock();
          ro.disconnect();
          dataDisposable.dispose();
          stream.close();
          try {
            fit.dispose();
          } catch {
            // ignore
          }
          term.dispose();
          termRef.current = null;
          fitRef.current = null;
        };
      })
      .catch((err) => {
        if (!disposed) {
          console.error('[rex] Failed to initialize Ghostty WASM:', err);
          setStreamState('error');
        }
      });

    return () => {
      disposed = true;
      cleanup?.();
      cleanup = null;
    };
  }, [hostId, sessionId, block.block_id, gatewayUrl, authToken, control, directEndpoint]);

  // Keep focused input callback registered across focus and tab visibility transitions
  useEffect(() => {
    if (!onRegisterInput) return;
    const fn = handleTermInputRef.current;
    if (fn) {
      onRegisterInput(fn);
    }
    return () => {
      onRegisterInput(null);
    };
  }, [onRegisterInput]);

  // Update font size dynamically without dropping the Rex data stream
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (term.options.fontSize !== fontSize) {
      term.options.fontSize = fontSize;
      if (latestRef.current.visible && hydratedRef.current) {
        requestServerResizeRef.current?.(false);
      }
    }
  }, [fontSize]);

  // Keep the canvas at true 1:1 scale during divider drag (and across the brief round-trip
  // after mouseup until applyServerSize lands) so glyphs never zoom out then zoom back in.
  const prevResizingRef = useRef(isResizing);
  useEffect(() => {
    const wasResizing = prevResizingRef.current;
    prevResizingRef.current = isResizing;
    const container = containerRef.current;
    if (isResizing) {
      container?.classList.add('rex-resize-lock');
      const live = window.setInterval(() => liveResizeStepRef.current?.(), 40);
      return () => window.clearInterval(live);
    }
    if (wasResizing && !isResizing) {
      let releaseTimer: number | null = null;
      if (hydratedRef.current && latestRef.current.visible) {
        requestServerResizeRef.current?.(true, true);
        // Safety release in case cols/rows did not actually change (no server resize APC arrives).
        releaseTimer = window.setTimeout(() => {
          container?.classList.remove('rex-resize-lock');
        }, 350);
      } else {
        container?.classList.remove('rex-resize-lock');
      }
      return () => {
        if (releaseTimer !== null) window.clearTimeout(releaseTimer);
      };
    }
  }, [isResizing]);

  // Crisp repaint & server-authoritative resize request when a cached tab becomes visible
  const prevVisibleRef = useRef(visible);
  useEffect(() => {
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (!visible) {
      if (predictorRef.current.hasPending()) {
        predictorRef.current.reset();
      }
      if (echoClearTimerRef.current !== null) {
        window.clearTimeout(echoClearTimerRef.current);
        echoClearTimerRef.current = null;
      }
      if (echoUnderlineTimerRef.current !== null) {
        window.clearTimeout(echoUnderlineTimerRef.current);
        echoUnderlineTimerRef.current = null;
      }
      activePredRef.current = null;
      return;
    }
    if (!wasVisible && visible) {
      const term = termRef.current;
      if (!term) return;
      const raf = requestAnimationFrame(() => {
        try {
          if (term.renderer && term.wasmTerm) {
            term.renderer.render(term.wasmTerm, true, term.viewportY, term);
          }
          if (latestRef.current.focused && window.innerWidth >= 768) {
            mobileInputRef.current?.focus();
          }
          if (hydratedRef.current) {
            requestServerResizeRef.current?.(false);
          }
        } catch {
          // ignore
        }
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [visible]);

  // Sync Ghostty surface theme once when focus or theme changes (CSS transitions handle the
  // pane chrome/focus-ring glide without forcing 60fps full-canvas JS redraws).
  useEffect(() => {
    const term = termRef.current;
    const applyTheme = applyThemeRef.current;
    if (!term || !applyTheme) return;

    const surface = SURFACES[theme];
    const targetBg = focused ? surface.focusedBg : surface.unfocusedBg;
    const targetCursor = focused ? surface.focusedCursor : surface.unfocusedCursor;
    const prev = renderedSurfaceRef.current;

    term.options.cursorBlink = focused;

    if (prev.theme === theme && prev.bg === targetBg && prev.cursor === targetCursor) {
      return;
    }

    renderedSurfaceRef.current = { theme, bg: targetBg, cursor: targetCursor };
    applyTheme(buildGhosttyTheme(theme, focused, targetBg, targetCursor));
  }, [theme, focused]);

  // Focus Ghostty terminal input when pane becomes focused on desktop (only when visible & window focused).
  // Do NOT call requestServerResize(true) here: `focused` flips on ALL connected clients when the
  // server broadcasts focused_block_id, so claiming ownership from this effect causes multi-client
  // resize ping-pong. Local clicks/taps/typing claim ownership explicitly instead.
  useEffect(() => {
    if (!visible || !focused) return;
    if (
      window.innerWidth >= 768 &&
      (typeof document === 'undefined' || typeof document.hasFocus !== 'function' || document.hasFocus())
    ) {
      mobileInputRef.current?.focus();
    }
  }, [focused, visible]);

  const customBlockLabel =
    block.label && block.label.trim().toLowerCase() !== 'shell' ? block.label.trim() : undefined;
  const title = customBlockLabel || meta?.title || block.label || meta?.processName || 'Shell';
  const pwd = shortenPath(meta?.pwd);
  const visual = resolveBlockVisual(title, meta?.processName);
  const ports = meta?.ports || [];
  const paneHeaderDetail = [
    customBlockLabel && meta?.title && meta.title !== customBlockLabel ? meta.title : undefined,
    meta?.processName && meta.processName !== title ? meta.processName : undefined,
    meta?.pwd,
    onRenameBlock ? 'Double-click title to rename' : undefined,
  ]
    .filter(Boolean)
    .join(' · ');

  const commitBlockRename = () => {
    const trimmed = renameDraft.trim();
    setRenaming(false);
    if (trimmed && trimmed !== title && onRenameBlock) {
      onRenameBlock(trimmed);
    }
  };

  const handleUploadFiles = async (fileList: File[] | FileList | null | undefined) => {
    if (!fileList || fileList.length === 0 || uploading) return;
    const files = Array.from(fileList);
    setUploading(true);
    const label = files.length === 1 ? files[0].name : `${files.length} files`;
    onUploadStatusRef.current?.(`Uploading ${label}…`, 'Streaming to remote terminal', 'default');
    try {
      await uploadTerminalFiles({
        hostId,
        sessionId,
        blockId: block.block_id,
        files,
        gatewayUrl,
        authToken,
        control,
        directEndpoint,
      });
      onUploadStatusRef.current?.(`Uploaded ${label}`, 'File path typed into terminal', 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upload failed';
      onUploadStatusRef.current?.(`Upload failed: ${label}`, msg, 'error');
    } finally {
      setUploading(false);
    }
  };

  return (
    <div
      className={`rex-pane ${focused ? 'focused' : ''}${isDragOver ? ' drag-over' : ''}`}
      onMouseDown={() => {
        if (!focused) onFocus();
        if (hydratedRef.current) {
          requestServerResizeRef.current?.(true);
        }
      }}
      onTouchStart={() => {
        if (!focused) onFocus();
        if (hydratedRef.current) {
          requestServerResizeRef.current?.(true);
        }
      }}
      onCopyCapture={() => {
        const sel = termRef.current?.getSelection?.() || window.getSelection()?.toString() || '';
        if (sel.trim()) {
          onCopyCaptureRef.current?.(sel, 'local');
        }
      }}
      onPasteCapture={(e) => {
        const files = e.clipboardData?.files;
        if (files && files.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          void handleUploadFiles(files);
          return;
        }
        const text = e.clipboardData?.getData('text/plain');
        if (text && text.trim()) {
          onCopyCaptureRef.current?.(text, 'paste');
        }
      }}
      onDragEnter={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          dragCounterRef.current += 1;
          setIsDragOver(true);
        }
      }}
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDragLeave={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
          if (dragCounterRef.current === 0) setIsDragOver(false);
        }
      }}
      onDrop={(e) => {
        if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          dragCounterRef.current = 0;
          setIsDragOver(false);
          void handleUploadFiles(e.dataTransfer.files);
        }
      }}
    >
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const files = e.target.files;
          if (files && files.length > 0) {
            void handleUploadFiles(files);
          }
          e.target.value = '';
        }}
      />
      {!hideHeader && (
        <div className="rex-pane-header">
          <div className="rex-pane-header-left">
            <Tooltip
              label={title}
              description={paneHeaderDetail || 'Terminal pane'}
              side="bottom"
              disabled={renaming}
            >
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                <span
                  className="rex-app-badge"
                  style={{ width: 16, height: 16, borderRadius: 4, background: visual.bg, color: visual.fg }}
                >
                  {visual.glyph}
                </span>
                {renaming ? (
                  <input
                    type="text"
                    className="rex-session-rename-input"
                    style={{ width: 140, height: 20, fontSize: 11.5 }}
                    value={renameDraft}
                    autoFocus
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onBlur={commitBlockRename}
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      e.stopPropagation();
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        commitBlockRename();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setRenaming(false);
                      }
                    }}
                  />
                ) : (
                  <span
                    className="rex-pane-title"
                    onDoubleClick={(e) => {
                      if (!onRenameBlock) return;
                      e.stopPropagation();
                      setRenameDraft(title);
                      setRenaming(true);
                    }}
                  >
                    {title}
                  </span>
                )}
                {pwd && !renaming && <span className="rex-pane-pwd">{pwd}</span>}
              </div>
            </Tooltip>
            {ports.slice(0, 3).map((p) => (
              <Tooltip
                key={`${p.protocol}:${p.address}:${p.port}`}
                label={`Preview localhost:${p.port}`}
                description={[p.processName || 'Listening server', 'Click to open in Leaf Web Preview'].join(' · ')}
                side="bottom"
              >
                <button
                  type="button"
                  className="rex-port-pill"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenPreview?.({ kind: 'web', url: `http://localhost:${p.port}`, port: p.port });
                  }}
                >
                  <span className="rex-port-pill-dot" />
                  :{p.port}
                </button>
              </Tooltip>
            ))}
            {streamState === 'resuming' && (
              <Tooltip label="Resuming Terminal" description="Reattaching to the live Rex stream" side="bottom">
                <span className="rex-pane-status-pill">Resuming…</span>
              </Tooltip>
            )}
            {streamState === 'error' && (
              <Tooltip label="Reconnecting" description="Connection interrupted — retrying automatically" side="bottom">
                <span className="rex-pane-status-pill">Reconnecting…</span>
              </Tooltip>
            )}
            {exitCode !== null && (
              <Tooltip label="Process Exited" description={`Shell exited with status code ${exitCode}`} side="bottom">
                <span className="rex-pane-status-pill">Exited ({exitCode})</span>
              </Tooltip>
            )}
          </div>

          <div className="rex-pane-actions">
            {onOpenPreview && (
              <Tooltip
                label="Leaf Preview"
                description="Browse files, Markdown, PDFs & live ports"
                shortcut={getShortcutKeys('togglePreview')}
                side="bottom"
              >
                <button
                  type="button"
                  className="rex-icon-btn"
                  aria-label="Open Leaf Preview"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenPreview({ kind: 'files', path: meta?.pwd });
                  }}
                >
                  <BookOpen size={13} strokeWidth={1.7} />
                </button>
              </Tooltip>
            )}
            <Tooltip
              label={uploading ? 'Uploading…' : 'Upload File'}
              description="Upload a file or drop files onto this pane"
              side="bottom"
            >
              <button
                type="button"
                className="rex-icon-btn"
                aria-label="Upload File to Terminal"
                disabled={uploading}
                onClick={(e) => {
                  e.stopPropagation();
                  fileInputRef.current?.click();
                }}
              >
                <Upload size={13} strokeWidth={1.7} />
              </button>
            </Tooltip>
            <Tooltip
              label="Split Pane Right"
              description="Open a new terminal beside this one"
              shortcut={getShortcutKeys('splitRight')}
              side="bottom"
            >
              <button
                type="button"
                className="rex-icon-btn"
                aria-label="Split Pane Right"
                onClick={(e) => {
                  e.stopPropagation();
                  onSplitRight();
                }}
              >
                <Columns2 size={14} strokeWidth={1.7} />
              </button>
            </Tooltip>
            <Tooltip
              label="Split Pane Down"
              description="Open a new terminal below this one"
              shortcut={getShortcutKeys('splitDown')}
              side="bottom"
            >
              <button
                type="button"
                className="rex-icon-btn"
                aria-label="Split Pane Down"
                onClick={(e) => {
                  e.stopPropagation();
                  onSplitDown();
                }}
              >
                <Rows2 size={14} strokeWidth={1.7} />
              </button>
            </Tooltip>
            {canSwap && onSwapNext && (
              <Tooltip
                label="Swap Pane"
                description="Swap position with the next split pane"
                side="bottom"
              >
                <button
                  type="button"
                  className="rex-icon-btn"
                  aria-label="Swap Pane"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSwapNext();
                  }}
                >
                  <ArrowLeftRight size={13} strokeWidth={1.7} />
                </button>
              </Tooltip>
            )}
            {!isFloating && onFloatToggle && (
              <Tooltip
                label="Float Pane"
                description="Pop this terminal out into a floating overlay"
                side="bottom"
              >
                <button
                  type="button"
                  className="rex-icon-btn"
                  aria-label="Float Pane"
                  onClick={(e) => {
                    e.stopPropagation();
                    onFloatToggle();
                  }}
                >
                  <PictureInPicture2 size={13} strokeWidth={1.7} />
                </button>
              </Tooltip>
            )}
            <Tooltip
              label={zoomed ? 'Restore Pane Size' : 'Zoom Pane'}
              description={zoomed ? 'Return to the split layout' : 'Expand this pane to fill the window'}
              shortcut={getShortcutKeys('zoomPane')}
              side="bottom"
            >
              <button
                type="button"
                className="rex-icon-btn"
                aria-label={zoomed ? 'Restore Pane Size' : 'Zoom Pane'}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleZoom();
                }}
              >
                {zoomed ? <Minimize2 size={13} strokeWidth={1.7} /> : <Maximize2 size={13} strokeWidth={1.7} />}
              </button>
            </Tooltip>
            <Tooltip
              label="Close Pane"
              shortcut={getShortcutKeys('closePane')}
              side="bottom"
            >
              <button
                type="button"
                className="rex-icon-btn"
                aria-label="Close Pane"
                onClick={(e) => {
                  e.stopPropagation();
                  onClose();
                }}
              >
                <X size={14} strokeWidth={1.7} />
              </button>
            </Tooltip>
          </div>
        </div>
      )}

      <div
        ref={bodyRef}
        className="rex-pane-body"
        onClick={(e) => {
          const isCoarse =
            typeof window !== 'undefined' &&
            (window.matchMedia?.('(pointer: coarse)').matches ?? false);
          if (!isCoarse || e.target === bodyRef.current) {
            mobileInputRef.current?.focus();
          }
        }}
      >
        <div ref={containerRef} className="rex-xterm-host" />
        {isDragOver && (
          <div className="rex-drop-overlay" aria-hidden="true">
            <Upload size={22} strokeWidth={1.8} />
            <span>Drop files to upload to terminal</span>
          </div>
        )}
        {pinnedUp && (
          <Tooltip
            label="Jump to Latest Output"
            description="Scroll back to the live bottom of the terminal"
            side="top"
          >
            <button
              type="button"
              className="rex-jump-latest"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                haptic('tap');
                jumpToLatestRef.current?.();
              }}
            >
              ↓ Latest
            </button>
          </Tooltip>
        )}
      </div>
    </div>
  );
};
