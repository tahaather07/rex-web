import React, { useEffect, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Minus,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AppConnectionMode,
  HostConfig,
  RexHostRuntime,
  TailscaleDevice,
} from '../rex/types';
import type { LocalEchoMode } from '../rex/localEcho';
import { HostIcon } from '../rex/appIcons';
import { Tooltip } from './Tooltip';

export interface HostsModalProps {
  open: boolean;
  hosts: HostConfig[];
  runtimes: RexHostRuntime[];
  tailscaleDevices: TailscaleDevice[];
  tailscaleAvailable?: boolean;
  tailnet?: string;
  selfIp?: string;
  refreshingTailscale?: boolean;
  gatewayUrl: string;
  localEchoMode: LocalEchoMode;
  fontSize: number;
  onClose: () => void;
  onRefreshTailscale: () => void;
  onSaveHost: (host: Partial<HostConfig>) => Promise<void>;
  onDeleteHost: (hostId: string) => Promise<void>;
  onUpdateGatewayUrl: (url: string) => void;
  onSetLocalEchoMode: (mode: LocalEchoMode) => void;
  onSetFontSize: (size: number) => void;
  appMode?: AppConnectionMode;
  tailscaleApiKey?: string;
  onSaveTailscaleApiKey?: (key: string) => Promise<void>;
  hapticsEnabled?: boolean;
  onToggleHaptics?: () => void;
}

