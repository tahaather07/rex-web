// @ts-ignore - bun:test types are provided at runtime by Bun
import { describe, expect, test } from 'bun:test';
import {
  LOCAL_ECHO_STALE_MS,
  LOCAL_ECHO_UNDERLINE_DELAY_MS,
  LocalEchoPredictor,
  computePromptMinCol,
} from './localEcho';

function sliceFromLine(line: string) {
  return (_row: number, startCol: number, endCol: number) =>
    line.slice(startCol, endCol);
}

describe('LocalEchoPredictor — shouldPredict', () => {
  const predictor = new LocalEchoPredictor();

  test('auto mode stays 100% OFF on fast local links (4ms) and turns ON for high-RTT links (265ms)', () => {
    expect(predictor.shouldPredict({ mode: 'auto', rttMs: 4 })).toBe(false);
    expect(predictor.shouldPredict({ mode: 'auto', rttMs: 59 })).toBe(false);
    expect(predictor.shouldPredict({ mode: 'auto', rttMs: undefined })).toBe(false);
    expect(predictor.shouldPredict({ mode: 'auto', rttMs: 60 })).toBe(true);
    expect(predictor.shouldPredict({ mode: 'auto', rttMs: 265 })).toBe(true);
  });

  test('explicit off and on modes respect altScreen and echo=false safety gates', () => {
    expect(predictor.shouldPredict({ mode: 'off', rttMs: 265 })).toBe(false);
    expect(predictor.shouldPredict({ mode: 'on', rttMs: 4 })).toBe(true);
    expect(predictor.shouldPredict({ mode: 'on', rttMs: 265, altScreen: true })).toBe(false);
    expect(predictor.shouldPredict({ mode: 'on', rttMs: 265, echo: false })).toBe(false);
    expect(predictor.shouldPredict({ mode: 'auto', rttMs: 265, altScreen: true })).toBe(false);
    expect(predictor.shouldPredict({ mode: 'auto', rttMs: 265, echo: false })).toBe(false);
  });
});

describe('LocalEchoPredictor — prompt boundary detection', () => {
  test('detects PowerShell, starship/zsh, bash, root, and csh prompt boundaries', () => {
    expect(computePromptMinCol('PS C:\\Users\\alice> echo hi', 26)).toBe(19);
    expect(computePromptMinCol('~/proj ❯ git status', 19)).toBe(9);
    expect(computePromptMinCol('user@box:~$ ls -la', 18)).toBe(12);
    expect(computePromptMinCol('root@box:/# whoami', 18)).toBe(12);
    expect(computePromptMinCol('mac% pwd', 8)).toBe(5);
    expect(computePromptMinCol('plain text without prompt', 25)).toBe(0);
  });
});

describe('LocalEchoPredictor — forward typing & autosuggestion immunity', () => {
  test('predicts forward typing at 0ms and strictly ignores gray autosuggestions at >= cursorX', () => {
    let now = 1000;
    const predictor = new LocalEchoPredictor(() => now);
    const prompt = 'PS C:\\Users\\alice> ';

    const p1 = predictor.feedInput('g', 5, 19, prompt);
    expect(p1).toEqual({
      anchorRow: 5,
      startCol: 19,
      maskCells: 2,
      text: 'g',
      cursorCol: 20,
      showUnderline: false,
    });

    now += 10;
    const p2 = predictor.feedInput('i', 5, 19, prompt);
    const p3 = predictor.feedInput('t', 5, 19, prompt);
    expect(p2?.text).toBe('gi');
    expect(p3).toEqual({
      anchorRow: 5,
      startCol: 19,
      maskCells: 4,
      text: 'git',
      cursorCol: 22,
      showUnderline: false,
    });

    // Server echoes ONLY 'g' (cursorX = 20), while PSReadLine/zsh renders gray
    // autosuggestion "it status" at cols 20..29 (>= cursorX!).
    // Predictor MUST only confirm 'g' and keep 'it' pending!
    const lineWithAutosuggestion = 'PS C:\\Users\\alice> git status';
    const r1 = predictor.reconcileWithBuffer(5, 20, sliceFromLine(lineWithAutosuggestion));
    expect(r1).toEqual({
      anchorRow: 5,
      startCol: 20,
      maskCells: 3,
      text: 'it',
      cursorCol: 22,
      showUnderline: false,
    });

    // Server echoes 'it' (cursorX = 22) -> prediction fully confirmed and cleared
    const r2 = predictor.reconcileWithBuffer(5, 22, sliceFromLine(lineWithAutosuggestion));
    expect(r2).toBeNull();
    expect(predictor.hasPending()).toBe(false);
  });

  test('resets immediately on divergence, control keys, or large paste', () => {
    const predictor = new LocalEchoPredictor(() => 1000);
    predictor.feedInput('a', 2, 10, 'user@box$ ');
    predictor.feedInput('b', 2, 10, 'user@box$ ');

    // Server rewrote 'ab' into 'ax' (divergence at < cursorX)
    expect(predictor.reconcileWithBuffer(2, 12, sliceFromLine('user@box$ ax'))).toBeNull();
    expect(predictor.hasPending()).toBe(false);

    // Control characters and large paste reset immediately
    predictor.feedInput('c', 2, 10, 'user@box$ ');
    expect(predictor.feedInput('\r', 2, 10, 'user@box$ ')).toBeNull();

    predictor.feedInput('c', 2, 10, 'user@box$ ');
    expect(predictor.feedInput('\t', 2, 10, 'user@box$ ')).toBeNull();

    predictor.feedInput('c', 2, 10, 'user@box$ ');
    expect(predictor.feedInput('\x1b[D', 2, 10, 'user@box$ ')).toBeNull();

    predictor.feedInput('c', 2, 10, 'user@box$ ');
    expect(predictor.feedInput('123456789', 2, 10, 'user@box$ ')).toBeNull();
  });
});

