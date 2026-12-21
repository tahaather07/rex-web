import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Eye,
  Flame,
  Gauge,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  Sun,
  Trash2,
} from 'lucide-react';
import type { HostBattery, RexHostRuntime, TailscaleDevice } from '../rex/types';
import { THEME_LABELS, nextTheme, type ThemeName } from '../rex/themes';
import { BatteryBadge } from './BatteryBadge';
import { HostIcon, resolveBlockVisual, shortenPath } from '../rex/appIcons';
import { collectWindowBlocks } from './SplitLayout';

interface MobileHomeProps {
  runtimes: RexHostRuntime[];
  attentionOnly: boolean;
  theme: ThemeName;
  batteries?: Record<string, HostBattery>;
  tailscaleDevices: TailscaleDevice[];
  tailnet?: string;
  refreshingTailscale?: boolean;
  onSelectWindow: (hostId: string, sessionId: string, windowId: string) => void;
  onCreateSession: (hostId: string) => void;
  onDestroySession: (hostId: string, sessionId: string) => void;
  onRenameSession?: (hostId: string, sessionId: string, label: string) => void;
  onCreateWindow: (hostId: string, sessionId: string) => void;
  onReconnectHost: (hostId: string) => void;
  onRefreshTailscale: () => void;
  onToggleTheme: () => void;
  onToggleAttentionOnly: () => void;
  onOpenPalette: () => void;
  onOpenLimits?: () => void;
  onOpenHosts: () => void;
}

