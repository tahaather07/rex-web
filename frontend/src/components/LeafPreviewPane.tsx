import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  BookOpen,
  Check,
  ChevronRight,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  FileCode2,
  FileImage,
  FileText,
  Folder,
  Globe,
  Link2,
  Loader2,
  Monitor,
  RefreshCw,
  Search,
  Smartphone,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { DirEntry, ListDirResult, PreviewTarget, TerminalPort } from '../rex/types';
import type { RexControlClient } from '../rex/controlClient';
import { downloadTerminalFile } from '../rex/bytesStream';
import { buildPortProxyUrl, buildWebProxyUrl } from '../rex/api';
import {
  classifyPreviewFile,
  renderMarkdownHtml,
  type PreviewFileKind,
} from '../rex/markdownRenderer';
import { Tooltip } from './Tooltip';

export interface LeafPreviewPaneProps {
  open: boolean;
  target: PreviewTarget;
  hostId: string;
  hostLabel: string;
  sessionId: string;
  blockId: string;
  initialPwd?: string;
  ports: TerminalPort[];
  gatewayUrl: string;
  authToken: string;
  directEndpoint?: string;
  control: RexControlClient;
  isMobile: boolean;
  widthPx: number;
  onResizeWidth: (nextPx: number) => void;
  onChangeTarget: (next: PreviewTarget) => void;
  onClose: () => void;
}

interface LoadedFileState {
  path: string;
  name: string;
  size: number;
  modifiedAt: string;
  kind: PreviewFileKind;
  bytes: Uint8Array;
  textContent: string | null;
}

const MIN_WIDTH_PX = 320;
const MAX_WIDTH_PX = 920;

function isHtmlArtifact(name: string): boolean {
  return /\.(?:html|htm)$/i.test(name);
}

function isSvgArtifact(name: string): boolean {
  return /\.svg$/i.test(name);
}

function isSheetArtifact(name: string): boolean {
  return /\.(?:csv|tsv)$/i.test(name);
}

function parseDelimitedTable(text: string, delimiter: ',' | '\t', maxRows = 500): {
  rows: string[][];
  truncated: boolean;
} {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let truncated = false;
  const len = text.length;

  for (let i = 0; i < len; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((c) => c.length > 0)) {
        rows.push(row);
        if (rows.length >= maxRows) {
          truncated = i + 1 < len;
          break;
        }
      }
      row = [];
    } else {
      field += ch;
    }
  }
  if (!truncated && (field.length > 0 || row.length > 0)) {
    row.push(field);
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  return { rows, truncated };
}

function joinRemotePath(dir: string, name: string): string {
  const cleanName = name.replace(/^\/+/, '');
  if (!dir) return cleanName;
  if (dir === '/') return `/${cleanName}`;
  return `${dir.replace(/\/+$/, '')}/${cleanName}`;
}

function parentRemotePath(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  if (!trimmed || trimmed === '/') return '/';
  const idx = trimmed.lastIndexOf('/');
  if (idx === 0) return '/';
  if (idx > 0) return trimmed.slice(0, idx);
  return '.';
}

function resolveRelativeRemotePath(currentFilePath: string, relHref: string): string {
  const cleanRel = relHref.split('#')[0].split('?')[0];
  if (!cleanRel) return currentFilePath;
  if (cleanRel.startsWith('/')) return cleanRel;
  const baseDir = parentRemotePath(currentFilePath);
  const baseParts = baseDir.split('/').filter(Boolean);
  const relParts = cleanRel.split('/');
  const leadingSlash = baseDir.startsWith('/');
  for (const part of relParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      baseParts.pop();
    } else {
      baseParts.push(part);
    }
  }
  return (leadingSlash ? '/' : '') + baseParts.join('/');
}

function buildBreadcrumbs(dirPath: string, home?: string): Array<{ label: string; path: string }> {
  if (!dirPath) return [];
  const normDir = dirPath.length > 1 ? dirPath.replace(/\/+$/, '') : dirPath;
  const normHome = home && home.length > 1 ? home.replace(/\/+$/, '') : home;

  if (normHome && (normDir === normHome || normDir.startsWith(`${normHome}/`))) {
    const rest = normDir.slice(normHome.length).split('/').filter(Boolean);
    const crumbs: Array<{ label: string; path: string }> = [{ label: '~', path: normHome }];
    let acc = normHome;
    for (const seg of rest) {
      acc = `${acc}/${seg}`;
      crumbs.push({ label: seg, path: acc });
    }
    return crumbs;
  }

  if (normDir.startsWith('/')) {
    const segs = normDir.split('/').filter(Boolean);
    const crumbs: Array<{ label: string; path: string }> = [{ label: '/', path: '/' }];
    let acc = '';
    for (const seg of segs) {
      acc += `/${seg}`;
      crumbs.push({ label: seg, path: acc });
    }
    return crumbs;
  }

  const segs = normDir.split('/').filter(Boolean);
  const crumbs: Array<{ label: string; path: string }> = [];
  let acc = '';
  for (const seg of segs) {
    acc = acc ? `${acc}/${seg}` : seg;
    crumbs.push({ label: seg, path: acc });
  }
  return crumbs;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function guessMimeType(filename: string, kind: PreviewFileKind): string {
  const ext = (filename.split('.').pop() ?? '').toLowerCase();
  if (kind === 'pdf' || ext === 'pdf') return 'application/pdf';
  if (kind === 'image') {
    switch (ext) {
      case 'png':
        return 'image/png';
      case 'jpg':
      case 'jpeg':
      case 'jfif':
        return 'image/jpeg';
      case 'gif':
        return 'image/gif';
      case 'webp':
        return 'image/webp';
      case 'svg':
        return 'image/svg+xml';
      case 'avif':
        return 'image/avif';
      case 'bmp':
        return 'image/bmp';
      case 'ico':
        return 'image/x-icon';
      default:
        return 'image/*';
    }
  }
  if (kind === 'markdown' || kind === 'code') return 'text/plain;charset=utf-8';
  return 'application/octet-stream';
}

function resolvePreviewWebUrl(
  rawInput: string,
  opts: {
    isDirect: boolean;
    useProxy: boolean;
    gatewayUrl: string;
    hostId: string;
    authToken: string;
  },
): { resolvedUrl: string; externalUrl: string; detectedPort?: number } {
  const trimmed = rawInput.trim();
  if (!trimmed) return { resolvedUrl: '', externalUrl: '' };

  const buildLoopbackUrl = (port: number, tail: string): { resolvedUrl: string; externalUrl: string } => {
    const hashIdx = tail.indexOf('#');
    const pathAndQuery = hashIdx >= 0 ? tail.slice(0, hashIdx) : tail;
    const hash = hashIdx >= 0 ? tail.slice(hashIdx) : '';
    const directLoopback = `http://localhost:${port}${pathAndQuery}${hash}`;
    if (opts.isDirect) {
      return { resolvedUrl: directLoopback, externalUrl: directLoopback };
    }
    const proxied = `${buildPortProxyUrl(opts.gatewayUrl, opts.hostId, port, opts.authToken, pathAndQuery || undefined)}${hash}`;
    return { resolvedUrl: proxied, externalUrl: proxied };
  };

  // Shorthand `:3000` or `:3000/subpath`
  const shortPortMatch = /^:(\d{1,5})([/?#].*)?$/.exec(trimmed);
  if (shortPortMatch) {
    const port = Number(shortPortMatch[1]);
    const subpath = shortPortMatch[2] ?? '';
    return { ...buildLoopbackUrl(port, subpath), detectedPort: port };
  }

  // Loopback host:port (with or without http(s)://)
  const loopbackMatch =
    /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})([/?#].*)?$/i.exec(
      trimmed,
    );
  if (loopbackMatch) {
    const port = Number(loopbackMatch[1]);
    const subpath = loopbackMatch[2] ?? '';
    return { ...buildLoopbackUrl(port, subpath), detectedPort: port };
  }

  const normalizeExternal = (urlStr: string): { resolvedUrl: string; externalUrl: string } => {
    if (!opts.isDirect && opts.useProxy) {
      return {
        resolvedUrl: buildWebProxyUrl(opts.gatewayUrl, urlStr, opts.authToken),
        externalUrl: urlStr,
      };
    }
    return { resolvedUrl: urlStr, externalUrl: urlStr };
  };

  if (/^https?:\/\//i.test(trimmed)) {
    return normalizeExternal(trimmed);
  }

  // Bare domain like `google.com` or `docs.vite.dev/guide`
  if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}([:/?#].*)?$/.test(trimmed)) {
    return normalizeExternal(`https://${trimmed}`);
  }

  return { resolvedUrl: trimmed, externalUrl: trimmed };
}

function EntryIcon({ entry }: { entry: DirEntry }) {
  if (!entry.file) {
    return <Folder size={15} strokeWidth={1.75} className="rex-leaf-icon-folder" />;
  }
  const kind = classifyPreviewFile(entry.name);
  switch (kind) {
    case 'markdown':
      return <FileText size={15} strokeWidth={1.75} className="rex-leaf-icon-md" />;
    case 'image':
      return <FileImage size={15} strokeWidth={1.75} className="rex-leaf-icon-img" />;
    case 'pdf':
      return <FileText size={15} strokeWidth={1.75} className="rex-leaf-icon-pdf" />;
    case 'code':
      return <FileCode2 size={15} strokeWidth={1.75} className="rex-leaf-icon-code" />;
    default:
      return <File size={15} strokeWidth={1.75} className="rex-leaf-icon-bin" />;
  }
}

function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => false);
  }
  return Promise.resolve(false);
}

