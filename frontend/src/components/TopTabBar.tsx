import React, { useState } from 'react';
import { BookOpen, ClipboardList, Command, Eye, PanelLeftOpen, Plus, X } from 'lucide-react';
import type { RexHostRuntime, SessionSummary, SessionView } from '../rex/types';
import { HostIcon, resolveBlockVisual } from '../rex/appIcons';
import { resolveWindowTitle } from '../rex/controlClient';
import { getShortcutKeys } from '../rex/shortcuts';
import { collectWindowBlocks } from './SplitLayout';
import { Tooltip } from './Tooltip';
import type { ActiveTarget } from './Sidebar';

interface TopTabBarProps {
  activeRuntime?: RexHostRuntime;
  activeSession?: SessionSummary;
  activeView?: SessionView;
  active: ActiveTarget | null;
  attentionOnly: boolean;
  attentionCount: number;
  previewOpen?: boolean;
  onExpandSidebar: () => void;
  onToggleAttentionOnly: () => void;
  onOpenPalette: () => void;
  onOpenClipboard?: () => void;
  onTogglePreview?: () => void;
  onSelectWindow: (hostId: string, sessionId: string, windowId: string) => void;
  onRenameWindow?: (hostId: string, sessionId: string, windowId: string, label: string) => void;
  onMoveWindow?: (hostId: string, sessionId: string, windowId: string, beforeWindowId?: string) => void;
  onCreateWindow: () => void;
  onCloseWindow: (hostId: string, sessionId: string, windowId: string) => void;
}

