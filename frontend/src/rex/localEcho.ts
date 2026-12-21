/**
 * Buffer-reconciled Mosh-Grade Speculative Local Echo (0ms Typing + 0ms Backspace).
 *
 * Anchors an edit epoch on the current cursor row (`anchorRow`, `baseCol`) and
 * models both leftward erasures (`erasedLeft`) and forward insertions (`inserted`)
 * while reconciling against the terminal's ACTUAL rendered buffer strictly to
 * the left of `cursorX` (never confusing gray shell autosuggestions at >= cursorX
 * with confirmed input).
 */

export type LocalEchoMode = 'auto' | 'on' | 'off';

export const LOCAL_ECHO_STALE_MS = 2000;
export const LOCAL_ECHO_UNDERLINE_DELAY_MS = 120;
export const LOCAL_ECHO_AUTO_RTT_MS = 60;

const PROMPT_MARKERS = ['> ', '❯ ', '$ ', '# ', '% '] as const;
const MAX_INSERTED_CHARS = 64;

export interface MoshPrediction {
  anchorRow: number;
  /** Column where the overlay begins (may be LEFT of server cursorX when Backspace erased already-typed chars!) */
  startCol: number;
  /** Total number of cells covered by the opaque background mask (covers both erased cells + newly typed cells) */
  maskCells: number;
  /** Predicted characters to draw starting at startCol */
  text: string;
  /** Column where the predicted block cursor sits: startCol + text.length */
  cursorCol: number;
  /** True only if this prediction has been waiting >= 120ms for server confirmation (Mosh delayed-underline rule!) */
  showUnderline: boolean;
}

/**
 * Compute the safe leftmost column on `anchorRow` so speculative Backspace
 * never visually erases the shell prompt (e.g. `PS C:\Users\alice> `, `❯ `, `$ `, `# `, `% `).
 */
export function computePromptMinCol(
  currentLineText: string | undefined,
  cursorX: number,
): number {
  if (!currentLineText || cursorX <= 0) return 0;
  const prefix = currentLineText.slice(0, cursorX);
  let best = 0;
  for (const marker of PROMPT_MARKERS) {
    const idx = prefix.lastIndexOf(marker);
    if (idx !== -1) {
      best = Math.max(best, idx + marker.length);
    }
  }
  return Math.min(best, cursorX);
}

export class LocalEchoPredictor {
  private active = false;
  private anchorRow = -1;
  private baseCol = 0;
  private promptMinCol = 0;
  private erasedLeft = 0;
  private inserted = '';
  private firstPendingTs = 0;
  private lastInputTs = 0;
  private underlineDelayMs = LOCAL_ECHO_UNDERLINE_DELAY_MS;

  constructor(private readonly nowFn: () => number = () => performance.now()) {}

  setRttMs(rttMs?: number): void {
    if (rttMs === undefined || !Number.isFinite(rttMs) || rttMs <= 80) {
      this.underlineDelayMs = LOCAL_ECHO_UNDERLINE_DELAY_MS;
      return;
    }
    this.underlineDelayMs = Math.max(
      LOCAL_ECHO_UNDERLINE_DELAY_MS,
      Math.round(rttMs * 1.6 + 100),
    );
  }

  getPromptMinCol(): number {
    return this.promptMinCol;
  }

  shouldPredict(opts: {
    mode: LocalEchoMode;
    rttMs?: number;
    echo?: boolean;
    altScreen?: boolean;
  }): boolean {
    if (opts.mode === 'off') return false;
    if (opts.echo === false || opts.altScreen === true) return false;
    if (opts.mode === 'on') return true;
    // Auto mode activates only on noticeably remote links (>= 60ms RTT)
    return (opts.rttMs ?? 0) >= LOCAL_ECHO_AUTO_RTT_MS;
  }

  feedInput(
    data: string,
    cursorY: number,
    cursorX: number,
    currentLineText?: string,
  ): MoshPrediction | null {
    if (!data) return this.getSnapshot();

    const now = this.nowFn();
    if (this.active && now - this.lastInputTs > LOCAL_ECHO_STALE_MS) {
      this.reset();
    }
    if (this.active && this.anchorRow !== cursorY) {
      this.reset();
    }

    // Backspace: 0ms deletion of pending inserted chars OR already-typed confirmed chars
    if (data === '\x7f' || data === '\b') {
      if (!this.active) {
        const minCol = computePromptMinCol(currentLineText, cursorX);
        if (cursorX <= minCol) {
          return null;
        }
        this.active = true;
        this.anchorRow = cursorY;
        this.baseCol = cursorX;
        this.promptMinCol = minCol;
        this.erasedLeft = 1;
        this.inserted = '';
        this.firstPendingTs = now;
        this.lastInputTs = now;
        return this.snapshot(now);
      }

      if (this.inserted.length > 0) {
        this.inserted = this.inserted.slice(0, -1);
        if (this.erasedLeft === 0 && this.inserted.length === 0) {
          this.reset();
          return null;
        }
        this.lastInputTs = now;
        return this.snapshot(now);
      }

      if (this.baseCol - this.erasedLeft > this.promptMinCol) {
        this.erasedLeft += 1;
        this.lastInputTs = now;
        return this.snapshot(now);
      }

      // Already at prompt boundary: keep existing prediction intact without erasing prompt
      return this.snapshot(now);
    }

    // Enter, Tab, Escape, Ctrl+*, arrows, or large paste resets prediction immediately
    if (
      data.includes('\r') ||
      data.includes('\n') ||
      /[\x00-\x1f\x7f]/.test(data) ||
      data.length > 8
    ) {
      this.reset();
      return null;
    }

    // Printable character(s)
    if (!this.active) {
      this.active = true;
      this.anchorRow = cursorY;
      this.baseCol = cursorX;
      this.promptMinCol = computePromptMinCol(currentLineText, cursorX);
      this.erasedLeft = 0;
      this.inserted = data;
      this.firstPendingTs = now;
      this.lastInputTs = now;
    } else {
      if (this.inserted.length + data.length > MAX_INSERTED_CHARS) {
        this.reset();
        return null;
      }
      this.inserted += data;
      this.lastInputTs = now;
    }

    return this.snapshot(now);
  }