describe('LocalEchoPredictor — 0ms Cold Backspace & Prompt Protection', () => {
  test('erases already-typed text at 0ms and stops cleanly at PS C:\\Users\\alice> prompt', () => {
    let now = 5000;
    const predictor = new LocalEchoPredictor(() => now);
    const line = 'PS C:\\Users\\alice> ls'; // prompt ends at col 19, cursorX = 21

    // Cold Backspace #1 erases 's' at col 20 and masks col 21 (old server cursor)
    const b1 = predictor.feedInput('\x7f', 4, 21, line);
    expect(b1).toEqual({
      anchorRow: 4,
      startCol: 20,
      maskCells: 2,
      text: '',
      cursorCol: 20,
      showUnderline: false,
    });

    // Cold Backspace #2 erases 'l' at col 19
    const b2 = predictor.feedInput('\x7f', 4, 21, line);
    expect(b2).toEqual({
      anchorRow: 4,
      startCol: 19,
      maskCells: 3,
      text: '',
      cursorCol: 19,
      showUnderline: false,
    });

    // Cold Backspace #3 MUST stop at col 19 and never visually erase the prompt!
    const b3 = predictor.feedInput('\x7f', 4, 21, line);
    expect(b3).toEqual({
      anchorRow: 4,
      startCol: 19,
      maskCells: 3,
      text: '',
      cursorCol: 19,
      showUnderline: false,
    });

    // Server confirms 1st backspace (cursorX = 20)
    const r1 = predictor.reconcileWithBuffer(4, 20, sliceFromLine('PS C:\\Users\\alice> l '));
    expect(r1).toEqual({
      anchorRow: 4,
      startCol: 19,
      maskCells: 2,
      text: '',
      cursorCol: 19,
      showUnderline: false,
    });

    // Server confirms 2nd backspace (cursorX = 19) -> clears cleanly
    const r2 = predictor.reconcileWithBuffer(4, 19, sliceFromLine('PS C:\\Users\\alice>   '));
    expect(r2).toBeNull();
  });

  test('stops cleanly at starship/zsh ❯ prompt and refuses cold backspace when already at prompt', () => {
    const predictor = new LocalEchoPredictor(() => 1000);

    // Already at prompt boundary -> returns null immediately
    expect(predictor.feedInput('\x7f', 1, 9, '~/work ❯ ')).toBeNull();

    // With 1 char after prompt, erases 1 char and stops at col 9
    const b1 = predictor.feedInput('\x7f', 1, 10, '~/work ❯ x');
    expect(b1?.startCol).toBe(9);
    expect(b1?.cursorCol).toBe(9);
    expect(b1?.maskCells).toBe(2);

    const b2 = predictor.feedInput('\x7f', 1, 10, '~/work ❯ x');
    expect(b2?.startCol).toBe(9);
    expect(b2?.cursorCol).toBe(9);
  });
});

