/**
 * Zero-dependency, XSS-safe GitHub-Flavored Markdown -> HTML renderer
 * and file-preview classifier for Rex Web's Leaf Preview Pane.
 */

export type PreviewFileKind = 'markdown' | 'image' | 'pdf' | 'code' | 'binary';

const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdx', 'mdown', 'mkd', 'mkdn']);

const IMAGE_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'avif',
  'bmp',
  'ico',
  'jfif',
]);

const CODE_EXTS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'mts',
  'cts',
  'json',
  'jsonc',
  'json5',
  'jsonl',
  'yaml',
  'yml',
  'toml',
  'ini',
  'cfg',
  'conf',
  'env',
  'properties',
  'xml',
  'html',
  'htm',
  'css',
  'scss',
  'sass',
  'less',
  'py',
  'pyi',
  'rb',
  'go',
  'rs',
  'c',
  'h',
  'cc',
  'cpp',
  'cxx',
  'hpp',
  'hh',
  'cs',
  'java',
  'kt',
  'kts',
  'swift',
  'm',
  'mm',
  'php',
  'pl',
  'pm',
  'lua',
  'zig',
  'nim',
  'ex',
  'exs',
  'erl',
  'hrl',
  'clj',
  'cljs',
  'scala',
  'groovy',
  'r',
  'jl',
  'dart',
  'vue',
  'svelte',
  'astro',
  'sh',
  'bash',
  'zsh',
  'fish',
  'ps1',
  'bat',
  'cmd',
  'sql',
  'graphql',
  'gql',
  'proto',
  'tf',
  'tfvars',
  'hcl',
  'nix',
  'cmake',
  'mk',
  'diff',
  'patch',
  'log',
  'txt',
  'csv',
  'tsv',
  'lock',
  'tex',
  'bib',
  'rst',
  'adoc',
  'org',
]);

const CODE_BASENAMES = new Set([
  'dockerfile',
  'makefile',
  'gnumakefile',
  'cmakelists.txt',
  'justfile',
  'procfile',
  'rakefile',
  'gemfile',
  'podfile',
  'brewfile',
  'vagrantfile',
  'jenkinsfile',
  'license',
  'licence',
  'readme',
  'changelog',
  'authors',
  'contributing',
  'codeowners',
  'go.mod',
  'go.sum',
  'cargo.lock',
  'flake.lock',
  '.gitignore',
  '.gitattributes',
  '.dockerignore',
  '.editorconfig',
  '.npmrc',
  '.nvmrc',
  '.prettierrc',
  '.eslintrc',
  '.babelrc',
  '.browserslistrc',
  '.env',
  '.bashrc',
  '.zshrc',
  '.profile',
  '.bash_profile',
  '.zprofile',
  '.vimrc',
  '.tmux.conf',
]);

export function classifyPreviewFile(filename: string): PreviewFileKind {
  const base = (filename.split(/[/\\]/).pop() ?? filename).trim().toLowerCase();
  if (!base) return 'binary';

  if (CODE_BASENAMES.has(base) || base.startsWith('.env.') || base.startsWith('dockerfile.')) {
    return 'code';
  }

  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) {
    return 'binary';
  }
  const ext = base.slice(dotIdx + 1);

  if (MARKDOWN_EXTS.has(ext)) return 'markdown';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (CODE_EXTS.has(ext)) return 'code';
  return 'binary';
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SAFE_DATA_IMAGE_RE = /^data:image\/(png|jpe?g|gif|webp|avif);base64,[a-zA-Z0-9+/=\s]+$/i;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Sanitize a URL for use in `<a href>` or `<img src>`.
 * Blocks `javascript:`, `vbscript:`, `data:` on links, and `data:image/svg+xml` on images.
 */
