import type { HostBattery } from './types';

export type BatteryLevel = 'charging' | 'critical' | 'low' | 'medium' | 'full';

/** Visual bucket for a battery: charging wins, then by percent. */
export function batteryLevel(b: HostBattery): BatteryLevel {
  if (b.charging) return 'charging';
  if (b.percent <= 10) return 'critical';
  if (b.percent <= 25) return 'low';
  if (b.percent <= 70) return 'medium';
  return 'full';
}

function formatMinutes(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** One-line description, e.g. "87% · charging" or "41% · 3h 45m left". */
export function describeBattery(b: HostBattery): string {
  const parts = [`${b.percent}%`];
  if (b.charging) parts.push('charging');
  else if (b.plugged) parts.push('plugged in');
  else if (b.minutes_left != null) parts.push(`${formatMinutes(b.minutes_left)} left`);
  else if (b.plugged === false) parts.push('on battery');
  return parts.join(' · ');
}
