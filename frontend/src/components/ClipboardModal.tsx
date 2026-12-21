import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronUp,
  Clipboard,
  ClipboardPaste,
  Cloud,
  Copy,
  HardDrive,
  Pin,
  PinOff,
  Plus,
  Search,
  Smartphone,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type { AppConnectionMode, ClipboardEntry } from '../rex/types';
import {
  clearClipboardEntries,
  deleteClipboardEntry,
  filterClipboardEntries,
  getClipboardDevices,
  getLocalDeviceInfo,
  hydrateClipboardHistory,
  recordClipboardEntry,
  togglePinClipboardEntry,
  useClipboardHistory,
} from '../rex/clipboardStore';
import { HostIcon } from '../rex/appIcons';
import { Tooltip } from './Tooltip';

export interface ClipboardModalProps {
  open: boolean;
  gatewayUrl: string;
  authToken: string;
  appMode: AppConnectionMode;
  hasActiveTerminal: boolean;
  onPasteToTerminal?: (text: string) => void;
  onClose: () => void;
}

const PREVIEW_MAX_LINES = 4;
const PREVIEW_EXPAND_CHAR_THRESHOLD = 280;

function formatRelativeTime(createdAt: number, now: number): string {
  const diffSec = Math.max(0, Math.floor((now - createdAt) / 1000));
  if (diffSec < 45) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays}d ago`;
  const diffMonths = Math.floor(diffDays / 30);
  return `${diffMonths}mo ago`;
}

function formatSourceTag(source: ClipboardEntry['source']): string {
  switch (source) {
    case 'osc52':
      return 'Terminal OSC 52';
    case 'local':
      return 'Copied';
    case 'paste':
      return 'Pasted';
    case 'manual':
      return 'Saved';
    default:
      return 'Saved';
  }
}

function getTextMetrics(text: string): { lines: number; chars: number; label: string } {
  const lines = text.length === 0 ? 0 : text.split(/\r\n|\r|\n/).length;
  const chars = text.length;
  const linePart = lines === 1 ? '1 line' : `${lines} lines`;
  const charPart = chars === 1 ? '1 char' : `${chars.toLocaleString()} chars`;
  return { lines, chars, label: `${linePart} · ${charPart}` };
}

function DeviceGlyph({ icon, size = 12 }: { icon?: string; size?: number }) {
  if (icon === 'mobile') {
    return <Smartphone size={size} strokeWidth={1.8} />;
  }
  return <HostIcon icon={icon} size={size} />;
}

async function copyTextToSystemClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export const ClipboardModal: React.FC<ClipboardModalProps> = ({
  open,
  gatewayUrl,
  authToken,
  appMode,
  hasActiveTerminal,
  onPasteToTerminal,
  onClose,
}) => {
  const entries = useClipboardHistory();
  const [activeDevice, setActiveDevice] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [captureNotice, setCaptureNotice] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualDraft, setManualDraft] = useState('');
  const [manualReason, setManualReason] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const manualTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const confirmTimerRef = useRef<number | null>(null);
  const captureTimerRef = useRef<number | null>(null);

  const syncOpts = useMemo(
    () => ({ appMode, gatewayUrl, authToken }),
    [appMode, gatewayUrl, authToken],
  );

  // Hydrate from gateway when modal opens & auto-focus search bar
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelectedIndex(0);
    setConfirmClear(false);
    setManualOpen(false);
    setManualDraft('');
    setManualReason(null);
    setCaptureNotice(null);
    setNowTick(Date.now());

    void hydrateClipboardHistory(syncOpts);

    const frame = requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    const tick = window.setInterval(() => {
      setNowTick(Date.now());
    }, 30_000);

    return () => {
      cancelAnimationFrame(frame);
      window.clearInterval(tick);
    };
  }, [open, syncOpts]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
      if (captureTimerRef.current !== null) window.clearTimeout(captureTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (manualOpen) {
      const frame = requestAnimationFrame(() => {
        manualTextareaRef.current?.focus();
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [manualOpen]);

  const devices = useMemo(() => getClipboardDevices(entries), [entries]);

  // Reset active device tab to 'all' if that device no longer has any entries
  useEffect(() => {
    if (activeDevice !== 'all' && !devices.some((d) => d.deviceId === activeDevice)) {
      setActiveDevice('all');
    }
  }, [activeDevice, devices]);

  // Reset clear confirmation when switching tabs
  useEffect(() => {
    setConfirmClear(false);
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
  }, [activeDevice]);

  const filtered = useMemo(
    () => filterClipboardEntries(entries, { deviceId: activeDevice, query }),
    [entries, activeDevice, query],
  );

  const clearableCount = useMemo(() => {
    return entries.filter((entry) => {
      if (entry.pinned) return false;
      if (activeDevice !== 'all' && entry.deviceId !== activeDevice) return false;
      return true;
    }).length;
  }, [entries, activeDevice]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, activeDevice]);

  useEffect(() => {
    if (selectedIndex >= filtered.length && filtered.length > 0) {
      setSelectedIndex(filtered.length - 1);
    }
  }, [filtered.length, selectedIndex]);

  useEffect(() => {
    if (!open) return;
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>('[data-clip-selected="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [selectedIndex, open]);

  const showTransientCaptureNotice = useCallback((msg: string) => {
    setCaptureNotice(msg);
    if (captureTimerRef.current !== null) window.clearTimeout(captureTimerRef.current);
    captureTimerRef.current = window.setTimeout(() => {
      setCaptureNotice(null);
      captureTimerRef.current = null;
    }, 2000);
  }, []);

  const handleCopyEntry = useCallback(async (entry: ClipboardEntry) => {
    const ok = await copyTextToSystemClipboard(entry.text);
    if (ok) {
      setCopiedId(entry.id);
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedId((prev) => (prev === entry.id ? null : prev));
        copiedTimerRef.current = null;
      }, 1600);
    }
  }, []);

  const handlePasteEntry = useCallback(
    (entry: ClipboardEntry) => {
      if (hasActiveTerminal && onPasteToTerminal) {
        onPasteToTerminal(entry.text);
        onClose();
        return;
      }
      void handleCopyEntry(entry);
    },
    [hasActiveTerminal, onPasteToTerminal, onClose, handleCopyEntry],
  );

  const handleCaptureClipboard = useCallback(async () => {
    if (capturing) return;
    setCapturing(true);
    setManualReason(null);
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
        setManualReason('Browser clipboard read is unavailable here. Paste or type a snippet below.');
        setManualOpen(true);
        return;
      }
      const text = await navigator.clipboard.readText();
      if (!text || !text.trim()) {
        setManualReason('System clipboard is empty. Paste or type a snippet below to save it.');
        setManualOpen(true);
        return;
      }
      const device = getLocalDeviceInfo();
      await recordClipboardEntry(
        {
          text,
          deviceId: device.deviceId,
          deviceLabel: device.deviceLabel,
          deviceIcon: device.deviceIcon,
          source: 'manual',
        },
        syncOpts,
      );
      setManualOpen(false);
      showTransientCaptureNotice('Captured');
    } catch {
      setManualReason('Browser blocked clipboard access. Paste or type below to save manually.');
      setManualOpen(true);
    } finally {
      setCapturing(false);
    }
  }, [capturing, syncOpts, showTransientCaptureNotice]);

  const handleSaveManual = useCallback(async () => {
    if (!manualDraft.trim()) return;
    const device = getLocalDeviceInfo();
    await recordClipboardEntry(
      {
        text: manualDraft,
        deviceId: device.deviceId,
        deviceLabel: device.deviceLabel,
        deviceIcon: device.deviceIcon,
        source: 'manual',
      },
      syncOpts,
    );
    setManualDraft('');
    setManualOpen(false);
    setManualReason(null);
    showTransientCaptureNotice('Saved');
    requestAnimationFrame(() => searchInputRef.current?.focus());
  }, [manualDraft, syncOpts, showTransientCaptureNotice]);

  const handleClearClick = useCallback(async () => {
    if (clearableCount === 0) return;
    if (!confirmClear) {
      setConfirmClear(true);
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = window.setTimeout(() => {
        setConfirmClear(false);
        confirmTimerRef.current = null;
      }, 3200);
      return;
    }
    setConfirmClear(false);
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    await clearClipboardEntries(
      {
        deviceId: activeDevice === 'all' ? undefined : activeDevice,
        keepPinned: true,
      },
      syncOpts,
    );
  }, [clearableCount, confirmClear, activeDevice, syncOpts]);

  const toggleExpand = useCallback((id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }, []);

  if (!open) return null;

  const isGateway = appMode === 'gateway';
  const pinnedCount = filtered.filter((e) => e.pinned).length;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    const targetTag = (e.target as HTMLElement | null)?.tagName;
    const inTextarea = targetTag === 'TEXTAREA';

    if (e.key === 'Escape') {
      e.preventDefault();
      if (manualOpen) {
        setManualOpen(false);
        setManualReason(null);
        requestAnimationFrame(() => searchInputRef.current?.focus());
      } else {
        onClose();
      }
      return;
    }

    if (inTextarea) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        void handleSaveManual();
      }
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
      // Allow buttons to trigger their own click when focused explicitly
      if (targetTag === 'BUTTON') return;
      const item = filtered[selectedIndex];
      if (!item) return;
      e.preventDefault();
      handlePasteEntry(item);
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
        className="rex-modal rex-clip-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Clipboard History"
        onMouseDown={(e) => e.stopPropagation()}
        style={{
          maxWidth: 640,
          maxHeight: '82vh',
        }}
      >
        {/* Header */}
        <div className="rex-modal-head rex-clip-header" style={{ gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
            <Clipboard size={15} strokeWidth={1.9} style={{ color: 'var(--rex-txt-2)', flexShrink: 0 }} />
            <span>Clipboard History</span>
            <Tooltip
              label={isGateway ? 'Gateway Sync Active' : 'Local Browser Storage'}
              description={
                isGateway
                  ? 'Clipboard history syncs across all devices connected to this gateway'
                  : 'Stored in this browser only while in Direct Tailscale mode'
              }
              side="bottom"
            >
              <span
                className={`rex-clip-sync-pill ${isGateway ? 'synced' : 'local'}`}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  height: 21,
                  padding: '0 8px',
                  borderRadius: 999,
                  fontSize: 10.5,
                  fontWeight: 560,
                  letterSpacing: '-0.005em',
                  background: isGateway ? 'var(--rex-ts-bg)' : 'var(--rex-input-bg)',
                  border: `1px solid ${isGateway ? 'var(--rex-ts-border)' : 'var(--rex-border-strong)'}`,
                  color: isGateway ? 'var(--rex-ts-fg)' : 'var(--rex-txt-2)',
                  whiteSpace: 'nowrap',
                }}
              >
                {isGateway ? <Cloud size={11} strokeWidth={2} /> : <HardDrive size={11} strokeWidth={2} />}
                <span>{isGateway ? 'Synced across devices' : 'Local browser'}</span>
              </span>
            </Tooltip>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            <Tooltip
              label="Capture Clipboard"
              description="Read your system clipboard and save it under this device"
              side="bottom"
            >
              <button
                type="button"
                className="rex-btn-secondary rex-clip-capture-btn"
                disabled={capturing}
                onClick={() => void handleCaptureClipboard()}
                style={{
                  height: 28,
                  padding: '0 10px',
                  fontSize: 11.5,
                  borderRadius: 8,
                }}
              >
                {captureNotice ? (
                  <>
                    <Check size={12} strokeWidth={2.2} style={{ color: 'var(--rex-green)' }} />
                    <span style={{ color: 'var(--rex-green)' }}>{captureNotice}</span>
                  </>
                ) : (
                  <>
                    <ClipboardPaste size={12} strokeWidth={1.9} />
                    <span>{capturing ? 'Reading…' : 'Capture Clipboard'}</span>
                  </>
                )}
              </button>
            </Tooltip>

            <Tooltip
              label={manualOpen ? 'Hide Manual Entry' : 'Add Snippet Manually'}
              description="Paste or type text directly into clipboard history"
              side="bottom"
            >
              <button
                type="button"
                className="rex-icon-btn"
                aria-label="Add snippet manually"
                aria-expanded={manualOpen}
                onClick={() => {
                  setManualReason(null);
                  setManualOpen((prev) => !prev);
                }}
              >
                <Plus size={14} strokeWidth={2} />
              </button>
            </Tooltip>

            <Tooltip label="Close" shortcut={['Esc']} side="bottom">
              <button
                type="button"
                className="rex-icon-btn"
                aria-label="Close"
                onClick={onClose}
              >
                <X size={15} strokeWidth={1.8} />
              </button>
            </Tooltip>
          </div>
        </div>

        {/* Manual capture fallback / quick snippet drawer */}
        {manualOpen && (
          <div
            className="rex-clip-capture-drawer"
            style={{
              padding: '10px 14px',
              borderBottom: '1px solid var(--rex-border)',
              background: 'var(--rex-card-bg)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            {manualReason && (
              <div style={{ fontSize: 11.5, color: 'var(--rex-txt-2)' }}>{manualReason}</div>
            )}
            <textarea
              ref={manualTextareaRef}
              className="rex-input rex-clip-manual-textarea"
              rows={3}
              placeholder="Paste or type text to save to clipboard history…"
              value={manualDraft}
              onChange={(e) => setManualDraft(e.target.value)}
              spellCheck={false}
              style={{
                width: '100%',
                height: 'auto',
                minHeight: 68,
                padding: '8px 10px',
                fontFamily: 'var(--rex-font-mono)',
                fontSize: 12,
                lineHeight: 1.45,
                resize: 'vertical',
              }}
            />
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span style={{ fontSize: 11, color: 'var(--rex-txt-3)' }}>
                Saved under <strong style={{ color: 'var(--rex-txt-2)' }}>{getLocalDeviceInfo().deviceLabel}</strong>
              </span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  className="rex-btn-secondary"
                  onClick={() => {
                    setManualOpen(false);
                    setManualReason(null);
                  }}
                  style={{ height: 28, padding: '0 10px', fontSize: 11.5 }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="rex-btn-primary"
                  disabled={!manualDraft.trim()}
                  onClick={() => void handleSaveManual()}
                  style={{ height: 28, padding: '0 11px', fontSize: 11.5 }}
                >
                  Save Entry
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Device Tabs Bar */}
        <div
          className="rex-clip-devices-bar"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '8px 14px',
            borderBottom: '1px solid var(--rex-border)',
            background: 'var(--rex-tab-track-bg)',
          }}
        >
          <div
            className="rex-clip-device-tabs"
            role="tablist"
            aria-label="Filter by device"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 5,
              overflowX: 'auto',
              flex: 1,
              minWidth: 0,
              scrollbarWidth: 'none',
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeDevice === 'all'}
              className={`rex-clip-device-tab${activeDevice === 'all' ? ' active' : ''}`}
              onClick={() => setActiveDevice('all')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                height: 27,
                padding: '0 10px',
                borderRadius: 999,
                fontSize: 11.5,
                fontWeight: activeDevice === 'all' ? 580 : 500,
                whiteSpace: 'nowrap',
                flexShrink: 0,
                background: activeDevice === 'all' ? 'var(--rex-capsule-active-bg)' : 'transparent',
                boxShadow: activeDevice === 'all' ? 'var(--rex-capsule-active-shadow)' : 'none',
                color: activeDevice === 'all' ? 'var(--rex-txt-1)' : 'var(--rex-txt-2)',
                border: '1px solid transparent',
                cursor: 'pointer',
              }}
            >
              <span>All Devices</span>
              <span
                className="rex-clip-tab-count"
                style={{
                  fontSize: 10.5,
                  fontVariantNumeric: 'tabular-nums',
                  padding: '0 5px',
                  height: 16,
                  borderRadius: 999,
                  display: 'inline-flex',
                  alignItems: 'center',
                  background: 'var(--rex-kbd-bg)',
                  color: 'var(--rex-txt-2)',
                }}
              >
                {entries.length}
              </span>
            </button>

            {devices.map((dev) => {
              const isActive = activeDevice === dev.deviceId;
              return (
                <button
                  key={dev.deviceId}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className={`rex-clip-device-tab${isActive ? ' active' : ''}`}
                  onClick={() => setActiveDevice(dev.deviceId)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    height: 27,
                    padding: '0 10px',
                    borderRadius: 999,
                    fontSize: 11.5,
                    fontWeight: isActive ? 580 : 500,
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                    background: isActive ? 'var(--rex-capsule-active-bg)' : 'transparent',
                    boxShadow: isActive ? 'var(--rex-capsule-active-shadow)' : 'none',
                    color: isActive ? 'var(--rex-txt-1)' : 'var(--rex-txt-2)',
                    border: '1px solid transparent',
                    cursor: 'pointer',
                  }}
                >
                  <DeviceGlyph icon={dev.deviceIcon} size={12} />
                  <span>{dev.deviceLabel}</span>
                  <span
                    className="rex-clip-tab-count"
                    style={{
                      fontSize: 10.5,
                      fontVariantNumeric: 'tabular-nums',
                      padding: '0 5px',
                      height: 16,
                      borderRadius: 999,
                      display: 'inline-flex',
                      alignItems: 'center',
                      background: 'var(--rex-kbd-bg)',
                      color: 'var(--rex-txt-2)',
                    }}
                  >
                    {dev.count}
                  </span>
                </button>
              );
            })}
          </div>

          <Tooltip
            label={confirmClear ? 'Click again to clear unpinned items' : 'Clear Unpinned'}
            description={
              clearableCount === 0
                ? 'No unpinned entries in this view'
                : activeDevice === 'all'
                  ? `Remove ${clearableCount} unpinned entries across all devices (pinned items are kept)`
                  : `Remove ${clearableCount} unpinned entries for this device (pinned items are kept)`
            }
            side="bottom"
          >
            <button
              type="button"
              className={`rex-clip-clear-btn${confirmClear ? ' confirming' : ''}`}
              disabled={clearableCount === 0}
              onClick={() => void handleClearClick()}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                height: 26,
                padding: '0 9px',
                borderRadius: 8,
                fontSize: 11,
                fontWeight: 560,
                flexShrink: 0,
                whiteSpace: 'nowrap',
                background: confirmClear ? 'rgba(242, 109, 117, 0.16)' : 'transparent',
                border: `1px solid ${confirmClear ? 'rgba(242, 109, 117, 0.4)' : 'var(--rex-border)'}`,
                color: confirmClear ? 'var(--rex-red)' : 'var(--rex-txt-2)',
                opacity: clearableCount === 0 ? 0.42 : 1,
                cursor: clearableCount === 0 ? 'not-allowed' : 'pointer',
              }}
            >
              <Trash2 size={11.5} strokeWidth={1.9} />
              <span>{confirmClear ? 'Clear unpinned?' : 'Clear'}</span>
            </button>
          </Tooltip>
        </div>

        {/* Search Bar */}
        <div className="rex-palette-input-row rex-clip-search-row" style={{ padding: '10px 14px' }}>
          <Search size={14} strokeWidth={1.8} style={{ color: 'var(--rex-txt-3)', flexShrink: 0 }} />
          <input
            ref={searchInputRef}
            type="text"
            className="rex-palette-input"
            placeholder={
              activeDevice === 'all'
                ? 'Search clipboard snippets or device names…'
                : 'Search snippets from this device…'
            }
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            style={{ fontSize: 13 }}
          />
          {query && (
            <button
              type="button"
              className="rex-icon-btn"
              aria-label="Clear search"
              onClick={() => {
                setQuery('');
                searchInputRef.current?.focus();
              }}
              style={{ width: 22, height: 22 }}
            >
              <X size={12.5} strokeWidth={2} />
            </button>
          )}
          <span className="rex-kbd">Esc</span>
        </div>

        {/* Entry List */}
        <div
          ref={listRef}
          className="rex-clip-list"
          style={{
            flex: 1,
            overflowY: 'auto',
            padding: 8,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
            minHeight: 160,
          }}
        >
          {filtered.length === 0 ? (
            <div
              className="rex-clip-empty"
              style={{
                padding: '34px 16px',
                textAlign: 'center',
                color: 'var(--rex-txt-3)',
                fontSize: 12.5,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 8,
              }}
            >
              <Clipboard size={22} strokeWidth={1.5} style={{ opacity: 0.55 }} />
              <div style={{ color: 'var(--rex-txt-2)', fontWeight: 540 }}>
                {query.trim()
                  ? 'No matching clipboard entries.'
                  : 'No clipboard entries yet.'}
              </div>
              <div style={{ fontSize: 11.5, maxWidth: 340, lineHeight: 1.45 }}>
                {query.trim()
                  ? 'Try a different keyword or switch back to All Devices.'
                  : 'Copy or paste in any Rex terminal, or click Capture Clipboard to save your current system clipboard.'}
              </div>
            </div>
          ) : (
            filtered.map((entry, idx) => {
              const isSelected = idx === selectedIndex;
              const isCopied = copiedId === entry.id;
              const isExpanded = Boolean(expandedIds[entry.id]);
              const metrics = getTextMetrics(entry.text);
              const isLong =
                metrics.lines > PREVIEW_MAX_LINES || entry.text.length > PREVIEW_EXPAND_CHAR_THRESHOLD;

              return (
                <div
                  key={entry.id}
                  data-clip-selected={isSelected ? 'true' : undefined}
                  className={`rex-clip-item${isSelected ? ' selected' : ''}${entry.pinned ? ' pinned' : ''}`}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => setSelectedIndex(idx)}
                  onDoubleClick={() => handlePasteEntry(entry)}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 7,
                    padding: '10px 12px',
                    borderRadius: 11,
                    background: isSelected ? 'var(--rex-pill-active)' : 'var(--rex-card-bg)',
                    border: `1px solid ${
                      isSelected
                        ? 'var(--rex-border-strong)'
                        : entry.pinned
                          ? 'rgba(245, 180, 76, 0.28)'
                          : 'var(--rex-border)'
                    }`,
                    boxShadow: isSelected ? 'var(--rex-pill-shadow)' : 'none',
                    transition: 'background 0.14s ease, border-color 0.14s ease',
                  }}
                >
                  {/* Top row: preview + action buttons */}
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <pre
                        className={`rex-clip-preview${isExpanded ? ' expanded' : ''}`}
                        onClick={isLong ? () => toggleExpand(entry.id) : undefined}
                        style={{
                          margin: 0,
                          fontFamily: 'var(--rex-font-mono)',
                          fontSize: 12,
                          lineHeight: 1.48,
                          color: 'var(--rex-txt-1)',
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                          overflow: 'hidden',
                          cursor: isLong ? 'pointer' : 'default',
                          ...(isExpanded
                            ? { maxHeight: 320, overflowY: 'auto' }
                            : {
                                display: '-webkit-box',
                                WebkitLineClamp: PREVIEW_MAX_LINES,
                                WebkitBoxOrient: 'vertical',
                              }),
                        }}
                      >
                        {entry.text}
                      </pre>

                      {isLong && (
                        <button
                          type="button"
                          className="rex-clip-expand-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleExpand(entry.id);
                          }}
                          style={{
                            marginTop: 4,
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 3,
                            fontSize: 11,
                            fontWeight: 540,
                            color: 'var(--rex-accent)',
                            background: 'transparent',
                            padding: 0,
                            cursor: 'pointer',
                          }}
                        >
                          {isExpanded ? (
                            <>
                              <ChevronUp size={12} strokeWidth={2} />
                              <span>Collapse</span>
                            </>
                          ) : (
                            <>
                              <ChevronDown size={12} strokeWidth={2} />
                              <span>Show all ({metrics.lines} lines)</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>

                    {/* Action Buttons */}
                    <div
                      className="rex-clip-actions"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 3,
                        flexShrink: 0,
                      }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {hasActiveTerminal && onPasteToTerminal && (
                        <Tooltip
                          label="Paste to Terminal"
                          description="Send directly into the focused Rex terminal pane"
                          shortcut={isSelected ? ['↵'] : undefined}
                          side="top"
                        >
                          <button
                            type="button"
                            className="rex-icon-btn rex-clip-action-paste"
                            aria-label="Paste to terminal"
                            onClick={() => handlePasteEntry(entry)}
                            style={{
                              color: 'var(--rex-accent)',
                            }}
                          >
                            <Terminal size={13.5} strokeWidth={1.9} />
                          </button>
                        </Tooltip>
                      )}

                      <Tooltip
                        label={isCopied ? 'Copied!' : 'Copy'}
                        description="Copy to this device's system clipboard"
                        shortcut={!hasActiveTerminal && isSelected ? ['↵'] : undefined}
                        side="top"
                      >
                        <button
                          type="button"
                          className="rex-icon-btn"
                          aria-label="Copy to clipboard"
                          onClick={() => void handleCopyEntry(entry)}
                          style={{
                            color: isCopied ? 'var(--rex-green)' : undefined,
                          }}
                        >
                          {isCopied ? (
                            <Check size={13.5} strokeWidth={2.2} />
                          ) : (
                            <Copy size={13.5} strokeWidth={1.85} />
                          )}
                        </button>
                      </Tooltip>

                      <Tooltip
                        label={entry.pinned ? 'Unpin' : 'Pin'}
                        description={
                          entry.pinned
                            ? 'Remove from pinned top items'
                            : 'Keep pinned at top and protect from Clear'
                        }
                        side="top"
                      >
                        <button
                          type="button"
                          className="rex-icon-btn"
                          aria-label={entry.pinned ? 'Unpin entry' : 'Pin entry'}
                          aria-pressed={entry.pinned}
                          onClick={() => void togglePinClipboardEntry(entry.id, syncOpts)}
                          style={{
                            color: entry.pinned ? 'var(--rex-amber)' : undefined,
                          }}
                        >
                          {entry.pinned ? (
                            <PinOff size={13.5} strokeWidth={1.9} />
                          ) : (
                            <Pin size={13.5} strokeWidth={1.85} />
                          )}
                        </button>
                      </Tooltip>

                      <Tooltip label="Delete" description="Remove this clipboard entry" side="top">
                        <button
                          type="button"
                          className="rex-icon-btn"
                          aria-label="Delete entry"
                          onClick={() => void deleteClipboardEntry(entry.id, syncOpts)}
                          style={{
                            color: 'var(--rex-txt-3)',
                          }}
                        >
                          <Trash2 size={13.5} strokeWidth={1.85} />
                        </button>
                      </Tooltip>
                    </div>
                  </div>

                  {/* Meta row */}
                  <div
                    className="rex-clip-meta"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 7,
                      fontSize: 11,
                      color: 'var(--rex-txt-3)',
                    }}
                  >
                    {entry.pinned && (
                      <span
                        className="rex-clip-pin-badge"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 3,
                          padding: '1px 6px',
                          borderRadius: 999,
                          background: 'rgba(245, 180, 76, 0.14)',
                          border: '1px solid rgba(245, 180, 76, 0.28)',
                          color: 'var(--rex-amber)',
                          fontSize: 10,
                          fontWeight: 600,
                        }}
                      >
                        <Pin size={9.5} strokeWidth={2.2} />
                        <span>Pinned</span>
                      </span>
                    )}

                    <span
                      className="rex-clip-device-badge"
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 4,
                        padding: '1px 6px',
                        borderRadius: 999,
                        background: 'var(--rex-input-bg)',
                        border: '1px solid var(--rex-border)',
                        color: 'var(--rex-txt-2)',
                        fontSize: 10.5,
                        fontWeight: 540,
                      }}
                    >
                      <DeviceGlyph icon={entry.deviceIcon} size={10.5} />
                      <span>{entry.deviceLabel}</span>
                    </span>

                    <span
                      className="rex-clip-source-tag"
                      style={{
                        padding: '1px 6px',
                        borderRadius: 999,
                        background:
                          entry.source === 'osc52' ? 'var(--rex-accent-soft)' : 'var(--rex-kbd-bg)',
                        color: entry.source === 'osc52' ? 'var(--rex-accent)' : 'var(--rex-txt-2)',
                        fontSize: 10,
                        fontWeight: 540,
                      }}
                    >
                      {formatSourceTag(entry.source)}
                    </span>

                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {formatRelativeTime(entry.createdAt, nowTick)}
                    </span>

                    <span style={{ opacity: 0.45 }}>·</span>

                    <span style={{ fontVariantNumeric: 'tabular-nums' }}>{metrics.label}</span>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div
          className="rex-clip-footer"
          style={{
            padding: '8px 14px',
            borderTop: '1px solid var(--rex-border)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            fontSize: 11,
            color: 'var(--rex-txt-3)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span>
              <span className="rex-kbd">↑↓</span> Navigate
            </span>
            <span>
              <span className="rex-kbd">↵</span>{' '}
              {hasActiveTerminal && onPasteToTerminal ? 'Paste to terminal' : 'Copy'}
            </span>
            <span>
              <span className="rex-kbd">Esc</span> Close
            </span>
          </div>
          <div style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
            {filtered.length} {filtered.length === 1 ? 'item' : 'items'}
            {pinnedCount > 0 ? ` · ${pinnedCount} pinned` : ''}
          </div>
        </div>
      </div>
    </div>
  );
};