export function sanitizeUrl(raw: string, kind: 'link' | 'image'): string | null {
  // Remove ASCII control chars and trim outer whitespace
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, '').trim();
  if (!cleaned) return null;

  // Inspect scheme with all whitespace collapsed to defeat `java\tscript:` or `java script:`
  const schemeProbe = cleaned.replace(/\s+/g, '');
  if (SCHEME_RE.test(schemeProbe)) {
    const colonIdx = schemeProbe.indexOf(':');
    const scheme = schemeProbe.slice(0, colonIdx).toLowerCase();
    if (kind === 'link') {
      if (scheme === 'http' || scheme === 'https' || scheme === 'mailto') {
        return cleaned;
      }
      return null;
    }
    // kind === 'image'
    if (scheme === 'http' || scheme === 'https') {
      return cleaned;
    }
    if (scheme === 'data' && SAFE_DATA_IMAGE_RE.test(cleaned)) {
      return cleaned;
    }
    return null;
  }

  return cleaned;
}

function isExternalHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function stripInlineMarkdownForSlug(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*\*|___|[*_~]{1,2})/g, '')
    .trim();
}

function slugifyHeading(text: string, counts: Map<string, number>): string {
  const plain = stripInlineMarkdownForSlug(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  const base = plain || 'section';
  const prev = counts.get(base) ?? 0;
  counts.set(base, prev + 1);
  return prev === 0 ? base : `${base}-${prev}`;
}

function isWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return /[\p{L}\p{N}]/u.test(ch);
}