  /**
   * Reconcile against the terminal's real rendered buffer line after `term.write` finishes.
   * Strictly only confirms characters at columns `< cursorX`, never reading gray shell
   * autosuggestions at `>= cursorX`.
   */
  reconcileWithBuffer(
    cursorY: number,
    cursorX: number,
    getLineSlice: (row: number, startCol: number, endCol: number) => string,
  ): MoshPrediction | null {
    if (!this.active) return null;

    const now = this.nowFn();
    if (now - this.lastInputTs > LOCAL_ECHO_STALE_MS) {
      this.reset();
      return null;
    }

    // If cursor moved to another row (wrapped or command executed), clear immediately
    if (cursorY !== this.anchorRow) {
      this.reset();
      return null;
    }

    const startCol = this.baseCol - this.erasedLeft;

    // Server moved left of our predicted start column -> divergence
    if (cursorX < startCol) {
      this.reset();
      return null;
    }

    if (this.erasedLeft > 0) {
      if (cursorX < this.baseCol) {
        // Check if server coalesced all backspaces + full replacement into one chunk
        // ending at targetCol = startCol + inserted.length < baseCol
        if (
          this.inserted.length > 0 &&
          cursorX > startCol &&
          cursorX - startCol === this.inserted.length
        ) {
          const rendered = getLineSlice(this.anchorRow, startCol, cursorX);
          if (rendered === this.inserted) {
            this.reset();
            return null;
          }
        }
        // Standard backspace confirmation: advance baseCol left by confirmed deletions
        const del = Math.min(this.erasedLeft, this.baseCol - cursorX);
        this.baseCol -= del;
        this.erasedLeft -= del;
      } else if (this.inserted.length > 0 && cursorX >= this.baseCol) {
        // Server may have coalesced all backspaces + some/all inserted chars in one chunk
        const k = cursorX - startCol;
        if (k > this.inserted.length) {
          this.reset();
          return null;
        }
        const rendered = getLineSlice(this.anchorRow, startCol, cursorX);
        if (rendered === this.inserted.slice(0, k)) {
          this.baseCol = cursorX;
          this.erasedLeft = 0;
          this.inserted = this.inserted.slice(k);
        } else if (cursorX > this.baseCol) {
          this.reset();
          return null;
        }
      } else if (cursorX > this.baseCol) {
        // Pure backspace prediction, but server cursor moved right -> divergence
        this.reset();
        return null;
      }
    } else if (this.inserted.length > 0 && cursorX > this.baseCol) {
      // Forward insertion confirmation — strictly `< cursorX`, ignoring autosuggestions at `>= cursorX`
      const expectedMaxCol = this.baseCol + this.inserted.length;
      if (cursorX > expectedMaxCol) {
        this.reset();
        return null;
      }
      const endCol = Math.min(cursorX, expectedMaxCol);
      const rendered = getLineSlice(this.anchorRow, this.baseCol, endCol);
      let matched = 0;
      while (
        matched < rendered.length &&
        matched < this.inserted.length &&
        rendered[matched] === this.inserted[matched]
      ) {
        matched++;
      }
      if (matched < endCol - this.baseCol) {
        // Rendered character < cursorX diverged (e.g. tab completion or rewrite)
        this.reset();
        return null;
      }
      this.inserted = this.inserted.slice(matched);
      this.baseCol += matched;
    }

    if (this.erasedLeft === 0 && this.inserted.length === 0) {
      this.reset();
      return null;
    }

    return this.snapshot(now);
  }

  getSnapshot(): MoshPrediction | null {
    if (!this.active) return null;
    const now = this.nowFn();
    if (now - this.lastInputTs > LOCAL_ECHO_STALE_MS) {
      this.reset();
      return null;
    }
    if (this.erasedLeft === 0 && this.inserted.length === 0) {
      this.reset();
      return null;
    }
    return this.snapshot(now);
  }

  msUntilUnderline(): number | null {
    if (!this.active) return null;
    const remaining = this.underlineDelayMs - (this.nowFn() - this.firstPendingTs);
    return remaining > 0 ? remaining : 0;
  }

  hasPending(): boolean {
    return this.getSnapshot() !== null;
  }

  reset(): void {
    this.active = false;
    this.anchorRow = -1;
    this.baseCol = 0;
    this.promptMinCol = 0;
    this.erasedLeft = 0;
    this.inserted = '';
    this.firstPendingTs = 0;
    this.lastInputTs = 0;
  }

  private snapshot(now: number): MoshPrediction | null {
    if (!this.active || (this.erasedLeft === 0 && this.inserted.length === 0)) {
      return null;
    }
    const startCol = this.baseCol - this.erasedLeft;
    const maskCells = Math.max(this.erasedLeft + 1, this.inserted.length + 1);
    const cursorCol = startCol + this.inserted.length;
    const showUnderline = now - this.firstPendingTs >= this.underlineDelayMs;
    return {
      anchorRow: this.anchorRow,
      startCol,
      maskCells,
      text: this.inserted,
      cursorCol,
      showUnderline,
    };
  }
}
