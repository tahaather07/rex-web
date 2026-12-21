import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Copy,
  Gauge,
  Laptop,
  Monitor,
  RefreshCw,
  Server,
} from 'lucide-react';
import type { HostLimitsReport, RexHostRuntime } from '../rex/types';
import {
  computeHeadroomWinners,
  formatRelativeAge,
  formatResetCountdown,
  getLimitSeverity,
  getProviderAccentLabel,
} from '../rex/limits';

export interface LimitsPageProps {
  runtimes: RexHostRuntime[];
  limitsMap: Record<string, HostLimitsReport>;
  gatewayUrl: string;
  loading: boolean;
  error?: string;
  onRefresh: () => void;
  onBack: () => void;
}

function renderHostIcon(icon: string) {
  if (icon === 'laptop') return <Laptop size={15} strokeWidth={1.8} />;
  if (icon === 'server') return <Server size={15} strokeWidth={1.8} />;
  return <Monitor size={15} strokeWidth={1.8} />;
}

export const LimitsPage: React.FC<LimitsPageProps> = ({
  runtimes,
  limitsMap,
  gatewayUrl,
  loading,
  error,
  onRefresh,
  onBack,
}) => {
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const winners = useMemo(
    () =>
      computeHeadroomWinners(
        runtimes.map((rt) => ({ id: rt.host.id, label: rt.host.label })),
        limitsMap,
      ),
    [runtimes, limitsMap],
  );

  const reportUrl = gatewayUrl?.trim() || (typeof window !== 'undefined' ? window.location.origin : '');
  const setupCmd = `python3 limits.py report --gateway ${reportUrl}`;

  const handleCopyCmd = (hostId: string) => {
    try {
      void navigator.clipboard?.writeText(setupCmd);
    } catch {
      // ignore
    }
    setCopiedId(hostId);
    window.setTimeout(() => setCopiedId((prev) => (prev === hostId ? null : prev)), 1800);
  };

  return (
    <div className="rex-limits-page">
      <div className="rex-limits-header">
        <div className="rex-limits-header-left">
          <button type="button" className="rex-limits-back-btn" onClick={onBack}>
            <ArrowLeft size={14} strokeWidth={1.8} />
            <span>Back to Terminals</span>
          </button>
          <div className="rex-limits-title-group">
            <Gauge size={18} strokeWidth={1.8} className="rex-limits-title-icon" />
            <h1 className="rex-limits-title">Provider Limits</h1>
          </div>
        </div>
        <div className="rex-limits-header-right">
          <button
            type="button"
            className="rex-limits-refresh-btn"
            onClick={onRefresh}
            disabled={loading}
          >
            <RefreshCw size={14} strokeWidth={1.8} className={loading ? 'rex-spin' : undefined} />
            <span>{loading ? 'Refreshing…' : 'Refresh'}</span>
          </button>
        </div>
      </div>

      <div className="rex-limits-scroll">
        {error && (
          <div className="rex-limits-banner-error">
            <AlertTriangle size={14} />
            <span>{error}</span>
          </div>
        )}

        {winners.length > 0 && (
          <div className="rex-limits-summary-row">
            {winners.map((w) => {
              const sev = getLimitSeverity(w.remainingPercent);
              return (
                <div key={w.provider} className={`rex-limits-winner-pill sev-${sev}`}>
                  <span className="rex-limits-winner-provider">{w.label}</span>
                  <span className="rex-limits-winner-sep">·</span>
                  <span className="rex-limits-winner-host">Most headroom: {w.hostLabel}</span>
                  <span className="rex-limits-winner-pct">{w.remainingPercent.toFixed(1)}% left</span>
                </div>
              );
            })}
          </div>
        )}

        <div className="rex-limits-host-grid">
          {runtimes.map((rt) => {
            const report = limitsMap[rt.host.id];
            const isOnline = rt.state === 'connected';
            return (
              <section key={rt.host.id} className="rex-limits-host-card">
                <header className="rex-limits-host-header">
                  <div className="rex-limits-host-title">
                    <span className="rex-limits-host-icon">{renderHostIcon(rt.host.icon)}</span>
                    <span className={`rex-status-dot ${rt.state}`} title={isOnline ? 'Connected' : rt.state} />
                    <span className="rex-limits-host-name">{rt.host.label}</span>
                    {rt.host.platform && (
                      <span className="rex-limits-platform-pill">{rt.host.platform}</span>
                    )}
                  </div>
                  <div className="rex-limits-host-meta">
                    {report ? (
                      <span>Updated {formatRelativeAge(report.updated_at)}</span>
                    ) : (
                      <span>Not reporting</span>
                    )}
                  </div>
                </header>

                {!report ? (
                  <div className="rex-limits-empty">
                    <p className="rex-limits-empty-text">
                      No limit report received from <strong>{rt.host.label}</strong> yet. Run the local reporter on that machine (credentials never leave it):
                    </p>
                    <div className="rex-limits-cmd-row">
                      <code className="rex-limits-cmd">{setupCmd}</code>
                      <button
                        type="button"
                        className="rex-icon-btn"
                        title="Copy command"
                        onClick={() => handleCopyCmd(rt.host.id)}
                      >
                        {copiedId === rt.host.id ? <Check size={13} /> : <Copy size={13} />}
                      </button>
                    </div>
                  </div>
                ) : report.providers.length === 0 ? (
                  <div className="rex-limits-empty">
                    <p className="rex-limits-empty-text">
                      Connected, but no supported provider credentials (Claude Code or Codex) were found on this machine.
                    </p>
                  </div>
                ) : (
                  <div className="rex-limits-provider-grid">
                    {report.providers.map((entry) => (
                      <div key={entry.provider} className="rex-limits-provider-card">
                        <div className="rex-limits-provider-top">
                          <div className="rex-limits-provider-id">
                            <span className={`rex-limits-provider-badge provider-${entry.provider}`}>
                              {getProviderAccentLabel(entry)}
                            </span>
                            {entry.plan && <span className="rex-limits-plan-pill">{entry.plan}</span>}
                          </div>
                          {entry.account && (
                            <span className="rex-limits-account" title={entry.account}>
                              {entry.account}
                            </span>
                          )}
                        </div>

                        {entry.status !== 'ok' ? (
                          <div className="rex-limits-provider-error">
                            <AlertTriangle size={13} />
                            <span>
                              {entry.error ||
                                (entry.status === 'auth_expired'
                                  ? 'Authentication expired — sign in again on this machine.'
                                  : 'Could not read usage limits.')}
                            </span>
                          </div>
                        ) : entry.windows.length === 0 ? (
                          <div className="rex-limits-empty-text">No active quota windows reported.</div>
                        ) : (
                          <div className="rex-limits-windows">
                            {entry.windows.map((w) => {
                              const sev = getLimitSeverity(w.remaining_percent);
                              const countdown = formatResetCountdown(w.resets_at);
                              const resetLocal = w.resets_at
                                ? new Date(w.resets_at).toLocaleString(undefined, {
                                    weekday: 'short',
                                    hour: 'numeric',
                                    minute: '2-digit',
                                  })
                                : '';
                              return (
                                <div key={w.id} className="rex-limits-window">
                                  <div className="rex-limits-window-row">
                                    <span className="rex-limits-window-label">{w.label}</span>
                                    <span className={`rex-limits-window-rem sev-${sev}`}>
                                      {w.remaining_percent.toFixed(1)}% left
                                    </span>
                                  </div>
                                  <div className="rex-limits-bar-track">
                                    <div
                                      className={`rex-limits-bar-fill sev-${sev}`}
                                      style={{ width: `${Math.max(0, Math.min(100, w.used_percent))}%` }}
                                    />
                                  </div>
                                  <div className="rex-limits-window-sub">
                                    <span>{w.used_percent.toFixed(1)}% used</span>
                                    {countdown && (
                                      <span title={resetLocal ? `Resets ${resetLocal}` : undefined}>
                                        {countdown}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
};
