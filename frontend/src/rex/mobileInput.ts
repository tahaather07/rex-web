import type { Terminal } from 'ghostty-web';

let textareaSeq = 0;

/**
 * Compute minimal terminal backspace + suffix delta between two Unicode strings
 * using code-point iteration (`Array.from`) so astral characters (emoji, CJK ext)
 * never emit split UTF-16 surrogate backspaces.
 */
export function computeCompositionDelta(prevSent: string, next: string): string {
  const prevChars = Array.from(prevSent);
  const nextChars = Array.from(next);
  const limit = Math.min(prevChars.length, nextChars.length);
  let p = 0;
  while (p < limit && prevChars[p] === nextChars[p]) {
    p++;
  }
  const deletes = prevChars.length - p;
  const suffix = nextChars.slice(p).join('');
  return (deletes > 0 ? '\x7f'.repeat(deletes) : '') + suffix;
}

/**
 * Single adapter for Ghostty's internal DOM targets.
 */
export function getGhosttyInternals(term: Terminal): {
  textarea?: HTMLTextAreaElement;
  element?: HTMLElement;
} {
  const element = term.element;
  const textarea =
    term.textarea ??
    ((element?.querySelector('textarea') as HTMLTextAreaElement | null) ?? undefined);
  return { textarea, element };
}

function hardenTextarea(ta: HTMLTextAreaElement): void {
  textareaSeq += 1;
  ta.setAttribute('autocomplete', 'off');
  ta.setAttribute('autocorrect', 'off');
  ta.setAttribute('autocapitalize', 'none');
  ta.setAttribute('spellcheck', 'false');
  ta.setAttribute('inputmode', 'text');
  ta.setAttribute('enterkeyhint', 'enter');
  ta.setAttribute('aria-autocomplete', 'none');
  ta.setAttribute('writingsuggestions', 'false');
  ta.setAttribute('data-gramm', 'false');
  ta.setAttribute('data-enable-grammarly', 'false');
  ta.setAttribute('data-lpignore', 'true');
  ta.setAttribute('name', `rex-term-${textareaSeq}-${Math.random().toString(36).slice(2, 8)}`);
}

function hardenContainer(el: HTMLElement): void {
  el.setAttribute('autocomplete', 'off');
  el.setAttribute('autocorrect', 'off');
  el.setAttribute('autocapitalize', 'none');
  el.setAttribute('spellcheck', 'false');
  el.setAttribute('enterkeyhint', 'enter');
  el.setAttribute('data-gramm', 'false');
  el.setAttribute('data-enable-grammarly', 'false');
}

export interface MobileInputOptions {
  send(data: string): void;
  isCoarse: boolean;
  onComposingChange?(composing: boolean): void;
}

export interface MobileInputHandle {
  focus(): void;
  commit(): void;
  dispose(): void;
}

