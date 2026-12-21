import { Ghostty } from 'ghostty-web';

let ghosttyPromise: Promise<Ghostty> | null = null;

// Cache-bust `/ghostty-vt.wasm` whenever the bundled `ghostty-web` version changes so
// browsers with a cached older WASM binary never load an incompatible ABI after deploy.
const GHOSTTY_WASM_URL = '/ghostty-vt.wasm?v=0.4.0-next.33.g3b8e484';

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
    ghosttyPromise = Ghostty.load(GHOSTTY_WASM_URL)
      .catch(() => Ghostty.load())
      .catch((err) => {
        ghosttyPromise = null;
        throw err;
      });
  }
  return ghosttyPromise;
}