export const MobileHome: React.FC<MobileHomeProps> = ({
  runtimes,
  attentionOnly,
  theme,
  batteries,
  tailscaleDevices,
  tailnet,
  refreshingTailscale = false,
  onSelectWindow,
  onCreateSession,
  onDestroySession,
  onRenameSession: _onRenameSession,
  onCreateWindow,
  onReconnectHost,
  onRefreshTailscale,
  onToggleTheme,
  onToggleAttentionOnly,
  onOpenPalette,
  onOpenLimits,
  onOpenHosts,
}) => {
  const [collapsedSessions, setCollapsedSessions] = useState<Record<string, boolean>>({});
  const [tailnetExpanded, setTailnetExpanded] = useState(false);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const confirmTimerRef = useRef<number | null>(null);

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

  const attentionCount = runtimes.reduce((acc, rt) => {
    return (
      acc +
      Object.values(rt.blockMeta).filter(
        (m) => m.needsAttention || m.status === 'blocked' || m.status === 'waiting',
      ).length
    );
  }, 0);

  const configuredIds = new Set(runtimes.map((rt) => rt.host.id));
  const configuredIps = new Set(
    runtimes
      .map((rt) => rt.host.tailscale?.ip)
      .filter((ip): ip is string => Boolean(ip)),
  );
  const otherTailscalePeers = tailscaleDevices.filter(
    (d) => !configuredIds.has(d.id) && (!d.ip || !configuredIps.has(d.ip)),
  );

  const toggleSessionCollapsed = (key: string) => {
    setCollapsedSessions((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return (
    <div className="rex-mobile-home">
      <div className="rex-mobile-scroll">
        {runtimes.length === 0 && (
          <div className="rex-empty-state" style={{ marginTop: 48 }}>
            <img src="/rex-icon.svg" alt="Rex" />
            <div style={{ fontWeight: 600, fontSize: 15, color: 'var(--rex-txt-1)' }}>
              No machines configured
            </div>
            <div style={{ fontSize: 13 }}>Add a host to connect to your Rex sessions.</div>
            <button type="button" className="rex-btn-primary" onClick={onOpenHosts}>
              <Server size={14} strokeWidth={1.8} />
              <span>Manage Machines</span>
            </button>
          </div>
        )}

        {runtimes.map((rt) => {
          const isOnline = rt.state === 'connected';
          const isTailscaleHost = rt.host.source === 'tailscale' || Boolean(rt.host.tailscale?.ip);
          const battery = batteries?.[rt.host.id];

          return (
            <section key={rt.host.id} className="rex-mobile-host-section">
              <div className="rex-mobile-host-bar">
                <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
                  <div className="rex-mobile-host-name">
                    <HostIcon icon={battery ? 'laptop' : rt.host.icon} size={15} />
                    <span>{rt.host.label}</span>
                    <span className={`rex-status-dot ${rt.state}`} title={rt.error || rt.state} />
                    {battery && <BatteryBadge battery={battery} size={13} />}
                    {isTailscaleHost && (
                      <span className="rex-ts-badge" title="Tailscale auto-discovered">
                        TS
                      </span>
                    )}
                    {rt.rttMs !== undefined && isOnline && (
                      <span className="rex-rtt-badge">{rt.rttMs}ms</span>
                    )}
                  </div>
                  {rt.host.tailscale?.ip && (
                    <span
                      style={{
                        fontSize: 11.5,
                        color: 'var(--rex-txt-3)',
                        paddingLeft: 23,
                        fontVariantNumeric: 'tabular-nums',
                      }}
                    >
                      {rt.host.tailscale.ip}
                      {rt.host.tailscale.dns_name ? ` · ${rt.host.tailscale.dns_name}` : ''}
                    </span>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  {!isOnline && (
                    <button
                      type="button"
                      className="rex-icon-btn"
                      title="Reconnect Host"
                      onClick={() => onReconnectHost(rt.host.id)}
                    >
                      <RefreshCw size={15} strokeWidth={1.8} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="rex-icon-btn"
                    title={`New session on ${rt.host.label}`}
                    onClick={() => onCreateSession(rt.host.id)}
                  >
                    <Plus size={17} strokeWidth={1.8} />
                  </button>
                </div>
              </div>

              {!isOnline && rt.sessions.length === 0 && (
                <div className="rex-mobile-card">
                  <div
                    className="rex-mobile-row"
                    style={{ justifyContent: 'space-between', color: 'var(--rex-txt-2)' }}
                  >
                    <span style={{ fontSize: 13 }}>
                      {rt.state === 'connecting' || rt.state === 'reconnecting'
                        ? 'Connecting…'
                        : rt.error || 'Offline'}
                    </span>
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
                </div>
              )}

              {isOnline && rt.sessions.length === 0 && (
                <div className="rex-mobile-card">
                  <div
                    className="rex-mobile-row"
                    style={{ justifyContent: 'space-between', color: 'var(--rex-txt-2)' }}
                  >
                    <span style={{ fontSize: 13 }}>No active sessions</span>
                    <button
                      type="button"
                      className="rex-inline-link"
                      onClick={() => onCreateSession(rt.host.id)}
                    >
                      + New Session
                    </button>
                  </div>
                </div>
              )}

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
                const isCollapsed = Boolean(collapsedSessions[sessionKey]);
                const isConfirmingDelete = confirmDeleteKey === sessionKey;
                const sessionLabel = sess.label || 'session';

                return (
                  <div key={sess.session_id} style={{ marginBottom: 8 }}>
                    <div className="rex-mobile-session-head">
                      <button
                        type="button"
                        onClick={() => toggleSessionCollapsed(sessionKey)}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                          color: 'var(--rex-txt-2)',
                          fontSize: 12.5,
                          fontWeight: 500,
                        }}
                      >
                        {isCollapsed ? (
                          <ChevronRight size={14} strokeWidth={1.8} />
                        ) : (
                          <ChevronDown size={14} strokeWidth={1.8} />
                        )}
                        <span>{sessionLabel}</span>
                        <span style={{ color: 'var(--rex-txt-3)', fontSize: 11.5 }}>
                          ({visibleWindows.length})
                        </span>
                      </button>

                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        {isConfirmingDelete ? (
                          <button
                            type="button"
                            className="rex-delete-confirm-pill"
                            title={`Confirm delete session ${sessionLabel}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              clearConfirmDelete();
                              onDestroySession(rt.host.id, sess.session_id);
                            }}
                          >
                            Delete?
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="rex-icon-btn rex-icon-btn-danger"
                            title={`Delete session ${sessionLabel}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              armConfirmDelete(sessionKey);
                            }}
                          >
                            <Trash2 size={14} strokeWidth={1.8} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="rex-icon-btn"
                          title={`New window in ${sessionLabel}`}
                          onClick={() => onCreateWindow(rt.host.id, sess.session_id)}
                        >
                          <Plus size={15} strokeWidth={1.8} />
                        </button>
                      </div>
                    </div>

                    {!isCollapsed && (
                      <div className="rex-mobile-card">
                        {visibleWindows.length === 0 ? (
                          <div
                            className="rex-mobile-row"
                            style={{ justifyContent: 'space-between', color: 'var(--rex-txt-3)' }}
                          >
                            <span style={{ fontSize: 13 }}>No windows</span>
                            <button
                              type="button"
                              className="rex-inline-link"
                              onClick={() => onCreateWindow(rt.host.id, sess.session_id)}
                            >
                              + New Window
                            </button>
                          </div>
                        ) : (
                          visibleWindows.map((win) => {
                            const blocks = collectWindowBlocks(win);
                            const primaryBlock =
                              blocks.find((b) => b.block_id === win.focused_block_id) || blocks[0];
                            const meta = primaryBlock
                              ? rt.blockMeta[primaryBlock.block_id]
                              : undefined;
                            const title =
                              meta?.statusMessage ||
                              meta?.title ||
                              win.label ||
                              primaryBlock?.label ||
                              meta?.processName ||
                              'Shell';
                            const pwd = shortenPath(meta?.pwd);
                            const visual = resolveBlockVisual(title, meta?.processName);
                            const hasDot = Boolean(
                              meta?.needsAttention ||
                                meta?.status === 'blocked' ||
                                meta?.status === 'waiting',
                            );
                            const isWorking = blocks.some(
                              (b) => rt.blockMeta[b.block_id]?.status === 'working',
                            );
                            const badgeBlocks = blocks.slice(0, 3);

                            return (
                              <button
                                key={win.window_id}
                                type="button"
                                className="rex-mobile-row"
                                onClick={() =>
                                  onSelectWindow(rt.host.id, sess.session_id, win.window_id)
                                }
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
                                          {bHasDot && (
                                            <span
                                              className="rex-app-badge-dot"
                                              style={{
                                                boxShadow: '0 0 0 1.5px var(--rex-card-bg)',
                                              }}
                                            />
                                          )}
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
                                    {hasDot && (
                                      <span
                                        className="rex-app-badge-dot"
                                        style={{ boxShadow: '0 0 0 1.5px var(--rex-card-bg)' }}
                                      />
                                    )}
                                  </span>
                                )}

                                <div
                                  style={{
                                    flex: 1,
                                    minWidth: 0,
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: 1,
                                  }}
                                >
                                  <div className="rex-mobile-row-title">{title}</div>
                                  {pwd && <div className="rex-mobile-row-path">{pwd}</div>}
                                </div>

                                {isWorking && (
                                  <span
                                    className="rex-working-dots"
                                    title="Agent working"
                                    aria-label="Working"
                                  >
                                    <span />
                                    <span />
                                    <span />
                                  </span>
                                )}

                                {blocks.length > 1 && !isWorking && (
                                  <span
                                    style={{
                                      fontSize: 11.5,
                                      color: 'var(--rex-txt-3)',
                                      fontVariantNumeric: 'tabular-nums',
                                    }}
                                  >
                                    {blocks.length}
                                  </span>
                                )}

                                <ChevronRight
                                  size={16}
                                  strokeWidth={1.7}
                                  style={{ color: 'var(--rex-txt-3)', flexShrink: 0 }}
                                />
                              </button>
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </section>
          );
        })}

        {/* Expandable Tailnet Peers Card */}
        {(otherTailscalePeers.length > 0 || Boolean(tailnet)) && (
          <section className="rex-mobile-host-section" style={{ marginTop: 8 }}>
            <div className="rex-mobile-session-head">
              <button
                type="button"
                onClick={() => setTailnetExpanded((v) => !v)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  color: 'var(--rex-txt-2)',
                  fontSize: 13,
                  fontWeight: 560,
                }}
              >
                {tailnetExpanded ? (
                  <ChevronDown size={15} strokeWidth={1.8} />
                ) : (
                  <ChevronRight size={15} strokeWidth={1.8} />
                )}
                <span>Tailnet Peers</span>
                <span style={{ color: 'var(--rex-txt-3)', fontSize: 11.5 }}>
                  ({otherTailscalePeers.length})
                </span>
                {tailnet && <span className="rex-ts-pill">{tailnet}</span>}
              </button>

              <button
                type="button"
                className="rex-icon-btn"
                title="Refresh Tailnet Peers"
                disabled={refreshingTailscale}
                onClick={onRefreshTailscale}
              >
                <RefreshCw
                  size={15}
                  strokeWidth={1.8}
                  style={
                    refreshingTailscale
                      ? { opacity: 0.65, transform: 'rotate(180deg)', transition: 'transform 0.4s linear' }
                      : undefined
                  }
                />
              </button>
            </div>

            {tailnetExpanded && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {otherTailscalePeers.length === 0 ? (
                  <div className="rex-mobile-card">
                    <div
                      className="rex-mobile-row"
                      style={{ color: 'var(--rex-txt-3)', fontSize: 13 }}
                    >
                      All discovered Tailnet Rex devices are already connected.
                    </div>
                  </div>
                ) : (
                  otherTailscalePeers.map((peer) => (
                    <div key={peer.id} className="rex-ts-device-row">
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          minWidth: 0,
                          flex: 1,
                        }}
                      >
                        <HostIcon icon={peer.icon} size={15} />
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div
                            className="rex-mobile-row-title"
                            style={{
                              fontSize: 13.5,
                              color: peer.online ? 'var(--rex-txt-1)' : 'var(--rex-txt-2)',
                            }}
                          >
                            {peer.label}
                          </div>
                          <div className="rex-mobile-row-path">
                            {peer.ip}
                            {peer.os ? ` · ${peer.os}` : ''}
                          </div>
                        </div>
                      </div>

                      <div className="rex-mobile-row-end">
                        {peer.rex_detected && <span className="rex-ts-badge">Rex</span>}
                        <span
                          style={{
                            fontSize: 11.5,
                            color: peer.online ? 'var(--rex-green)' : 'var(--rex-txt-3)',
                          }}
                        >
                          {peer.online ? 'Online' : 'Offline'}
                        </span>
                        <span
                          className={`rex-status-dot ${peer.online ? 'connected' : 'disconnected'}`}
                        />
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </section>
        )}
      </div>

      <div className="rex-mobile-bottom-dock">
        <div className="rex-mobile-dock-btn">
          <button
            type="button"
            aria-label="Toggle Theme"
            title={`Switch to ${THEME_LABELS[nextTheme(theme)]} theme`}
            onClick={onToggleTheme}
            style={{ display: 'inline-flex', alignItems: 'center', color: 'inherit' }}
          >
            {nextTheme(theme) === 'light' ? (
              <Sun size={18} strokeWidth={1.8} />
            ) : nextTheme(theme) === 'black' ? (
              <Flame size={18} strokeWidth={1.8} />
            ) : (
              <Moon size={18} strokeWidth={1.8} />
            )}
          </button>
          <button
            type="button"
            aria-label="Settings"
            title="Settings & Machines"
            onClick={onOpenHosts}
            style={{ display: 'inline-flex', alignItems: 'center', color: 'inherit' }}
          >
            <Settings size={18} strokeWidth={1.8} />
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div className="rex-mobile-dock-btn">
            <button
              type="button"
              aria-label="Search Command Palette"
              title="Search & Commands"
              onClick={onOpenPalette}
              style={{ display: 'inline-flex', alignItems: 'center', color: 'inherit' }}
            >
              <Search size={18} strokeWidth={1.8} />
            </button>
            {onOpenLimits && (
              <button
                type="button"
                aria-label="Provider Limits"
                title="Provider Limits"
                onClick={onOpenLimits}
                style={{ display: 'inline-flex', alignItems: 'center', color: 'inherit' }}
              >
                <Gauge size={18} strokeWidth={1.8} />
              </button>
            )}
            <button
              type="button"
              aria-label="Manage Machines"
              title="Machines"
              onClick={onOpenHosts}
              style={{ display: 'inline-flex', alignItems: 'center', color: 'inherit' }}
            >
              <Server size={18} strokeWidth={1.8} />
            </button>
          </div>

          <button
            type="button"
            aria-label="Filter Attention Windows"
            title={attentionOnly ? 'Show All Windows' : 'Filter Active / Waiting Agents'}
            className="rex-mobile-dock-btn"
            onClick={onToggleAttentionOnly}
            style={{
              width: 44,
              padding: 0,
              position: 'relative',
              background: attentionOnly ? 'var(--rex-accent)' : undefined,
              borderColor: attentionOnly ? 'var(--rex-accent)' : undefined,
              color: attentionOnly ? '#ffffff' : undefined,
            }}
          >
            <Eye size={18} strokeWidth={1.8} />
            {attentionCount > 0 && !attentionOnly && (
              <span
                className="rex-attention-dot"
                style={{
                  top: 8,
                  right: 8,
                  boxShadow: '0 0 0 1.5px var(--rex-elevated-bg)',
                }}
              />
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