function parseLinkDestination(src: string, openParenIdx: number): {
  url: string;
  title?: string;
  endIdx: number;
} | null {
  let i = openParenIdx + 1;
  const len = src.length;
  while (i < len && (src[i] === ' ' || src[i] === '\t')) i++;
  if (i >= len) return null;

  let url = '';
  if (src[i] === '<') {
    i++;
    const start = i;
    while (i < len && src[i] !== '>' && src[i] !== '\n') i++;
    if (i >= len || src[i] !== '>') return null;
    url = src.slice(start, i);
    i++;
  } else {
    const start = i;
    let depth = 0;
    while (i < len) {
      const ch = src[i];
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        if (depth === 0) break;
        depth--;
      } else if (ch === ' ' || ch === '\t' || ch === '\n') {
        break;
      }
      i++;
    }
    url = src.slice(start, i).replace(/\\([()\\])/g, '$1');
  }

  while (i < len && (src[i] === ' ' || src[i] === '\t')) i++;

  let title: string | undefined;
  if (i < len && (src[i] === '"' || src[i] === "'")) {
    const quote = src[i];
    i++;
    const start = i;
    while (i < len && src[i] !== quote) {
      if (src[i] === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      i++;
    }
    if (i >= len || src[i] !== quote) return null;
    title = src.slice(start, i).replace(/\\(["'\\])/g, '$1');
    i++;
    while (i < len && (src[i] === ' ' || src[i] === '\t')) i++;
  }

  if (i >= len || src[i] !== ')') return null;
  return { url, title, endIdx: i + 1 };
}

function findMatchingBracket(src: string, openIdx: number): number {
  let depth = 0;
  let i = openIdx;
  const len = src.length;
  while (i < len) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 0;
      while (i + ticks < len && src[i + ticks] === '`') ticks++;
      const close = src.indexOf('`'.repeat(ticks), i + ticks);
      if (close !== -1) {
        i = close + ticks;
        continue;
      }
    }
    if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function findClosingDelimiter(src: string, startIdx: number, delim: string, checkWordBoundary: boolean): number {
  const dLen = delim.length;
  let i = startIdx;
  const len = src.length;
  while (i <= len - dLen) {
    if (src[i] === '\\' && i + 1 < len) {
      i += 2;
      continue;
    }
    if (src[i] === '`') {
      let ticks = 0;
      while (i + ticks < len && src[i + ticks] === '`') ticks++;
      const close = src.indexOf('`'.repeat(ticks), i + ticks);
      if (close !== -1) {
        i = close + ticks;
        continue;
      }
    }
    if (src.startsWith(delim, i)) {
      const before = src[i - 1];
      const after = src[i + dLen];
      const sameCharBefore = before === delim[0];
      const sameCharAfter = after === delim[0];
      const hasContent = i > startIdx;
      const notPrecededBySpace = before !== ' ' && before !== '\t' && before !== '\n';
      const boundaryOk = !checkWordBoundary || !isWordChar(after);
      if (hasContent && notPrecededBySpace && boundaryOk && !(dLen === 1 && (sameCharBefore || sameCharAfter))) {
        return i;
      }
    }
    i++;
  }
  return -1;
}

const ESCAPABLE_PUNCT = /^[\\`*_~[\]()#+\-.!|<>]/;

export function renderInline(src: string): string {
  let out = '';
  let i = 0;
  const len = src.length;

  while (i < len) {
    const ch = src[i];

    // 1. Backslash escape
    if (ch === '\\' && i + 1 < len) {
      if (src[i + 1] === '\n') {
        out += '<br />';
        i += 2;
        continue;
      }
      if (ESCAPABLE_PUNCT.test(src[i + 1])) {
        out += escapeHtml(src[i + 1]);
        i += 2;
        continue;
      }
    }

    // 2. Hard line break (two+ spaces before newline) or soft newline
    if (ch === '\n') {
      out += '\n';
      i++;
      continue;
    }
    if (ch === ' ' && src[i + 1] === ' ') {
      let sp = i;
      while (sp < len && src[sp] === ' ') sp++;
      if (sp < len && src[sp] === '\n') {
        out += '<br />';
        i = sp + 1;
        continue;
      }
    }

    // 3. Inline code span
    if (ch === '`') {
      let ticks = 0;
      while (i + ticks < len && src[i + ticks] === '`') ticks++;
      const fence = '`'.repeat(ticks);
      let search = i + ticks;
      let close = -1;
      while (search < len) {
        const idx = src.indexOf(fence, search);
        if (idx === -1) break;
        const beforeOk = idx === i + ticks || src[idx - 1] !== '`';
        const afterOk = idx + ticks >= len || src[idx + ticks] !== '`';
        if (beforeOk && afterOk) {
          close = idx;
          break;
        }
        search = idx + 1;
      }
      if (close !== -1) {
        let code = src.slice(i + ticks, close);
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) {
          code = code.slice(1, -1);
        }
        out += `<code class="rex-leaf-inline-code">${escapeHtml(code)}</code>`;
        i = close + ticks;
        continue;
      }
      out += fence;
      i += ticks;
      continue;
    }

    // 4. Image: ![alt](url "title")
    if (ch === '!' && src[i + 1] === '[') {
      const closeBracket = findMatchingBracket(src, i + 1);
      if (closeBracket !== -1 && src[closeBracket + 1] === '(') {
        const dest = parseLinkDestination(src, closeBracket + 1);
        if (dest) {
          const alt = src.slice(i + 2, closeBracket);
          const safe = sanitizeUrl(dest.url, 'image');
          if (safe) {
            const titleAttr = dest.title ? ` title="${escapeHtml(dest.title)}"` : '';
            out += `<img class="rex-leaf-img" src="${escapeHtml(safe)}" alt="${escapeHtml(alt)}"${titleAttr} loading="lazy" />`;
          } else {
            out += `<span class="rex-leaf-img-blocked">${escapeHtml(alt || '[blocked image]')}</span>`;
          }
          i = dest.endIdx;
          continue;
        }
      }
    }

    // 5. Link: [text](url "title")
    if (ch === '[') {
      const closeBracket = findMatchingBracket(src, i);
      if (closeBracket !== -1 && src[closeBracket + 1] === '(') {
        const dest = parseLinkDestination(src, closeBracket + 1);
        if (dest) {
          const label = src.slice(i + 1, closeBracket);
          const renderedLabel = renderInline(label);
          const safe = sanitizeUrl(dest.url, 'link');
          if (safe) {
            const titleAttr = dest.title ? ` title="${escapeHtml(dest.title)}"` : '';
            const extAttrs = isExternalHttpUrl(safe) ? ' target="_blank" rel="noopener noreferrer"' : '';
            out += `<a class="rex-leaf-link" href="${escapeHtml(safe)}"${titleAttr}${extAttrs}>${renderedLabel}</a>`;
          } else {
            out += `<span class="rex-leaf-link-blocked">${renderedLabel}</span>`;
          }
          i = dest.endIdx;
          continue;
        }
      }
    }

    // 6. Autolink: <https://...> or <mailto:...>
    if (ch === '<') {
      const gt = src.indexOf('>', i + 1);
      if (gt !== -1) {
        const candidate = src.slice(i + 1, gt);
        if (/^(?:https?:\/\/|mailto:)[^\s<>]+$/i.test(candidate)) {
          const safe = sanitizeUrl(candidate, 'link');
          if (safe) {
            const extAttrs = isExternalHttpUrl(safe) ? ' target="_blank" rel="noopener noreferrer"' : '';
            const display = candidate.replace(/^mailto:/i, '');
            out += `<a class="rex-leaf-link" href="${escapeHtml(safe)}"${extAttrs}>${escapeHtml(display)}</a>`;
            i = gt + 1;
            continue;
          }
        }
      }
    }

    // 7. Strikethrough: ~~text~~
    if (ch === '~' && src[i + 1] === '~' && src[i + 2] !== ' ' && src[i + 2] !== '\t') {
      const close = findClosingDelimiter(src, i + 2, '~~', false);
      if (close !== -1) {
        out += `<del>${renderInline(src.slice(i + 2, close))}</del>`;
        i = close + 2;
        continue;
      }
    }

    // 8. Bold + Italic: ***text*** or ___text___
    if ((ch === '*' || ch === '_') && src[i + 1] === ch && src[i + 2] === ch) {
      const isUnderscore = ch === '_';
      const boundaryOk = !isUnderscore || !isWordChar(src[i - 1]);
      if (boundaryOk && src[i + 3] !== ' ' && src[i + 3] !== '\t') {
        const delim = ch.repeat(3);
        const close = findClosingDelimiter(src, i + 3, delim, isUnderscore);
        if (close !== -1) {
          out += `<strong><em>${renderInline(src.slice(i + 3, close))}</em></strong>`;
          i = close + 3;
          continue;
        }
      }
    }

    // 9. Bold: **text** or __text__
    if ((ch === '*' || ch === '_') && src[i + 1] === ch) {
      const isUnderscore = ch === '_';
      const boundaryOk = !isUnderscore || !isWordChar(src[i - 1]);
      if (boundaryOk && src[i + 2] !== ' ' && src[i + 2] !== '\t') {
        const delim = ch.repeat(2);
        const close = findClosingDelimiter(src, i + 2, delim, isUnderscore);
        if (close !== -1) {
          out += `<strong>${renderInline(src.slice(i + 2, close))}</strong>`;
          i = close + 2;
          continue;
        }
      }
    }

    // 10. Italic: *text* or _text_
    if (ch === '*' || ch === '_') {
      const isUnderscore = ch === '_';
      const boundaryOk = !isUnderscore || !isWordChar(src[i - 1]);
      if (boundaryOk && src[i + 1] !== ' ' && src[i + 1] !== '\t' && src[i + 1] !== ch) {
        const close = findClosingDelimiter(src, i + 1, ch, isUnderscore);
        if (close !== -1) {
          out += `<em>${renderInline(src.slice(i + 1, close))}</em>`;
          i = close + 1;
          continue;
        }
      }
    }

    // Default: emit HTML-escaped character
    out += escapeHtml(ch);
    i++;
  }

  return out;
}