export const LeafPreviewPane: React.FC<LeafPreviewPaneProps> = ({
  open,
  target,
  hostId,
  hostLabel,
  sessionId,
  blockId,
  initialPwd,
  ports,
  gatewayUrl,
  authToken,
  directEndpoint,
  control,
  isMobile,
  widthPx,
  onResizeWidth,
  onChangeTarget,
  onClose,
}) => {
  const isWebMode = target.kind === 'web';
  const isDirectMode = Boolean(directEndpoint?.trim() || control.isDirect());

  // Remember last visited directory & web URL across mode switches
  const [lastDirPath, setLastDirPath] = useState<string>(
    target.kind === 'files' && target.path ? target.path : initialPwd ?? '',
  );
  const [lastWebTarget, setLastWebTarget] = useState<{ url: string; port?: number }>(() =>
    target.kind === 'web'
      ? { url: target.url, port: target.port }
      : {
          url: ports[0] ? `http://localhost:${ports[0].port}` : '',
          port: ports[0]?.port,
        },
  );

  // Resize drag state
  const [isResizing, setIsResizing] = useState(false);

  // Directory browser state
  const [dirResult, setDirResult] = useState<ListDirResult | null>(null);
  const [dirLoading, setDirLoading] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);
  const [pathDraft, setPathDraft] = useState<string>('');
  const [filterText, setFilterText] = useState('');
  const [showHidden, setShowHidden] = useState(false);
  const [dirRefreshNonce, setDirRefreshNonce] = useState(0);
  const dirReqIdRef = useRef(0);

  // File reader state
  const [fileState, setFileState] = useState<LoadedFileState | null>(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [fileProgress, setFileProgress] = useState<{ loaded: number; total: number } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [mdViewMode, setMdViewMode] = useState<'rendered' | 'raw'>('rendered');
  const [artifactViewMode, setArtifactViewMode] = useState<'preview' | 'source'>('preview');
  const [artifactViewport, setArtifactViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [copiedContents, setCopiedContents] = useState(false);
  const [imageZoom, setImageZoom] = useState<number | 'fit'>('fit');
  const [fileRefreshNonce, setFileRefreshNonce] = useState(0);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const fileReqIdRef = useRef(0);
  const proseRef = useRef<HTMLDivElement | null>(null);

  // Web preview state
  const [urlDraft, setUrlDraft] = useState<string>(() =>
    target.kind === 'web'
      ? target.url || (target.port ? `http://localhost:${target.port}` : '')
      : '',
  );
  const [viewportMode, setViewportMode] = useState<'desktop' | 'phone'>('desktop');
  const [useWebProxy, setUseWebProxy] = useState(true);
  const [iframeKey, setIframeKey] = useState(0);

  // Sync URL bar when user clicks links or submits forms inside a proxied page
  useEffect(() => {
    if (!open || target.kind !== 'web') return;
    const onMessage = (e: MessageEvent) => {
      const data = e.data as { type?: string; url?: string } | null;
      if (data && data.type === 'rex-leaf-nav' && typeof data.url === 'string') {
        setUrlDraft(data.url);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [open, target.kind]);

  // Keep remembered state synced with target changes
  useEffect(() => {
    if (target.kind === 'files' && target.path) {
      setLastDirPath(target.path);
    } else if (target.kind === 'file' && target.path) {
      setLastDirPath(parentRemotePath(target.path));
    } else if (target.kind === 'web') {
      const display = target.url || (target.port ? `http://localhost:${target.port}` : '');
      setLastWebTarget({ url: display, port: target.port });
      setUrlDraft(display);
    }
  }, [target]);

  // Directory loading effect
  const activeDirQuery =
    target.kind === 'files' ? target.path || initialPwd || lastDirPath || undefined : undefined;

  useEffect(() => {
    if (!open || target.kind !== 'files' || !sessionId || !blockId) return;
    const reqId = ++dirReqIdRef.current;
    setDirLoading(true);
    setDirError(null);

    void control
      .listDir(sessionId, blockId, activeDirQuery, true)
      .then((res) => {
        if (dirReqIdRef.current !== reqId) return;
        setDirResult(res);
        setPathDraft(res.path || activeDirQuery || '');
        if (res.path) setLastDirPath(res.path);
      })
      .catch((err) => {
        if (dirReqIdRef.current !== reqId) return;
        setDirError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (dirReqIdRef.current === reqId) setDirLoading(false);
      });
  }, [open, target.kind, activeDirQuery, sessionId, blockId, control, dirRefreshNonce]);

  // File downloading effect
  const activeFilePath = target.kind === 'file' ? target.path : null;

  useEffect(() => {
    if (!open || !activeFilePath || !sessionId || !blockId) return;
    const reqId = ++fileReqIdRef.current;
    setFileLoading(true);
    setFileError(null);
    setFileProgress(null);
    setImageZoom('fit');
    setCopiedContents(false);

    void downloadTerminalFile({
      hostId,
      sessionId,
      blockId,
      path: activeFilePath,
      gatewayUrl,
      authToken,
      control,
      directEndpoint,
      onProgress: (loaded, total) => {
        if (fileReqIdRef.current === reqId) {
          setFileProgress({ loaded, total });
        }
      },
    })
      .then(({ bytes, meta }) => {
        if (fileReqIdRef.current !== reqId) return;
        const name = meta.name || activeFilePath.split('/').pop() || activeFilePath;
        const kind = classifyPreviewFile(name);
        let textContent: string | null = null;
        if (kind === 'markdown' || kind === 'code' || isSvgArtifact(name)) {
          textContent = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        }
        setFileState({
          path: meta.path || activeFilePath,
          name,
          size: typeof meta.size === 'number' ? meta.size : bytes.byteLength,
          modifiedAt: meta.modified_at || '',
          kind,
          bytes,
          textContent,
        });
      })
      .catch((err) => {
        if (fileReqIdRef.current !== reqId) return;
        setFileError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (fileReqIdRef.current === reqId) {
          setFileLoading(false);
          setFileProgress(null);
        }
      });
  }, [
    open,
    activeFilePath,
    hostId,
    sessionId,
    blockId,
    gatewayUrl,
    authToken,
    control,
    directEndpoint,
    fileRefreshNonce,
  ]);

  // Managed Blob URL lifecycle for image & PDF previews (always revokes on change/unmount)
  useEffect(() => {
    if (!open || !fileState || (fileState.kind !== 'image' && fileState.kind !== 'pdf')) {
      setBlobUrl(null);
      return;
    }
    const mime = guessMimeType(fileState.name, fileState.kind);
    const bytesCopy = new Uint8Array(fileState.bytes.byteLength);
    bytesCopy.set(fileState.bytes);
    const url = URL.createObjectURL(new Blob([bytesCopy], { type: mime }));
    setBlobUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [open, fileState]);

  // Desktop left-edge resize handle dragging
  const handleResizePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (isMobile) return;
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = widthPx;
      setIsResizing(true);

      const onMove = (ev: PointerEvent) => {
        const delta = startX - ev.clientX;
        const next = Math.max(MIN_WIDTH_PX, Math.min(MAX_WIDTH_PX, Math.round(startWidth + delta)));
        onResizeWidth(next);
      };

      const onEnd = () => {
        setIsResizing(false);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onEnd);
        window.removeEventListener('pointercancel', onEnd);
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onEnd);
      window.addEventListener('pointercancel', onEnd);
    },
    [isMobile, widthPx, onResizeWidth],
  );

  // Resolved web preview URL
  const activeWebInput =
    target.kind === 'web'
      ? target.url || (target.port ? `http://localhost:${target.port}` : '')
      : '';

  const { resolvedUrl: resolvedWebUrl, externalUrl: externalWebUrl, detectedPort } = useMemo(
    () =>
      resolvePreviewWebUrl(activeWebInput, {
        isDirect: isDirectMode,
        useProxy: useWebProxy,
        gatewayUrl,
        hostId,
        authToken,
      }),
    [activeWebInput, isDirectMode, useWebProxy, gatewayUrl, hostId, authToken],
  );

  const activeWebPort = target.kind === 'web' ? target.port ?? detectedPort : undefined;

  // Filtered & sorted directory entries (directories first, then files, alphabetically)
  const visibleEntries = useMemo(() => {
    const entries = dirResult?.entries ?? [];
    const q = filterText.trim().toLowerCase();
    return entries
      .filter((entry) => {
        if (!showHidden && entry.name.startsWith('.')) return false;
        if (q && !entry.name.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => {
        const aIsFile = Boolean(a.file);
        const bIsFile = Boolean(b.file);
        if (aIsFile !== bIsFile) return aIsFile ? 1 : -1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
      });
  }, [dirResult, filterText, showHidden]);

  const currentDirPath = dirResult?.path || activeDirQuery || '';
  const breadcrumbs = useMemo(
    () => buildBreadcrumbs(currentDirPath, dirResult?.home),
    [currentDirPath, dirResult?.home],
  );

  // Rendered Markdown HTML
  const renderedMdHtml = useMemo(() => {
    if (!fileState || fileState.kind !== 'markdown' || fileState.textContent === null) return '';
    return renderMarkdownHtml(fileState.textContent);
  }, [fileState]);

  // Numbered code lines (used for code files and raw markdown mode)
  const codeLines = useMemo(() => {
    if (!fileState || fileState.textContent === null) return [];
    return fileState.textContent.replace(/\r\n?/g, '\n').split('\n');
  }, [fileState]);

  // Actions
  const handleSwitchMode = (mode: 'files' | 'web') => {
    if (mode === 'files') {
      if (target.kind === 'files' || target.kind === 'file') return;
      onChangeTarget({ kind: 'files', path: lastDirPath || initialPwd || undefined });
    } else {
      if (target.kind === 'web') return;
      const fallbackPort = lastWebTarget.port ?? ports[0]?.port;
      const fallbackUrl =
        lastWebTarget.url || (fallbackPort ? `http://localhost:${fallbackPort}` : '');
      onChangeTarget({ kind: 'web', url: fallbackUrl, port: fallbackPort });
    }
  };

  const handleRefresh = () => {
    if (target.kind === 'files') {
      setDirRefreshNonce((n) => n + 1);
    } else if (target.kind === 'file') {
      setFileRefreshNonce((n) => n + 1);
    } else {
      setIframeKey((k) => k + 1);
    }
  };

  const handleOpenExternal = () => {
    const dest = externalWebUrl || resolvedWebUrl;
    if (!dest) return;
    window.open(dest, '_blank', 'noopener,noreferrer');
  };

  const handlePathSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const next = pathDraft.trim();
    if (!next) return;
    onChangeTarget({ kind: 'files', path: next });
  };

  const handleUpDir = () => {
    if (!currentDirPath || currentDirPath === '/') return;
    onChangeTarget({ kind: 'files', path: parentRemotePath(currentDirPath) });
  };

  const handleSelectEntry = (entry: DirEntry) => {
    const fullPath = joinRemotePath(currentDirPath, entry.name);
    if (entry.file) {
      onChangeTarget({ kind: 'file', path: fullPath });
    } else {
      setFilterText('');
      onChangeTarget({ kind: 'files', path: fullPath });
    }
  };

  const handleCopyFileContents = async () => {
    if (!fileState?.textContent) return;
    const ok = await copyToClipboard(fileState.textContent);
    if (ok) {
      setCopiedContents(true);
      window.setTimeout(() => setCopiedContents(false), 1600);
    }
  };

  const handleLocalDownload = () => {
    if (!fileState) return;
    const mime = guessMimeType(fileState.name, fileState.kind);
    const bytesCopy = new Uint8Array(fileState.bytes.byteLength);
    bytesCopy.set(fileState.bytes);
    const url = URL.createObjectURL(new Blob([bytesCopy], { type: mime }));
    const a = document.createElement('a');
    a.href = url;
    a.download = fileState.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleProseClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const targetEl = e.target as HTMLElement | null;
    if (!targetEl) return;

    // 1. Copy code block button
    const copyBtn = targetEl.closest<HTMLButtonElement>('[data-copy-code="true"]');
    if (copyBtn) {
      e.preventDefault();
      const block = copyBtn.closest('.rex-leaf-codeblock');
      const codeEl = block?.querySelector('pre code');
      const rawCode = codeEl?.textContent ?? '';
      void copyToClipboard(rawCode).then((ok) => {
        if (!ok) return;
        const prev = copyBtn.textContent;
        copyBtn.textContent = 'Copied';
        copyBtn.classList.add('copied');
        window.setTimeout(() => {
          copyBtn.textContent = prev || 'Copy';
          copyBtn.classList.remove('copied');
        }, 1500);
      });
      return;
    }

    // 2. Relative/anchor links inside markdown
    const anchor = targetEl.closest<HTMLAnchorElement>('a.rex-leaf-link');
    if (anchor) {
      const href = anchor.getAttribute('href') ?? '';
      if (href.startsWith('#')) {
        e.preventDefault();
        const id = href.slice(1);
        const dest = proseRef.current?.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`);
        dest?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      if (!/^(?:https?:|mailto:)/i.test(href) && fileState) {
        e.preventDefault();
        const nextPath = resolveRelativeRemotePath(fileState.path, href);
        onChangeTarget({ kind: 'file', path: nextPath });
      }
    }
  };

  const handleSelectPort = (port: number) => {
    const displayUrl = `http://localhost:${port}`;
    setUrlDraft(displayUrl);
    onChangeTarget({ kind: 'web', url: displayUrl, port });
  };

  const handleUrlSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = urlDraft.trim();
    if (!trimmed) return;
    const { detectedPort: port } = resolvePreviewWebUrl(trimmed, {
      isDirect: isDirectMode,
      useProxy: useWebProxy,
      gatewayUrl,
      hostId,
      authToken,
    });
    onChangeTarget({ kind: 'web', url: trimmed, port });
    setIframeKey((k) => k + 1);
  };

  if (!open) return null;

  const isHtmlFile = Boolean(fileState && isHtmlArtifact(fileState.name));
  const isSvgFile = Boolean(fileState && isSvgArtifact(fileState.name));
  const isSheetFile = Boolean(fileState && isSheetArtifact(fileState.name));
  const parsedSheet = useMemo(() => {
    if (!fileState || !isSheetFile || fileState.textContent === null) return null;
    const delim: ',' | '\t' = /\.tsv$/i.test(fileState.name) ? '\t' : ',';
    return parseDelimitedTable(fileState.textContent, delim);
  }, [fileState, isSheetFile]);

  const panelStyle: React.CSSProperties = isMobile
    ? { width: '100%' }
    : { width: `${Math.max(MIN_WIDTH_PX, Math.min(MAX_WIDTH_PX, widthPx))}px` };

  return (
    <aside
      className={`rex-leaf-pane${isMobile ? ' is-mobile' : ''}${isResizing ? ' is-resizing' : ''}`}
      style={panelStyle}
      aria-label="Leaf Preview Pane"
    >
      <style>{LEAF_PREVIEW_STYLES}</style>

      {!isMobile && (
        <div
          className={`rex-leaf-resize-handle${isResizing ? ' active' : ''}`}
          onPointerDown={handleResizePointerDown}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize preview pane"
        />
      )}

      {/* Top Header */}
      <header className="rex-leaf-header">
        <div className="rex-leaf-seg" role="tablist" aria-label="Preview mode">
          <button
            type="button"
            role="tab"
            aria-selected={!isWebMode}
            className={`rex-leaf-seg-btn${!isWebMode ? ' active' : ''}`}
            onClick={() => handleSwitchMode('files')}
          >
            <FileText size={13} strokeWidth={1.85} />
            <span>Files &amp; Docs</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={isWebMode}
            className={`rex-leaf-seg-btn${isWebMode ? ' active' : ''}`}
            onClick={() => handleSwitchMode('web')}
          >
            <Globe size={13} strokeWidth={1.85} />
            <span>Web Preview</span>
          </button>
        </div>

        <div className="rex-leaf-header-actions">
          <Tooltip label="Refresh" description={`Reload ${isWebMode ? 'preview' : 'remote view'}`} side="bottom">
            <button
              type="button"
              className="rex-leaf-icon-btn"
              aria-label="Refresh"
              onClick={handleRefresh}
            >
              <RefreshCw size={14} strokeWidth={1.8} />
            </button>
          </Tooltip>

          {isWebMode && (
            <Tooltip
              label="Open External"
              description={externalWebUrl || resolvedWebUrl || 'Enter a URL first'}
              side="bottom"
            >
              <button
                type="button"
                className="rex-leaf-icon-btn"
                aria-label="Open in new tab"
                disabled={!resolvedWebUrl}
                onClick={handleOpenExternal}
              >
                <ExternalLink size={14} strokeWidth={1.8} />
              </button>
            </Tooltip>
          )}

          <Tooltip label="Close Preview" side="bottom">
            <button
              type="button"
              className="rex-leaf-icon-btn"
              aria-label="Close Preview"
              onClick={onClose}
            >
              <X size={15} strokeWidth={1.8} />
            </button>
          </Tooltip>
        </div>
      </header>

      {/* ============================================================
          MODE 1A: FILES & DOCS — DIRECTORY BROWSER
         ============================================================ */}
      {target.kind === 'files' && (
        <div className="rex-leaf-body">
          {/* Breadcrumbs */}
          {breadcrumbs.length > 0 && (
            <nav className="rex-leaf-breadcrumbs" aria-label="Directory breadcrumbs">
              {breadcrumbs.map((crumb, idx) => (
                <React.Fragment key={crumb.path}>
                  {idx > 0 && <ChevronRight size={12} className="rex-leaf-crumb-sep" />}
                  <button
                    type="button"
                    className={`rex-leaf-crumb${idx === breadcrumbs.length - 1 ? ' current' : ''}`}
                    onClick={() => onChangeTarget({ kind: 'files', path: crumb.path })}
                  >
                    {crumb.label}
                  </button>
                </React.Fragment>
              ))}
            </nav>
          )}

          {/* Path Bar + Up + Filter + Hidden Toggle */}
          <div className="rex-leaf-toolbar">
            <Tooltip label="Parent Folder" description="Go up one directory (..)" side="bottom">
              <button
                type="button"
                className="rex-leaf-icon-btn"
                aria-label="Parent folder"
                disabled={!currentDirPath || currentDirPath === '/'}
                onClick={handleUpDir}
              >
                <ArrowUp size={14} strokeWidth={1.85} />
              </button>
            </Tooltip>

            <form className="rex-leaf-path-form" onSubmit={handlePathSubmit}>
              <input
                type="text"
                className="rex-leaf-input rex-leaf-path-input"
                value={pathDraft}
                onChange={(e) => setPathDraft(e.target.value)}
                placeholder={`/path/on/${hostLabel || 'host'}`}
                aria-label="Directory path"
                spellCheck={false}
              />
            </form>
          </div>

          <div className="rex-leaf-filter-row">
            <div className="rex-leaf-search-wrap">
              <Search size={13} className="rex-leaf-search-icon" />
              <input
                type="text"
                className="rex-leaf-input rex-leaf-search-input"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="Filter files & folders..."
                aria-label="Filter entries"
                spellCheck={false}
              />
              {filterText && (
                <button
                  type="button"
                  className="rex-leaf-search-clear"
                  aria-label="Clear filter"
                  onClick={() => setFilterText('')}
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <Tooltip
              label={showHidden ? 'Hide Dotfiles' : 'Show Dotfiles'}
              description={showHidden ? 'Showing hidden files' : 'Hidden files are filtered out'}
              side="bottom"
            >
              <button
                type="button"
                className={`rex-leaf-icon-btn${showHidden ? ' active' : ''}`}
                aria-label="Toggle hidden files"
                aria-pressed={showHidden}
                onClick={() => setShowHidden((v) => !v)}
              >
                {showHidden ? <Eye size={14} strokeWidth={1.8} /> : <EyeOff size={14} strokeWidth={1.8} />}
              </button>
            </Tooltip>
          </div>

          {/* Entry List */}
          <div className="rex-leaf-scroll">
            {dirLoading && !dirResult && (
              <div className="rex-leaf-state">
                <Loader2 size={18} className="rex-leaf-spin" />
                <span>Listing {activeDirQuery || 'directory'}…</span>
              </div>
            )}

            {dirError && (
              <div className="rex-leaf-error-card">
                <AlertCircle size={16} />
                <div className="rex-leaf-error-text">
                  <strong>Could not list directory</strong>
                  <span>{dirError}</span>
                </div>
                <button
                  type="button"
                  className="rex-leaf-btn"
                  onClick={() => setDirRefreshNonce((n) => n + 1)}
                >
                  Retry
                </button>
              </div>
            )}

            {!dirError && dirResult && visibleEntries.length === 0 && (
              <div className="rex-leaf-state">
                <span>
                  {filterText
                    ? `No entries matching "${filterText}"`
                    : showHidden
                      ? 'This folder is empty.'
                      : 'No visible files. Toggle hidden files to inspect dotfiles.'}
                </span>
              </div>
            )}

            {!dirError && visibleEntries.length > 0 && (
              <ul className="rex-leaf-list" role="list">
                {visibleEntries.map((entry) => {
                  const kind = entry.file ? classifyPreviewFile(entry.name) : null;
                  return (
                    <li key={`${entry.file ? 'f' : 'd'}:${entry.name}`}>
                      <button
                        type="button"
                        className="rex-leaf-entry"
                        onClick={() => handleSelectEntry(entry)}
                      >
                        <EntryIcon entry={entry} />
                        <span className="rex-leaf-entry-name">{entry.name}</span>
                        {entry.symlink && (
                          <span className="rex-leaf-badge rex-leaf-badge-symlink" title="Symbolic link">
                            <Link2 size={10} />
                          </span>
                        )}
                        {kind && kind !== 'binary' && (
                          <span className={`rex-leaf-badge rex-leaf-badge-${kind}`}>{kind}</span>
                        )}
                        {!entry.file && <ChevronRight size={13} className="rex-leaf-entry-chev" />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}

            {dirResult?.truncated && (
              <div className="rex-leaf-truncated">
                Directory listing truncated by host; narrow via path or filter.
              </div>
            )}
          </div>
        </div>
      )}

      {/* ============================================================
          MODE 1B: FILES & DOCS — READER VIEW
         ============================================================ */}
      {target.kind === 'file' && (
        <div className="rex-leaf-body">
          <div className="rex-leaf-reader-bar">
            <Tooltip label="Back to Folder" description={parentRemotePath(target.path)} side="bottom">
              <button
                type="button"
                className="rex-leaf-icon-btn"
                aria-label="Back to folder"
                onClick={() => onChangeTarget({ kind: 'files', path: parentRemotePath(target.path) })}
              >
                <ArrowLeft size={14} strokeWidth={1.85} />
              </button>
            </Tooltip>

            <div className="rex-leaf-reader-meta" title={fileState?.path || target.path}>
              <span className="rex-leaf-reader-name">
                {fileState?.name || target.path.split('/').pop() || target.path}
              </span>
              {fileState && (
                <span className="rex-leaf-reader-size">{formatFileSize(fileState.size)}</span>
              )}
            </div>

            <div className="rex-leaf-reader-actions">
              {(isHtmlFile || isSvgFile || isSheetFile) && (
                <div className="rex-leaf-mini-seg" role="group" aria-label="Artifact view mode">
                  <Tooltip label={isSheetFile ? 'Sheet View' : 'Live Preview'} side="bottom">
                    <button
                      type="button"
                      className={`rex-leaf-mini-seg-btn${artifactViewMode === 'preview' ? ' active' : ''}`}
                      onClick={() => setArtifactViewMode('preview')}
                      aria-label="Preview mode"
                    >
                      <Eye size={12} />
                    </button>
                  </Tooltip>
                  <Tooltip label="Raw Source" side="bottom">
                    <button
                      type="button"
                      className={`rex-leaf-mini-seg-btn${artifactViewMode === 'source' ? ' active' : ''}`}
                      onClick={() => setArtifactViewMode('source')}
                      aria-label="Source mode"
                    >
                      <Code2 size={12} />
                    </button>
                  </Tooltip>
                </div>
              )}

              {isHtmlFile && artifactViewMode === 'preview' && (
                <div className="rex-leaf-mini-seg" role="group" aria-label="Artifact viewport">
                  <Tooltip label="Desktop Width" side="bottom">
                    <button
                      type="button"
                      className={`rex-leaf-mini-seg-btn${artifactViewport === 'desktop' ? ' active' : ''}`}
                      onClick={() => setArtifactViewport('desktop')}
                      aria-label="Desktop viewport"
                    >
                      <Monitor size={12} />
                    </button>
                  </Tooltip>
                  <Tooltip label="Mobile Width (390px)" side="bottom">
                    <button
                      type="button"
                      className={`rex-leaf-mini-seg-btn${artifactViewport === 'mobile' ? ' active' : ''}`}
                      onClick={() => setArtifactViewport('mobile')}
                      aria-label="Mobile viewport"
                    >
                      <Smartphone size={12} />
                    </button>
                  </Tooltip>
                </div>
              )}

              {fileState?.kind === 'markdown' && (
                <div className="rex-leaf-mini-seg" role="group" aria-label="Markdown view mode">
                  <Tooltip label="Rendered Markdown" side="bottom">
                    <button
                      type="button"
                      className={`rex-leaf-mini-seg-btn${mdViewMode === 'rendered' ? ' active' : ''}`}
                      onClick={() => setMdViewMode('rendered')}
                      aria-label="Rendered view"
                    >
                      <BookOpen size={12} />
                    </button>
                  </Tooltip>
                  <Tooltip label="Raw Source" side="bottom">
                    <button
                      type="button"
                      className={`rex-leaf-mini-seg-btn${mdViewMode === 'raw' ? ' active' : ''}`}
                      onClick={() => setMdViewMode('raw')}
                      aria-label="Raw view"
                    >
                      <Code2 size={12} />
                    </button>
                  </Tooltip>
                </div>
              )}

              {fileState?.textContent !== null && fileState?.textContent !== undefined && (
                <Tooltip label={copiedContents ? 'Copied!' : 'Copy Contents'} side="bottom">
                  <button
                    type="button"
                    className={`rex-leaf-icon-btn${copiedContents ? ' active' : ''}`}
                    aria-label="Copy file contents"
                    onClick={() => void handleCopyFileContents()}
                  >
                    {copiedContents ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                </Tooltip>
              )}

              {fileState && (
                <Tooltip label="Download File" description="Save to local machine" side="bottom">
                  <button
                    type="button"
                    className="rex-leaf-icon-btn"
                    aria-label="Download file"
                    onClick={handleLocalDownload}
                  >
                    <Download size={14} strokeWidth={1.8} />
                  </button>
                </Tooltip>
              )}
            </div>
          </div>

          <div className="rex-leaf-scroll rex-leaf-reader-body">
            {fileLoading && (
              <div className="rex-leaf-state">
                <Loader2 size={18} className="rex-leaf-spin" />
                <span>
                  Downloading {target.path.split('/').pop()}…
                  {fileProgress && fileProgress.total > 0
                    ? ` (${Math.min(100, Math.round((fileProgress.loaded / fileProgress.total) * 100))}%)`
                    : ''}
                </span>
              </div>
            )}

            {!fileLoading && fileError && (
              <div className="rex-leaf-error-card">
                <AlertCircle size={16} />
                <div className="rex-leaf-error-text">
                  <strong>Could not open file</strong>
                  <span>{fileError}</span>
                </div>
                <button
                  type="button"
                  className="rex-leaf-btn"
                  onClick={() => setFileRefreshNonce((n) => n + 1)}
                >
                  Retry
                </button>
              </div>
            )}

            {/* Markdown: Rendered */}
            {!fileLoading && !fileError && fileState?.kind === 'markdown' && mdViewMode === 'rendered' && (
              <div
                ref={proseRef}
                className="rex-leaf-prose"
                onClick={handleProseClick}
                dangerouslySetInnerHTML={{ __html: renderedMdHtml }}
              />
            )}

            {/* HTML Artifact: Sandboxed Preview (no allow-same-origin) */}
            {!fileLoading &&
              !fileError &&
              isHtmlFile &&
              artifactViewMode === 'preview' &&
              fileState?.textContent !== null &&
              fileState?.textContent !== undefined && (
                <div className="rex-leaf-artifact-frame-wrap">
                  <iframe
                    className={`rex-leaf-artifact-iframe${artifactViewport === 'mobile' ? ' is-mobile' : ''}`}
                    title={fileState.name}
                    sandbox="allow-scripts"
                    srcDoc={fileState.textContent}
                  />
                </div>
              )}

            {/* CSV / TSV Sheet Grid Preview */}
            {!fileLoading &&
              !fileError &&
              isSheetFile &&
              artifactViewMode === 'preview' &&
              parsedSheet && (
                <div className="rex-leaf-sheet-wrap">
                  <div className="rex-leaf-code-view-bar">
                    <span className="rex-leaf-code-view-meta">
                      {parsedSheet.rows.length} {parsedSheet.rows.length === 1 ? 'row' : 'rows'}
                      {parsedSheet.truncated ? ' (capped at 500)' : ''}
                    </span>
                  </div>
                  <table className="rex-leaf-sheet-table">
                    {parsedSheet.rows.length > 0 && (
                      <thead>
                        <tr>
                          {parsedSheet.rows[0].map((cell, ci) => (
                            <th key={ci}>{cell}</th>
                          ))}
                        </tr>
                      </thead>
                    )}
                    <tbody>
                      {parsedSheet.rows.slice(1).map((r, ri) => (
                        <tr key={ri}>
                          {r.map((cell, ci) => (
                            <td key={ci} title={cell}>
                              {cell}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

            {/* Code or Markdown Raw or Artifact Source */}
            {!fileLoading &&
              !fileError &&
              fileState &&
              ((fileState.kind === 'code' &&
                !((isHtmlFile || isSheetFile) && artifactViewMode === 'preview')) ||
                (isSvgFile && artifactViewMode === 'source') ||
                (fileState.kind === 'markdown' && mdViewMode === 'raw')) && (
                <div className="rex-leaf-code-view">
                  <div className="rex-leaf-code-view-bar">
                    <span className="rex-leaf-code-view-meta">
                      {codeLines.length} {codeLines.length === 1 ? 'line' : 'lines'}
                    </span>
                    <button
                      type="button"
                      className="rex-leaf-btn-subtle"
                      onClick={() => void handleCopyFileContents()}
                    >
                      {copiedContents ? <Check size={12} /> : <Copy size={12} />}
                      <span>{copiedContents ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                  <div className="rex-leaf-code-table" role="region" aria-label="Source code">
                    {codeLines.map((line, idx) => (
                      <div key={idx} className="rex-leaf-code-row">
                        <span className="rex-leaf-code-ln">{idx + 1}</span>
                        <span className="rex-leaf-code-tx">{line || ' '}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

            {/* Image Viewer (hidden when viewing raw SVG source) */}
            {!fileLoading &&
              !fileError &&
              fileState?.kind === 'image' &&
              !(isSvgFile && artifactViewMode === 'source') &&
              blobUrl && (
              <div className="rex-leaf-image-viewer">
                <div className="rex-leaf-image-controls">
                  <button
                    type="button"
                    className="rex-leaf-icon-btn"
                    aria-label="Zoom out"
                    onClick={() =>
                      setImageZoom((z) => {
                        const cur = z === 'fit' ? 100 : z;
                        return Math.max(25, cur - 25);
                      })
                    }
                  >
                    <ZoomOut size={14} />
                  </button>
                  <button
                    type="button"
                    className="rex-leaf-btn-subtle"
                    onClick={() => setImageZoom((z) => (z === 'fit' ? 100 : 'fit'))}
                  >
                    {imageZoom === 'fit' ? 'Fit' : `${imageZoom}%`}
                  </button>
                  <button
                    type="button"
                    className="rex-leaf-icon-btn"
                    aria-label="Zoom in"
                    onClick={() =>
                      setImageZoom((z) => {
                        const cur = z === 'fit' ? 100 : z;
                        return Math.min(300, cur + 25);
                      })
                    }
                  >
                    <ZoomIn size={14} />
                  </button>
                </div>
                <div className="rex-leaf-image-stage">
                  <img
                    src={blobUrl}
                    alt={fileState.name}
                    className={`rex-leaf-preview-img${imageZoom === 'fit' ? ' is-fit' : ''}`}
                    style={
                      imageZoom === 'fit'
                        ? undefined
                        : { width: `${imageZoom}%`, maxWidth: 'none', maxHeight: 'none' }
                    }
                    onClick={() => setImageZoom((z) => (z === 'fit' ? 150 : 'fit'))}
                  />
                </div>
              </div>
            )}

            {/* PDF Viewer */}
            {!fileLoading && !fileError && fileState?.kind === 'pdf' && blobUrl && (
              <iframe
                src={blobUrl}
                title={fileState.name}
                className="rex-leaf-pdf-frame"
                style={isResizing ? { pointerEvents: 'none' } : undefined}
              />
            )}

            {/* Binary File Metadata Card */}
            {!fileLoading && !fileError && fileState?.kind === 'binary' && (
              <div className="rex-leaf-binary-card">
                <div className="rex-leaf-binary-icon">
                  <File size={28} strokeWidth={1.6} />
                </div>
                <div className="rex-leaf-binary-name">{fileState.name}</div>
                <div className="rex-leaf-binary-path">{fileState.path}</div>
                <div className="rex-leaf-binary-meta">
                  <span>{formatFileSize(fileState.size)}</span>
                  {fileState.modifiedAt && <span>Modified {fileState.modifiedAt}</span>}
                </div>
                <button
                  type="button"
                  className="rex-leaf-btn rex-leaf-btn-primary"
                  onClick={handleLocalDownload}
                >
                  <Download size={14} />
                  <span>Download to Local Machine</span>
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ============================================================
          MODE 2: WEB PREVIEW
         ============================================================ */}
      {target.kind === 'web' && (
        <div className="rex-leaf-body">
          {/* Listening Ports Quick-Pills Bar */}
          {ports.length > 0 && (
            <div className="rex-leaf-ports-bar" aria-label="Listening ports">
              <span className="rex-leaf-ports-label">Ports</span>
              <div className="rex-leaf-ports-list">
                {ports.map((p) => {
                  const isActive = activeWebPort === p.port;
                  return (
                    <Tooltip
                      key={`${p.port}-${p.protocol}`}
                      label={`Preview :${p.port}`}
                      description={
                        p.processName
                          ? `${p.processName} (${p.address || 'localhost'}:${p.port})`
                          : `${p.address || 'localhost'}:${p.port}`
                      }
                      side="bottom"
                    >
                      <button
                        type="button"
                        className={`rex-leaf-port-pill${isActive ? ' active' : ''}`}
                        onClick={() => handleSelectPort(p.port)}
                      >
                        <span className="rex-leaf-port-dot" />
                        <span>:{p.port}</span>
                        {p.processName && (
                          <span className="rex-leaf-port-proc">{p.processName}</span>
                        )}
                      </button>
                    </Tooltip>
                  );
                })}
              </div>
            </div>
          )}

          {/* URL Bar + Responsive Viewport Switch */}
          <div className="rex-leaf-web-bar">
            <form className="rex-leaf-url-form" onSubmit={handleUrlSubmit}>
              <Globe size={13} className="rex-leaf-url-icon" />
              <input
                type="text"
                className="rex-leaf-input rex-leaf-url-input"
                value={urlDraft}
                onChange={(e) => setUrlDraft(e.target.value)}
                placeholder="localhost:3000 or https://..."
                aria-label="Preview URL"
                spellCheck={false}
              />
            </form>

            {!isDirectMode && (
              <Tooltip
                label={useWebProxy ? 'Gateway Proxy: On' : 'Gateway Proxy: Off (Direct)'}
                description={
                  useWebProxy
                    ? 'Strips X-Frame-Options so sites like google.com load in the pane'
                    : 'Loads directly in iframe (blocked on sites with X-Frame-Options)'
                }
                side="bottom"
              >
                <button
                  type="button"
                  className={`rex-leaf-btn-subtle${useWebProxy ? ' active' : ''}`}
                  style={{
                    height: 28,
                    padding: '0 8px',
                    fontSize: 11,
                    fontWeight: 560,
                    borderRadius: 7,
                    border: '1px solid var(--rex-border)',
                    background: useWebProxy ? 'var(--rex-accent-soft)' : 'transparent',
                    color: useWebProxy ? 'var(--rex-accent)' : 'var(--rex-txt-2)',
                  }}
                  onClick={() => {
                    setUseWebProxy((v) => !v);
                    setIframeKey((k) => k + 1);
                  }}
                >
                  {useWebProxy ? 'Proxy' : 'Direct'}
                </button>
              </Tooltip>
            )}

            <div className="rex-leaf-mini-seg" role="group" aria-label="Viewport size">
              <Tooltip label="Desktop Viewport (100%)" side="bottom">
                <button
                  type="button"
                  className={`rex-leaf-mini-seg-btn${viewportMode === 'desktop' ? ' active' : ''}`}
                  aria-label="Desktop viewport"
                  onClick={() => setViewportMode('desktop')}
                >
                  <Monitor size={13} />
                </button>
              </Tooltip>
              <Tooltip label="Phone Viewport (390px)" side="bottom">
                <button
                  type="button"
                  className={`rex-leaf-mini-seg-btn${viewportMode === 'phone' ? ' active' : ''}`}
                  aria-label="Phone viewport"
                  onClick={() => setViewportMode('phone')}
                >
                  <Smartphone size={13} />
                </button>
              </Tooltip>
            </div>
          </div>

          {/* Preview Iframe Stage */}
          <div
            className={`rex-leaf-web-stage${viewportMode === 'phone' ? ' is-phone' : ''}`}
          >
            {resolvedWebUrl ? (
              <div className={`rex-leaf-web-frame-wrap${viewportMode === 'phone' ? ' is-phone' : ''}`}>
                <iframe
                  key={iframeKey}
                  src={resolvedWebUrl}
                  title={`Web Preview — ${activeWebInput || hostLabel}`}
                  className="rex-leaf-web-iframe"
                  sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
                  style={isResizing ? { pointerEvents: 'none' } : undefined}
                />
              </div>
            ) : (
              <div className="rex-leaf-state rex-leaf-web-empty">
                <Globe size={24} strokeWidth={1.5} />
                <strong>No preview URL loaded</strong>
                <span>
                  Enter <code>localhost:3000</code>, pick a detected port above, or open any{' '}
                  <code>https://</code> URL.
                </span>
                {ports.length > 0 && (
                  <div className="rex-leaf-web-empty-ports">
                    {ports.slice(0, 4).map((p) => (
                      <button
                        key={p.port}
                        type="button"
                        className="rex-leaf-btn"
                        onClick={() => handleSelectPort(p.port)}
                      >
                        Open :{p.port}
                        {p.processName ? ` (${p.processName})` : ''}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </aside>
  );
};

const LEAF_PREVIEW_STYLES = `
.rex-leaf-pane {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  flex-shrink: 0;
  background: var(--rex-pane-bg-focused);
  color: var(--rex-txt-1);
  border: 1px solid var(--rex-pane-border-focused);
  border-radius: var(--rex-pane-radius);
  box-shadow: var(--rex-pane-shadow-focused);
  font-family: var(--rex-font-sans);
  overflow: hidden;
  user-select: text;
}
.rex-leaf-pane.is-mobile {
  border-radius: 0;
  border-left: none;
  border-right: none;
}
.rex-leaf-pane.is-resizing {
  user-select: none;
}
.rex-leaf-resize-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  left: -4px;
  width: 9px;
  cursor: col-resize;
  z-index: 20;
}
.rex-leaf-resize-handle::after {
  content: '';
  position: absolute;
  top: 12px;
  bottom: 12px;
  left: 4px;
  width: 2px;
  border-radius: 999px;
  background: transparent;
  transition: background var(--rex-dur-fast) ease;
}
.rex-leaf-resize-handle:hover::after,
.rex-leaf-resize-handle.active::after {
  background: var(--rex-divider-hover);
}

/* Header */
.rex-leaf-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  background: var(--rex-pane-header-bg);
  border-bottom: 1px solid var(--rex-border);
  flex-shrink: 0;
}
.rex-leaf-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 9px;
  background: var(--rex-tab-track-bg);
  border: 1px solid var(--rex-tab-track-border);
}
.rex-leaf-seg-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 9px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--rex-txt-2);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background var(--rex-dur-fast) ease, color var(--rex-dur-fast) ease, box-shadow var(--rex-dur-fast) ease;
}
.rex-leaf-seg-btn:hover {
  color: var(--rex-txt-1);
}
.rex-leaf-seg-btn.active {
  background: var(--rex-capsule-active-bg);
  color: var(--rex-txt-1);
  box-shadow: var(--rex-capsule-active-shadow);
}
.rex-leaf-header-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
.rex-leaf-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--rex-txt-2);
  cursor: pointer;
  flex-shrink: 0;
  transition: background var(--rex-dur-fast) ease, color var(--rex-dur-fast) ease;
}
.rex-leaf-icon-btn:hover:not(:disabled) {
  background: var(--rex-pill-hover);
  color: var(--rex-txt-1);
}
.rex-leaf-icon-btn.active {
  background: var(--rex-accent-soft);
  color: var(--rex-accent);
}
.rex-leaf-icon-btn:disabled {
  opacity: 0.35;
  cursor: default;
}

/* Body & Inputs */
.rex-leaf-body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  min-width: 0;
}
.rex-leaf-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
.rex-leaf-input {
  width: 100%;
  height: 28px;
  padding: 0 9px;
  border-radius: 8px;
  border: 1px solid var(--rex-border);
  background: var(--rex-input-bg);
  color: var(--rex-txt-1);
  font-family: var(--rex-font-mono);
  font-size: 11.5px;
  outline: none;
  transition: border-color var(--rex-dur-fast) ease;
}
.rex-leaf-input:focus {
  border-color: var(--rex-accent);
}
.rex-leaf-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 11px;
  border-radius: 8px;
  border: 1px solid var(--rex-border-strong);
  background: var(--rex-card-bg);
  color: var(--rex-txt-1);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.rex-leaf-btn:hover {
  background: var(--rex-pill-hover);
}
.rex-leaf-btn-primary {
  background: var(--rex-accent);
  border-color: transparent;
  color: #ffffff;
}
.rex-leaf-btn-primary:hover {
  background: var(--rex-accent);
  filter: brightness(1.08);
}
.rex-leaf-btn-subtle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--rex-border);
  background: transparent;
  color: var(--rex-txt-2);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}
.rex-leaf-btn-subtle:hover {
  background: var(--rex-pill-hover);
  color: var(--rex-txt-1);
}

/* Breadcrumbs & Directory Bar */
.rex-leaf-breadcrumbs {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 6px 10px 2px;
  overflow-x: auto;
  scrollbar-width: none;
  flex-shrink: 0;
}
.rex-leaf-breadcrumbs::-webkit-scrollbar {
  display: none;
}
.rex-leaf-crumb {
  border: none;
  background: transparent;
  color: var(--rex-txt-2);
  font-family: var(--rex-font-mono);
  font-size: 11px;
  padding: 2px 5px;
  border-radius: 5px;
  cursor: pointer;
  white-space: nowrap;
}
.rex-leaf-crumb:hover {
  background: var(--rex-pill-hover);
  color: var(--rex-txt-1);
}
.rex-leaf-crumb.current {
  color: var(--rex-txt-1);
  font-weight: 600;
}
.rex-leaf-crumb-sep {
  color: var(--rex-txt-3);
  flex-shrink: 0;
}
.rex-leaf-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px 4px;
  flex-shrink: 0;
}
.rex-leaf-path-form {
  flex: 1;
  min-width: 0;
}
.rex-leaf-filter-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px 8px;
  border-bottom: 1px solid var(--rex-border);
  flex-shrink: 0;
}
.rex-leaf-search-wrap {
  position: relative;
  flex: 1;
  min-width: 0;
}
.rex-leaf-search-icon {
  position: absolute;
  left: 8px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--rex-txt-3);
  pointer-events: none;
}
.rex-leaf-search-input {
  padding-left: 26px;
  padding-right: 24px;
  font-family: var(--rex-font-sans);
  font-size: 12px;
}
.rex-leaf-search-clear {
  position: absolute;
  right: 5px;
  top: 50%;
  transform: translateY(-50%);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--rex-txt-3);
  cursor: pointer;
}
.rex-leaf-search-clear:hover {
  color: var(--rex-txt-1);
}

/* Directory List */
.rex-leaf-list {
  list-style: none;
  margin: 0;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.rex-leaf-entry {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--rex-txt-1);
  font-family: var(--rex-font-sans);
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
  transition: background var(--rex-dur-fast) ease;
}
.rex-leaf-entry:hover {
  background: var(--rex-pill-hover);
}
.rex-leaf-entry-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rex-leaf-entry-chev {
  color: var(--rex-txt-3);
  flex-shrink: 0;
}
.rex-leaf-icon-folder { color: var(--rex-accent); flex-shrink: 0; }
.rex-leaf-icon-md { color: #60a5fa; flex-shrink: 0; }
.rex-leaf-icon-img { color: var(--rex-green); flex-shrink: 0; }
.rex-leaf-icon-pdf { color: var(--rex-red); flex-shrink: 0; }
.rex-leaf-icon-code { color: var(--rex-amber); flex-shrink: 0; }
.rex-leaf-icon-bin { color: var(--rex-txt-3); flex-shrink: 0; }

.rex-leaf-badge {
  font-size: 10px;
  font-weight: 500;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--rex-tab-track-bg);
  color: var(--rex-txt-2);
  text-transform: uppercase;
  letter-spacing: 0.03em;
  flex-shrink: 0;
}
.rex-leaf-badge-symlink {
  display: inline-flex;
  align-items: center;
  padding: 2px 4px;
}
.rex-leaf-truncated {
  padding: 8px 12px 14px;
  font-size: 11px;
  color: var(--rex-txt-3);
  text-align: center;
}

/* Reader Bar */
.rex-leaf-reader-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--rex-border);
  background: var(--rex-pane-bg);
  flex-shrink: 0;
}
.rex-leaf-reader-meta {
  display: flex;
  align-items: baseline;
  gap: 7px;
  flex: 1;
  min-width: 0;
}
.rex-leaf-reader-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--rex-txt-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rex-leaf-reader-size {
  font-family: var(--rex-font-mono);
  font-size: 11px;
  color: var(--rex-txt-3);
  flex-shrink: 0;
}
.rex-leaf-reader-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.rex-leaf-mini-seg {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  padding: 2px;
  border-radius: 7px;
  background: var(--rex-tab-track-bg);
  border: 1px solid var(--rex-tab-track-border);
}
.rex-leaf-mini-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 20px;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--rex-txt-2);
  cursor: pointer;
}
.rex-leaf-mini-seg-btn:hover {
  color: var(--rex-txt-1);
}
.rex-leaf-mini-seg-btn.active {
  background: var(--rex-capsule-active-bg);
  color: var(--rex-txt-1);
  box-shadow: var(--rex-capsule-active-shadow);
}

/* States & Errors */
.rex-leaf-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 36px 20px;
  color: var(--rex-txt-2);
  font-size: 12.5px;
  text-align: center;
}
.rex-leaf-error-card {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 12px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid rgba(242, 109, 117, 0.28);
  background: rgba(242, 109, 117, 0.08);
  color: var(--rex-red);
  font-size: 12px;
}
.rex-leaf-error-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1;
  min-width: 0;
}
.rex-leaf-error-text span {
  color: var(--rex-txt-2);
  word-break: break-word;
}
@keyframes rex-leaf-spin-anim {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
.rex-leaf-spin {
  animation: rex-leaf-spin-anim 0.9s linear infinite;
}

/* Markdown Prose */
.rex-leaf-prose {
  padding: 18px 20px 32px;
  font-size: 13.5px;
  line-height: 1.65;
  color: var(--rex-txt-1);
  word-wrap: break-word;
}
.rex-leaf-prose > :first-child { margin-top: 0; }
.rex-leaf-prose h1,
.rex-leaf-prose h2,
.rex-leaf-prose h3,
.rex-leaf-prose h4,
.rex-leaf-prose h5,
.rex-leaf-prose h6 {
  margin: 1.35em 0 0.55em;
  font-weight: 650;
  line-height: 1.3;
  letter-spacing: -0.015em;
  color: var(--rex-txt-1);
}
.rex-leaf-prose h1 {
  font-size: 1.55em;
  padding-bottom: 0.3em;
  border-bottom: 1px solid var(--rex-border);
}
.rex-leaf-prose h2 {
  font-size: 1.3em;
  padding-bottom: 0.25em;
  border-bottom: 1px solid var(--rex-border);
}
.rex-leaf-prose h3 { font-size: 1.12em; }
.rex-leaf-prose h4 { font-size: 1em; }
.rex-leaf-prose h5,
.rex-leaf-prose h6 { font-size: 0.92em; color: var(--rex-txt-2); }
.rex-leaf-prose p { margin: 0.75em 0; }
.rex-leaf-prose a.rex-leaf-link {
  color: var(--rex-accent);
  text-decoration: none;
}
.rex-leaf-prose a.rex-leaf-link:hover {
  text-decoration: underline;
}
.rex-leaf-prose .rex-leaf-inline-code {
  font-family: var(--rex-font-mono);
  font-size: 0.87em;
  padding: 0.14em 0.42em;
  border-radius: 5px;
  background: var(--rex-tab-track-bg);
  border: 1px solid var(--rex-border);
}
.rex-leaf-prose .rex-leaf-hr {
  border: none;
  border-top: 1px solid var(--rex-border);
  margin: 1.5em 0;
}
.rex-leaf-prose .rex-leaf-ul,
.rex-leaf-prose .rex-leaf-ol {
  margin: 0.7em 0;
  padding-left: 1.5em;
}
.rex-leaf-prose li {
  margin: 0.28em 0;
}
.rex-leaf-prose .rex-leaf-task-list {
  list-style: none;
  padding-left: 0.2em;
}
.rex-leaf-prose .rex-leaf-task-label {
  display: inline-flex;
  align-items: flex-start;
  gap: 7px;
}
.rex-leaf-prose .rex-leaf-checkbox {
  margin-top: 4px;
  accent-color: var(--rex-accent);
}
.rex-leaf-prose .rex-leaf-blockquote {
  margin: 0.9em 0;
  padding: 0.25em 0 0.25em 14px;
  border-left: 3px solid var(--rex-border-strong);
  color: var(--rex-txt-2);
}
.rex-leaf-prose .rex-leaf-blockquote > :first-child { margin-top: 0; }
.rex-leaf-prose .rex-leaf-blockquote > :last-child { margin-bottom: 0; }

/* GitHub-Style Alerts */
.rex-leaf-prose .rex-leaf-alert {
  margin: 1em 0;
  padding: 10px 14px;
  border-radius: 9px;
  border-left: 3px solid var(--rex-accent);
  background: var(--rex-accent-soft);
}
.rex-leaf-prose .rex-leaf-alert-title {
  font-size: 11.5px;
  font-weight: 700;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  margin-bottom: 4px;
}
.rex-leaf-prose .rex-leaf-alert-body > :first-child { margin-top: 0; }
.rex-leaf-prose .rex-leaf-alert-body > :last-child { margin-bottom: 0; }
.rex-leaf-prose .rex-leaf-alert-note {
  border-left-color: var(--rex-accent);
  background: color-mix(in srgb, var(--rex-accent) 10%, transparent);
}
.rex-leaf-prose .rex-leaf-alert-note .rex-leaf-alert-title { color: var(--rex-accent); }
.rex-leaf-prose .rex-leaf-alert-tip {
  border-left-color: var(--rex-green);
  background: rgba(52, 211, 153, 0.1);
}
.rex-leaf-prose .rex-leaf-alert-tip .rex-leaf-alert-title { color: var(--rex-green); }
.rex-leaf-prose .rex-leaf-alert-important {
  border-left-color: #a78bfa;
  background: rgba(167, 139, 250, 0.11);
}
.rex-leaf-prose .rex-leaf-alert-important .rex-leaf-alert-title { color: #a78bfa; }
.rex-leaf-prose .rex-leaf-alert-warning {
  border-left-color: var(--rex-amber);
  background: rgba(245, 180, 76, 0.11);
}
.rex-leaf-prose .rex-leaf-alert-warning .rex-leaf-alert-title { color: var(--rex-amber); }
.rex-leaf-prose .rex-leaf-alert-caution {
  border-left-color: var(--rex-red);
  background: rgba(242, 109, 117, 0.11);
}
.rex-leaf-prose .rex-leaf-alert-caution .rex-leaf-alert-title { color: var(--rex-red); }

/* Fenced Code Blocks, Diff & Mermaid */
.rex-leaf-prose .rex-leaf-codeblock {
  margin: 1em 0;
  border-radius: 10px;
  border: 1px solid var(--rex-border);
  background: var(--rex-input-bg);
  overflow: hidden;
}
.rex-leaf-prose .rex-leaf-codeblock-mermaid {
  border-color: color-mix(in srgb, var(--rex-accent) 28%, transparent);
}
.rex-leaf-prose .rex-leaf-codeblock-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 10px;
  background: var(--rex-tab-track-bg);
  border-bottom: 1px solid var(--rex-border);
  font-family: var(--rex-font-mono);
  font-size: 11px;
  color: var(--rex-txt-2);
}
.rex-leaf-prose .rex-leaf-codeblock-mermaid .rex-leaf-codeblock-lang {
  color: var(--rex-accent);
  font-weight: 600;
}
.rex-leaf-prose .rex-leaf-code-copy {
  border: 1px solid var(--rex-border);
  border-radius: 5px;
  background: transparent;
  color: var(--rex-txt-2);
  font-family: var(--rex-font-sans);
  font-size: 11px;
  padding: 1px 7px;
  cursor: pointer;
}
.rex-leaf-prose .rex-leaf-code-copy:hover {
  background: var(--rex-pill-hover);
  color: var(--rex-txt-1);
}
.rex-leaf-prose .rex-leaf-code-copy.copied {
  color: var(--rex-green);
  border-color: rgba(52, 211, 153, 0.35);
}
.rex-leaf-prose .rex-leaf-pre {
  margin: 0;
  padding: 11px 12px;
  overflow-x: auto;
  font-family: var(--rex-font-mono);
  font-size: 12px;
  line-height: 1.55;
}
.rex-leaf-prose .rex-leaf-codeblock-diff .rex-leaf-pre {
  padding: 8px 0;
}
.rex-leaf-prose .rex-leaf-diff-line {
  display: block;
  padding: 0 12px;
}
.rex-leaf-prose .rex-leaf-diff-add {
  color: var(--rex-green);
  background: rgba(52, 211, 153, 0.12);
}
.rex-leaf-prose .rex-leaf-diff-del {
  color: var(--rex-red);
  background: rgba(242, 109, 117, 0.12);
}
.rex-leaf-prose .rex-leaf-diff-hunk {
  color: var(--rex-accent);
  background: color-mix(in srgb, var(--rex-accent) 9%, transparent);
}
.rex-leaf-prose .rex-leaf-diff-meta {
  color: var(--rex-txt-2);
  font-weight: 600;
}

/* GFM Tables */
.rex-leaf-prose .rex-leaf-table-wrap {
  margin: 1em 0;
  overflow-x: auto;
  border-radius: 9px;
  border: 1px solid var(--rex-border);
}
.rex-leaf-prose .rex-leaf-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.rex-leaf-prose .rex-leaf-table th,
.rex-leaf-prose .rex-leaf-table td {
  padding: 7px 11px;
  border-bottom: 1px solid var(--rex-border);
  text-align: left;
}
.rex-leaf-prose .rex-leaf-table th {
  background: var(--rex-tab-track-bg);
  font-weight: 600;
  color: var(--rex-txt-1);
}
.rex-leaf-prose .rex-leaf-table tr:last-child td {
  border-bottom: none;
}
.rex-leaf-prose .rex-leaf-img {
  max-width: 100%;
  border-radius: 8px;
}

/* Numbered Code View */
.rex-leaf-code-view {
  display: flex;
  flex-direction: column;
  min-height: 100%;
}
.rex-leaf-code-view-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 12px;
  border-bottom: 1px solid var(--rex-border);
  font-size: 11px;
  color: var(--rex-txt-3);
}
.rex-leaf-code-table {
  padding: 10px 0 24px;
  font-family: var(--rex-font-mono);
  font-size: 12px;
  line-height: 1.58;
  overflow-x: auto;
}
.rex-leaf-code-row {
  display: flex;
  padding: 0 12px 0 0;
}
.rex-leaf-code-row:hover {
  background: var(--rex-pill-hover);
}
.rex-leaf-code-ln {
  width: 46px;
  padding-right: 12px;
  text-align: right;
  color: var(--rex-txt-3);
  user-select: none;
  flex-shrink: 0;
}
.rex-leaf-code-tx {
  white-space: pre;
  color: var(--rex-txt-1);
}

/* Image & PDF Viewers */
.rex-leaf-image-viewer {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.rex-leaf-image-controls {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--rex-border);
}
.rex-leaf-image-stage {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  background-image:
    linear-gradient(45deg, var(--rex-tab-track-bg) 25%, transparent 25%),
    linear-gradient(-45deg, var(--rex-tab-track-bg) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, var(--rex-tab-track-bg) 75%),
    linear-gradient(-45deg, transparent 75%, var(--rex-tab-track-bg) 75%);
  background-size: 16px 16px;
  background-position: 0 0, 0 8px, 8px -8px, -8px 0;
}
.rex-leaf-preview-img {
  border-radius: 6px;
  cursor: zoom-in;
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.32);
}
.rex-leaf-preview-img.is-fit {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
}
.rex-leaf-pdf-frame {
  width: 100%;
  height: 100%;
  border: none;
  background: #ffffff;
}

/* Binary Metadata Card */
.rex-leaf-binary-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  margin: 28px auto;
  max-width: 320px;
  padding: 24px 20px;
  border-radius: 14px;
  border: 1px solid var(--rex-border);
  background: var(--rex-card-bg);
  text-align: center;
}
.rex-leaf-binary-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 52px;
  height: 52px;
  border-radius: 14px;
  background: var(--rex-tab-track-bg);
  color: var(--rex-txt-2);
}
.rex-leaf-binary-name {
  font-size: 14px;
  font-weight: 600;
  word-break: break-word;
}
.rex-leaf-binary-path {
  font-family: var(--rex-font-mono);
  font-size: 11px;
  color: var(--rex-txt-3);
  word-break: break-all;
}
.rex-leaf-binary-meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px 14px;
  font-size: 11.5px;
  color: var(--rex-txt-2);
  margin-bottom: 4px;
}

/* Web Preview */
.rex-leaf-ports-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--rex-border);
  background: var(--rex-pane-bg);
  flex-shrink: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.rex-leaf-ports-bar::-webkit-scrollbar {
  display: none;
}
.rex-leaf-ports-label {
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--rex-txt-3);
  flex-shrink: 0;
}
.rex-leaf-ports-list {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.rex-leaf-port-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  border: 1px solid var(--rex-border);
  background: var(--rex-tab-track-bg);
  color: var(--rex-txt-2);
  font-family: var(--rex-font-mono);
  font-size: 11px;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--rex-dur-fast) ease, border-color var(--rex-dur-fast) ease, color var(--rex-dur-fast) ease;
}
.rex-leaf-port-pill:hover {
  background: var(--rex-pill-hover);
  color: var(--rex-txt-1);
}
.rex-leaf-port-pill.active {
  background: var(--rex-accent-soft);
  border-color: color-mix(in srgb, var(--rex-accent) 36%, transparent);
  color: var(--rex-txt-1);
}
.rex-leaf-port-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--rex-green);
}
.rex-leaf-port-proc {
  color: var(--rex-txt-3);
  font-family: var(--rex-font-sans);
  font-size: 10.5px;
}
.rex-leaf-web-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--rex-border);
  flex-shrink: 0;
}
.rex-leaf-url-form {
  position: relative;
  flex: 1;
  min-width: 0;
}
.rex-leaf-url-icon {
  position: absolute;
  left: 8px;
  top: 50%;
  transform: translateY(-50%);
  color: var(--rex-txt-3);
  pointer-events: none;
}
.rex-leaf-url-input {
  padding-left: 26px;
}
.rex-leaf-web-stage {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--rex-canvas-bg);
  overflow: auto;
}
.rex-leaf-web-stage.is-phone {
  align-items: center;
  justify-content: flex-start;
  padding: 16px;
}
.rex-leaf-web-frame-wrap {
  flex: 1;
  width: 100%;
  height: 100%;
  min-height: 0;
  display: flex;
}
.rex-leaf-web-frame-wrap.is-phone {
  flex: 0 0 auto;
  width: 390px;
  max-width: 100%;
  height: min(844px, 100%);
  min-height: 540px;
  border-radius: 26px;
  border: 6px solid var(--rex-card-bg);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.45), 0 0 0 1px var(--rex-border-strong);
  overflow: hidden;
}
.rex-leaf-web-iframe {
  width: 100%;
  height: 100%;
  border: none;
  background: #ffffff;
}
.rex-leaf-web-empty code {
  font-family: var(--rex-font-mono);
  font-size: 11.5px;
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--rex-tab-track-bg);
}
.rex-leaf-web-empty-ports {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
  margin-top: 8px;
}
`;
