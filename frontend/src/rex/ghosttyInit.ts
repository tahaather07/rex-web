import { Ghostty } from 'ghostty-web';

let ghosttyPromise: Promise<Ghostty> | null = null;

/**
 * Loads the libghostty WASM module once via a cached singleton Promise so
 * opening multiple terminal panes shares one compiled WASM instance (~0ms reuse).
 *
 * Loads `/ghostty-vt.wasm` (served from `public/ghostty-vt.wasm` in Vite dev,
 * local gateway, and Vercel static deploys) with automatic fallback to
 * `ghostty-web`'s built-in loader.
 */
export function getGhostty(): Promise<Ghostty> {
  if (!ghosttyPromise) {
    ghosttyPromise = Ghostty.load('/ghostty-vt.wasm')
      .catch(() => Ghostty.load())
      .catch((err) => {
        ghosttyPromise = null;
        throw err;
      });
  }
  return ghosttyPromise;
}