const ALERT_TITLES: Record<string, string> = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution',
};

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})\s*(.*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:\s+(.*?))?(?:\s+#+\s*)?$/;
const HR_RE = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const BLOCKQUOTE_RE = /^ {0,3}> ?(.*)$/;
const ALERT_TAG_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i;
const UL_ITEM_RE = /^( *)([-*+])\s+(.*)$/;
const OL_ITEM_RE = /^( *)(\d{1,9})[.)]\s+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\]\s+(.*)$/;
const TABLE_DELIM_RE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;

type CellAlign = 'left' | 'center' | 'right' | null;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1);
  }
  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(delimLine: string): CellAlign[] | null {
  if (!delimLine.includes('-')) return null;
  if (!TABLE_DELIM_RE.test(delimLine)) return null;
  const cells = splitTableRow(delimLine);
  if (cells.length === 0) return null;
  const aligns: CellAlign[] = [];
  for (const cell of cells) {
    const c = cell.trim();
    if (!/^:?-{1,}:?$/.test(c)) return null;
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    if (left && right) aligns.push('center');
    else if (right) aligns.push('right');
    else if (left) aligns.push('left');
    else aligns.push(null);
  }
  return aligns;
}

function isTableStart(lines: string[], idx: number): boolean {
  if (idx + 1 >= lines.length) return false;
  const headerLine = lines[idx];
  const delimLine = lines[idx + 1];
  if (!headerLine.includes('|') || !delimLine.includes('-')) return false;
  const aligns = parseTableAlignments(delimLine);
  if (!aligns) return false;
  const headerCells = splitTableRow(headerLine);
  return headerCells.length === aligns.length;
}

