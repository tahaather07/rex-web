import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  Lock,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import type { AppConnectionMode } from '../rex/types';

export interface DirectConnectOptions {
  tailscaleApiKey?: string;
  directUrl?: string;
  label?: string;
}

export interface LoginScreenProps {
  gatewayUrl: string;
  defaultUsername?: string;
  error?: string;
  loading?: boolean;
  onSubmit: (gatewayUrl: string, username: string, password: string) => Promise<void>;
  mode?: AppConnectionMode;
  onDirectConnect?: (opts: DirectConnectOptions) => Promise<void>;
  onSwitchToGateway?: () => void;
}

function isFinePointerDevice(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return (
    window.matchMedia('(pointer: fine)').matches &&
    !window.matchMedia('(pointer: coarse)').matches
  );
}

function getSetupCommand(): string {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://your-app.vercel.app';
  return `rex server install -- --tailscale --tailscale-hostname rex-my-pc --websocket-origin-pattern "${origin}"`;
}

export const LoginScreen: React.FC<LoginScreenProps> = ({
  gatewayUrl,
  defaultUsername = '',
  error,
  loading = false,
  onSubmit,
  mode,
  onDirectConnect,
  onSwitchToGateway,
}) => {
  const resolvedDefaultMode: AppConnectionMode =
    mode ?? (onDirectConnect ? 'direct' : 'gateway');

  const [viewMode, setViewMode] = useState<AppConnectionMode>(resolvedDefaultMode);
  const [directTab, setDirectTab] = useState<'tailscale' | 'url'>('tailscale');

  // Direct mode state
  const [tailscaleApiKey, setTailscaleApiKey] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);
  const [directUrl, setDirectUrl] = useState('');
  const [directLabel, setDirectLabel] = useState('');
  const [copiedCmd, setCopiedCmd] = useState(false);

  // Gateway mode state
  const [gwUrl, setGwUrl] = useState(gatewayUrl);
  const [showGateway, setShowGateway] = useState(!gatewayUrl);
  const [username, setUsername] = useState(defaultUsername);
  const [password, setPassword] = useState('');

  const apiKeyInputRef = useRef<HTMLInputElement | null>(null);
  const directUrlInputRef = useRef<HTMLInputElement | null>(null);
  const usernameInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (mode) {
      setViewMode(mode);
    }
  }, [mode]);

  useEffect(() => {
    setGwUrl(gatewayUrl);
  }, [gatewayUrl]);

  useEffect(() => {
    if (defaultUsername && !username) {
      setUsername(defaultUsername);
    }
  }, [defaultUsername, username]);

  // Only auto-focus on desktop / fine-pointer devices so touch keyboards never pop up on load
  useEffect(() => {
    if (!isFinePointerDevice()) return;
    if (viewMode === 'gateway') {
      usernameInputRef.current?.focus();
    } else if (directTab === 'tailscale') {
      apiKeyInputRef.current?.focus();
    } else {
      directUrlInputRef.current?.focus();
    }
  }, [viewMode, directTab]);

  const setupCommand = getSetupCommand();

  const handleCopyCommand = async () => {
    try {
      await navigator.clipboard.writeText(setupCommand);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // Fallback ignored if clipboard blocked
    }
  };

  const handleGatewaySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    await onSubmit(gwUrl.trim(), username.trim(), password);
  };

  const handleDirectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading || !onDirectConnect) return;
    if (directTab === 'tailscale') {
      const trimmedKey = tailscaleApiKey.trim();
      if (!trimmedKey) return;
      await onDirectConnect({ tailscaleApiKey: trimmedKey });
    } else {
      const trimmedUrl = directUrl.trim();
      if (!trimmedUrl) return;
      await onDirectConnect({
        directUrl: trimmedUrl,
        label: directLabel.trim() || undefined,
      });
    }
  };

  const handleSwitchToGateway = () => {
    setViewMode('gateway');
    onSwitchToGateway?.();
  };

  if (viewMode === 'direct') {
    const canSubmitDirect =
      !loading &&
      Boolean(onDirectConnect) &&
      (directTab === 'tailscale' ? Boolean(tailscaleApiKey.trim()) : Boolean(directUrl.trim()));

    return (
      <div className="rex-login-screen">
        <form
          className="rex-login-card"
          style={{ maxWidth: 420 }}
          onSubmit={(e) => void handleDirectSubmit(e)}
        >
          <div className="rex-login-brand">
            <img src="/rex-icon.svg" alt="Rex" />
            <div>
              <div style={{ fontSize: 16, fontWeight: 650, letterSpacing: '-0.02em' }}>
                Connect Rex
              </div>
              <div style={{ fontSize: 12, color: 'var(--rex-txt-2)' }}>
                Direct to your machines over Tailscale
              </div>
            </div>
          </div>

          {error && <div className="rex-error-banner">{error}</div>}

          {/* Mode Tabs */}
          <div
            role="tablist"
            aria-label="Connection method"
            style={{
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: 4,
              padding: 3,
              borderRadius: 10,
              background: 'var(--rex-tab-track-bg)',
              border: '1px solid var(--rex-tab-track-border)',
            }}
          >
            <button
              type="button"
              role="tab"
              aria-selected={directTab === 'tailscale'}
              onClick={() => setDirectTab('tailscale')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                height: 31,
                borderRadius: 7.5,
                fontSize: 12,
                fontWeight: directTab === 'tailscale' ? 600 : 500,
                background: directTab === 'tailscale' ? 'var(--rex-pill-active)' : 'transparent',
                color: directTab === 'tailscale' ? 'var(--rex-txt-1)' : 'var(--rex-txt-2)',
                boxShadow: directTab === 'tailscale' ? 'var(--rex-pill-shadow)' : 'none',
                transition: 'background 0.16s ease, color 0.16s ease',
              }}
            >
              <KeyRound size={12.5} strokeWidth={1.9} />
              <span>Tailscale Auto</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={directTab === 'url'}
              onClick={() => setDirectTab('url')}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                height: 31,
                borderRadius: 7.5,
                fontSize: 12,
                fontWeight: directTab === 'url' ? 600 : 500,
                background: directTab === 'url' ? 'var(--rex-pill-active)' : 'transparent',
                color: directTab === 'url' ? 'var(--rex-txt-1)' : 'var(--rex-txt-2)',
                boxShadow: directTab === 'url' ? 'var(--rex-pill-shadow)' : 'none',
                transition: 'background 0.16s ease, color 0.16s ease',
              }}
            >
              <Globe size={12.5} strokeWidth={1.9} />
              <span>Direct URL</span>
            </button>
          </div>

          {directTab === 'tailscale' ? (
            <>
              <div className="rex-field">
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <label htmlFor="rex-ts-api-key">
                    Tailscale Read-Only API Key{' '}
                    <span className="rex-ts-badge" style={{ marginLeft: 4 }}>
                      Recommended
                    </span>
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
                      fontWeight: 520,
                      color: 'var(--rex-accent)',
                      textDecoration: 'none',
                    }}
                  >
                    <span>Get key</span>
                    <ExternalLink size={10.5} strokeWidth={2} />
                  </a>
                </div>

                <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                  <input
                    ref={apiKeyInputRef}
                    id="rex-ts-api-key"
                    type={showApiKey ? 'text' : 'password'}
                    className="rex-input"
                    style={{ width: '100%', paddingRight: 36, fontFamily: 'var(--rex-font-mono)', fontSize: 12.5 }}
                    placeholder="tskey-api-..."
                    value={tailscaleApiKey}
                    onChange={(e) => setTailscaleApiKey(e.target.value)}
                    disabled={loading}
                    autoComplete="off"
                    spellCheck={false}
                    required
                  />
                  <button
                    type="button"
                    aria-label={showApiKey ? 'Hide API key' : 'Show API key'}
                    onClick={() => setShowApiKey((v) => !v)}
                    style={{
                      position: 'absolute',
                      right: 6,
                      width: 26,
                      height: 26,
                      borderRadius: 6,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: 'var(--rex-txt-3)',
                    }}
                  >
                    {showApiKey ? <EyeOff size={14} strokeWidth={1.8} /> : <Eye size={14} strokeWidth={1.8} />}
                  </button>
                </div>
              </div>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  padding: '9px 11px',
                  borderRadius: 9,
                  background: 'var(--rex-input-bg)',
                  border: '1px solid var(--rex-border)',
                  fontSize: 11.5,
                  lineHeight: 1.45,
                  color: 'var(--rex-txt-2)',
                }}
              >
                <ShieldCheck
                  size={14}
                  strokeWidth={1.8}
                  style={{ color: 'var(--rex-green)', flexShrink: 0, marginTop: 1 }}
                />
                <span>
                  Stored only in your browser. Zero terminal traffic passes through any proxy — your
                  browser connects directly over Tailscale.
                </span>
              </div>

              <button
                type="submit"
                className="rex-btn-primary"
                disabled={!canSubmitDirect}
                style={{ width: '100%', height: 37, marginTop: 2 }}
              >
                <KeyRound size={13} strokeWidth={2} />
                <span>{loading ? 'Discovering machines…' : 'Discover & Connect'}</span>
              </button>
            </>
          ) : (
            <>
              <div className="rex-field">
                <label htmlFor="rex-direct-url">Rex Machine URL (No API Key)</label>
                <input
                  ref={directUrlInputRef}
                  id="rex-direct-url"
                  type="text"
                  className="rex-input"
                  style={{ fontFamily: 'var(--rex-font-mono)', fontSize: 12.5 }}
                  placeholder="rex-my-pc.your-tailnet.ts.net"
                  value={directUrl}
                  onChange={(e) => setDirectUrl(e.target.value)}
                  disabled={loading}
                  autoComplete="url"
                  spellCheck={false}
                  required
                />
              </div>

              <div className="rex-field">
                <label htmlFor="rex-direct-label">Machine Label (optional)</label>
                <input
                  id="rex-direct-label"
                  type="text"
                  className="rex-input"
                  placeholder="e.g. Work Linux, Mac Studio"
                  value={directLabel}
                  onChange={(e) => setDirectLabel(e.target.value)}
                  disabled={loading}
                />
              </div>

              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  padding: '9px 11px',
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
                      gap: 5,
                      fontSize: 11,
                      fontWeight: 560,
                      color: 'var(--rex-txt-2)',
                    }}
                  >
                    <Terminal size={12} strokeWidth={1.8} />
                    <span>Enable on any machine</span>
                  </span>
                  <button
                    type="button"
                    className="rex-btn-secondary"
                    style={{ padding: '2px 8px', fontSize: 11, borderRadius: 6 }}
                    onClick={() => void handleCopyCommand()}
                  >
                    {copiedCmd ? (
                      <>
                        <Check size={11} strokeWidth={2.2} style={{ color: 'var(--rex-green)' }} />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy size={11} strokeWidth={1.9} />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                </div>
                <code
                  style={{
                    fontFamily: 'var(--rex-font-mono)',
                    fontSize: 10.5,
                    lineHeight: 1.45,
                    color: 'var(--rex-txt-1)',
                    wordBreak: 'break-all',
                    userSelect: 'all',
                  }}
                >
                  {setupCommand}
                </code>
              </div>

              <button
                type="submit"
                className="rex-btn-primary"
                disabled={!canSubmitDirect}
                style={{ width: '100%', height: 37, marginTop: 2 }}
              >
                <Globe size={13} strokeWidth={2} />
                <span>{loading ? 'Connecting…' : 'Connect Direct'}</span>
              </button>
            </>
          )}

          <div
            style={{
              display: 'flex',
              justifyContent: 'center',
              paddingTop: 4,
              borderTop: '1px solid var(--rex-border)',
            }}
          >
            <button
              type="button"
              onClick={handleSwitchToGateway}
              disabled={loading}
              style={{
                fontSize: 11.5,
                color: 'var(--rex-txt-3)',
                padding: '3px 6px',
                borderRadius: 6,
                transition: 'color 0.14s ease',
              }}
            >
              Using a self-hosted gateway?
            </button>
          </div>
        </form>
      </div>
    );
  }

  return (
    <div className="rex-login-screen">
      <form className="rex-login-card" onSubmit={(e) => void handleGatewaySubmit(e)}>
        <div className="rex-login-brand">
          <img src="/rex-icon.svg" alt="Rex" />
          <div>
            <div style={{ fontSize: 16, fontWeight: 650, letterSpacing: '-0.02em' }}>Rex</div>
            <div style={{ fontSize: 12, color: 'var(--rex-txt-2)' }}>Sign in to your gateway</div>
          </div>
        </div>

        {error && <div className="rex-error-banner">{error}</div>}

        <div className="rex-field">
          <button
            type="button"
            onClick={() => setShowGateway((v) => !v)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              width: '100%',
              fontSize: 11.5,
              fontWeight: 500,
              color: 'var(--rex-txt-2)',
              padding: '2px 0',
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              {showGateway ? (
                <ChevronDown size={13} strokeWidth={1.8} />
              ) : (
                <ChevronRight size={13} strokeWidth={1.8} />
              )}
              <span>Gateway</span>
            </span>
            {!showGateway && (
              <span
                style={{
                  color: 'var(--rex-txt-3)',
                  fontSize: 11.5,
                  maxWidth: 210,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {gwUrl || 'Same origin'}
              </span>
            )}
          </button>

          {showGateway && (
            <input
              id="rex-login-gateway"
              type="text"
              className="rex-input"
              placeholder="Same origin or https://gateway.example.com"
              value={gwUrl}
              onChange={(e) => setGwUrl(e.target.value)}
              disabled={loading}
              autoComplete="url"
            />
          )}
        </div>

        <div className="rex-field">
          <label htmlFor="rex-login-username">Username</label>
          <input
            ref={usernameInputRef}
            id="rex-login-username"
            type="text"
            className="rex-input"
            placeholder="Username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            disabled={loading}
            autoComplete="username"
            required
          />
        </div>

        <div className="rex-field">
          <label htmlFor="rex-login-password">Password</label>
          <input
            id="rex-login-password"
            type="password"
            className="rex-input"
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={loading}
            autoComplete="current-password"
            required
          />
        </div>

        <button
          type="submit"
          className="rex-btn-primary"
          disabled={loading || !username.trim() || !password}
          style={{ width: '100%', height: 36, marginTop: 2 }}
        >
          <Lock size={13} strokeWidth={2} />
          <span>{loading ? 'Signing in…' : 'Sign In'}</span>
        </button>

        {onDirectConnect && (
          <div
            style={{
              display: 'flex',
              justifyContent: 'center',
              paddingTop: 4,
              borderTop: '1px solid var(--rex-border)',
            }}
          >
            <button
              type="button"
              onClick={() => setViewMode('direct')}
              disabled={loading}
              style={{
                fontSize: 11.5,
                color: 'var(--rex-txt-3)',
                padding: '3px 6px',
                borderRadius: 6,
              }}
            >
              Connect directly via Tailscale instead
            </button>
          </div>
        )}
      </form>
    </div>
  );
};
