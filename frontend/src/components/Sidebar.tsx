import React, { useEffect, useRef, useState } from 'react';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Command,
  Eye,
  Layers,
  LogOut,
  Flame,
  Gauge,
  Moon,
  PanelLeftClose,
  Plus,
  RefreshCw,
  Server,
  Sun,
  Trash2,
  X,
  Zap, Sparkles } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { cycleAnimationStyle, useAnimationStyle } from '../rex/motion';
import type { HostBattery, RexHostRuntime, TailscaleDevice } from '../rex/types';
import { THEME_LABELS, nextTheme, type ThemeName } from '../rex/themes';
import { BatteryBadge } from './BatteryBadge';
import { HostIcon, resolveBlockVisual, shortenPath } from '../rex/appIcons';
import { resolveWindowTitle } from '../rex/controlClient';
import { getShortcutKeys } from '../rex/shortcuts';
import { collectWindowBlocks } from './SplitLayout';
import { Tooltip } from './Tooltip';
import type { LocalEchoMode } from '../rex/localEcho';

function describeHostRuntime(rt: RexHostRuntime): { label: string; description: string } {
  const statusLabel =
    rt.state === 'connected'
      ? 'Connected'
      : rt.state === 'connecting'
        ? 'Connecting…'
        : rt.state === 'error'
          ? 'Error'
          : 'Offline';

  const kindMap: Record<string, string> = {
    local: 'Local Rex socket',
    'tailscale-native': 'Tailscale native',
    ssh: 'SSH tunnel',
    direct: 'Direct WebSocket',
  };
  const kindLabel =
    (rt.host.connection_kind && kindMap[rt.host.connection_kind]) ||
    (rt.host.source === 'tailscale' ? 'Tailscale' : 'Rex server');

  const details: string[] = [kindLabel];
  if (rt.host.tailscale?.ip) details.push(rt.host.tailscale.ip);
  else if (rt.host.tailscale?.dns_name) details.push(rt.host.tailscale.dns_name);
  if (rt.state === 'connected' && rt.rttMs !== undefined) details.push(`${rt.rttMs}ms RTT`);
  if (rt.state === 'connected') {
    details.push(`${rt.sessions.length} ${rt.sessions.length === 1 ? 'session' : 'sessions'}`);
  }
  if (rt.error) details.push(rt.error);

  return {
    label: `${rt.host.label} — ${statusLabel}`,
    description: details.join(' · '),
  };
}

function ThemeIcon({ theme, size }: { theme: ThemeName; size: number }) {
  const next = nextTheme(theme);
  if (next === 'light') return <Sun size={size} strokeWidth={1.7} />;
  if (next === 'black') return <Flame size={size} strokeWidth={1.7} />;
  return <Moon size={size} strokeWidth={1.7} />;
}

export interface ActiveTarget {
  hostId: string;
  sessionId: string;
  windowId: string;
}

