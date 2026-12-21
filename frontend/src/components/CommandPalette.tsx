import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  ArrowRightLeft,
  BookOpen,
  ClipboardList,
  Columns2,
  Eraser,
  Maximize2,
  Flame,
  Gauge,
  Moon,
  PanelLeft,
  PictureInPicture2,
  Plus,
  RotateCcw,
  Rows2,
  Search,
  Server,
  Sparkles,
  Sun,
  Trash2,
  Undo2,
  X,
  Zap,
} from 'lucide-react';
import type { RexHostRuntime } from '../rex/types';
import { THEME_LABELS, nextTheme, type ThemeName } from '../rex/themes';
import type { LocalEchoMode } from '../rex/localEcho';
import { HostIcon, resolveBlockVisual, shortenPath } from '../rex/appIcons';
import { resolveWindowTitle } from '../rex/controlClient';
import { cycleAnimationStyle, useAnimationStyle } from '../rex/motion';
import { getShortcutKeys } from '../rex/shortcuts';
import { collectWindowBlocks } from './SplitLayout';
import type { ActiveTarget } from './Sidebar';

interface CommandPaletteProps {
  open: boolean;
  runtimes: RexHostRuntime[];
  active?: ActiveTarget | null;
  theme: ThemeName;
  localEchoMode: LocalEchoMode;
  onClose: () => void;
  onSelectWindow: (hostId: string, sessionId: string, windowId: string) => void;
  onCreateSession: (hostId: string) => void;
  onDestroySession?: (hostId: string, sessionId: string) => void;
  onNewWindow?: () => void;
  onSplitRight?: () => void;
  onSplitDown?: () => void;
  onToggleZoom?: () => void;
  onClosePane?: () => void;
  onUndoClose?: () => void;
  onFocusNextPane?: () => void;
  onFocusPrevPane?: () => void;
  onSwapPane?: () => void;
  onFloatPane?: () => void;
  onNewFloatingPane?: () => void;
  onClearTerminal?: () => void;
  onResetTerminal?: () => void;
  onTransferWindow?: (toSessionId: string) => void;
  onOpenPreview?: () => void;
  onOpenLimits?: () => void;
  onOpenClipboard?: () => void;
  onToggleSidebar?: () => void;
  onToggleTheme: () => void;
  onCycleLocalEcho: () => void;
  onOpenHosts: () => void;
}

interface PaletteEntry {
  id: string;
  section: 'Windows' | 'Actions';
  title: string;
  subtitle?: string;
  searchText: string;
  shortcut?: string;
  shortcutKeys?: readonly string[];
  icon: React.ReactNode;
  run: () => void;
}