export const TopTabBar: React.FC<TopTabBarProps> = ({
  activeRuntime,
  activeSession,
  activeView,
  active,
  attentionOnly,
  attentionCount,
  previewOpen = false,
  onExpandSidebar,
  onToggleAttentionOnly,
  onOpenPalette,
  onOpenClipboard,
  onTogglePreview,
  onSelectWindow,
  onRenameWindow,
  onMoveWindow,
  onCreateWindow,
  onCloseWindow,
}) => {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [dragWinId, setDragWinId] = useState<string | null>(null);
  const allWindows = activeView?.windows || [];
  const visibleWindows = attentionOnly
    ? allWindows.filter((w) => {
        if (active?.windowId === w.window_id) return true;
        const blocks = collectWindowBlocks(w);
        return blocks.some((b) => {
          const m = activeRuntime?.blockMeta[b.block_id];
          return Boolean(m?.needsAttention || m?.status === 'blocked' || m?.status === 'waiting');
        });
      })
    : allWindows;

  const sessionTitle = activeSession?.label || (activeRuntime ? 'session' : 'Rex');
  const hostSubtitle = activeRuntime?.host.label || 'No machine selected';
  const showSessionDot = Boolean(activeRuntime && activeRuntime.state === 'connected');

  return (
    <header className="rex-topbar" role="banner">
      {/* Left: Sidebar Toggle + Stacked Session/Machine Switcher Pill */}
      <div className="rex-topbar-left">
        <Tooltip
          label="Show Sidebar"
          shortcut={getShortcutKeys('toggleSidebar')}
          side="bottom"
        >
          <button
            type="button"
            className="rex-icon-btn"
            aria-label="Show Sidebar"
            onClick={onExpandSidebar}
          >
            <PanelLeftOpen size={15} strokeWidth={1.7} />
          </button>
        </Tooltip>

        <Tooltip
          label="Switch Session or Server"
          description={activeRuntime ? `${hostSubtitle} · ${sessionTitle}` : 'Open command palette'}
          shortcut={getShortcutKeys('commandPalette')}
          side="bottom"
        >
          <button
            type="button"
            className="rex-session-pill"
            aria-label="Switch Session or Server"
            onClick={onOpenPalette}
          >
          <span
            style={{
              position: 'relative',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--rex-txt-2)',
              flexShrink: 0,
            }}
          >
            <HostIcon icon={activeRuntime?.host.icon} size={14} />
            {showSessionDot && (
              <span
                style={{
                  position: 'absolute',
                  top: -2,
                  right: -2,
                  width: 5.5,
                  height: 5.5,
                  borderRadius: '999px',
                  background: 'var(--rex-accent)',
                  boxShadow: '0 0 0 1.5px var(--rex-canvas-bg)',
                }}
              />
            )}
          </span>
          <span className="rex-session-pill-meta">
            <span className="rex-session-pill-title">{sessionTitle}</span>
            <span className="rex-session-pill-sub">{hostSubtitle}</span>
          </span>
        </button>
        </Tooltip>
      </div>

      {/* Center: Frosted Capsule Tab Track */}
      <div className="rex-topbar-center">
        <div className="rex-tab-track" role="tablist" aria-label="Session Windows">
          {active && activeRuntime && visibleWindows.length > 0 ? (
            visibleWindows.map((win) => {
              const blocks = collectWindowBlocks(win);
              const primaryBlock =
                blocks.find((b) => b.block_id === win.focused_block_id) || blocks[0];
              const meta = primaryBlock ? activeRuntime.blockMeta[primaryBlock.block_id] : undefined;
              const title = resolveWindowTitle(win, primaryBlock, meta);
              const isWorking = blocks.some(
                (b) => activeRuntime.blockMeta[b.block_id]?.status === 'working',
              );
              const isActive = active.windowId === win.window_id;
              const badgeBlocks = blocks.slice(0, 3);
              const isRenaming = renamingId === win.window_id;
              const tabDesc = [
                meta?.pwd,
                blocks.length > 1 ? `${blocks.length} split panes` : undefined,
                isWorking ? 'Agent working' : undefined,
                onRenameWindow ? 'Double-click to rename · Drag to reorder' : undefined,
              ]
                .filter(Boolean)
                .join(' · ');

              const commitRename = () => {
                const trimmed = renameDraft.trim();
                setRenamingId(null);
                if (trimmed && trimmed !== title && onRenameWindow) {
                  onRenameWindow(active.hostId, active.sessionId, win.window_id, trimmed);
                }
              };

              return (
                <Tooltip
                  key={win.window_id}
                  label={title}
                  description={tabDesc || `${hostSubtitle} · ${sessionTitle}`}
                  side="bottom"
                  disabled={isRenaming || Boolean(dragWinId)}
                >
                  <div
                    role="tab"
                    tabIndex={0}
                    aria-selected={isActive}
                    draggable={Boolean(onMoveWindow) && !isRenaming}
                    onDragStart={(e) => {
                      setDragWinId(win.window_id);
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', win.window_id);
                    }}
                    onDragEnd={() => setDragWinId(null)}
                    onDragOver={(e) => {
                      if (dragWinId && dragWinId !== win.window_id) {
                        e.preventDefault();
                        e.dataTransfer.dropEffect = 'move';
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (dragWinId && dragWinId !== win.window_id && onMoveWindow) {
                        onMoveWindow(active.hostId, active.sessionId, dragWinId, win.window_id);
                      }
                      setDragWinId(null);
                    }}
                    className={`rex-tab-capsule ${isActive ? 'active' : ''}`}
                    onClick={() => onSelectWindow(active.hostId, active.sessionId, win.window_id)}
                    onKeyDown={(e) => {
                      if (isRenaming) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectWindow(active.hostId, active.sessionId, win.window_id);
                      }
                    }}
                  >
                    {badgeBlocks.length > 1 ? (
                      <span className="rex-stacked-badges">
                        {badgeBlocks.map((b) => {
                          const bMeta = activeRuntime.blockMeta[b.block_id];
                          const bTitle =
                            bMeta?.statusMessage || bMeta?.title || b.label || bMeta?.processName;
                          const vis = resolveBlockVisual(bTitle, bMeta?.processName);
                          const bHasDot = Boolean(
                            bMeta?.needsAttention ||
                              bMeta?.status === 'blocked' ||
                              bMeta?.status === 'waiting',
                          );
                          return (
                            <span
                              key={b.block_id}
                              className="rex-app-badge"
                              style={{ background: vis.bg, color: vis.fg }}
                            >
                              {vis.glyph}
                              {bHasDot && <span className="rex-app-badge-dot" />}
                            </span>
                          );
                        })}
                      </span>
                    ) : (
                      (() => {
                        const vis = resolveBlockVisual(title, meta?.processName);
                        const hasDot = Boolean(
                          meta?.needsAttention ||
                            meta?.status === 'blocked' ||
                            meta?.status === 'waiting',
                        );
                        return (
                          <span
                            className="rex-app-badge"
                            style={{ background: vis.bg, color: vis.fg }}
                          >
                            {vis.glyph}
                            {hasDot && <span className="rex-app-badge-dot" />}
                          </span>
                        );
                      })()
                    )}

                    {isRenaming ? (
                      <input
                        type="text"
                        className="rex-session-rename-input"
                        style={{ width: 110, height: 19, fontSize: 11.5 }}
                        value={renameDraft}
                        autoFocus
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onBlur={commitRename}
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => {
                          e.stopPropagation();
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            commitRename();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            setRenamingId(null);
                          }
                        }}
                      />
                    ) : (
                      <span
                        className="rex-tab-capsule-title"
                        onDoubleClick={(e) => {
                          if (!onRenameWindow) return;
                          e.stopPropagation();
                          setRenameDraft(title);
                          setRenamingId(win.window_id);
                        }}
                      >
                        {title}
                      </span>
                    )}

                    {isWorking && (
                      <Tooltip label="Agent Working" description="Process is actively running" side="bottom">
                        <span className="rex-working-dots" aria-label="Working">
                          <span />
                          <span />
                          <span />
                        </span>
                      </Tooltip>
                    )}

                    <Tooltip
                      label="Close Window"
                      shortcut={getShortcutKeys(blocks.length > 1 ? 'closeWindow' : 'closePane')}
                      side="bottom"
                    >
                      <button
                        type="button"
                        className="rex-tab-capsule-close"
                        aria-label={`Close ${title}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onCloseWindow(active.hostId, active.sessionId, win.window_id);
                        }}
                      >
                        <X size={11} strokeWidth={2} />
                      </button>
                    </Tooltip>
                  </div>
                </Tooltip>
              );
            })
          ) : (
            <span
              style={{
                fontSize: 12,
                color: 'var(--rex-txt-3)',
                padding: '0 12px',
                height: 30,
                display: 'inline-flex',
                alignItems: 'center',
                whiteSpace: 'nowrap',
              }}
            >
              {activeRuntime ? 'No windows in session' : 'Select or create a session'}
            </span>
          )}
        </div>
      </div>

      {/* Right: Attention Eye, Leaf Preview, Clipboard, Command Palette, New Window */}
      <div className="rex-topbar-right">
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
        {onOpenClipboard && (
          <Tooltip
            label="Clipboard History"
            description="Synced global & per-device copy history"
            shortcut={getShortcutKeys('clipboardHistory')}
            side="bottom"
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
          description="Open a new terminal tab in this session"
          shortcut={getShortcutKeys('newWindow')}
          side="bottom"
        >
          <button
            type="button"
            className="rex-icon-btn"
            aria-label="New Window"
            onClick={onCreateWindow}
          >
            <Plus size={15} strokeWidth={1.8} />
          </button>
        </Tooltip>
      </div>
    </header>
  );
};