function renderDiffLines(code: string): string {
  const rawLines = code.split('\n');
  return rawLines
    .map((line) => {
      const escaped = escapeHtml(line);
      if (line.startsWith('+++') || line.startsWith('---')) {
        return `<span class="rex-leaf-diff-line rex-leaf-diff-meta">${escaped}</span>`;
      }
      if (line.startsWith('@@')) {
        return `<span class="rex-leaf-diff-line rex-leaf-diff-hunk">${escaped}</span>`;
      }
      if (line.startsWith('+')) {
        return `<span class="rex-leaf-diff-line rex-leaf-diff-add">${escaped}</span>`;
      }
      if (line.startsWith('-')) {
        return `<span class="rex-leaf-diff-line rex-leaf-diff-del">${escaped}</span>`;
      }
      return `<span class="rex-leaf-diff-line">${escaped}</span>`;
    })
    .join('\n');
}

function renderFencedCodeBlock(langRaw: string, code: string): string {
  const lang = langRaw.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  const safeLangClass = lang.replace(/[^a-z0-9_-]/g, '');
  const isDiff = safeLangClass === 'diff';
  const isMermaid = safeLangClass === 'mermaid';

  const blockClasses = ['rex-leaf-codeblock'];
  if (isDiff) blockClasses.push('rex-leaf-codeblock-diff');
  if (isMermaid) blockClasses.push('rex-leaf-codeblock-mermaid');

  const label = isMermaid ? 'mermaid diagram' : safeLangClass || 'text';
  const bodyHtml = isDiff ? renderDiffLines(code) : escapeHtml(code);
  const codeClass = safeLangClass ? ` class="language-${safeLangClass}"` : '';
  const dataAttrs = [
    safeLangClass ? ` data-lang="${safeLangClass}"` : '',
    isMermaid ? ' data-mermaid="true"' : '',
  ].join('');

  return (
    `<div class="${blockClasses.join(' ')}"${dataAttrs}>` +
    `<div class="rex-leaf-codeblock-header">` +
    `<span class="rex-leaf-codeblock-lang">${escapeHtml(label)}</span>` +
    `<button type="button" class="rex-leaf-code-copy" data-copy-code="true" aria-label="Copy code">Copy</button>` +
    `</div>` +
    `<pre class="rex-leaf-pre"><code${codeClass}>${bodyHtml}</code></pre>` +
    `</div>`
  );
}

function isBlockStarter(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (!line.trim()) return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (UL_ITEM_RE.test(line) || OL_ITEM_RE.test(line)) return true;
  if (isTableStart(lines, idx)) return true;
  return false;
}

interface ParsedListItem {
  indent: number;
  ordered: boolean;
  startNum: number;
  lines: string[];
}

