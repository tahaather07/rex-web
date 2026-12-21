// @ts-ignore - bun:test types are provided at runtime by Bun
import { describe, expect, test } from 'bun:test';
import { DEFAULT_THEME, THEME_ORDER, isThemeName, nextTheme } from './themes';

describe('themes', () => {
  test('defaults to black & orange and cycles black → dark → light → black', () => {
    expect(DEFAULT_THEME).toBe('black');
    expect(nextTheme('black')).toBe('dark');
    expect(nextTheme('dark')).toBe('light');
    expect(nextTheme('light')).toBe('black');
    expect(THEME_ORDER).toHaveLength(3);
  });

  test('validates saved values', () => {
    expect(isThemeName('black')).toBe(true);
    expect(isThemeName('dark')).toBe(true);
    expect(isThemeName('orange')).toBe(false);
    expect(isThemeName(null)).toBe(false);
  });
});
