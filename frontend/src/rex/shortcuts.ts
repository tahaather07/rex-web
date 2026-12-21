import { detectIsMac } from './keyRouting';

export type ShortcutAction =
  | 'commandPalette'
  | 'toggleSidebar'
  | 'newWindow'
  | 'splitRight'
  | 'splitDown'
  | 'zoomPane'
  | 'closePane'
  | 'closeWindow'
  | 'undoClose'
  | 'clipboardHistory'
  | 'togglePreview'
  | 'nextPane'
  | 'prevPane'
  | 'clearTerminal';

export interface ShortcutSpec {
  mac: readonly string[];
  other: readonly string[];
}

export const APP_SHORTCUTS: Record<ShortcutAction, ShortcutSpec> = {
  commandPalette: { mac: ['⌘', 'K'], other: ['Ctrl', 'Shift', 'K'] },
  toggleSidebar: { mac: ['⌘', 'B'], other: ['Ctrl', 'Shift', 'B'] },
  newWindow: { mac: ['⌘', 'T'], other: ['Ctrl', 'Shift', 'T'] },
  splitRight: { mac: ['⌘', 'D'], other: ['Ctrl', 'Shift', 'D'] },
  splitDown: { mac: ['⇧', '⌘', 'D'], other: ['Ctrl', 'Shift', 'O'] },
  zoomPane: { mac: ['⇧', '⌘', '↵'], other: ['Ctrl', 'Shift', 'Z'] },
  closePane: { mac: ['⌘', 'W'], other: ['Ctrl', 'Shift', 'W'] },
  closeWindow: { mac: ['⇧', '⌘', 'W'], other: ['Ctrl', 'Shift', 'W'] },
  undoClose: { mac: ['⇧', '⌘', 'T'], other: ['Ctrl', 'Shift', 'U'] },
  clipboardHistory: { mac: ['⇧', '⌘', 'V'], other: ['Ctrl', 'Shift', 'Y'] },
  togglePreview: { mac: ['⇧', '⌘', 'P'], other: ['Ctrl', 'Shift', 'P'] },
  nextPane: { mac: ['⌘', ']'], other: ['Ctrl', 'Shift', ']'] },
  prevPane: { mac: ['⌘', '['], other: ['Ctrl', 'Shift', '['] },
  clearTerminal: { mac: ['⌘', 'L'], other: ['Ctrl', 'Shift', 'L'] },
};

/** Returns the platform-appropriate keycap tokens for an app shortcut. */
export function getShortcutKeys(action: ShortcutAction, isMac = detectIsMac()): readonly string[] {
  const spec = APP_SHORTCUTS[action];
  return isMac ? spec.mac : spec.other;
}

/** Formats a shortcut as a compact readable string (for aria-label / accessible text). */
export function formatShortcut(action: ShortcutAction, isMac = detectIsMac()): string {
  const keys = getShortcutKeys(action, isMac);
  return isMac ? keys.join('') : keys.join('+');
}