function parseListBlock(
  lines: string[],
  startIdx: number,
  slugCounts: Map<string, number>,
): { html: string; nextIdx: number } {
  const firstLine = lines[startIdx];
  const firstUl = UL_ITEM_RE.exec(firstLine);
  const firstOl = OL_ITEM_RE.exec(firstLine);
  const isOrdered = Boolean(firstOl && !firstUl);
  const baseIndent = (firstUl ? firstUl[1] : firstOl![1]).length;
  const startNum = isOrdered ? parseInt(firstOl![2], 10) : 1;

  const items: ParsedListItem[] = [];
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // Peek ahead: if next non-blank line continues this list at baseIndent or deeper, include it
      let peek = i + 1;
      while (peek < lines.length && !lines[peek].trim()) peek++;
      if (peek >= lines.length) break;
      const nextLine = lines[peek];
      const nextMatch = isOrdered ? OL_ITEM_RE.exec(nextLine) : UL_ITEM_RE.exec(nextLine);
      if (nextMatch && nextMatch[1].length === baseIndent) {
        i = peek;
        continue;
      }
      const nextIndent = nextLine.match(/^ */)?.[0].length ?? 0;
      if (nextIndent > baseIndent && items.length > 0) {
        items[items.length - 1].lines.push('');
        i++;
        continue;
      }
      break;
    }

    const ulMatch = UL_ITEM_RE.exec(line);
    const olMatch = OL_ITEM_RE.exec(line);
    const sameTypeMatch = isOrdered ? olMatch : ulMatch;
    const otherTypeMatch = isOrdered ? ulMatch : olMatch;

    if (sameTypeMatch && sameTypeMatch[1].length === baseIndent) {
      items.push({
        indent: baseIndent,
        ordered: isOrdered,
        startNum: isOrdered ? parseInt(sameTypeMatch[2], 10) : 1,
        lines: [sameTypeMatch[3]],
      });
      i++;
      continue;
    }

    if (otherTypeMatch && otherTypeMatch[1].length <= baseIndent) {
      break;
    }

    const lineIndent = line.match(/^ */)?.[0].length ?? 0;
    if (lineIndent > baseIndent && items.length > 0) {
      const stripCount = Math.min(lineIndent, baseIndent + 2);
      items[items.length - 1].lines.push(line.slice(stripCount));
      i++;
      continue;
    }

    // Lazy continuation line inside an active item (unless it starts another block)
    if (items.length > 0 && !isBlockStarter(lines, i)) {
      items[items.length - 1].lines.push(line.trim());
      i++;
      continue;
    }

    break;
  }

  let hasTaskItem = false;
  const renderedItems = items.map((item) => {
    const [first, ...rest] = item.lines;
    const taskMatch = TASK_PREFIX_RE.exec(first);
    const childLines = rest.filter((_, idx) => idx < rest.length);
    const hasNestedBlock = childLines.some((l) => l.trim().length > 0);
    let firstText = first;
    let nestedHtml = '';

    if (hasNestedBlock) {
      // Check if remaining lines contain nested lists / blockquotes / fences or simple continuation
      const startsNestedBlock = childLines.some(
        (l) => UL_ITEM_RE.test(l) || OL_ITEM_RE.test(l) || FENCE_OPEN_RE.test(l) || BLOCKQUOTE_RE.test(l),
      );
      if (startsNestedBlock) {
        nestedHtml = renderBlocks(childLines, slugCounts);
      } else {
        firstText = [first, ...childLines].join('\n');
      }
    }

    if (taskMatch) {
      hasTaskItem = true;
      const checked = taskMatch[1].toLowerCase() === 'x';
      const taskBody = hasNestedBlock && !nestedHtml ? [taskMatch[2], ...childLines].join('\n') : taskMatch[2];
      return (
        `<li class="rex-leaf-task-item">` +
        `<label class="rex-leaf-task-label">` +
        `<input type="checkbox" class="rex-leaf-checkbox" disabled${checked ? ' checked' : ''} />` +
        `<span>${renderInline(taskBody)}</span>` +
        `</label>${nestedHtml}</li>`
      );
    }

    return `<li>${renderInline(firstText)}${nestedHtml}</li>`;
  });

  if (isOrdered) {
    const startAttr = startNum !== 1 ? ` start="${startNum}"` : '';
    return {
      html: `<ol class="rex-leaf-ol"${startAttr}>${renderedItems.join('')}</ol>`,
      nextIdx: i,
    };
  }
  const ulClass = hasTaskItem ? 'rex-leaf-ul rex-leaf-task-list' : 'rex-leaf-ul';
  return {
    html: `<ul class="${ulClass}">${renderedItems.join('')}</ul>`,
    nextIdx: i,
  };
}

