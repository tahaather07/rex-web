import React from 'react';
import { Battery, BatteryCharging, BatteryFull, BatteryLow, BatteryMedium, BatteryWarning } from 'lucide-react';
import { batteryLevel, describeBattery } from '../rex/battery';
import type { HostBattery } from '../rex/types';

const ICONS = {
  charging: BatteryCharging,
  critical: BatteryWarning,
  low: BatteryLow,
  medium: BatteryMedium,
  full: BatteryFull,
} as const;

/** Compact battery level for a host header; render only for hosts that have a battery. */
export const BatteryBadge: React.FC<{ battery: HostBattery; size?: number }> = ({ battery, size = 12 }) => {
  const level = batteryLevel(battery);
  const Icon = ICONS[level] ?? Battery;
  const text = describeBattery(battery);
  return (
    <span className={`rex-battery-badge ${level}`} title={`Battery ${text}`} aria-label={`Battery ${text}`}>
      <Icon size={size} strokeWidth={1.8} />
      {battery.percent}%
    </span>
  );
};