describe('LocalEchoPredictor — Backspace followed by re-typing & reconciliation', () => {
  test('reconciles backspace + re-typing across separate server packets with zero flicker', () => {
    const predictor = new LocalEchoPredictor(() => 2000);
    const line = 'PS C:\\Users\\alice> helo'; // cursorX = 23

    // User backspaces 'o' and 'l', then types 'l', 'l', 'o' -> "hello"
    predictor.feedInput('\x7f', 3, 23, line);
    predictor.feedInput('\x7f', 3, 23, line);
    predictor.feedInput('l', 3, 23, line);
    predictor.feedInput('l', 3, 23, line);
    const pred = predictor.feedInput('o', 3, 23, line);

    expect(pred).toEqual({
      anchorRow: 3,
      startCol: 21,
      maskCells: 4,
      text: 'llo',
      cursorCol: 24,
      showUnderline: false,
    });

    // Packet 1: server executes the 2 backspaces (cursorX = 21)
    const r1 = predictor.reconcileWithBuffer(3, 21, sliceFromLine('PS C:\\Users\\alice> he  '));
    expect(r1).toEqual({
      anchorRow: 3,
      startCol: 21,
      maskCells: 4,
      text: 'llo',
      cursorCol: 24,
      showUnderline: false,
    });

    // Packet 2: server echoes 'llo' (cursorX = 24)
    const r2 = predictor.reconcileWithBuffer(3, 24, sliceFromLine('PS C:\\Users\\alice> hello'));
    expect(r2).toBeNull();
  });

  test('reconciles coalesced backspace + re-typing arriving in a single server packet', () => {
    const predictor = new LocalEchoPredictor(() => 2000);
    const line = 'PS C:\\Users\\alice> heXY'; // cursorX = 23

    // Case 1: replacement longer than erased (BS, BS, 'llo' -> cursorX = 24)
    predictor.feedInput('\x7f', 3, 23, line);
    predictor.feedInput('\x7f', 3, 23, line);
    predictor.feedInput('l', 3, 23, line);
    predictor.feedInput('l', 3, 23, line);
    predictor.feedInput('o', 3, 23, line);

    expect(
      predictor.reconcileWithBuffer(3, 24, sliceFromLine('PS C:\\Users\\alice> hello')),
    ).toBeNull();

    // Case 2: replacement shorter than erased (BS, BS, 'a' -> cursorX = 22)
    predictor.feedInput('\x7f', 3, 23, line);
    predictor.feedInput('\x7f', 3, 23, line);
    predictor.feedInput('a', 3, 23, line);

    expect(
      predictor.reconcileWithBuffer(3, 22, sliceFromLine('PS C:\\Users\\alice> hea ')),
    ).toBeNull();
  });

  test('backspacing newly inserted pending chars pops inserted text cleanly', () => {
    const predictor = new LocalEchoPredictor(() => 2000);
    const prompt = '❯ ';

    predictor.feedInput('a', 0, 2, prompt);
    predictor.feedInput('b', 0, 2, prompt);
    const afterBs1 = predictor.feedInput('\x7f', 0, 2, prompt);
    expect(afterBs1?.text).toBe('a');
    expect(afterBs1?.cursorCol).toBe(3);

    const afterBs2 = predictor.feedInput('\x7f', 0, 2, prompt);
    expect(afterBs2).toBeNull();
    expect(predictor.hasPending()).toBe(false);
  });
});

describe('LocalEchoPredictor — Mosh 120ms delayed underline & staleness', () => {
  test('keeps showUnderline false initially and flips to true after 120ms unconfirmed', () => {
    let now = 1000;
    const predictor = new LocalEchoPredictor(() => now);
    const prompt = '❯ ';

    const p0 = predictor.feedInput('e', 0, 2, prompt);
    expect(p0?.showUnderline).toBe(false);

    now += LOCAL_ECHO_UNDERLINE_DELAY_MS - 1;
    expect(predictor.getSnapshot()?.showUnderline).toBe(false);

    now += 1; // exactly 120ms elapsed
    expect(predictor.getSnapshot()?.showUnderline).toBe(true);

    // Additional keystrokes in the same unconfirmed epoch keep underline true
    now += 30;
    expect(predictor.feedInput('c', 0, 2, prompt)?.showUnderline).toBe(true);

    // Server confirms -> clears; next epoch starts fresh with showUnderline: false
    expect(predictor.reconcileWithBuffer(0, 4, sliceFromLine('❯ ec'))).toBeNull();
    now += 50;
    expect(predictor.feedInput('h', 0, 4, '❯ ec')?.showUnderline).toBe(false);
  });

  test('expires stale predictions after LOCAL_ECHO_STALE_MS (2000ms)', () => {
    let now = 1000;
    const predictor = new LocalEchoPredictor(() => now);

    predictor.feedInput('x', 0, 2, '❯ ');
    expect(predictor.hasPending()).toBe(true);

    now += LOCAL_ECHO_STALE_MS + 1;
    expect(predictor.getSnapshot()).toBeNull();
    expect(predictor.hasPending()).toBe(false);
  });

  test('adapts underline delay to steady high RTT so typing stays seamless', () => {
    let now = 1000;
    const predictor = new LocalEchoPredictor(() => now);
    predictor.setRttMs(750);

    expect(predictor.feedInput('h', 0, 2, '❯ ')?.showUnderline).toBe(false);
    now += 750;
    expect(predictor.getSnapshot()?.showUnderline).toBe(false);
    now += 549;
    expect(predictor.getSnapshot()?.showUnderline).toBe(false);
    now += 1;
    expect(predictor.getSnapshot()?.showUnderline).toBe(true);
  });
});
