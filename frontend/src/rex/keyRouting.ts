const MAC_PASSTHROUGH_KEYS = new Set(['k', 'b', 't', 'd', 'w', 'l', '[', ']']);
const MAC_SHIFT_PASSTHROUGH_KEYS = new Set(['enter', 'v', 'p']);
const NON_MAC_SHIFT_PASSTHROUGH_KEYS = new Set([
  'k',
  'b',
  't',
  'd',
  'e',
  'o',
  'w',
  'z',
  'u',
  'y',
  'p',
  'l',
  '[',
  ']',
  '{',
  '}',
]);

export function detectIsMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ??
    navigator.platform ??
    navigator.userAgent ??
    '';
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/**
 * Ghostty `attachCustomKeyEventHandler` callback:
 * - Returning `true` tells ghostty-web to skip terminal encoding & call `preventDefault()`
 *   while allowing the event to bubble up to `window` (App shortcuts).
 * - Returning `false` lets ghostty-web encode and send the key to the terminal PTY.
 */
export function createAppShortcutPassthrough(
  isMac: boolean,
): (e: KeyboardEvent) => boolean {
  return (e: KeyboardEvent): boolean => {
    const key = e.key.toLowerCase();
    if (isMac) {
      if (!e.metaKey || e.ctrlKey || e.altKey) return false;
      if (MAC_PASSTHROUGH_KEYS.has(key)) return true;
      return e.shiftKey && MAC_SHIFT_PASSTHROUGH_KEYS.has(key);
    }
    return (
      e.ctrlKey &&
      e.shiftKey &&
      !e.altKey &&
      !e.metaKey &&
      NON_MAC_SHIFT_PASSTHROUGH_KEYS.has(key)
    );
  };
}
