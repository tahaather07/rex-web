import type { HostLimitsReport, ProviderLimitEntry, ProviderLimitWindow } from './types';

export type LimitSeverity = 'good' | 'warn' | 'critical';

/** Classify remaining % headroom: >=50% good (green), 20-49% warn (amber/orange), <20% critical (red). */
export function getLimitSeverity(remainingPercent: number): LimitSeverity {
  if (!Number.isFinite(remainingPercent)) return 'warn';
  if (remainingPercent >= 50) return 'good';
  if (remainingPercent >= 20) return 'warn';
  return 'critical';
}

export function formatResetCountdown(resetsAt: string | null, nowMs = Date.now()): string {
  if (!resetsAt) return '';
  const targetMs = Date.parse(resetsAt);
  if (!Number.isFinite(targetMs)) return '';
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return 'Resetting soon';
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `Resets in ${days}d ${hours}h`;
  if (hours > 0) return `Resets in ${hours}h ${mins}m`;
  return `Resets in ${Math.max(1, mins)}m`;
}

export function formatRelativeAge(updatedAtSec: number, nowMs = Date.now()): string {
  if (!Number.isFinite(updatedAtSec) || updatedAtSec <= 0) return 'never';
  const diffSec = Math.max(0, Math.round(nowMs / 1000 - updatedAtSec));
  if (diffSec < 15) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export interface ProviderHeadroomWinner {
  provider: string;
  label: string;
  hostId: string;
  hostLabel: string;
  remainingPercent: number;
  bottleneckWindow: string;
}

/**
 * For each provider seen across any host, pick the machine with the highest
 * bottleneck remaining % headroom (lowest remaining % among that provider's windows).
 */
export function computeHeadroomWinners(
  hosts: Array<{ id: string; label: string }>,
  limitsMap: Record<string, HostLimitsReport | undefined>,
): ProviderHeadroomWinner[] {
  const best = new Map<string, ProviderHeadroomWinner>();
  for (const host of hosts) {
    const report = limitsMap[host.id];
    if (!report) continue;
    for (const entry of report.providers) {
      if (entry.status !== 'ok' || entry.windows.length === 0) continue;
      let bottleneck: ProviderLimitWindow = entry.windows[0];
      for (const w of entry.windows) {
        if (w.remaining_percent < bottleneck.remaining_percent) {
          bottleneck = w;
        }
      }
      const prev = best.get(entry.provider);
      if (!prev || bottleneck.remaining_percent > prev.remainingPercent) {
        best.set(entry.provider, {
          provider: entry.provider,
          label: entry.label,
          hostId: host.id,
          hostLabel: host.label,
          remainingPercent: bottleneck.remaining_percent,
          bottleneckWindow: bottleneck.label,
        });
      }
    }
  }
  return Array.from(best.values()).sort((a, b) => a.label.localeCompare(b.label));
}

export function getProviderAccentLabel(entry: ProviderLimitEntry): string {
  if (entry.provider === 'claude') return 'Claude';
  if (entry.provider === 'codex') return 'Codex';
  if (entry.provider === 'antigravity') return 'Antigravity';
  return entry.label;
}
