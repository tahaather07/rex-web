// @ts-ignore - bun:test types are provided at runtime by Bun
import { describe, expect, test } from 'bun:test';
import { classifyPreviewFile, renderMarkdownHtml, sanitizeUrl } from './markdownRenderer';

describe('renderMarkdownHtml', () => {
  test('renders ATX headings h1-h6 with anchor IDs and deduplication', () => {
    const md = [
      '# Hello World',
      '## Section `Two`',
      '### Hello World',
      '###### Deepest Heading!',
    ].join('\n\n');
    const html = renderMarkdownHtml(md);

    expect(html).toContain('<h1 id="hello-world" class="rex-leaf-h1">Hello World</h1>');
    expect(html).toContain(
      '<h2 id="section-two" class="rex-leaf-h2">Section <code class="rex-leaf-inline-code">Two</code></h2>',
    );
    expect(html).toContain('<h3 id="hello-world-1" class="rex-leaf-h3">Hello World</h3>');
    expect(html).toContain('<h6 id="deepest-heading" class="rex-leaf-h6">Deepest Heading!</h6>');
  });

  test('renders inline formatting while preserving snake_case identifiers', () => {
    const md = 'Mix **bold**, __also bold__, *italic*, _ital_, ~~gone~~, `code_here`, and foo_bar_baz.';
    const html = renderMarkdownHtml(md);

    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<strong>also bold</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('<em>ital</em>');
    expect(html).toContain('<del>gone</del>');
    expect(html).toContain('<code class="rex-leaf-inline-code">code_here</code>');
    expect(html).toContain('foo_bar_baz');
    expect(html).not.toContain('<em>bar</em>');
  });

  test('renders GFM tables with column alignments and inline formatting', () => {
    const md = [
      '| Name | Count | Status |',
      '| :--- | :---: | ---: |',
      '| **Alpha** | 42 | `ok` |',
      '| Beta \\| 2 | 7 | done |',
    ].join('\n');
    const html = renderMarkdownHtml(md);

    expect(html).toContain('<table class="rex-leaf-table">');
    expect(html).toContain('<th style="text-align:left">Name</th>');
    expect(html).toContain('<th style="text-align:center">Count</th>');
    expect(html).toContain('<th style="text-align:right">Status</th>');
    expect(html).toContain('<td style="text-align:left"><strong>Alpha</strong></td>');
    expect(html).toContain('<td style="text-align:center">42</td>');
    expect(html).toContain('<td style="text-align:right"><code class="rex-leaf-inline-code">ok</code></td>');
    expect(html).toContain('<td style="text-align:left">Beta | 2</td>');
  });

  test('renders unordered, ordered, nested, and task lists', () => {
    const md = [
      '- [x] Ship Leaf Preview',
      '- [ ] Add dark polish',
      '  - Nested item',
      '',
      '3. Third step',
      '4. Fourth step',
    ].join('\n');
    const html = renderMarkdownHtml(md);

    expect(html).toContain('class="rex-leaf-ul rex-leaf-task-list"');
    expect(html).toContain('<input type="checkbox" class="rex-leaf-checkbox" disabled checked />');
    expect(html).toContain('<span>Ship Leaf Preview</span>');
    expect(html).toContain('<input type="checkbox" class="rex-leaf-checkbox" disabled />');
    expect(html).toContain('<span>Add dark polish</span>');
    expect(html).toContain('<li>Nested item</li>');
    expect(html).toContain('<ol class="rex-leaf-ol" start="3">');
    expect(html).toContain('<li>Third step</li>');
    expect(html).toContain('<li>Fourth step</li>');
  });

  test('renders fenced code blocks with language label, copy button, mermaid, and diff highlighting', () => {
    const md = [
      '```ts',
      'const x = 1 < 2;',
      '```',
      '',
      '```mermaid',
      'flowchart LR',
      '  A --> B',
      '```',
      '',
      '```diff',
      '--- a/app.ts',
      '+++ b/app.ts',
      '@@ -1,2 +1,2 @@',
      '-const oldVal = 1;',
      '+const newVal = 2;',
      ' const unchanged = true;',
      '```',
    ].join('\n');
    const html = renderMarkdownHtml(md);

    expect(html).toContain('data-lang="ts"');
    expect(html).toContain('data-copy-code="true"');
    expect(html).toContain('const x = 1 &lt; 2;');

    expect(html).toContain('rex-leaf-codeblock-mermaid');
    expect(html).toContain('data-mermaid="true"');
    expect(html).toContain('mermaid diagram');

    expect(html).toContain('rex-leaf-codeblock-diff');
    expect(html).toContain('<span class="rex-leaf-diff-line rex-leaf-diff-meta">--- a/app.ts</span>');
    expect(html).toContain('<span class="rex-leaf-diff-line rex-leaf-diff-meta">+++ b/app.ts</span>');
    expect(html).toContain('<span class="rex-leaf-diff-line rex-leaf-diff-hunk">@@ -1,2 +1,2 @@</span>');
    expect(html).toContain('<span class="rex-leaf-diff-line rex-leaf-diff-del">-const oldVal = 1;</span>');
    expect(html).toContain('<span class="rex-leaf-diff-line rex-leaf-diff-add">+const newVal = 2;</span>');
  });

  test('renders blockquotes and GitHub-style alerts', () => {
    const md = [
      '> Regular quote with **bold**',
      '',
      '> [!NOTE]',
      '> Useful background info.',
      '',
      '> [!TIP]',
      '> Keyboard shortcut hint.',
      '',
      '> [!IMPORTANT]',
      '> Critical requirement.',
      '',
      '> [!WARNING]',
      '> Watch out for latency.',
      '',
      '> [!CAUTION]',
      '> Destructive operation.',
    ].join('\n');
    const html = renderMarkdownHtml(md);

    expect(html).toContain('<blockquote class="rex-leaf-blockquote"><p>Regular quote with <strong>bold</strong></p></blockquote>');
    for (const [kind, title] of [
      ['note', 'Note'],
      ['tip', 'Tip'],
      ['important', 'Important'],
      ['warning', 'Warning'],
      ['caution', 'Caution'],
    ]) {
      expect(html).toContain(`rex-leaf-alert-${kind}`);
      expect(html).toContain(`data-alert="${kind}"`);
      expect(html).toContain(`<div class="rex-leaf-alert-title">${title}</div>`);
    }
  });

  test('renders links, images, and horizontal rules safely', () => {
    const md = [
      'Visit [Rex](https://example.com/rex "Rex Home") or [local](./docs/guide.md).',
      '',
      '![Logo](https://example.com/logo.png)',
      '![Tiny](data:image/png;base64,iVBORw0KGgo=)',
      '',
      '---',
    ].join('\n');
    const html = renderMarkdownHtml(md);

    expect(html).toContain(
      '<a class="rex-leaf-link" href="https://example.com/rex" title="Rex Home" target="_blank" rel="noopener noreferrer">Rex</a>',
    );
    expect(html).toContain('<a class="rex-leaf-link" href="./docs/guide.md">local</a>');
    expect(html).toContain('<img class="rex-leaf-img" src="https://example.com/logo.png" alt="Logo" loading="lazy" />');
    expect(html).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(html).toContain('<hr class="rex-leaf-hr" />');
  });

  test('sanitizes XSS payloads: raw HTML, scripts, javascript: URLs, and unsafe data: URLs', () => {
    const md = [
      '<script>alert("xss")</script>',
      '<img src="x" onerror="alert(1)" />',
      '[Click me](javascript:alert(1))',
      '[MixedCase](JaVaScRiPt:alert(2))',
      '[ControlChar](<JaVa\tScRiPt:alert(2)>)',
      '[Data link](data:text/html,<script>alert(3)</script>)',
      '[Data png link](data:image/png;base64,iVBORw0KGgo=)',
      '![SVG XSS](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+)',
    ].join('\n\n');
    const html = renderMarkdownHtml(md);

    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot; /&gt;');
    expect(html).not.toMatch(/<img[^>]*onerror/i);
    expect(html).not.toMatch(/href="[^"]*javascript:/i);
    expect(html).not.toMatch(/href="[^"]*data:/i);
    expect(html).not.toContain('data:image/svg+xml');
    expect(html).toContain('<span class="rex-leaf-link-blocked">Click me</span>');
    expect(html).toContain('<span class="rex-leaf-link-blocked">MixedCase</span>');
    expect(html).toContain('<span class="rex-leaf-link-blocked">ControlChar</span>');
    expect(html).toContain('<span class="rex-leaf-link-blocked">Data link</span>');
    expect(html).toContain('<span class="rex-leaf-link-blocked">Data png link</span>');
    expect(html).toContain('<span class="rex-leaf-img-blocked">SVG XSS</span>');

    expect(sanitizeUrl('javascript:alert(1)', 'link')).toBeNull();
    expect(sanitizeUrl('JaVa\tScRiPt:alert(1)', 'link')).toBeNull();
    expect(sanitizeUrl('data:image/png;base64,AAAA', 'link')).toBeNull();
    expect(sanitizeUrl('data:image/png;base64,AAAA', 'image')).toBe('data:image/png;base64,AAAA');
    expect(sanitizeUrl('data:image/svg+xml;base64,AAAA', 'image')).toBeNull();
  });
});

describe('classifyPreviewFile', () => {
  test('classifies markdown, images, pdf, code, and binary files accurately', () => {
    expect(classifyPreviewFile('README.md')).toBe('markdown');
    expect(classifyPreviewFile('/home/dev/docs/design.MDX')).toBe('markdown');
    expect(classifyPreviewFile('diagram.png')).toBe('image');
    expect(classifyPreviewFile('photo.WEBP')).toBe('image');
    expect(classifyPreviewFile('icon.svg')).toBe('image');
    expect(classifyPreviewFile('report.pdf')).toBe('pdf');
    expect(classifyPreviewFile('src/App.tsx')).toBe('code');
    expect(classifyPreviewFile('Dockerfile')).toBe('code');
    expect(classifyPreviewFile('.env.local')).toBe('code');
    expect(classifyPreviewFile('Makefile')).toBe('code');
    expect(classifyPreviewFile('archive.tar.gz')).toBe('binary');
    expect(classifyPreviewFile('bundle.wasm')).toBe('binary');
    expect(classifyPreviewFile('unknown_binary')).toBe('binary');
  });
});
