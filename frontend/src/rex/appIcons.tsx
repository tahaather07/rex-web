import React from 'react';
import {
  Container,
  GitBranch,
  Laptop,
  Monitor,
  Server,
  Sparkles,
  Terminal,
  Triangle,
  Zap,
} from 'lucide-react';

export interface AppVisual {
  bg: string;
  fg: string;
  label: string;
  glyph: React.ReactNode;
}

/**
 * Matches the colorful rounded-square app badges seen in Rex for macOS & iOS:
 * Claude Code (warm terracotta/orange), Codex/OpenAI, Gemini, Neovim (teal/cyan),
 * Docker (blue), Git (emerald), Vite (violet), Vercel (black/white), Shell (graphite).
 */
export function resolveBlockVisual(title?: string, processName?: string): AppVisual {
  const s = `${title || ''} ${processName || ''}`.toLowerCase();

  if (s.includes('claude')) {
    return {
      bg: '#d97757',
      fg: '#ffffff',
      label: 'Claude Code',
      glyph: <Sparkles size={11} strokeWidth={2.2} />,
    };
  }
  if (s.includes('codex') || s.includes('openai')) {
    return {
      bg: '#23262d',
      fg: '#f4f4f5',
      label: 'Codex',
      glyph: <Sparkles size={11} strokeWidth={2} />,
    };
  }
  if (s.includes('gemini')) {
    return {
      bg: '#3b82f6',
      fg: '#ffffff',
      label: 'Gemini',
      glyph: <Sparkles size={11} strokeWidth={2.2} />,
    };
  }
  if (s.includes('nvim') || s.includes('neovim') || s.includes('vim')) {
    return {
      bg: '#0ea5e9',
      fg: '#ffffff',
      label: 'Neovim',
      glyph: <span style={{ fontWeight: 700, fontSize: 10, lineHeight: 1 }}>N</span>,
    };
  }
  if (s.includes('docker') || s.includes('compose') || s.includes('k9s') || s.includes('kubectl')) {
    return {
      bg: '#2563eb',
      fg: '#ffffff',
      label: 'Docker',
      glyph: <Container size={11} strokeWidth={2} />,
    };
  }
  if (s.includes('git') || s.includes('lazygit')) {
    return {
      bg: '#22c55e',
      fg: '#ffffff',
      label: 'Git',
      glyph: <GitBranch size={11} strokeWidth={2.2} />,
    };
  }
  if (s.includes('vite') || s.includes('turbo') || s.includes('bun')) {
    return {
      bg: '#8b5cf6',
      fg: '#ffffff',
      label: 'Dev',
      glyph: <Zap size={11} strokeWidth={2.2} />,
    };
  }
  if (s.includes('vercel') || s.includes('vc ')) {
    return {
      bg: '#18181b',
      fg: '#ffffff',
      label: 'Vercel',
      glyph: <Triangle size={10} fill="currentColor" strokeWidth={1.8} />,
    };
  }
  return {
    bg: '#32363f',
    fg: '#e4e4e7',
    label: 'Shell',
    glyph: <Terminal size={11} strokeWidth={2} />,
  };
}

export function HostIcon({ icon, size = 13 }: { icon?: string; size?: number }) {
  if (icon === 'desktop') return <Monitor size={size} strokeWidth={1.7} />;
  if (icon === 'laptop') return <Laptop size={size} strokeWidth={1.7} />;
  return <Server size={size} strokeWidth={1.7} />;
}

export function shortenPath(pwd?: string): string {
  if (!pwd) return '';
  return pwd
    .replace(/^\/home\/[^/]+/, '~')
    .replace(/^\/Users\/[^/]+/, '~')
    .replace(/^[A-Za-z]:\\Users\\[^\\]+/, '~')
    .replace(/\\/g, '/');
}