const ECHO_MODES: { value: LocalEchoMode; label: string }[] = [
  { value: 'auto', label: 'Auto' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

function formatVersion(v?: string): string {
  if (!v) return '';
  return v.startsWith('v') ? v : `v${v}`;
}

function getSetupCommand(): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://your-app.vercel.app';
  return `rex server install -- --tailscale --tailscale-hostname rex-my-pc --websocket-origin-pattern "${origin}"`;
}

function resolveConnectionBadge(host: HostConfig): {
  label: string;
  title: string;
  variant: 'direct' | 'local' | 'ssh';
} {
  const kind = host.connection_kind;
  const transport = (host.transport || '').toLowerCase();
  if (
    kind === 'tailscale-native' ||
    kind === 'direct' ||
    host.connectionMode === 'direct' ||
    transport === 'wss' ||
    transport === 'https'
  ) {
    return {
      label: 'Direct Tailscale',
      title: 'Direct browser-to-Rex wss:// connection over Tailscale',
      variant: 'direct',
    };
  }
  if (kind === 'local' || transport === 'local') {
    return {
      label: 'Local',
      title: 'Local Unix/Named-Pipe Rex Server',
      variant: 'local',
    };
  }
  return {
    label: 'SSH',
    title: 'Proxied over SSH via gateway',
    variant: 'ssh',
  };
}

export const HostsModal: React.FC<HostsModalProps> = ({
  open,
  hosts,
  runtimes,
  tailscaleDevices,
  tailscaleAvailable,
  tailnet,
  selfIp,
  refreshingTailscale = false,
  gatewayUrl,
  localEchoMode,
  fontSize,
  onClose,
  onRefreshTailscale,
  onSaveHost,
  onDeleteHost,
  onUpdateGatewayUrl,
  onSetLocalEchoMode,
  onSetFontSize,
  appMode = 'gateway',
  tailscaleApiKey = '',
  onSaveTailscaleApiKey,
  hapticsEnabled = true,
  onToggleHaptics,
}) => {
  const isDirectMode = appMode === 'direct';

  const [label, setLabel] = useState('');
  const [icon, setIcon] = useState<'desktop' | 'laptop' | 'server'>('server');
  const [platform, setPlatform] = useState<'windows' | 'linux' | 'macos'>('linux');
  const [transport, setTransport] = useState<'local' | 'ssh' | 'wss' | 'ws'>(
    isDirectMode ? 'wss' : 'ssh',
  );
  const [endpoint, setEndpoint] = useState('');
  const [sshKey, setSshKey] = useState('');
  const [savingHost, setSavingHost] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Direct mode Tailscale API key state
  const [tsKeyDraft, setTsKeyDraft] = useState(tailscaleApiKey);
  const [showTsKey, setShowTsKey] = useState(false);
  const [savingTsKey, setSavingTsKey] = useState(false);
  const [tsKeySaved, setTsKeySaved] = useState(false);

  // Copy CLI command state
  const [copiedCmd, setCopiedCmd] = useState(false);

  // Gateway URL state
  const [gatewayDraft, setGatewayDraft] = useState(gatewayUrl);
  const [gatewaySaved, setGatewaySaved] = useState(false);

  useEffect(() => {
    setGatewayDraft(gatewayUrl);
  }, [gatewayUrl, open]);

  useEffect(() => {
    setTsKeyDraft(tailscaleApiKey);
  }, [tailscaleApiKey, open]);

  useEffect(() => {
    if (isDirectMode && (transport === 'ssh' || transport === 'local')) {
      setTransport('wss');
    }
  }, [isDirectMode, transport]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const setupCommand = getSetupCommand();

  const runtimeById = new Map<string, RexHostRuntime>();
  for (const rt of runtimes) {
    runtimeById.set(rt.host.id, rt);
  }

  const configuredIds = new Set(hosts.map((h) => h.id));
  const configuredEndpoints = new Set(hosts.map((h) => h.endpoint.toLowerCase()));

  const handleCopyCommand = async () => {
    try {
      await navigator.clipboard.writeText(setupCommand);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  };

  const handleSaveApiKey = async (nextKey: string) => {
    if (!onSaveTailscaleApiKey) return;
    setError(null);
    setSavingTsKey(true);
    try {
      await onSaveTailscaleApiKey(nextKey.trim());
      setTsKeySaved(true);
      window.setTimeout(() => setTsKeySaved(false), 1800);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save Tailscale API key.');
    } finally {
      setSavingTsKey(false);
    }
  };

  const handleAddHost = async (e: React.FormEvent) => {
    e.preventDefault();
    const effectiveTransport = isDirectMode
      ? transport === 'ws'
        ? 'ws'
        : 'wss'
      : transport;
    const trimmedEndpoint = endpoint.trim() || (effectiveTransport === 'local' ? 'auto' : '');
    const inferredLabel =
      label.trim() ||
      trimmedEndpoint
        .replace(/^(?:wss?|https?|ssh):\/\//i, '')
        .split(/[/:.]/)[0]
        ?.replace(/^rex[-_]/i, '') ||
      '';

    if (!inferredLabel) {
      setError('Please enter a machine label.');
      return;
    }
    if (!trimmedEndpoint) {
      setError(
        isDirectMode
          ? 'Please enter a Rex Tailscale URL (e.g. rex-my-pc.tailnet.ts.net).'
          : 'Please enter an endpoint (e.g. auto, ssh://user@host, or https://...).',
      );
      return;
    }

    setError(null);
    setSavingHost(true);
    try {
      const normalizedDirectEndpoint =
        effectiveTransport === 'wss' || effectiveTransport === 'ws'
          ? /^(?:wss?|https?):\/\//i.test(trimmedEndpoint)
            ? trimmedEndpoint
            : `${effectiveTransport}://${trimmedEndpoint}`
          : trimmedEndpoint;

      const connectionKind: HostConfig['connection_kind'] =
        effectiveTransport === 'local'
          ? 'local'
          : effectiveTransport === 'ssh'
            ? 'ssh'
            : normalizedDirectEndpoint.includes('.ts.net')
              ? 'tailscale-native'
              : 'direct';

      const payload: Partial<HostConfig> = {
        label: inferredLabel,
        icon,
        platform,
        transport: effectiveTransport,
        endpoint: normalizedDirectEndpoint,
        source: 'manual',
        connectionMode: isDirectMode ? 'direct' : 'gateway',
        connection_kind: connectionKind,
        tailscale_rex_url:
          connectionKind === 'tailscale-native' ? normalizedDirectEndpoint : undefined,
      };
      if (effectiveTransport === 'ssh' && sshKey.trim()) {
        payload.ssh_key = sshKey.trim();
      }
      await onSaveHost(payload);
      setLabel('');
      setEndpoint('');
      setSshKey('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save machine.');
    } finally {
      setSavingHost(false);
    }
  };

  const handleQuickAddDevice = async (dev: TailscaleDevice) => {
    const devEndpoint = dev.tailscale_rex_url || dev.endpoint || (dev.dns_name ? `wss://${dev.dns_name}` : '');
    if (!devEndpoint) return;
    setError(null);
    setSavingHost(true);
    try {
      await onSaveHost({
        id: dev.id,
        label: dev.label,
        icon: dev.icon,
        platform: dev.platform,
        transport: 'wss',
        endpoint: devEndpoint,
        source: 'manual',
        connectionMode: 'direct',
        connection_kind: 'tailscale-native',
        tailscale_rex_url: devEndpoint,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add Tailscale machine.');
    } finally {
      setSavingHost(false);
    }
  };

  const handleDelete = async (hostId: string) => {
    setError(null);
    setDeletingId(hostId);
    try {
      await onDeleteHost(hostId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete machine.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleApplyGateway = () => {
    const trimmed = gatewayDraft.trim();
    onUpdateGatewayUrl(trimmed);
    setGatewaySaved(true);
    window.setTimeout(() => setGatewaySaved(false), 1500);
  };

  const clampFontSize = (next: number) => {
    onSetFontSize(Math.min(18, Math.max(11, next)));
  };

  return (
    <div
      className="rex-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="rex-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Machines & Settings"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="rex-modal-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span>Machines &amp; Settings</span>
            {isDirectMode && (
              <Tooltip
                label="Direct Tailscale Mode"
                description="Browser connects directly to Rex over Tailscale wss://"
                side="bottom"
              >
                <span className="rex-ts-badge">Direct Tailscale</span>
              </Tooltip>
            )}
          </div>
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

        <div className="rex-modal-body">
          {error && <div className="rex-error-banner">{error}</div>}

          {/* Tailscale Auto-Discovery */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--rex-txt-2)' }}>
                  Tailscale Auto-Discovery
                </span>
                {tailnet ? (
                  <span className="rex-ts-pill" title={selfIp ? `This node: ${selfIp}` : tailnet}>
                    {tailnet}
                  </span>
                ) : tailscaleAvailable === false ? (
                  <span
                    style={{
                      fontSize: 10.5,
                      color: 'var(--rex-txt-3)',
                    }}
                  >
                    unavailable
                  </span>
                ) : null}
              </div>

              <button
                type="button"
                className="rex-btn-secondary"
                style={{ padding: '4px 9px', fontSize: 11.5 }}
                disabled={refreshingTailscale}
                onClick={onRefreshTailscale}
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
                <span>{refreshingTailscale ? 'Probing…' : 'Refresh'}</span>
              </button>
            </div>

            {/* Direct Mode Tailscale API Key Manager */}
            {isDirectMode && (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  padding: 10,
                  borderRadius: 9,
                  background: 'var(--rex-card-bg)',
                  border: '1px solid var(--rex-border)',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <label
                    htmlFor="rex-modal-ts-key"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      fontSize: 11.5,
                      fontWeight: 550,
                      color: 'var(--rex-txt-2)',
                    }}
                  >
                    <KeyRound size={12} strokeWidth={1.8} />
                    <span>Tailscale API Key (browser-only)</span>
                  </label>
                  <a
                    href="https://login.tailscale.com/admin/settings/keys"
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 3,
                      fontSize: 11,
                      color: 'var(--rex-accent)',
                      textDecoration: 'none',
                    }}
                  >
                    <span>Manage keys</span>
                    <ExternalLink size={10.5} strokeWidth={2} />
                  </a>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <div style={{ position: 'relative', flex: 1, display: 'flex', alignItems: 'center' }}>
                    <input
                      id="rex-modal-ts-key"
                      type={showTsKey ? 'text' : 'password'}
                      className="rex-input"
                      style={{
                        width: '100%',
                        height: 33,
                        paddingRight: 32,
                        fontFamily: 'var(--rex-font-mono)',
                        fontSize: 12,
                      }}
                      placeholder="tskey-api-..."
                      value={tsKeyDraft}
                      onChange={(e) => setTsKeyDraft(e.target.value)}
                      disabled={savingTsKey}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <button
                      type="button"
                      aria-label={showTsKey ? 'Hide API key' : 'Show API key'}
                      onClick={() => setShowTsKey((v) => !v)}
                      style={{
                        position: 'absolute',
                        right: 4,
                        width: 24,
                        height: 24,
                        borderRadius: 6,
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color: 'var(--rex-txt-3)',
                      }}
                    >
                      {showTsKey ? <EyeOff size={13} strokeWidth={1.8} /> : <Eye size={13} strokeWidth={1.8} />}
                    </button>
                  </div>
                  <button
                    type="button"
                    className="rex-btn-secondary"
                    style={{ height: 33, padding: '0 11px', fontSize: 12 }}
                    disabled={savingTsKey || !onSaveTailscaleApiKey}
                    onClick={() => void handleSaveApiKey(tsKeyDraft)}
                  >
                    {savingTsKey ? 'Saving…' : tsKeySaved ? 'Saved' : 'Save'}
                  </button>
                  {tailscaleApiKey && (
                    <button
                      type="button"
                      className="rex-btn-secondary"
                      style={{ height: 33, padding: '0 9px', fontSize: 12, color: 'var(--rex-txt-3)' }}
                      disabled={savingTsKey || !onSaveTailscaleApiKey}
                      onClick={() => {
                        setTsKeyDraft('');
                        void handleSaveApiKey('');
                      }}
                      title="Remove saved Tailscale API key"
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>
            )}

            {tailscaleDevices.length === 0 ? (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  background: 'var(--rex-input-bg)',
                  border: '1px solid var(--rex-border)',
                  color: 'var(--rex-txt-3)',
                  fontSize: 12,
                }}
              >
                {isDirectMode
                  ? tailscaleApiKey
                    ? 'No Tailscale devices found yet. Click Refresh to discover rex-* machines on your tailnet.'
                    : 'Add a read-only Tailscale API key above to auto-discover rex-* machines, or add a Direct URL below.'
                  : tailscaleAvailable === false
                    ? 'Tailscale CLI was not detected on this gateway. Manual hosts still work below.'
                    : 'No Tailscale peers discovered yet. Click Refresh to probe your tailnet.'}
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {tailscaleDevices.map((dev) => {
                  const devEndpoint = (dev.tailscale_rex_url || dev.endpoint || '').toLowerCase();
                  const alreadyConfigured =
                    configuredIds.has(dev.id) ||
                    (Boolean(devEndpoint) && configuredEndpoints.has(devEndpoint));

                  return (
                    <div key={dev.id} className="rex-ts-device-row">
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 9,
                          minWidth: 0,
                          flex: 1,
                        }}
                      >
                        <HostIcon icon={dev.icon} size={15} />
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span
                              style={{
                                fontWeight: 560,
                                fontSize: 12.5,
                                color: dev.online ? 'var(--rex-txt-1)' : 'var(--rex-txt-2)',
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {dev.label}
                            </span>
                            {dev.is_self && (
                              <span style={{ fontSize: 10.5, color: 'var(--rex-txt-3)' }}>
                                (this device)
                              </span>
                            )}
                            <span
                              className={`rex-status-dot ${dev.online ? 'connected' : 'disconnected'}`}
                              title={dev.online ? 'Online on Tailscale' : 'Offline'}
                            />
                          </div>
                          <div
                            style={{
                              fontSize: 11.5,
                              color: 'var(--rex-txt-3)',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              fontVariantNumeric: 'tabular-nums',
                            }}
                          >
                            {dev.ip}
                            {dev.os ? ` · ${dev.os}` : ''}
                            {dev.dns_name ? ` · ${dev.dns_name}` : ''}
                          </div>
                        </div>
                      </div>

                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 6,
                          flexShrink: 0,
                        }}
                      >
                        {dev.rex_detected ? (
                          <>
                            <span className="rex-ts-badge">
                              {`Rex${dev.rex_version ? ` ${formatVersion(dev.rex_version)}` : ''}`}
                            </span>
                            {dev.connection_kind === 'tailscale-native' && (
                              <span
                                title="Direct Tailscale WebSocket endpoint"
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  height: 20,
                                  padding: '0 7px',
                                  borderRadius: 999,
                                  border: '1px solid var(--rex-border-strong)',
                                  background: 'var(--rex-input-bg)',
                                  color: 'var(--rex-txt-2)',
                                  fontSize: 10.5,
                                  fontWeight: 560,
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                Tailscale
                              </span>
                            )}
                            {dev.rtt_ms !== undefined && (
                              <span className="rex-rtt-badge">{Math.round(dev.rtt_ms)}ms</span>
                            )}
                            {isDirectMode && !alreadyConfigured && (
                              <button
                                type="button"
                                className="rex-btn-secondary"
                                style={{ padding: '3px 8px', fontSize: 11 }}
                                disabled={savingHost}
                                onClick={() => void handleQuickAddDevice(dev)}
                              >
                                <Plus size={11} strokeWidth={2} />
                                <span>Add</span>
                              </button>
                            )}
                          </>
                        ) : (
                          <span
                            style={{
                              fontSize: 11,
                              color: dev.online ? 'var(--rex-txt-2)' : 'var(--rex-txt-3)',
                            }}
                          >
                            {dev.online ? 'Online' : 'Offline'}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Configured Hosts */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--rex-txt-2)' }}>
              Configured Machines ({hosts.length})
            </div>

            {hosts.length === 0 ? (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  background: 'var(--rex-input-bg)',
                  border: '1px solid var(--rex-border)',
                  color: 'var(--rex-txt-3)',
                  fontSize: 12,
                }}
              >
                No machines configured yet. Add one below.
              </div>
            ) : (
              <div
                style={{
                  borderRadius: 9,
                  border: '1px solid var(--rex-border)',
                  background: 'var(--rex-card-bg)',
                  overflow: 'hidden',
                }}
              >
                {hosts.map((host, idx) => {
                  const rt = runtimeById.get(host.id);
                  const state = rt?.state || 'disconnected';
                  const isOnline = state === 'connected';
                  const isDeleting = deletingId === host.id;
                  const isAutoTailscale = host.source === 'tailscale';
                  const badge = resolveConnectionBadge(host);

                  return (
                    <div
                      key={host.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        padding: '9px 11px',
                        borderTop: idx > 0 ? '1px solid var(--rex-border)' : undefined,
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 9,
                          minWidth: 0,
                          flex: 1,
                        }}
                      >
                        <HostIcon icon={host.icon} size={15} />
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                            <span
                              style={{
                                fontWeight: 560,
                                fontSize: 13,
                                color: 'var(--rex-txt-1)',
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {host.label}
                            </span>
                            <span
                              className={`rex-status-dot ${state}`}
                              title={rt?.error || state}
                            />
                            {badge.variant === 'direct' ? (
                              <span className="rex-ts-badge" title={badge.title}>
                                {badge.label}
                              </span>
                            ) : (
                              <span
                                title={badge.title}
                                style={{
                                  fontSize: 10.5,
                                  fontWeight: 560,
                                  padding: '1px 6px',
                                  borderRadius: 999,
                                  border: '1px solid var(--rex-border-strong)',
                                  background:
                                    badge.variant === 'local'
                                      ? 'rgba(52, 211, 153, 0.12)'
                                      : 'var(--rex-input-bg)',
                                  color:
                                    badge.variant === 'local'
                                      ? 'var(--rex-green)'
                                      : 'var(--rex-txt-2)',
                                }}
                              >
                                {badge.label}
                              </span>
                            )}
                            {isOnline && rt?.rttMs !== undefined && (
                              <span className="rex-rtt-badge">{rt.rttMs}ms</span>
                            )}
                          </div>
                          <div
                            style={{
                              fontSize: 11.5,
                              color: 'var(--rex-txt-3)',
                              whiteSpace: 'nowrap',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              fontFamily:
                                badge.variant === 'direct' ? 'var(--rex-font-mono)' : undefined,
                            }}
                          >
                            {badge.variant === 'direct'
                              ? `wss:// · ${host.endpoint.replace(/^(?:wss?|https?):\/\//i, '')}`
                              : `${host.transport} · ${host.platform} · ${host.endpoint}`}
                          </div>
                        </div>
                      </div>

                      {isAutoTailscale && !isDirectMode ? (
                        <Tooltip
                          label="Auto-Discovered Server"
                          description="Detected automatically over Tailscale"
                          side="left"
                        >
                          <span
                            style={{
                              fontSize: 10.5,
                              color: 'var(--rex-txt-3)',
                              padding: '0 4px',
                              flexShrink: 0,
                            }}
                          >
                            Auto
                          </span>
                        </Tooltip>
                      ) : (
                        <Tooltip
                          label={`Remove ${host.label}`}
                          description="Remove this server from your saved list"
                          side="left"
                        >
                          <button
                            type="button"
                            className="rex-icon-btn"
                            aria-label={`Remove ${host.label}`}
                            disabled={isDeleting}
                            onClick={() => void handleDelete(host.id)}
                            style={{ color: 'var(--rex-txt-3)' }}
                          >
                            <Trash2 size={14} strokeWidth={1.7} />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Add New Machine */}
          <form
            onSubmit={(e) => void handleAddHost(e)}
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              padding: 12,
              borderRadius: 9,
              border: '1px solid var(--rex-border)',
              background: 'var(--rex-card-bg)',
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--rex-txt-1)' }}>
              {isDirectMode ? 'Add Direct Tailscale Machine' : 'Add Machine'}
            </div>

            <div className="rex-field">
              <label htmlFor="rex-host-label">Label</label>
              <input
                id="rex-host-label"
                type="text"
                className="rex-input"
                placeholder="e.g. Mac Studio, Home Linux"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: isDirectMode
                  ? 'repeat(2, minmax(0, 1fr))'
                  : 'repeat(3, minmax(0, 1fr))',
                gap: 8,
              }}
            >
              <div className="rex-field">
                <label htmlFor="rex-host-icon">Icon</label>
                <select
                  id="rex-host-icon"
                  className="rex-input"
                  value={icon}
                  onChange={(e) => setIcon(e.target.value as 'desktop' | 'laptop' | 'server')}
                >
                  <option value="desktop">Desktop</option>
                  <option value="laptop">Laptop</option>
                  <option value="server">Server</option>
                </select>
              </div>

              <div className="rex-field">
                <label htmlFor="rex-host-platform">Platform</label>
                <select
                  id="rex-host-platform"
                  className="rex-input"
                  value={platform}
                  onChange={(e) => setPlatform(e.target.value as 'windows' | 'linux' | 'macos')}
                >
                  <option value="linux">Linux</option>
                  <option value="macos">macOS</option>
                  <option value="windows">Windows</option>
                </select>
              </div>

              {!isDirectMode && (
                <div className="rex-field">
                  <label htmlFor="rex-host-transport">Transport</label>
                  <select
                    id="rex-host-transport"
                    className="rex-input"
                    value={transport}
                    onChange={(e) =>
                      setTransport(e.target.value as 'local' | 'ssh' | 'wss' | 'ws')
                    }
                  >
                    <option value="local">Local</option>
                    <option value="ssh">SSH</option>
                    <option value="wss">WSS (Direct)</option>
                    <option value="ws">WS</option>
                  </select>
                </div>
              )}
            </div>

            <div className="rex-field">
              <label htmlFor="rex-host-endpoint">
                {isDirectMode ? 'Rex Tailscale URL (wss://)' : 'Endpoint'}
              </label>
              <input
                id="rex-host-endpoint"
                type="text"
                className="rex-input"
                style={{ fontFamily: 'var(--rex-font-mono)', fontSize: 12 }}
                placeholder={
                  isDirectMode
                    ? 'rex-my-pc.your-tailnet.ts.net'
                    : transport === 'local'
                      ? 'auto'
                      : transport === 'ssh'
                        ? 'ssh://user@100.x.x.x'
                        : 'rex-my-pc.your-tailnet.ts.net'
                }
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
                spellCheck={false}
              />
            </div>

            {!isDirectMode && transport === 'ssh' && (
              <div className="rex-field">
                <label htmlFor="rex-host-sshkey">SSH Key Path (optional)</label>
                <input
                  id="rex-host-sshkey"
                  type="text"
                  className="rex-input"
                  placeholder="~/.ssh/id_ed25519"
                  value={sshKey}
                  onChange={(e) => setSshKey(e.target.value)}
                />
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="submit" className="rex-btn-primary" disabled={savingHost}>
                <Plus size={14} strokeWidth={2} />
                <span>{savingHost ? 'Adding…' : 'Add Machine'}</span>
              </button>
            </div>
          </form>

          {/* Copyable Rex Server Direct Tailscale Setup Command */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              padding: '10px 12px',
              borderRadius: 9,
              background: 'var(--rex-input-bg)',
              border: '1px solid var(--rex-border)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  fontSize: 11.5,
                  fontWeight: 560,
                  color: 'var(--rex-txt-2)',
                }}
              >
                <Terminal size={12.5} strokeWidth={1.8} />
                <span>Enable Direct Tailscale on a new machine</span>
              </span>
              <button
                type="button"
                className="rex-btn-secondary"
                style={{ padding: '3px 9px', fontSize: 11 }}
                onClick={() => void handleCopyCommand()}
              >
                {copiedCmd ? (
                  <>
                    <Check size={11.5} strokeWidth={2.2} style={{ color: 'var(--rex-green)' }} />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy size={11.5} strokeWidth={1.9} />
                    <span>Copy CLI</span>
                  </>
                )}
              </button>
            </div>
            <code
              style={{
                fontFamily: 'var(--rex-font-mono)',
                fontSize: 11,
                lineHeight: 1.45,
                color: 'var(--rex-txt-1)',
                wordBreak: 'break-all',
                userSelect: 'all',
              }}
            >
              {setupCommand}
            </code>
          </div>

          {/* Gateway & Terminal Preferences */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
              paddingTop: 4,
              borderTop: '1px solid var(--rex-border)',
            }}
          >
            {!isDirectMode && (
              <div className="rex-field">
                <label htmlFor="rex-gateway-url">Gateway URL</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    id="rex-gateway-url"
                    type="text"
                    className="rex-input"
                    style={{ flex: 1 }}
                    placeholder="https://rex.example.com"
                    value={gatewayDraft}
                    onChange={(e) => setGatewayDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    className="rex-btn-secondary"
                    onClick={handleApplyGateway}
                  >
                    {gatewaySaved ? 'Saved' : 'Apply'}
                  </button>
                </div>
              </div>
            )}

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
              }}
            >
              <div>
                <div style={{ fontSize: 12.5, fontWeight: 550, color: 'var(--rex-txt-1)' }}>
                  Instant Local Echo
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--rex-txt-3)' }}>
                  Predict typing on high-latency links
                </div>
              </div>
              <div
                style={{
                  display: 'inline-flex',
                  padding: 2,
                  borderRadius: 8,
                  background: 'var(--rex-input-bg)',
                  border: '1px solid var(--rex-border)',
                }}
              >
                {ECHO_MODES.map((m) => {
                  const active = localEchoMode === m.value;
                  return (
                    <button
                      key={m.value}
                      type="button"
                      onClick={() => onSetLocalEchoMode(m.value)}
                      style={{
                        padding: '4px 10px',
                        borderRadius: 6,
                        fontSize: 12,
                        fontWeight: active ? 600 : 500,
                        background: active ? 'var(--rex-pill-active)' : 'transparent',
                        color: active ? 'var(--rex-txt-1)' : 'var(--rex-txt-2)',
                        boxShadow: active ? 'var(--rex-pill-shadow)' : 'none',
                      }}
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
              }}
            >
              <div>
                <div style={{ fontSize: 12.5, fontWeight: 550, color: 'var(--rex-txt-1)' }}>
                  Haptics
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--rex-txt-3)' }}>
                  Tactile vibration on mobile keys &amp; actions
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={hapticsEnabled}
                aria-label="Toggle haptics"
                onClick={() => onToggleHaptics?.()}
                disabled={!onToggleHaptics}
                style={{
                  position: 'relative',
                  width: 42,
                  height: 24,
                  borderRadius: 999,
                  background: hapticsEnabled ? 'var(--rex-accent)' : 'var(--rex-input-bg)',
                  border: `1px solid ${hapticsEnabled ? 'var(--rex-accent)' : 'var(--rex-border-strong)'}`,
                  transition: 'background 0.16s ease, border-color 0.16s ease',
                  opacity: onToggleHaptics ? 1 : 0.5,
                  flexShrink: 0,
                }}
              >
                <span
                  style={{
                    position: 'absolute',
                    top: 2,
                    left: hapticsEnabled ? 20 : 2,
                    width: 18,
                    height: 18,
                    borderRadius: '50%',
                    background: '#ffffff',
                    boxShadow: '0 1px 3px rgba(0, 0, 0, 0.35)',
                    transition: 'left 0.16s var(--rex-ease-spring)',
                  }}
                />
              </button>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
              }}
            >
              <div>
                <div style={{ fontSize: 12.5, fontWeight: 550, color: 'var(--rex-txt-1)' }}>
                  Terminal Font Size
                </div>
                <div style={{ fontSize: 11.5, color: 'var(--rex-txt-3)' }}>
                  11px – 18px monospace
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button
                  type="button"
                  className="rex-btn-secondary"
                  style={{ width: 30, height: 30, padding: 0 }}
                  disabled={fontSize <= 11}
                  onClick={() => clampFontSize(fontSize - 1)}
                  aria-label="Decrease font size"
                >
                  <Minus size={13} strokeWidth={2} />
                </button>
                <span
                  style={{
                    minWidth: 38,
                    textAlign: 'center',
                    fontSize: 12.5,
                    fontWeight: 560,
                    fontVariantNumeric: 'tabular-nums',
                  }}
                >
                  {fontSize}px
                </span>
                <button
                  type="button"
                  className="rex-btn-secondary"
                  style={{ width: 30, height: 30, padding: 0 }}
                  disabled={fontSize >= 18}
                  onClick={() => clampFontSize(fontSize + 1)}
                  aria-label="Increase font size"
                >
                  <Plus size={13} strokeWidth={2} />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
