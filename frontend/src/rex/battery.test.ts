// @ts-ignore - bun:test types are provided at runtime by Bun
import { describe, expect, test } from 'bun:test';
import { batteryLevel, describeBattery } from './battery';
import type { HostBattery } from './types';

const bat = (over: Partial<HostBattery>): HostBattery => ({
  percent: 50,
  charging: false,
  plugged: false,
  minutes_left: null,
  updated_at: 0,
  ...over,
});

describe('battery', () => {
  test('levels', () => {
    expect(batteryLevel(bat({ percent: 5, charging: true }))).toBe('charging');
    expect(batteryLevel(bat({ percent: 8 }))).toBe('critical');
    expect(batteryLevel(bat({ percent: 20 }))).toBe('low');
    expect(batteryLevel(bat({ percent: 60 }))).toBe('medium');
    expect(batteryLevel(bat({ percent: 98 }))).toBe('full');
  });

  test('descriptions', () => {
    expect(describeBattery(bat({ percent: 87, charging: true, plugged: true }))).toBe('87% · charging');
    expect(describeBattery(bat({ percent: 98, plugged: true }))).toBe('98% · plugged in');
    expect(describeBattery(bat({ percent: 41, minutes_left: 225 }))).toBe('41% · 3h 45m left');
    expect(describeBattery(bat({ percent: 41, minutes_left: 40 }))).toBe('41% · 40m left');
    expect(describeBattery(bat({ percent: 41 }))).toBe('41% · on battery');
    expect(describeBattery(bat({ percent: 41, plugged: null }))).toBe('41%');
  });
});