export function installMobileInput(
  term: Terminal,
  opts: MobileInputOptions,
): MobileInputHandle {
  const { textarea, element } = getGhosttyInternals(term);
  const inputTarget = textarea ?? element;

  if (textarea) {
    hardenTextarea(textarea);
  }
  if (element) {
    if (opts.isCoarse && textarea) {
      // Ensure Android/mobile always focuses the hardened textarea rather than contenteditable container
      element.removeAttribute('contenteditable');
      element.tabIndex = -1;
    } else {
      hardenContainer(element);
    }
  }

  let composing = false;
  let sent = '';
  let ignoreNextEnd = false;
  let lastHardwareKeyTs = -Infinity;
  let clearTimer: number | null = null;

  const stopEvent = (e: Event) => {
    e.stopPropagation();
    if (!textarea || e.currentTarget === element) {
      e.stopImmediatePropagation();
    }
  };

  const getCurrentValue = (fallback?: string): string => {
    if (textarea) return textarea.value;
    return fallback ?? element?.textContent ?? '';
  };

  const setComposing = (next: boolean) => {
    if (composing !== next) {
      composing = next;
      opts.onComposingChange?.(next);
    }
  };

  const onKeyDownCapture = (e: KeyboardEvent) => {
    if (
      !e.isComposing &&
      e.key !== 'Unidentified' &&
      e.keyCode !== 229 &&
      e.key !== 'Process' &&
      e.key !== 'Dead'
    ) {
      lastHardwareKeyTs = performance.now();
    }
  };

  const onCompositionStart = (e: CompositionEvent) => {
    stopEvent(e);
    if (clearTimer !== null) {
      window.clearTimeout(clearTimer);
      clearTimer = null;
    }
    ignoreNextEnd = false;
    sent = '';
    setComposing(true);
  };

  const onCompositionUpdate = (e: CompositionEvent) => {
    if (!composing) return;
    stopEvent(e);
  };

  const onInput = (e: Event) => {
    if (!composing) return;
    stopEvent(e);
    const next = getCurrentValue();
    const delta = computeCompositionDelta(sent, next);
    if (delta) {
      opts.send(delta);
    }
    sent = next;
  };

  const onCompositionEnd = (e: CompositionEvent) => {
    stopEvent(e);
    if (ignoreNextEnd) {
      ignoreNextEnd = false;
    } else {
      const next = getCurrentValue(e.data);
      const delta = computeCompositionDelta(sent, next);
      if (delta) {
        opts.send(delta);
      }
    }
    sent = '';
    setComposing(false);
    if (clearTimer !== null) {
      window.clearTimeout(clearTimer);
    }
    clearTimer = window.setTimeout(() => {
      clearTimer = null;
      if (!composing && textarea) {
        textarea.value = '';
      }
    }, 0);
  };

  const onBeforeInput = (e: InputEvent) => {
    if (composing || e.isComposing) return;
    if (performance.now() - lastHardwareKeyTs <= 25) return;

    switch (e.inputType) {
      case 'insertFromPaste':
      case 'insertFromDrop':
        // Let the native paste/drop handler deal with clipboard payloads
        return;
      case 'insertText':
        if (e.data) {
          e.preventDefault();
          stopEvent(e);
          opts.send(e.data);
        }
        return;
      case 'insertLineBreak':
      case 'insertParagraph':
        e.preventDefault();
        stopEvent(e);
        opts.send('\r');
        return;
      case 'deleteContentBackward':
        e.preventDefault();
        stopEvent(e);
        opts.send('\x7f');
        return;
      case 'deleteWordBackward':
        e.preventDefault();
        stopEvent(e);
        opts.send('\x17');
        return;
      case 'deleteContentForward':
        e.preventDefault();
        stopEvent(e);
        opts.send('\x1b[3~');
        return;
      case 'insertReplacementText': {
        e.preventDefault();
        stopEvent(e);
        const rep = e.data ?? e.dataTransfer?.getData('text/plain') ?? '';
        const selectedLen =
          textarea && textarea.selectionEnd > textarea.selectionStart
            ? Array.from(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).length
            : 1;
        opts.send('\x7f'.repeat(selectedLen) + rep);
        if (textarea) {
          textarea.value = '';
        }
        return;
      }
      default:
        return;
    }
  };

  const keyTarget = element ?? inputTarget;
  keyTarget?.addEventListener('keydown', onKeyDownCapture, true);

  if (inputTarget) {
    inputTarget.addEventListener('compositionstart', onCompositionStart, true);
    inputTarget.addEventListener('compositionupdate', onCompositionUpdate, true);
    inputTarget.addEventListener('input', onInput, true);
    inputTarget.addEventListener('compositionend', onCompositionEnd, true);
    inputTarget.addEventListener('beforeinput', onBeforeInput, true);
  }

  return {
    focus() {
      const target = textarea ?? element;
      if (!target) return;
      try {
        target.focus({ preventScroll: true });
      } catch {
        target.focus();
      }
    },
    commit() {
      if (clearTimer !== null) {
        window.clearTimeout(clearTimer);
        clearTimer = null;
      }
      if (composing) {
        // Composing characters have already been streamed live; suppress duplicate commit on compositionend
        ignoreNextEnd = true;
        setComposing(false);
      }
      sent = '';
      if (textarea) {
        textarea.value = '';
      }
    },
    dispose() {
      if (clearTimer !== null) {
        window.clearTimeout(clearTimer);
        clearTimer = null;
      }
      keyTarget?.removeEventListener('keydown', onKeyDownCapture, true);
      if (inputTarget) {
        inputTarget.removeEventListener('compositionstart', onCompositionStart, true);
        inputTarget.removeEventListener('compositionupdate', onCompositionUpdate, true);
        inputTarget.removeEventListener('input', onInput, true);
        inputTarget.removeEventListener('compositionend', onCompositionEnd, true);
        inputTarget.removeEventListener('beforeinput', onBeforeInput, true);
      }
    },
  };
}
