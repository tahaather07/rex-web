// @ts-ignore - bun:test types are provided at runtime by Bun
import { describe, expect, test } from 'bun:test';
import {
  computeHeadroomWinners,
  formatRelativeAge,
  formatResetCountdown,
  getLimitSeverity,
} from './limits';
import type { HostLimitsReport } from './types';

describe('limits helpers', () => {
  test('classifies remaining percent severity thresholds', () => {
    expect(getLimitSeverity(100)).toBe('good');
    expect(getLimitSeverity(50)).toBe('good');
    expect(getLimitSeverity(49.9)).toBe('warn');
    expect(getLimitSeverity(20)).toBe('warn');
    expect(getLimitSeverity(19.9)).toBe('critical');
    expect(getLimitSeverity(0)).toBe('critical');
  });

  test('formats reset countdown cleanly', () => {
    const now = Date.parse('2026-12-21T12:00:00Z');
    expect(formatResetCountdown('2026-12-21T13:42:00Z', now)).toBe('Resets in 1h 42m');
    expect(formatResetCountdown('2026-12-23T15:00:00Z', now)).toBe('Resets in 2d 3h');
    expect(formatResetCountdown('2026-12-21T12:08:00Z', now)).toBe('Resets in 8m');
    expect(formatResetCountdown('2026-12-21T11:55:00Z', now)).toBe('Resetting soon');
    expect(formatResetCountdown(null, now)).toBe('');
  });

  test('formats relative report age', () => {
    const nowMs = 1_700_000_000_000;
    expect(formatRelativeAge(nowMs / 1000 - 5, nowMs)).toBe('just now');
    expect(formatRelativeAge(nowMs / 1000 - 45, nowMs)).toBe('45s ago');
    expect(formatRelativeAge(nowMs / 1000 - 180, nowMs)).toBe('3m ago');
    expect(formatRelativeAge(nowMs / 1000 - 7200, nowMs)).toBe('2h ago');
  });

  test('picks host with highest bottleneck remaining headroom per provider', () => {
    const hosts = [
      { id: 'taha-xps', label: 'taha-xps' },
      { id: 'work-laptop', label: 'work-laptop' },
    ];
    const limits: Record<string, HostLimitsReport> = {
      'taha-xps': {
        updated_at: 1,
        source: 'local',
        providers: [
          {
            provider: 'claude',
            label: 'Claude Code',
            status: 'ok',
            plan: 'Team',
            account: null,
            error: null,
            windows: [
              { id: 'five_hour', label: '5-Hour Session', used_percent: 60, remaining_percent: 40, resets_at: null },
              { id: 'seven_day', label: '7-Day All Models', used_percent: 76, remaining_percent: 24, resets_at: null },
            ],
          },
        ],
      },
      'work-laptop': {
        updated_at: 1,
        source: 'reported',
        providers: [
          {
            provider: 'claude',
            label: 'Claude Code',
            status: 'ok',
            plan: 'Max',
            account: null,
            error: null,
            windows: [
              { id: 'five_hour', label: '5-Hour Session', used_percent: 20, remaining_percent: 80, resets_at: null },
              { id: 'seven_day', label: '7-Day All Models', used_percent: 35, remaining_percent: 65, resets_at: null },
            ],
          },
        ],
      },
    };
    const winners = computeHeadroomWinners(hosts, limits);
    expect(winners).toHaveLength(1);
    expect(winners[0]).toEqual({
      provider: 'claude',
      label: 'Claude Code',
      hostId: 'work-laptop',
      hostLabel: 'work-laptop',
      remainingPercent: 65,
      bottleneckWindow: '7-Day All Models',
    });
  });
});