interface SidebarProps {
  collapsed: boolean;
  runtimes: RexHostRuntime[];
  active: ActiveTarget | null;
  attentionOnly: boolean;
  theme: ThemeName;
  batteries?: Record<string, HostBattery>;
  localEchoMode: LocalEchoMode;
  tailscaleDevices: TailscaleDevice[];
  tailnet?: string;
  refreshingTailscale?: boolean;
  onToggleCollapse: () => void;
  onToggleAttentionOnly: () => void;
  onOpenPalette: () => void;
  onSelectWindow: (hostId: string, sessionId: string, windowId: string) => void;
  onCreateSession: (hostId: string) => void;
  onDestroySession: (hostId: string, sessionId: string) => void;
  onRenameSession?: (hostId: string, sessionId: string, label: string) => void;
  onRenameWindow?: (hostId: string, sessionId: string, windowId: string, label: string) => void;
  onCreateWindow: (hostId: string, sessionId: string) => void;
  onCloseWindow: (hostId: string, sessionId: string, windowId: string) => void;
  onReconnectHost: (hostId: string) => void;
  onRefreshTailscale: () => void;
  onToggleTheme: () => void;
  onCycleLocalEcho: () => void;
  onOpenHosts: () => void;
  onOpenLimits?: () => void;
  limitsOpen?: boolean;
  onOpenClipboard?: () => void;
  onTogglePreview?: () => void;
  previewOpen?: boolean;
  onSignOut: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  collapsed,
  runtimes,
  active,
  attentionOnly,
  theme,
  batteries,
  localEchoMode,
  tailscaleDevices,
  tailnet,
  refreshingTailscale = false,
  onToggleCollapse,
  onToggleAttentionOnly,
  onOpenPalette,
  onSelectWindow,
  onCreateSession,
  onDestroySession,
  onRenameSession,
  onRenameWindow,
  onCreateWindow,
  onCloseWindow,
  onReconnectHost,
  onRefreshTailscale,
  onToggleTheme,
  onCycleLocalEcho,
  onOpenHosts,
  onOpenLimits,
  limitsOpen = false,
  onOpenClipboard,
  onTogglePreview,
  previewOpen = false,
  onSignOut,
}) => {
  const animationStyle = useAnimationStyle();
  const animationsOn = animationStyle !== 'off';
  const listMotion = animationsOn
    ? {
        initial: { opacity: 0, height: 0 },
        animate: { opacity: 1, height: 'auto' },
        exit: { opacity: 0, height: 0 },
        transition: { duration: 0.24, ease: [0.2, 0.9, 0.25, 1] as [number, number, number, number] },
        style: { overflow: 'hidden' } as const,
      }
    : {};
  const [tailscaleExpanded, setTailscaleExpanded] = useState(true);
  const [collapsedHosts, setCollapsedHosts] = useState<Record<string, boolean>>({});
  const [collapsedSessions, setCollapsedSessions] = useState<Record<string, boolean>>({});
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);

  const toggleHostCollapsed = (hostId: string) => {
    setCollapsedHosts((prev) => ({ ...prev, [hostId]: !prev[hostId] }));
  };

  const toggleSessionCollapsed = (sessionKey: string) => {
    setCollapsedSessions((prev) => ({ ...prev, [sessionKey]: !prev[sessionKey] }));
  };
  const confirmTimerRef = useRef<number | null>(null);
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renamingWinKey, setRenamingWinKey] = useState<string | null>(null);
  const [renameWinDraft, setRenameWinDraft] = useState('');

  const commitWindowRename = (
    hostId: string,
    sessionId: string,
    windowId: string,
    currentLabel: string,
  ) => {
    const trimmed = renameWinDraft.trim();
    setRenamingWinKey(null);
    if (trimmed && trimmed !== currentLabel && onRenameWindow) {
      onRenameWindow(hostId, sessionId, windowId, trimmed);
    }
  };

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current !== null) {
        window.clearTimeout(confirmTimerRef.current);
      }
    };
  }, []);

  const armConfirmDelete = (key: string) => {
    setConfirmDeleteKey(key);
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
    }
    confirmTimerRef.current = window.setTimeout(() => {
      confirmTimerRef.current = null;
      setConfirmDeleteKey((cur) => (cur === key ? null : cur));
    }, 3000);
  };

  const clearConfirmDelete = () => {
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setConfirmDeleteKey(null);
  };

  const commitRename = (hostId: string, sessionId: string, currentLabel: string) => {
    const trimmed = renameDraft.trim();
    setRenamingKey(null);
    if (trimmed && trimmed !== currentLabel && onRenameSession) {
      onRenameSession(hostId, sessionId, trimmed);
    }
  };

  const attentionCount = runtimes.reduce((acc, rt) => {
    return (
      acc +
      Object.values(rt.blockMeta).filter(
        (m) => m.needsAttention || m.status === 'blocked' || m.status === 'waiting',
      ).length
    );
  }, 0);

  // Filter Tailscale peers not already shown in the active Rex runtimes list
  const configuredIds = new Set(runtimes.map((rt) => rt.host.id));
  const configuredIps = new Set(
    runtimes
      .map((rt) => rt.host.tailscale?.ip)
      .filter((ip): ip is string => Boolean(ip)),
  );
  const otherTailscalePeers = tailscaleDevices.filter(
    (d) => !configuredIds.has(d.id) && (!d.ip || !configuredIps.has(d.ip)),
  );

  return (
    <aside className={`rex-sidebar ${collapsed ? 'collapsed' : ''}`} aria-hidden={collapsed}>
      <div className="rex-sidebar-top">
        <div className="rex-brand-row">
          <img src="/rex-icon.svg" alt="Rex" />
          <span>Rex</span>
        </div>

        <div className="rex-toolbar-actions">
          <Tooltip
            label="Hide Sidebar"
            shortcut={getShortcutKeys('toggleSidebar')}
            side="bottom"
          >
            <button
              type="button"
              className="rex-icon-btn"
              aria-label="Hide Sidebar"
              onClick={onToggleCollapse}
            >
              <PanelLeftClose size={15} strokeWidth={1.7} />
            </button>
          </Tooltip>
          <Tooltip
            label={attentionOnly ? 'Show All Windows' : 'Filter Waiting Agents'}
            description={
              attentionOnly
                ? 'Showing only terminals waiting for input'
                : 'Show only active or waiting agent terminals'
            }
            side="bottom"
          >
            <button
              type="button"
              className={`rex-icon-btn ${attentionOnly ? 'active' : ''}`}
              aria-label="Filter Active or Waiting Agents"
              onClick={onToggleAttentionOnly}
            >
              <Eye size={15} strokeWidth={1.7} />
              {attentionCount > 0 && <span className="rex-attention-dot" />}
            </button>
          </Tooltip>
          {onTogglePreview && (
            <Tooltip
              label={previewOpen ? 'Hide Leaf Preview' : 'Open Leaf Preview'}
              description="Browse files, Markdown, PDFs & live web ports"
              shortcut={getShortcutKeys('togglePreview')}
              side="bottom"
            >
              <button
                type="button"
                className={`rex-icon-btn ${previewOpen ? 'active' : ''}`}
                aria-label="Toggle Leaf Preview"
                onClick={onTogglePreview}
              >
                <BookOpen size={14} strokeWidth={1.7} />
              </button>
            </Tooltip>
          )}
          <Tooltip
            label="Command Palette"
            description="Jump to any window, server, or action"
            shortcut={getShortcutKeys('commandPalette')}
            side="bottom"
          >
            <button
              type="button"
              className="rex-icon-btn"
              aria-label="Command Palette"
              onClick={onOpenPalette}
            >
              <Command size={14} strokeWidth={1.7} />
            </button>
          </Tooltip>
          <Tooltip
            label="New Window"
            description="Open a new terminal tab in the active session"
            shortcut={getShortcutKeys('newWindow')}
            side="bottom"
          >
            <button
              type="button"
              className="rex-icon-btn"
              aria-label="New Window"
              onClick={() => {
                if (active) {
                  onCreateWindow(active.hostId, active.sessionId);
                } else if (runtimes[0]) {
                  onCreateSession(runtimes[0].host.id);
                }
              }}
            >
              <Plus size={15} strokeWidth={1.8} />
            </button>
          </Tooltip>
        </div>
      </div>

      <div className="rex-sidebar-scroll">
        {runtimes.map((rt) => {
          const isOnline = rt.state === 'connected';
          const isTailscaleHost = rt.host.source === 'tailscale' || Boolean(rt.host.tailscale?.ip);
          const hostTip = describeHostRuntime(rt);
          const battery = batteries?.[rt.host.id];
          const hostCollapsed = Boolean(collapsedHosts[rt.host.id]);
          const hostHasActive = active?.hostId === rt.host.id;
          const totalWindows = rt.sessions.reduce(
            (sum, s) => sum + (rt.views[s.session_id]?.windows?.length || 0),
            0,
          );
          const hasSubmeta =
            isTailscaleHost || (rt.rttMs !== undefined && isOnline) || Boolean(battery) || hostCollapsed;

          return (
            <section
              key={rt.host.id}
              className={`rex-host-group ${hostHasActive ? 'has-active' : ''} ${hostCollapsed ? 'is-collapsed' : ''}`}
            >
              <div
                className="rex-host-header"
                role="button"
                tabIndex={0}
                aria-expanded={!hostCollapsed}
                onClick={() => toggleHostCollapsed(rt.host.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    toggleHostCollapsed(rt.host.id);
                  }
                }}
              >
                <div className="rex-host-header-main">
                  <div className="rex-host-row-top">
                    <Tooltip label={hostTip.label} description={hostTip.description} side="right">
                      <div className="rex-host-title">
                        <span className="rex-host-chevron" aria-hidden="true">
                          {hostCollapsed ? (
                            <ChevronRight size={12} strokeWidth={2} />
                          ) : (
                            <ChevronDown size={12} strokeWidth={2} />
                          )}
                        </span>
                        <span className="rex-host-icon">
                          <HostIcon icon={battery ? 'laptop' : rt.host.icon} size={13} />
                        </span>
                        <span className="rex-host-name">{rt.host.label}</span>
                        <span className={`rex-status-dot ${rt.state}`} />
                      </div>
                    </Tooltip>
                    <div className="rex-host-actions" onClick={(e) => e.stopPropagation()}>
                      {!isOnline && (
                        <Tooltip
                          label="Reconnect Server"
                          description={`Retry connection to ${rt.host.label}`}
                          side="top"
                        >
                          <button
                            type="button"
                            className="rex-icon-btn"
                            style={{ width: 22, height: 22 }}
                            aria-label={`Reconnect ${rt.host.label}`}
                            onClick={() => onReconnectHost(rt.host.id)}
                          >
                            <RefreshCw size={12} strokeWidth={1.8} />
                          </button>
                        </Tooltip>
                      )}
                      <Tooltip
                        label="New Session"
                        description={`Start a new terminal session on ${rt.host.label}`}
                        side="top"
                      >
                        <button
                          type="button"
                          className="rex-icon-btn"
                          style={{ width: 22, height: 22 }}
                          aria-label={`New session on ${rt.host.label}`}
                          onClick={() => onCreateSession(rt.host.id)}
                        >
                          <Plus size={13} strokeWidth={1.8} />
                        </button>
                      </Tooltip>
                    </div>
                  </div>

                  {hasSubmeta && (
                    <div className="rex-host-submeta">
                      <div className="rex-host-submeta-left">
                        {isTailscaleHost && <span className="rex-ts-badge rex-ts-badge-compact">TS</span>}
                        {rt.rttMs !== undefined && isOnline && (
                          <span className="rex-rtt-badge">{rt.rttMs}ms</span>
                        )}
                        {battery && <BatteryBadge battery={battery} size={11} />}
                      </div>
                      {hostCollapsed && rt.sessions.length > 0 && (
                        <span className="rex-host-collapsed-count">
                          {rt.sessions.length}s · {totalWindows}t
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {!hostCollapsed && (
                <div className="rex-host-body">
                  {!isOnline && rt.sessions.length === 0 && (
                    <div className="rex-sidebar-empty">
                      <span>{rt.state === 'connecting' ? 'Connecting…' : 'Offline'}</span>
                      {rt.state !== 'connecting' && (
                        <button
                          type="button"
                          className="rex-inline-link"
                          onClick={() => onReconnectHost(rt.host.id)}
                        >
                          Retry
                        </button>
                      )}
                    </div>
                  )}

                  {isOnline && rt.sessions.length === 0 && (
                    <div className="rex-sidebar-empty">
                      <span>No sessions</span>
                      <button
                        type="button"
                        className="rex-inline-link"
                        onClick={() => onCreateSession(rt.host.id)}
                      >
                        + New
                      </button>
                    </div>
                  )}

                  <AnimatePresence initial={false}>
                  {rt.sessions.map((sess) => {
                    const view = rt.views[sess.session_id];
                    const windows = view?.windows || [];
                    const visibleWindows = attentionOnly
                      ? windows.filter((w) => {
                          const blocks = collectWindowBlocks(w);
                          return blocks.some((b) => {
                            const m = rt.blockMeta[b.block_id];
                            return m?.needsAttention || m?.status === 'blocked' || m?.status === 'waiting';
                          });
                        })
                      : windows;

                    if (attentionOnly && visibleWindows.length === 0) return null;

                    const sessionKey = `${rt.host.id}:${sess.session_id}`;
                    const isConfirmingDelete = confirmDeleteKey === sessionKey;
                    const isRenaming = renamingKey === sessionKey;
                    const isSessionCollapsed = Boolean(collapsedSessions[sessionKey]);
                    const sessionHasActive =
                      active?.hostId === rt.host.id && active?.sessionId === sess.session_id;
                    const sessionLabel = sess.label || 'session';

                    return (
                      <motion.div
                        key={sess.session_id}
                        className={`rex-session-block ${sessionHasActive ? 'has-active' : ''}`}
                        {...listMotion}
                      >
                        <div className="rex-session-header">
                          {isRenaming ? (
                            <input
                              type="text"
                              className="rex-session-rename-input"
                              value={renameDraft}
                              autoFocus
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onBlur={() => commitRename(rt.host.id, sess.session_id, sessionLabel)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  commitRename(rt.host.id, sess.session_id, sessionLabel);
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  setRenamingKey(null);
                                }
                              }}
                              onClick={(e) => e.stopPropagation()}
                            />
                          ) : (
                            <button
                              type="button"
                              className="rex-session-toggle"
                              aria-expanded={!isSessionCollapsed}
                              onClick={() => toggleSessionCollapsed(sessionKey)}
                            >
                              <span className="rex-session-chevron" aria-hidden="true">
                                {isSessionCollapsed ? (
                                  <ChevronRight size={11} strokeWidth={2} />
                                ) : (
                                  <ChevronDown size={11} strokeWidth={2} />
                                )}
                              </span>
                              <Layers size={11} strokeWidth={1.8} className="rex-session-icon" />
                              <Tooltip
                                label={`Session: ${sessionLabel}`}
                                description={[
                                  `${windows.length} ${windows.length === 1 ? 'window' : 'windows'} on ${rt.host.label}`,
                                  onRenameSession ? 'Double-click to rename' : undefined,
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                                side="right"
                              >
                                <span
                                  className="rex-session-label"
                                  onDoubleClick={(e) => {
                                    if (!onRenameSession) return;
                                    e.stopPropagation();
                                    clearConfirmDelete();
                                    setRenameDraft(sessionLabel);
                                    setRenamingKey(sessionKey);
                                  }}
                                >
                                  {sessionLabel}
                                </span>
                              </Tooltip>
                              {visibleWindows.length > 0 && (
                                <span className="rex-session-count">{visibleWindows.length}</span>
                              )}
                            </button>
                          )}
                          <div className={`rex-session-actions ${isConfirmingDelete ? 'confirming' : ''}`}>
                            {isConfirmingDelete ? (
                              <Tooltip
                                label="Confirm Delete Session"
                                description={`Close all windows in "${sessionLabel}"`}
                                side="top"
                              >
                                <button
                                  type="button"
                                  className="rex-delete-confirm-pill"
                                  aria-label={`Confirm delete session ${sessionLabel}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    clearConfirmDelete();
                                    onDestroySession(rt.host.id, sess.session_id);
                                  }}
                                >
                                  Delete?
                                </button>
                              </Tooltip>
                            ) : (
                              <Tooltip
                                label="Delete Session"
                                description={`Destroy "${sessionLabel}" on ${rt.host.label}`}
                                side="top"
                              >
                                <button
                                  type="button"
                                  className="rex-icon-btn rex-icon-btn-danger"
                                  style={{ width: 20, height: 20 }}
                                  aria-label={`Delete session ${sessionLabel}`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    armConfirmDelete(sessionKey);
                                  }}
                                >
                                  <Trash2 size={11} strokeWidth={1.8} />
                                </button>
                              </Tooltip>
                            )}
                            <Tooltip
                              label="New Tab"
                              description={`Open a new window in "${sessionLabel}"`}
                              side="top"
                            >
                              <button
                                type="button"
                                className="rex-icon-btn"
                                style={{ width: 20, height: 20 }}
                                aria-label={`New tab in ${sessionLabel}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onCreateWindow(rt.host.id, sess.session_id);
                                }}
                              >
                                <Plus size={12} strokeWidth={1.8} />
                              </button>
                            </Tooltip>
                          </div>
                        </div>

                        {!isSessionCollapsed && visibleWindows.length > 0 && (
                          <div className="rex-session-windows">
                            <AnimatePresence initial={false}>
                            {visibleWindows.map((win) => {
                              const blocks = collectWindowBlocks(win);
                              const primaryBlock =
                                blocks.find((b) => b.block_id === win.focused_block_id) || blocks[0];
                              const meta = primaryBlock ? rt.blockMeta[primaryBlock.block_id] : undefined;
                              const title = resolveWindowTitle(win, primaryBlock, meta);
                              const winKey = `${rt.host.id}:${sess.session_id}:${win.window_id}`;
                              const isRenamingWin = renamingWinKey === winKey;
                              const pwd = shortenPath(meta?.pwd);
                              const visual = resolveBlockVisual(title, meta?.processName);
                              const hasDot = Boolean(
                                meta?.needsAttention || meta?.status === 'blocked' || meta?.status === 'waiting',
                              );
                              const isWorking = blocks.some(
                                (b) => rt.blockMeta[b.block_id]?.status === 'working',
                              );
                              const badgeBlocks = blocks.slice(0, 3);
                              const isActive =
                                active?.hostId === rt.host.id &&
                                active?.sessionId === sess.session_id &&
                                active?.windowId === win.window_id;
                              const winDesc = [
                                meta?.pwd,
                                blocks.length > 1 ? `${blocks.length} split panes` : undefined,
                                isWorking ? 'Agent working' : hasDot ? 'Waiting for input' : undefined,
                              ]
                                .filter(Boolean)
                                .join(' · ');

                              return (
                                <Tooltip
                                  key={win.window_id}
                                  label={title}
                                  description={winDesc || `${rt.host.label} · ${sessionLabel}`}
                                  side="right"
                                >
                                  <motion.div
                                    {...listMotion}
                                    className={`rex-window-item ${isActive ? 'active' : ''}`}
                                    role="button"
                                    tabIndex={0}
                                    onClick={() => onSelectWindow(rt.host.id, sess.session_id, win.window_id)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter' || e.key === ' ') {
                                        e.preventDefault();
                                        onSelectWindow(rt.host.id, sess.session_id, win.window_id);
                                      }
                                    }}
                                  >
                                    {badgeBlocks.length > 1 ? (
                                      <span className="rex-stacked-badges">
                                        {badgeBlocks.map((b) => {
                                          const bMeta = rt.blockMeta[b.block_id];
                                          const bTitle =
                                            bMeta?.statusMessage ||
                                            bMeta?.title ||
                                            b.label ||
                                            bMeta?.processName;
                                          const bVis = resolveBlockVisual(bTitle, bMeta?.processName);
                                          const bHasDot = Boolean(
                                            bMeta?.needsAttention ||
                                              bMeta?.status === 'blocked' ||
                                              bMeta?.status === 'waiting',
                                          );
                                          return (
                                            <span
                                              key={b.block_id}
                                              className="rex-app-badge"
                                              style={{ background: bVis.bg, color: bVis.fg }}
                                            >
                                              {bVis.glyph}
                                              {bHasDot && <span className="rex-app-badge-dot" />}
                                            </span>
                                          );
                                        })}
                                      </span>
                                    ) : (
                                      <span
                                        className="rex-app-badge"
                                        style={{ background: visual.bg, color: visual.fg }}
                                      >
                                        {visual.glyph}
                                        {hasDot && <span className="rex-app-badge-dot" />}
                                      </span>
                                    )}

                                    <div className="rex-window-meta">
                                      {isRenamingWin ? (
                                        <input
                                          type="text"
                                          className="rex-session-rename-input"
                                          value={renameWinDraft}
                                          autoFocus
                                          onChange={(e) => setRenameWinDraft(e.target.value)}
                                          onBlur={() =>
                                            commitWindowRename(rt.host.id, sess.session_id, win.window_id, title)
                                          }
                                          onClick={(e) => e.stopPropagation()}
                                          onKeyDown={(e) => {
                                            e.stopPropagation();
                                            if (e.key === 'Enter') {
                                              e.preventDefault();
                                              commitWindowRename(rt.host.id, sess.session_id, win.window_id, title);
                                            } else if (e.key === 'Escape') {
                                              e.preventDefault();
                                              setRenamingWinKey(null);
                                            }
                                          }}
                                        />
                                      ) : (
                                        <span
                                          className="rex-window-title"
                                          onDoubleClick={(e) => {
                                            if (!onRenameWindow) return;
                                            e.stopPropagation();
                                            setRenameWinDraft(title);
                                            setRenamingWinKey(winKey);
                                          }}
                                        >
                                          {title}
                                        </span>
                                      )}
                                      {pwd && !isRenamingWin && <span className="rex-window-path">{pwd}</span>}
                                    </div>

                                    <div className="rex-window-item-end">
                                      {isWorking && (
                                        <Tooltip label="Agent Working" description="Process is actively running" side="top">
                                          <span className="rex-working-dots" aria-label="Working">
                                            <span />
                                            <span />
                                            <span />
                                          </span>
                                        </Tooltip>
                                      )}
                                      {blocks.length > 1 && !isWorking && (
                                        <span style={{ fontSize: 10.5, color: 'var(--rex-txt-3)', marginRight: 2 }}>
                                          {blocks.length}
                                        </span>
                                      )}
                                      <Tooltip
                                        label="Close Window"
                                        shortcut={
                                          isActive
                                            ? getShortcutKeys(blocks.length > 1 ? 'closeWindow' : 'closePane')
                                            : undefined
                                        }
                                        side="top"
                                      >
                                        <button
                                          type="button"
                                          className="rex-window-close"
                                          aria-label={`Close ${title}`}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            onCloseWindow(rt.host.id, sess.session_id, win.window_id);
                                          }}
                                        >
                                          <X size={12} strokeWidth={1.8} />
                                        </button>
                                      </Tooltip>
                                    </div>
                                  </motion.div>
                                </Tooltip>
                              );
                            })}
                            </AnimatePresence>
                          </div>
                        )}
                      </motion.div>
                    );
                  })}
                  </AnimatePresence>
                </div>
              )}
            </section>
          );
        })}

        {/* Compact collapsible Tailscale Peers section */}
        {(otherTailscalePeers.length > 0 || Boolean(tailnet)) && (
          <div className="rex-tailscale-section">
            <div
              className="rex-tailscale-header"
              onClick={() => setTailscaleExpanded((v) => !v)}
            >
              <Tooltip
                label="Tailscale Peers"
                description={[
                  tailnet ? `Tailnet: ${tailnet}` : undefined,
                  tailscaleExpanded ? 'Click to collapse' : 'Click to expand',
                ]
                  .filter(Boolean)
                  .join(' · ')}
                side="right"
              >
                <div className="rex-host-title" style={{ gap: 5 }}>
                  {tailscaleExpanded ? (
                    <ChevronDown size={12} strokeWidth={1.9} />
                  ) : (
                    <ChevronRight size={12} strokeWidth={1.9} />
                  )}
                  <span style={{ fontSize: 11.5, fontWeight: 560, color: 'var(--rex-txt-2)' }}>
                    Tailscale
                  </span>
                  {otherTailscalePeers.length > 0 && (
                    <span style={{ fontSize: 10.5, color: 'var(--rex-txt-3)' }}>
                      {otherTailscalePeers.length}
                    </span>
                  )}
                </div>
              </Tooltip>
              <Tooltip
                label="Refresh Tailscale Peers"
                description="Re-scan your tailnet for online Rex servers"
                side="top"
              >
                <button
                  type="button"
                  className="rex-icon-btn"
                  style={{ width: 22, height: 22 }}
                  aria-label="Refresh Tailscale Peers"
                  disabled={refreshingTailscale}
                  onClick={(e) => {
                    e.stopPropagation();
                    onRefreshTailscale();
                  }}
                >
                  <RefreshCw
                    size={12}
                    strokeWidth={1.8}
                    style={
                      refreshingTailscale
                        ? { opacity: 0.65, transform: 'rotate(180deg)', transition: 'transform 0.4s linear' }
                        : undefined
                    }
                  />
                </button>
              </Tooltip>
            </div>

            {tailscaleExpanded && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 2 }}>
                {otherTailscalePeers.length === 0 ? (
                  <div className="rex-sidebar-empty" style={{ padding: '4px 8px' }}>
                    <span>All tailnet devices active</span>
                  </div>
                ) : (
                  otherTailscalePeers.map((peer) => (
                    <Tooltip
                      key={peer.id}
                      label={peer.label}
                      description={[
                        peer.ip || peer.dns_name,
                        peer.online
                          ? peer.rex_detected
                            ? 'Rex detected — click to configure'
                            : 'Online — click to manage machines'
                          : 'Offline',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                      side="right"
                    >
                      <button
                        type="button"
                        className="rex-ts-device-row"
                        onClick={onOpenHosts}
                        style={{
                          padding: '6px 8px',
                          borderRadius: 8,
                          background: 'transparent',
                          borderColor: 'transparent',
                        }}
                      >
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 6,
                            minWidth: 0,
                            flex: 1,
                          }}
                        >
                          <HostIcon icon={peer.icon} size={12} />
                          <span
                            style={{
                              fontSize: 11.5,
                              color: peer.online ? 'var(--rex-txt-2)' : 'var(--rex-txt-3)',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                            }}
                          >
                            {peer.label}
                          </span>
                          <span
                            style={{
                              fontSize: 10.5,
                              color: 'var(--rex-txt-3)',
                              whiteSpace: 'nowrap',
                              flexShrink: 0,
                            }}
                          >
                            · {peer.online ? (peer.rex_detected ? 'Rex' : 'online') : 'offline'}
                          </span>
                        </span>
                        <span
                          className={`rex-status-dot ${peer.online ? 'connected' : 'disconnected'}`}
                        />
                      </button>
                    </Tooltip>
                  ))
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="rex-sidebar-footer">
        <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          <Tooltip
            label={`Appearance: ${THEME_LABELS[theme]}`}
            description={`Click to switch to ${THEME_LABELS[nextTheme(theme)]}`}
            side="top"
          >
            <button
              type="button"
              className="rex-icon-btn"
              aria-label={`Theme: ${theme}`}
              onClick={onToggleTheme}
            >
              <ThemeIcon theme={theme} size={14} />
            </button>
          </Tooltip>
          <Tooltip
            label={`Instant Local Echo: ${localEchoMode.charAt(0).toUpperCase() + localEchoMode.slice(1)}`}
            description="Speculative typing for high-latency links — click to cycle Auto / On / Off"
            side="top"
          >
            <button
              type="button"
              className={`rex-icon-btn ${localEchoMode !== 'off' ? 'active' : ''}`}
              aria-label={`Instant Local Echo: ${localEchoMode}`}
              onClick={onCycleLocalEcho}
            >
              <Zap size={14} strokeWidth={1.7} />
            </button>
          </Tooltip>
          <Tooltip
            label={`Animations: ${animationStyle.charAt(0).toUpperCase() + animationStyle.slice(1)}`}
            description="Cursor trail & pane motion — click to cycle Natural / Snappy / Off"
            side="top"
          >
            <button
              type="button"
              className={`rex-icon-btn ${animationsOn ? 'active' : ''}`}
              aria-label={`Animations: ${animationStyle}`}
              onClick={() => cycleAnimationStyle()}
            >
              <Sparkles size={14} strokeWidth={1.7} />
            </button>
          </Tooltip>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
          {onOpenLimits && (
            <Tooltip
              label="Provider Limits"
              description="Per-machine Claude Code & Codex quota headroom"
              side="top"
            >
              <button
                type="button"
                className={`rex-icon-btn ${limitsOpen ? 'active' : ''}`}
                aria-label="Provider Limits"
                onClick={onOpenLimits}
              >
                <Gauge size={14} strokeWidth={1.7} />
              </button>
            </Tooltip>
          )}
          {onOpenClipboard && (
            <Tooltip
              label="Clipboard History"
              description="Synced global & per-device copy history"
              shortcut={getShortcutKeys('clipboardHistory')}
              side="top"
            >
              <button
                type="button"
                className="rex-icon-btn"
                aria-label="Clipboard History"
                onClick={onOpenClipboard}
              >
                <ClipboardList size={14} strokeWidth={1.7} />
              </button>
            </Tooltip>
          )}
          <Tooltip
            label="Servers & Machines"
            description="Manage hosts, Tailscale devices & gateway settings"
            side="top"
          >
            <button
              type="button"
              className="rex-icon-btn"
              aria-label="Manage Servers and Machines"
              onClick={onOpenHosts}
            >
              <Server size={14} strokeWidth={1.7} />
            </button>
          </Tooltip>
          <Tooltip
            label="Sign Out"
            description="Disconnect and return to connection screen"
            side="top"
          >
            <button
              type="button"
              className="rex-icon-btn"
              aria-label="Sign Out"
              onClick={onSignOut}
            >
              <LogOut size={14} strokeWidth={1.7} />
            </button>
          </Tooltip>
        </div>
      </div>
    </aside>
  );
};