function renderBlocks(lines: string[], slugCounts: Map<string, number>): string {
  const htmlParts: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // 1. Fenced code block
    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen) {
      const fenceChars = fenceOpen[1];
      const fenceChar = fenceChars[0];
      const fenceLen = fenceChars.length;
      const langInfo = fenceOpen[2] ?? '';
      const codeLines: string[] = [];
      i++;
      const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // consume closing fence
      htmlParts.push(renderFencedCodeBlock(langInfo, codeLines.join('\n')));
      continue;
    }

    // 2. ATX Heading
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const rawText = (headingMatch[2] ?? '').trim();
      const id = slugifyHeading(rawText, slugCounts);
      htmlParts.push(
        `<h${level} id="${escapeHtml(id)}" class="rex-leaf-h${level}">${renderInline(rawText)}</h${level}>`,
      );
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (HR_RE.test(line)) {
      htmlParts.push('<hr class="rex-leaf-hr" />');
      i++;
      continue;
    }

    // 4. Blockquote / GitHub Alert
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const bq = BLOCKQUOTE_RE.exec(lines[i]);
        if (!bq) break;
        quoteLines.push(bq[1]);
        i++;
      }
      const firstNonEmptyIdx = quoteLines.findIndex((l) => l.trim().length > 0);
      const alertMatch = firstNonEmptyIdx !== -1 ? ALERT_TAG_RE.exec(quoteLines[firstNonEmptyIdx].trim()) : null;
      if (alertMatch) {
        const kind = alertMatch[1].toLowerCase();
        const title = ALERT_TITLES[kind] ?? alertMatch[1];
        const bodyLines = quoteLines.slice(firstNonEmptyIdx + 1);
        const bodyHtml = renderBlocks(bodyLines, slugCounts);
        htmlParts.push(
          `<div class="rex-leaf-alert rex-leaf-alert-${kind}" data-alert="${kind}" role="note">` +
            `<div class="rex-leaf-alert-title">${escapeHtml(title)}</div>` +
            `<div class="rex-leaf-alert-body">${bodyHtml}</div>` +
            `</div>`,
        );
      } else {
        htmlParts.push(`<blockquote class="rex-leaf-blockquote">${renderBlocks(quoteLines, slugCounts)}</blockquote>`);
      }
      continue;
    }

    // 5. GFM Table
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]);
      const aligns = parseTableAlignments(lines[i + 1]) ?? [];
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i];
        if (!rowLine.trim() || !rowLine.includes('|')) break;
        if (FENCE_OPEN_RE.test(rowLine) || HEADING_RE.test(rowLine) || BLOCKQUOTE_RE.test(rowLine)) break;
        bodyRows.push(splitTableRow(rowLine));
        i++;
      }

      const alignAttr = (colIdx: number): string => {
        const a = aligns[colIdx];
        return a ? ` style="text-align:${a}"` : '';
      };

      const theadHtml =
        '<thead><tr>' +
        headers.map((cell, cIdx) => `<th${alignAttr(cIdx)}>${renderInline(cell)}</th>`).join('') +
        '</tr></thead>';

      const tbodyHtml =
        '<tbody>' +
        bodyRows
          .map(
            (row) =>
              '<tr>' +
              headers
                .map((_, cIdx) => `<td${alignAttr(cIdx)}>${renderInline(row[cIdx] ?? '')}</td>`)
                .join('') +
              '</tr>',
          )
          .join('') +
        '</tbody>';

      htmlParts.push(
        `<div class="rex-leaf-table-wrap"><table class="rex-leaf-table">${theadHtml}${tbodyHtml}</table></div>`,
      );
      continue;
    }

    // 6. Unordered / Ordered / Task List
    if (UL_ITEM_RE.test(line) || OL_ITEM_RE.test(line)) {
      const { html, nextIdx } = parseListBlock(lines, i, slugCounts);
      htmlParts.push(html);
      i = nextIdx;
      continue;
    }

    // 7. Paragraph
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && !isBlockStarter(lines, i)) {
      paraLines.push(lines[i]);
      i++;
    }
    htmlParts.push(`<p>${renderInline(paraLines.join('\n'))}</p>`);
  }

  return htmlParts.join('\n');
}

/**
 * Render GitHub-Flavored Markdown to sanitized, XSS-safe HTML.
 */
export function renderMarkdownHtml(md: string): string {
  if (!md) return '';
  const normalized = md.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const slugCounts = new Map<string, number>();
  return renderBlocks(lines, slugCounts);
}