function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = target.toLowerCase();

  const exactIdx = t.indexOf(q);
  if (exactIdx !== -1) {
    return 1000 - exactIdx * 2 - (t.length - q.length) * 0.1;
  }

  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      consecutive++;
      score += 10 + consecutive * 4;
      if (ti === 0 || t[ti - 1] === ' ' || t[ti - 1] === '/' || t[ti - 1] === '-') {
        score += 8;
      }
    } else {
      consecutive = 0;
    }
  }
  return qi === q.length ? score : 0;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  runtimes,
  active,
  theme,
  localEchoMode,
  onClose,
  onSelectWindow,
  onCreateSession,
  onDestroySession,
  onNewWindow,
  onSplitRight,
  onSplitDown,
  onToggleZoom,
  onClosePane,
  onUndoClose,
  onFocusNextPane,
  onFocusPrevPane,
  onSwapPane,
  onFloatPane,
  onNewFloatingPane,
  onClearTerminal,
  onResetTerminal,
  onTransferWindow,
  onOpenPreview,
  onOpenLimits,
  onOpenClipboard,
  onToggleSidebar,
  onToggleTheme,
  onCycleLocalEcho,
  onOpenHosts,
}) => {
  const animationStyle = useAnimationStyle();
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIndex(0);
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const items: PaletteEntry[] = [];

    for (const rt of runtimes) {
      for (const sess of rt.sessions) {
        const view = rt.views[sess.session_id];
        for (const win of view?.windows || []) {
          const blocks = collectWindowBlocks(win);
          const primaryBlock =
            blocks.find((b) => b.block_id === win.focused_block_id) || blocks[0];
          const meta = primaryBlock ? rt.blockMeta[primaryBlock.block_id] : undefined;
          const title = resolveWindowTitle(win, primaryBlock, meta);
          const pwd = shortenPath(meta?.pwd);
          const visual = resolveBlockVisual(title, meta?.processName);
          const hasDot = Boolean(
            meta?.needsAttention || meta?.status === 'blocked' || meta?.status === 'waiting',
          );

          items.push({
            id: `win:${rt.host.id}:${sess.session_id}:${win.window_id}`,
            section: 'Windows',
            title,
            subtitle: [rt.host.label, sess.label || 'session', pwd].filter(Boolean).join(' · '),
            searchText: `${title} ${meta?.processName || ''} ${pwd} ${sess.label || ''} ${rt.host.label}`,
            icon: (
              <span
                className="rex-app-badge"
                style={{ background: visual.bg, color: visual.fg }}
              >
                {visual.glyph}
                {hasDot && (
                  <span
                    className="rex-app-badge-dot"
                    style={{ boxShadow: '0 0 0 1.5px var(--rex-elevated-bg)' }}
                  />
                )}
              </span>
            ),
            run: () => onSelectWindow(rt.host.id, sess.session_id, win.window_id),
          });
        }
      }
    }

    if (active && onSplitRight) {
      items.push({
        id: 'action:split-right',
        section: 'Actions',
        title: 'Split Pane Right',
        subtitle: 'Open a new terminal pane beside the active pane',
        searchText: 'split pane right vertical side by side terminal',
        shortcutKeys: getShortcutKeys('splitRight'),
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <Columns2 size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onSplitRight,
      });
    }

    if (active && onSplitDown) {
      items.push({
        id: 'action:split-down',
        section: 'Actions',
        title: 'Split Pane Down',
        subtitle: 'Open a new terminal pane below the active pane',
        searchText: 'split pane down bottom horizontal stacked terminal',
        shortcutKeys: getShortcutKeys('splitDown'),
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <Rows2 size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onSplitDown,
      });
    }

    if (active && onToggleZoom) {
      items.push({
        id: 'action:zoom-pane',
        section: 'Actions',
        title: 'Zoom / Restore Pane',
        subtitle: 'Expand the focused pane to fill the window or restore splits',
        searchText: 'zoom unzoom maximize restore pane focus fullscreen',
        shortcutKeys: getShortcutKeys('zoomPane'),
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <Maximize2 size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onToggleZoom,
      });
    }

    if (onNewWindow) {
      items.push({
        id: 'action:new-window',
        section: 'Actions',
        title: 'New Window',
        subtitle: 'Open a new terminal tab in the active session',
        searchText: 'new window tab terminal open',
        shortcutKeys: getShortcutKeys('newWindow'),
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <Plus size={12} strokeWidth={2} />
          </span>
        ),
        run: onNewWindow,
      });
    }

    if (active && onClosePane) {
      items.push({
        id: 'action:close-pane',
        section: 'Actions',
        title: 'Close Pane or Window',
        subtitle: 'Close the focused split pane, or the window if it is the last pane',
        searchText: 'close pane tab window exit',
        shortcutKeys: getShortcutKeys('closePane'),
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <X size={12} strokeWidth={2} />
          </span>
        ),
        run: onClosePane,
      });
    }

    if (onOpenLimits) {
      items.push({
        id: 'action:provider-limits',
        section: 'Actions',
        title: 'Provider Limits',
        subtitle: 'View Claude Code & Codex quotas across every machine',
        searchText: 'limits usage quota claude codex headroom rate limit',
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'rgba(255, 138, 31, 0.16)', color: 'var(--rex-accent)' }}
          >
            <Gauge size={13} strokeWidth={1.8} />
          </span>
        ),
        run: onOpenLimits,
      });
    }

    if (onOpenClipboard) {
      items.push({
        id: 'action:clipboard-history',
        section: 'Actions',
        title: 'Clipboard History',
        subtitle: 'Browse global & per-device copies and paste to terminal',
        searchText: 'clipboard history copy paste osc52 device sync snippet',
        shortcutKeys: getShortcutKeys('clipboardHistory'),
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <ClipboardList size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onOpenClipboard,
      });
    }

    if (onOpenPreview) {
      items.push({
        id: 'action:leaf-preview',
        section: 'Actions',
        title: 'Toggle Leaf Preview (Files, Markdown & Web)',
        subtitle: 'Inspect remote files, Markdown docs, PDFs, or localhost ports',
        searchText: 'leaf preview markdown md file browser pdf image web localhost port',
        shortcutKeys: getShortcutKeys('togglePreview'),
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <BookOpen size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onOpenPreview,
      });
    }

    if (onUndoClose) {
      items.push({
        id: 'action:undo-close',
        section: 'Actions',
        title: 'Undo Close (Reopen Last Pane, Tab, or Session)',
        subtitle: 'Restore the most recently closed Rex pane, window, or session',
        searchText: 'undo close reopen restore pane tab window session',
        shortcutKeys: getShortcutKeys('undoClose'),
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <Undo2 size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onUndoClose,
      });
    }

    if (active && onFocusNextPane) {
      items.push({
        id: 'action:next-pane',
        section: 'Actions',
        title: 'Focus Next Pane',
        subtitle: 'Move focus to the next split pane in this window',
        searchText: 'focus next pane switch cycle',
        shortcutKeys: getShortcutKeys('nextPane'),
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <ArrowRightLeft size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onFocusNextPane,
      });
    }

    if (active && onFocusPrevPane) {
      items.push({
        id: 'action:prev-pane',
        section: 'Actions',
        title: 'Focus Previous Pane',
        subtitle: 'Move focus to the previous split pane in this window',
        searchText: 'focus previous pane switch cycle',
        shortcutKeys: getShortcutKeys('prevPane'),
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <ArrowRightLeft size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onFocusPrevPane,
      });
    }

    if (active && onSwapPane) {
      items.push({
        id: 'action:swap-pane',
        section: 'Actions',
        title: 'Swap Pane with Next',
        subtitle: 'Exchange positions of two split panes in this window',
        searchText: 'swap move exchange pane split layout',
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <ArrowLeftRight size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onSwapPane,
      });
    }

    if (active && onFloatPane) {
      items.push({
        id: 'action:float-pane',
        section: 'Actions',
        title: 'Float Active Pane',
        subtitle: 'Pop the focused terminal into a draggable floating layer',
        searchText: 'float popup overlay layer pane',
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <PictureInPicture2 size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onFloatPane,
      });
    }

    if (active && onNewFloatingPane) {
      items.push({
        id: 'action:new-floating-pane',
        section: 'Actions',
        title: 'New Floating Terminal',
        subtitle: 'Open a new floating terminal overlay above this window',
        searchText: 'new floating terminal overlay popup layer',
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <PictureInPicture2 size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onNewFloatingPane,
      });
    }

    if (active && onClearTerminal) {
      items.push({
        id: 'action:clear-terminal',
        section: 'Actions',
        title: 'Clear Terminal',
        subtitle: 'Clear screen and scrollback while keeping the current line',
        searchText: 'clear terminal scrollback screen erase',
        shortcutKeys: getShortcutKeys('clearTerminal'),
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <Eraser size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onClearTerminal,
      });
    }

    if (active && onResetTerminal) {
      items.push({
        id: 'action:reset-terminal',
        section: 'Actions',
        title: 'Reset Terminal',
        subtitle: 'Reset terminal state and clear scrollback without killing the program',
        searchText: 'reset terminal ris fix garbled',
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <RotateCcw size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onResetTerminal,
      });
    }

    if (active && onTransferWindow) {
      const activeRt = runtimes.find((r) => r.host.id === active.hostId);
      for (const s of activeRt?.sessions || []) {
        if (s.session_id === active.sessionId) continue;
        items.push({
          id: `action:transfer-win:${s.session_id}`,
          section: 'Actions',
          title: `Move Window to Session "${s.label || 'session'}"`,
          subtitle: `Transfer active tab on ${activeRt?.host.label || active.hostId} without stopping programs`,
          searchText: `move transfer window tab session ${s.label || ''}`,
          icon: (
            <span
              className="rex-app-badge"
              style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
            >
              <ArrowRightLeft size={12} strokeWidth={1.9} />
            </span>
          ),
          run: () => onTransferWindow(s.session_id),
        });
      }
    }

    if (onToggleSidebar) {
      items.push({
        id: 'action:toggle-sidebar',
        section: 'Actions',
        title: 'Toggle Sidebar',
        subtitle: 'Show or hide the server and session sidebar',
        searchText: 'toggle show hide sidebar navigation panel',
        shortcutKeys: getShortcutKeys('toggleSidebar'),
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <PanelLeft size={12} strokeWidth={1.9} />
          </span>
        ),
        run: onToggleSidebar,
      });
    }

    for (const rt of runtimes) {
      items.push({
        id: `action:new-session:${rt.host.id}`,
        section: 'Actions',
        title: `New Session on ${rt.host.label}`,
        subtitle: rt.state === 'connected' ? 'Create a new Rex session' : `Host is ${rt.state}`,
        searchText: `new session terminal shell create ${rt.host.label}`,
        shortcut: 'Session',
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
          >
            <Plus size={12} strokeWidth={2} />
          </span>
        ),
        run: () => onCreateSession(rt.host.id),
      });
    }

    if (active && onDestroySession) {
      const activeRt = runtimes.find((r) => r.host.id === active.hostId);
      const activeSess = activeRt?.sessions.find((s) => s.session_id === active.sessionId);
      const sessLabel = activeSess?.label || 'session';
      const hostLabel = activeRt?.host.label || active.hostId;
      items.push({
        id: `action:delete-session:${active.hostId}:${active.sessionId}`,
        section: 'Actions',
        title: `Delete Current Session (${sessLabel})`,
        subtitle: `Remove session on ${hostLabel} and close its windows`,
        searchText: `delete remove destroy close current session space ${sessLabel} ${hostLabel}`,
        shortcut: 'Session',
        icon: (
          <span
            className="rex-app-badge"
            style={{ background: 'rgba(242, 109, 117, 0.16)', color: 'var(--rex-red)' }}
          >
            <Trash2 size={12} strokeWidth={1.9} />
          </span>
        ),
        run: () => onDestroySession(active.hostId, active.sessionId),
      });
    }

    items.push({
      id: 'action:toggle-theme',
      section: 'Actions',
      title: `Switch to ${THEME_LABELS[nextTheme(theme)]} Theme`,
      subtitle: `Current: ${THEME_LABELS[theme]}`,
      searchText: 'toggle theme appearance dark light black orange mode',
      icon: (
        <span
          className="rex-app-badge"
          style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
        >
          {nextTheme(theme) === 'light' ? (
            <Sun size={12} strokeWidth={1.9} />
          ) : nextTheme(theme) === 'black' ? (
            <Flame size={12} strokeWidth={1.9} />
          ) : (
            <Moon size={12} strokeWidth={1.9} />
          )}
        </span>
      ),
      run: onToggleTheme,
    });

    items.push({
      id: 'action:cycle-local-echo',
      section: 'Actions',
      title: `Cycle Instant Local Echo (${localEchoMode})`,
      subtitle: 'Speculative local echo for high-latency links (auto / on / off)',
      searchText: `cycle instant local echo mosh latency ${localEchoMode}`,
      shortcut: localEchoMode.toUpperCase(),
      icon: (
        <span
          className="rex-app-badge"
          style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
        >
          <Zap size={12} strokeWidth={1.9} />
        </span>
      ),
      run: onCycleLocalEcho,
    });

    items.push({
      id: 'action:cycle-animations',
      section: 'Actions',
      title: `Cycle Animations (${animationStyle})`,
      subtitle: 'Cursor trail & pane glide motion (natural / snappy / off)',
      searchText: `cycle animations motion trail spring snappy natural off ${animationStyle}`,
      shortcut: animationStyle.toUpperCase(),
      icon: (
        <span
          className="rex-app-badge"
          style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
        >
          <Sparkles size={12} strokeWidth={1.9} />
        </span>
      ),
      run: () => {
        cycleAnimationStyle();
      },
    });

    items.push({
      id: 'action:manage-hosts',
      section: 'Actions',
      title: 'Servers & Machines',
      subtitle: 'Configure hosts, Tailscale devices, and gateway settings',
      searchText: 'manage machines hosts servers tailscale gateway settings preferences',
      icon: (
        <span
          className="rex-app-badge"
          style={{ background: 'var(--rex-pill-active)', color: 'var(--rex-txt-1)' }}
        >
          <Server size={12} strokeWidth={1.9} />
        </span>
      ),
      run: onOpenHosts,
    });

    return items;
  }, [
    runtimes,
    active,
    theme,
    localEchoMode,
    animationStyle,
    onSelectWindow,
    onCreateSession,
    onDestroySession,
    onNewWindow,
    onSplitRight,
    onSplitDown,
    onToggleZoom,
    onClosePane,
    onUndoClose,
    onFocusNextPane,
    onFocusPrevPane,
    onSwapPane,
    onFloatPane,
    onNewFloatingPane,
    onClearTerminal,
    onResetTerminal,
    onTransferWindow,
    onOpenPreview,
    onOpenLimits,
    onOpenClipboard,
    onToggleSidebar,
    onToggleTheme,
    onCycleLocalEcho,
    onOpenHosts,
  ]);

  const filtered = useMemo(() => {
    const trimmed = query.trim();
    if (!trimmed) return entries;
    return entries
      .map((entry) => ({ entry, score: fuzzyScore(trimmed, entry.searchText) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.entry);
  }, [entries, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  useEffect(() => {
    if (selectedIndex >= filtered.length && filtered.length > 0) {
      setSelectedIndex(filtered.length - 1);
    }
  }, [filtered.length, selectedIndex]);

  useEffect(() => {
    if (!open) return;
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>('[data-palette-selected="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, open]);

  if (!open) return null;

  const executeItem = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    onClose();
    entry.run();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length > 0) {
        setSelectedIndex((prev) => (prev + 1) % filtered.length);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length > 0) {
        setSelectedIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
      }
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      executeItem(filtered[selectedIndex]);
    }
  };

  return (
    <div
      className="rex-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        className="rex-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Command Palette"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="rex-palette-input-row">
          <Search size={15} strokeWidth={1.8} style={{ color: 'var(--rex-txt-3)', flexShrink: 0 }} />
          <input
            ref={inputRef}
            type="text"
            className="rex-palette-input"
            placeholder="Jump to window, machine, or command…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
          <span className="rex-kbd">Esc</span>
        </div>

        <div ref={listRef} className="rex-palette-list">
          {filtered.length === 0 ? (
            <div
              style={{
                padding: '24px 12px',
                textAlign: 'center',
                color: 'var(--rex-txt-3)',
                fontSize: 12.5,
              }}
            >
              No matching windows or commands.
            </div>
          ) : (
            filtered.map((item, idx) => {
              const isSelected = idx === selectedIndex;
              const prevSection = idx > 0 ? filtered[idx - 1].section : null;
              const showSectionHeader = !query.trim() && item.section !== prevSection;

              return (
                <React.Fragment key={item.id}>
                  {showSectionHeader && (
                    <div
                      style={{
                        padding: '6px 10px 4px',
                        fontSize: 11,
                        fontWeight: 560,
                        color: 'var(--rex-txt-3)',
                        letterSpacing: '0.02em',
                      }}
                    >
                      {item.section}
                    </div>
                  )}
                  <button
                    type="button"
                    data-palette-selected={isSelected ? 'true' : undefined}
                    className={`rex-palette-item ${isSelected ? 'selected' : ''}`}
                    onMouseEnter={() => setSelectedIndex(idx)}
                    onClick={() => executeItem(item)}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 10,
                        minWidth: 0,
                        flex: 1,
                      }}
                    >
                      {item.icon}
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          style={{
                            fontSize: 13,
                            fontWeight: 500,
                            whiteSpace: 'nowrap',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                          }}
                        >
                          {item.title}
                        </div>
                        {item.subtitle && (
                          <div
                            style={{
                              fontSize: 11.5,
                              color: 'var(--rex-txt-3)',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {item.subtitle}
                          </div>
                        )}
                      </div>
                    </div>

                    {item.shortcutKeys && item.shortcutKeys.length > 0 ? (
                      <span className="rex-tooltip-keys">
                        {item.shortcutKeys.map((k, kIdx) => (
                          <kbd key={`${k}-${kIdx}`} className="rex-tooltip-kbd">
                            {k}
                          </kbd>
                        ))}
                      </span>
                    ) : item.shortcut ? (
                      <span className="rex-kbd">{item.shortcut}</span>
                    ) : isSelected ? (
                      <span className="rex-kbd">↵</span>
                    ) : null}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        <div
          style={{
            padding: '8px 14px',
            borderTop: '1px solid var(--rex-border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            fontSize: 11,
            color: 'var(--rex-txt-3)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span>
              <span className="rex-kbd">↑↓</span> Navigate
            </span>
            <span>
              <span className="rex-kbd">↵</span> Select
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <HostIcon icon="server" size={11} />
            <span>
              {runtimes.filter((r) => r.state === 'connected').length}/{runtimes.length} online
            </span>
          </div>
        </div>
      </div>
    </div>
  );
};
