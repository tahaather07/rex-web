/** App themes. `black` is pure black chrome with orange accents (default). */
export type ThemeName = 'dark' | 'black' | 'light';

export const DEFAULT_THEME: ThemeName = 'black';

export const THEME_ORDER: readonly ThemeName[] = ['black', 'dark', 'light'];

export const THEME_LABELS: Record<ThemeName, string> = {
  dark: 'Dark',
  black: 'Black & Orange',
  light: 'Light',
};

/** Browser chrome colour (PWA status bar / tab strip) per theme; matches --rex-canvas-bg. */
export const THEME_CHROME_COLOR: Record<ThemeName, string> = {
  dark: '#0a0d13',
  black: '#000000',
  light: '#e8e9ee',
};

export function isThemeName(value: unknown): value is ThemeName {
  return value === 'dark' || value === 'black' || value === 'light';
}

export function nextTheme(theme: ThemeName): ThemeName {
  const i = THEME_ORDER.indexOf(theme);
  return THEME_ORDER[(i + 1) % THEME_ORDER.length];
}
