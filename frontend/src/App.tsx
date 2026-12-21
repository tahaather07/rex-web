import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  ChevronLeft,
  ClipboardList,
  Columns2,
  Plus,
  Rows2,
  Server,
  X,
} from 'lucide-react';

import { STORAGE_KEYS, getInitialGatewayUrl } from './config';
import {
  deleteHost,
  detectLocalGateway,
  discoverTailscaleViaApi,
  fetchAuthStatus,
  fetchBatteries,
  fetchHosts,
  fetchLimits,
  fetchTailscaleDevices,
  loginGateway,
  saveHost,
} from './rex/api';
import { RexControlClient, resolveWindowTitle } from './rex/controlClient';
import {
  getLocalDeviceInfo,
  hydrateClipboardHistory,
  recordClipboardEntry,
} from './rex/clipboardStore';
import { HostIcon, resolveBlockVisual, shortenPath } from './rex/appIcons';
import { haptic, isHapticsEnabled, setHapticsEnabled } from './rex/haptics';
import { detectIsMac } from './rex/keyRouting';
import type { LocalEchoMode } from './rex/localEcho';
import { DEFAULT_THEME, THEME_CHROME_COLOR, isThemeName, nextTheme, type ThemeName } from './rex/themes';
import {
  encodeTermKey,
  type LatchState,
  type ModifierLatch,
  type TermInput,
} from './rex/termKeys';
import type {
  AppConnectionMode,
  HostBattery,
  HostConfig,
  HostLimitsReport,
  PreviewTarget,
  RexEventEnvelope,
  RexHostRuntime,
  SessionSummary,
  SessionView,
  TailscaleDevice,
  TailscaleDiscoveryResponse,
  TerminalBlockMeta,
  TerminalPort,
  WindowView,
} from './rex/types';
import { useKeyboardInset } from './hooks/useKeyboardInset';
import { Sidebar, type ActiveTarget } from './components/Sidebar';
import { TopTabBar } from './components/TopTabBar';
import { SplitLayout, collectWindowBlocks } from './components/SplitLayout';
import { MobileAccessoryBar } from './components/MobileAccessoryBar';
import { MobileHome } from './components/MobileHome';
import { CommandPalette } from './components/CommandPalette';
import { HostsModal } from './components/HostsModal';
import { LoginScreen, type DirectConnectOptions } from './components/LoginScreen';
import { ClipboardModal } from './components/ClipboardModal';
import { LeafPreviewPane } from './components/LeafPreviewPane';
import { LimitsPage } from './components/LimitsPage';
import { ToastBar, type ToastItem } from './components/ToastBar';

const MOBILE_BREAKPOINT = 768;
const MAX_MOUNTED_WINDOWS = 12;

function getSavedAppMode(): AppConnectionMode | null {
  const saved = localStorage.getItem(STORAGE_KEYS.appMode);
  if (saved === 'direct' || saved === 'gateway') return saved;
  return null;
}

function resolveDirectEndpoint(
  host: HostConfig,
  appMode: AppConnectionMode,
  directFallbackIds: Record<string, true>,
): string | undefined {
  if (appMode === 'direct' || host.connectionMode === 'direct') {
    const ep = host.endpoint.trim();
    return ep || undefined;
  }
  if (directFallbackIds[host.id]) return undefined;
  const tsUrl = host.tailscale_rex_url?.trim();
  if (tsUrl && /^(https?|wss?):\/\//i.test(tsUrl)) {
    return tsUrl;
  }
  if (
    host.connection_kind === 'tailscale-native' &&
    /^(https?|wss?):\/\//i.test(host.endpoint.trim())
  ) {
    return host.endpoint.trim();
  }
  return undefined;
}

function normalizeDirectEndpoint(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let normalized = trimmed;
  if (/^https:\/\//i.test(normalized)) {
    normalized = `wss://${normalized.slice('https://'.length)}`;
  } else if (/^http:\/\//i.test(normalized)) {
    normalized = `ws://${normalized.slice('http://'.length)}`;
  } else if (!/^wss?:\/\//i.test(normalized)) {
    normalized = `wss://${normalized}`;
  }
  return normalized.replace(/\/api\/(?:control|data)$/i, '').replace(/\/+$/, '');
}

function inferDirectHostLabel(endpoint: string, explicitLabel?: string): string {
  const trimmed = explicitLabel?.trim();
  if (trimmed) return trimmed;
  const withoutProto = endpoint.replace(/^(?:wss?|https?):\/\//i, '');
  const hostPart = withoutProto.split(/[/:]/)[0] || withoutProto;
  const firstLabel = hostPart.split('.')[0] || hostPart;
  const cleaned = firstLabel.replace(/^rex[-_]/i, '').trim();
  return cleaned || hostPart || 'Rex Machine';
}

function makeDirectHostId(endpoint: string, label?: string): string {
  const base = (endpoint || label || 'host')
    .toLowerCase()
    .replace(/^(?:wss?|https?):\/\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `direct-${base || Date.now()}`;
}

function loadDirectHosts(): HostConfig[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.directHosts);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is HostConfig =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as HostConfig).id === 'string' &&
        typeof (item as HostConfig).endpoint === 'string',
    );
  } catch {
    return [];
  }
}

function saveDirectHosts(list: HostConfig[]): void {
  try {
    localStorage.setItem(STORAGE_KEYS.directHosts, JSON.stringify(list));
  } catch {
    // Ignore storage quota errors
  }
}

function tailscaleDeviceToDirectHost(dev: TailscaleDevice): HostConfig | null {
  const rawEndpoint =
    dev.tailscale_rex_url || dev.endpoint || (dev.dns_name ? `wss://${dev.dns_name}` : '');
  const endpoint = normalizeDirectEndpoint(rawEndpoint);
  if (!endpoint) return null;
  return {
    id: dev.id || makeDirectHostId(endpoint, dev.label),
    label: dev.label || inferDirectHostLabel(endpoint),
    icon: dev.icon || 'server',
    platform: dev.platform || 'linux',
    transport: endpoint.startsWith('ws://') ? 'ws' : 'wss',
    endpoint,
    source: 'tailscale',
    connectionMode: 'direct',
    connection_kind: 'tailscale-native',
    tailscale_rex_url: endpoint,
    tailscale: {
      ip: dev.ip,
      dns_name: dev.dns_name,
      os: dev.os,
      online: dev.online,
      last_seen: dev.last_seen,
      rex_detected: dev.rex_detected,
      is_self: dev.is_self,
    },
  };
}

function mergeDiscoveredDirectHosts(
  existing: HostConfig[],
  devices: TailscaleDevice[],
): HostConfig[] {
  const discoveredHosts = devices
    .filter((d) => d.rex_detected)
    .map(tailscaleDeviceToDirectHost)
    .filter((h): h is HostConfig => Boolean(h));

  const discoveredById = new Map<string, HostConfig>();
  const discoveredByEndpoint = new Map<string, HostConfig>();
  for (const h of discoveredHosts) {
    discoveredById.set(h.id, h);
    discoveredByEndpoint.set(h.endpoint.toLowerCase(), h);
  }

  const merged: HostConfig[] = [];
  const seenIds = new Set<string>();
  const seenEndpoints = new Set<string>();

  for (const prev of existing) {
    const epKey = prev.endpoint.toLowerCase();
    const updated = discoveredById.get(prev.id) || discoveredByEndpoint.get(epKey);
    if (updated) {
      const combined: HostConfig =
        prev.source === 'manual'
          ? {
              ...updated,
              id: prev.id,
              label: prev.label || updated.label,
              icon: prev.icon || updated.icon,
              platform: prev.platform || updated.platform,
              source: 'manual',
            }
          : updated;
      merged.push(combined);
      seenIds.add(combined.id);
      seenEndpoints.add(combined.endpoint.toLowerCase());
    } else if (prev.source !== 'tailscale') {
      merged.push(prev);
      seenIds.add(prev.id);
      seenEndpoints.add(epKey);
    }
  }

  for (const h of discoveredHosts) {
    const epKey = h.endpoint.toLowerCase();
    if (seenIds.has(h.id) || seenEndpoints.has(epKey)) continue;
    merged.push(h);
    seenIds.add(h.id);
    seenEndpoints.add(epKey);
  }

  return merged;
}

function cycleLatchState(state: LatchState): LatchState {
  if (state === 'off') return 'once';
  if (state === 'once') return 'lock';
  return 'off';
}

function targetKey(t: ActiveTarget): string {
  return `${t.hostId}:${t.sessionId}:${t.windowId}`;
}

function getInitialTheme(): ThemeName {
  const saved = localStorage.getItem(STORAGE_KEYS.theme);
  if (isThemeName(saved)) return saved;
  return DEFAULT_THEME;
}

function getInitialLocalEcho(): LocalEchoMode {
  const saved = localStorage.getItem(STORAGE_KEYS.localEcho);
  if (saved === 'auto' || saved === 'on' || saved === 'off') return saved;
  return 'auto';
}

function getInitialFontSize(): number {
  const saved = Number(localStorage.getItem(STORAGE_KEYS.fontSize));
  if (Number.isFinite(saved) && saved >= 9 && saved <= 24) return Math.round(saved);
  return typeof window !== 'undefined' && window.innerWidth < MOBILE_BREAKPOINT ? 12 : 13;
}

function getInitialSidebarOpen(): boolean {
  const saved = localStorage.getItem(STORAGE_KEYS.sidebarOpen);
  if (saved === 'false') return false;
  return true;
}

function getWindowTitle(win: WindowView, blockMeta: Record<string, TerminalBlockMeta>): {
  title: string;
  pwd: string;
  processName?: string;
} {
  const blocks = collectWindowBlocks(win);
  const primary = blocks.find((b) => b.block_id === win.focused_block_id) || blocks[0];
  const meta = primary ? blockMeta[primary.block_id] : undefined;
  const title = resolveWindowTitle(win, primary, meta);
  return {
    title,
    pwd: shortenPath(meta?.pwd),
    processName: meta?.processName,
  };
}

function findFirstAvailableTarget(runtimes: RexHostRuntime[]): ActiveTarget | null {
  for (const rt of runtimes) {
    for (const sess of rt.sessions) {
      const view = rt.views[sess.session_id];
      const windows = view?.windows || [];
      if (!windows.length) continue;
      const preferred =
        windows.find((w) => w.window_id === view.active_window_id) || windows[0];
      if (preferred) {
        return {
          hostId: rt.host.id,
          sessionId: sess.session_id,
          windowId: preferred.window_id,
        };
      }
    }
  }
  return null;
}

function targetExists(
  runtimesMap: Record<string, RexHostRuntime>,
  target: ActiveTarget | null,
): boolean {
  if (!target) return false;
  const rt = runtimesMap[target.hostId];
  if (!rt) return false;
  const view = rt.views[target.sessionId];
  if (!view || !Array.isArray(view.windows)) return false;
  return view.windows.some((w) => w.window_id === target.windowId);
}

export default function App() {
  // Connection mode, gateway & auth state
  const [gatewayUrl, setGatewayUrl] = useState<string>(() => getInitialGatewayUrl());
  const [appMode, setAppMode] = useState<AppConnectionMode>(() => getSavedAppMode() ?? 'direct');
  const [modeResolved, setModeResolved] = useState<boolean>(() => getSavedAppMode() !== null);
  const [tailscaleApiKey, setTailscaleApiKey] = useState<string>(
    () => localStorage.getItem(STORAGE_KEYS.tailscaleApiKey) || '',
  );
  const [authToken, setAuthToken] = useState<string>(
    () => localStorage.getItem(STORAGE_KEYS.authToken) || '',
  );
  const [authPhase, setAuthPhase] = useState<'checking' | 'login' | 'ready'>('checking');
  const [defaultUsername, setDefaultUsername] = useState<string>('admin');
  const [authError, setAuthError] = useState<string | undefined>(undefined);
  const [authLoading, setAuthLoading] = useState<boolean>(false);
  const [tailscaleLogin, setTailscaleLogin] = useState<string>('');
  const skipNextBootCheckRef = useRef<boolean>(false);

  // Preferences
  const [theme, setTheme] = useState<ThemeName>(() => getInitialTheme());
  const [localEchoMode, setLocalEchoMode] = useState<LocalEchoMode>(() => getInitialLocalEcho());
  const [fontSize, setFontSize] = useState<number>(() => getInitialFontSize());
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => getInitialSidebarOpen());
  const [attentionOnly, setAttentionOnly] = useState<boolean>(false);
  const [hapticsEnabled, setHapticsEnabledState] = useState<boolean>(() => isHapticsEnabled());

  // Modals, Leaf Preview, Clipboard History & Toasts
  const [paletteOpen, setPaletteOpen] = useState<boolean>(false);
  const [hostsModalOpen, setHostsModalOpen] = useState<boolean>(false);
  const [clipboardOpen, setClipboardOpen] = useState<boolean>(false);
  const [previewOpen, setPreviewOpen] = useState<boolean>(false);
  const [previewTarget, setPreviewTarget] = useState<PreviewTarget>({ kind: 'files' });
  const [previewBlockId, setPreviewBlockId] = useState<string | null>(null);
  const [previewWidth, setPreviewWidth] = useState<number>(460);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastTimersRef = useRef<Map<string, number>>(new Map());
  const lastUndoHostRef = useRef<string | null>(null);

  const dismissToast = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (
      toast: Omit<ToastItem, 'id'>,
      durationMs = 5500,
    ): string => {
      const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-3), { ...toast, id }]);
      const timer = window.setTimeout(() => {
        toastTimersRef.current.delete(id);
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, durationMs);
      toastTimersRef.current.set(id, timer);
      return id;
    },
    [],
  );

  // Viewport & responsive state
  const [isMobile, setIsMobile] = useState<boolean>(
    () => typeof window !== 'undefined' && window.innerWidth < MOBILE_BREAKPOINT,
  );

  // Hosts, Tailscale discovery, Rex runtimes, data tickets & active selection
  const [hosts, setHosts] = useState<HostConfig[]>([]);
  const [batteries, setBatteries] = useState<Record<string, HostBattery>>({});
  const [limitsOpen, setLimitsOpen] = useState<boolean>(false);
  const [limitsMap, setLimitsMap] = useState<Record<string, HostLimitsReport>>({});
  const [limitsLoading, setLimitsLoading] = useState<boolean>(false);
  const [limitsError, setLimitsError] = useState<string | undefined>(undefined);
  const [directFallbackIds, setDirectFallbackIds] = useState<Record<string, true>>({});
  const [tailscale, setTailscale] = useState<TailscaleDiscoveryResponse | null>(null);
  const [refreshingTailscale, setRefreshingTailscale] = useState<boolean>(false);
  const [runtimesMap, setRuntimesMap] = useState<Record<string, RexHostRuntime>>({});
  const [ticketMaps, setTicketMaps] = useState<Record<string, Record<string, string>>>({});
  const [active, setActive] = useState<ActiveTarget | null>(null);
  const [mountedWindows, setMountedWindows] = useState<ActiveTarget[]>([]);
  const mountedLastUsedRef = useRef<Map<string, number>>(new Map());

  // Mobile terminal keybar state (tri-state modifier latch)
  const [modifierLatch, setModifierLatch] = useState<ModifierLatch>({ ctrl: 'off', alt: 'off' });
  const modifierLatchRef = useRef<ModifierLatch>({ ctrl: 'off', alt: 'off' });
  const focusedInputRef = useRef<((input: TermInput) => void) | null>(null);

  // Smooth rAF keyboard inset CSS vars for Android/iOS soft keyboards (zero React re-renders)
  useKeyboardInset(isMobile && Boolean(active));

  // Persistent control client pool + refs for async event handlers
  const clientsRef = useRef<Map<string, RexControlClient>>(new Map());
  const runtimesRef = useRef<Record<string, RexHostRuntime>>({});
  runtimesRef.current = runtimesMap;
  const activeRef = useRef<ActiveTarget | null>(null);
  activeRef.current = active;
  const isMobileRef = useRef<boolean>(isMobile);
  isMobileRef.current = isMobile;

  // Ordered runtime list matching configured host order
  const runtimes = useMemo<RexHostRuntime[]>(() => {
    return hosts
      .map((h) => runtimesMap[h.id])
      .filter((rt): rt is RexHostRuntime => Boolean(rt));
  }, [hosts, runtimesMap]);

  // Apply theme attribute & persist preferences
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(STORAGE_KEYS.theme, theme);
    // The PWA status bar follows the chosen theme rather than the OS light/dark setting.
    document.querySelectorAll('meta[name="theme-color"]').forEach((m) => {
      m.setAttribute('content', THEME_CHROME_COLOR[theme]);
    });
  }, [theme]);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEYS.localEcho, localEchoMode);
  }, [localEchoMode]);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEYS.fontSize, String(fontSize));
  }, [fontSize]);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEYS.sidebarOpen, String(sidebarOpen));
  }, [sidebarOpen]);

  // Keep modifierLatchRef synced
  useEffect(() => {
    modifierLatchRef.current = modifierLatch;
  }, [modifierLatch]);

  // Responsive breakpoint listener
  useEffect(() => {
    const onResize = () => {
      setIsMobile(window.innerWidth < MOBILE_BREAKPOINT);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Auto-detect local gateway on first boot if appMode wasn't saved yet
  useEffect(() => {
    if (modeResolved) return;
    let cancelled = false;

    void detectLocalGateway(gatewayUrl).then((hasGateway) => {
      if (cancelled) return;
      setAppMode(hasGateway ? 'gateway' : 'direct');
      setModeResolved(true);
    });

    return () => {
      cancelled = true;
    };
  }, [gatewayUrl, modeResolved]);

  // Refresh Tailscale devices via serverless API in Direct-to-Rex mode and merge rex-* hosts
  const refreshDirectTailscale = useCallback(async (apiKey: string) => {
    const res = await discoverTailscaleViaApi(apiKey);
    setTailscale(res);
    setHosts((prev) => {
      const base = prev.length > 0 ? prev : loadDirectHosts();
      const merged = mergeDiscoveredDirectHosts(base, res.devices || []);
      saveDirectHosts(merged);
      return merged;
    });
    return res;
  }, []);

  // Auth & boot resolution for direct vs gateway mode
  useEffect(() => {
    if (!modeResolved) return;
    if (skipNextBootCheckRef.current) {
      skipNextBootCheckRef.current = false;
      return;
    }

    let cancelled = false;
    setAuthError(undefined);

    if (appMode === 'direct') {
      const savedHosts = loadDirectHosts();
      const savedKey = (localStorage.getItem(STORAGE_KEYS.tailscaleApiKey) || '').trim();
      setHosts(savedHosts);

      if (savedHosts.length > 0 || savedKey) {
        setAuthPhase('ready');
        if (savedKey) {
          void discoverTailscaleViaApi(savedKey)
            .then((res) => {
              if (cancelled) return;
              setTailscale(res);
              setHosts((prev) => {
                const base = prev.length > 0 ? prev : loadDirectHosts();
                const merged = mergeDiscoveredDirectHosts(base, res.devices || []);
                saveDirectHosts(merged);
                return merged;
              });
            })
            .catch(() => {
              // Saved direct hosts still work even if Tailscale API is temporarily unreachable
            });
        }
      } else {
        setAuthPhase('login');
      }
      return () => {
        cancelled = true;
      };
    }

    setAuthPhase('checking');

    void fetchAuthStatus(gatewayUrl, authToken)
      .then((status) => {
        if (cancelled) return;
        if (status.username) setDefaultUsername(status.username);
        // Tailscale identity mode: the gateway already authenticated us; no token, no login screen.
        setTailscaleLogin(status.auth_mode === 'tailscale' && status.authenticated ? status.login || '' : '');
        if (!status.auth_enabled || status.authenticated) {
          setAuthPhase('ready');
        } else {
          if (authToken) {
            setAuthToken('');
            localStorage.removeItem(STORAGE_KEYS.authToken);
          }
          setAuthPhase('login');
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setAuthError(err instanceof Error ? err.message : 'Unable to reach Rex gateway');
        setAuthPhase('login');
      });

    return () => {
      cancelled = true;
    };
  }, [appMode, gatewayUrl, modeResolved]);

  // Fetch hosts once authenticated (gateway mode)
  const reloadHosts = useCallback(
    async (refresh = false) => {
      if (appMode === 'direct') {
        setHosts(loadDirectHosts());
        return;
      }
      try {
        const list = await fetchHosts(gatewayUrl, authToken, refresh);
        setHosts(list);
      } catch (err) {
        const status = (err as { status?: number })?.status;
        if (status === 401 || status === 403) {
          setAuthToken('');
          localStorage.removeItem(STORAGE_KEYS.authToken);
          setAuthPhase('login');
        }
      }
    },
    [appMode, gatewayUrl, authToken],
  );

  // Fetch Tailscale auto-discovered devices (gateway mode)
  const reloadTailscale = useCallback(
    async (refresh = false) => {
      if (appMode === 'direct') return;
      try {
        const res = await fetchTailscaleDevices(gatewayUrl, authToken, refresh);
        setTailscale(res);
      } catch (err) {
        const status = (err as { status?: number })?.status;
        if (status === 401 || status === 403) {
          setAuthToken('');
          localStorage.removeItem(STORAGE_KEYS.authToken);
          setAuthPhase('login');
        }
      }
    },
    [appMode, gatewayUrl, authToken],
  );

  const handleRefreshTailscale = useCallback(async () => {
    setRefreshingTailscale(true);
    try {
      if (appMode === 'direct') {
        if (tailscaleApiKey.trim()) {
          await refreshDirectTailscale(tailscaleApiKey);
        }
      } else {
        await reloadTailscale(true);
        await reloadHosts(true);
      }
    } catch {
      // Errors surfaced in modal when saving key; ignore silent refresh errors
    } finally {
      setRefreshingTailscale(false);
    }
  }, [appMode, refreshDirectTailscale, reloadHosts, reloadTailscale, tailscaleApiKey]);

  useEffect(() => {
    if (authPhase !== 'ready') return;
    void hydrateClipboardHistory({ gatewayUrl, authToken, appMode });
  }, [appMode, authPhase, authToken, gatewayUrl]);

  useEffect(() => {
    if (authPhase !== 'ready' || appMode !== 'gateway') return;
    void reloadHosts();
    void reloadTailscale(false);
  }, [appMode, authPhase, reloadHosts, reloadTailscale]);

  // Host batteries (laptops report theirs to the gateway every minute); polled while visible.
  useEffect(() => {
    if (authPhase !== 'ready' || appMode !== 'gateway') {
      setBatteries({});
      return;
    }
    let cancelled = false;
    const load = () => {
      if (document.visibilityState === 'hidden') return;
      fetchBatteries(gatewayUrl, authToken)
        .then((next) => {
          if (!cancelled) setBatteries(next);
        })
        .catch(() => {});
    };
    load();
    const timer = window.setInterval(load, 60_000);
    document.addEventListener('visibilitychange', load);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [appMode, authPhase, authToken, gatewayUrl]);

  const loadLimits = useCallback(
    async (refresh = false) => {
      if (appMode !== 'gateway') {
        setLimitsError('Provider limits are served by the gateway (/api/limits). Switch to gateway mode to view them.');
        return;
      }
      setLimitsLoading(true);
      setLimitsError(undefined);
      try {
        const next = await fetchLimits(gatewayUrl, authToken, refresh);
        setLimitsMap(next);
      } catch (err) {
        setLimitsError(err instanceof Error ? err.message : 'Failed to load provider limits');
      } finally {
        setLimitsLoading(false);
      }
    },
    [appMode, authToken, gatewayUrl],
  );

  useEffect(() => {
    if (!limitsOpen || authPhase !== 'ready') return;
    void loadLimits(false);
  }, [authPhase, limitsOpen, loadLimits]);

  // Helper: update a single host's runtime immutably
  const updateRuntime = useCallback(
    (hostId: string, updater: (prev: RexHostRuntime) => RexHostRuntime) => {
      setRuntimesMap((prev) => {
        const cur = prev[hostId];
        if (!cur) return prev;
        const next = updater(cur);
        if (next === cur) return prev;
        return { ...prev, [hostId]: next };
      });
    },
    [],
  );

  // Hydrate metadata for a single terminal block
  const hydrateBlockMeta = useCallback(
    async (hostId: string, client: RexControlClient, sessionId: string, blockId: string) => {
      try {
        const meta = await client.getTerminalMeta(sessionId, blockId);
        const needsAttention = meta.status === 'blocked' || meta.status === 'waiting';
        updateRuntime(hostId, (rt) => ({
          ...rt,
          blockMeta: {
            ...rt.blockMeta,
            [blockId]: {
              ...rt.blockMeta[blockId],
              ...(meta.title !== undefined ? { title: meta.title } : {}),
              ...(meta.pwd !== undefined ? { pwd: meta.pwd } : {}),
              ...(meta.processName !== undefined ? { processName: meta.processName } : {}),
              ...(meta.status !== undefined ? { status: meta.status } : {}),
              ...(meta.statusMessage !== undefined ? { statusMessage: meta.statusMessage } : {}),
              ...(meta.echo !== undefined ? { echo: meta.echo } : {}),
              ...(meta.canonical !== undefined ? { canonical: meta.canonical } : {}),
              ...(meta.altScreen !== undefined ? { altScreen: meta.altScreen } : {}),
              ...(meta.ports !== undefined ? { ports: meta.ports } : {}),
              ...(needsAttention ? { needsAttention: true } : {}),
            },
          },
        }));
      } catch {
        // Block may have closed or not support all metadata queries
      }
    },
    [updateRuntime],
  );

  // Hydrate all blocks in a SessionView (optionally only those not yet hydrated)
  const hydrateSessionBlocks = useCallback(
    (hostId: string, client: RexControlClient, view: SessionView, onlyMissing = false) => {
      const existing = runtimesRef.current[hostId]?.blockMeta || {};
      const seen = new Set<string>();
      for (const win of view.windows || []) {
        for (const block of collectWindowBlocks(win)) {
          if (seen.has(block.block_id)) continue;
          seen.add(block.block_id);
          if (onlyMissing && existing[block.block_id]) continue;
          void hydrateBlockMeta(hostId, client, view.session_id, block.block_id);
        }
      }
    },
    [hydrateBlockMeta],
  );

  // Fetch and apply a SessionView (guarding against stale revisions)
  const refreshSessionView = useCallback(
    async (hostId: string, client: RexControlClient, sessionId: string, incomingRevision?: number) => {
      const currentView = runtimesRef.current[hostId]?.views[sessionId];
      if (
        incomingRevision !== undefined &&
        currentView &&
        incomingRevision <= currentView.revision
      ) {
        return;
      }
      try {
        const view = await client.getSessionView(sessionId);
        updateRuntime(hostId, (rt) => {
          const prevView = rt.views[sessionId];
          if (prevView && view.revision < prevView.revision) return rt;
          return {
            ...rt,
            views: {
              ...rt.views,
              [sessionId]: view,
            },
          };
        });
        hydrateSessionBlocks(hostId, client, view, true);
      } catch {
        // Session may have been destroyed while refreshing
      }
    },
    [hydrateSessionBlocks, updateRuntime],
  );

  // Handle rex.control.v1 server events
  const handleControlEvent = useCallback(
    (hostId: string, client: RexControlClient, ev: RexEventEnvelope) => {
      const topType = ev.payload?.type;
      const data = ((ev.payload?.payload ?? ev.payload) || {}) as Record<string, unknown>;

      if (topType === 'session_created') {
        const sessObj = (data.session as SessionSummary | undefined) ?? {
          session_id: String(data.session_id ?? ''),
          label: String(data.label ?? ''),
        };
        if (!sessObj.session_id) return;

        updateRuntime(hostId, (rt) => {
          if (rt.sessions.some((s) => s.session_id === sessObj.session_id)) return rt;
          return { ...rt, sessions: [...rt.sessions, sessObj] };
        });

        void client
          .attachSession(sessObj.session_id)
          .then((view) => {
            updateRuntime(hostId, (rt) => ({
              ...rt,
              views: { ...rt.views, [sessObj.session_id]: view },
            }));
            hydrateSessionBlocks(hostId, client, view, false);
          })
          .catch(() => {
            void refreshSessionView(hostId, client, sessObj.session_id);
          });
        return;
      }

      if (topType === 'session_destroyed') {
        const sessionId = String(data.session_id ?? '');
        if (!sessionId) return;
        updateRuntime(hostId, (rt) => {
          const nextViews = { ...rt.views };
          delete nextViews[sessionId];
          return {
            ...rt,
            sessions: rt.sessions.filter((s) => s.session_id !== sessionId),
            views: nextViews,
          };
        });
        return;
      }

      if (topType === 'session_label_changed') {
        const sessionId = String(data.session_id ?? '');
        const label = String(data.label ?? '');
        if (!sessionId) return;
        updateRuntime(hostId, (rt) => ({
          ...rt,
          sessions: rt.sessions.map((s) =>
            s.session_id === sessionId ? { ...s, label } : s,
          ),
          views: rt.views[sessionId]
            ? {
                ...rt.views,
                [sessionId]: { ...rt.views[sessionId], label },
              }
            : rt.views,
        }));
        return;
      }

      if (topType === 'client_perform_requested') {
        const reqId = String(data.request_id ?? data.id ?? '');
        const action = String(data.action ?? '');
        const args = (data.args as Record<string, unknown> | undefined) ?? {};
        if (action === 'open' || action === 'app.open') {
          const url = typeof args.url === 'string' ? args.url : '';
          const filePath = typeof args.path === 'string' ? args.path : '';
          if (url && /^https?:\/\//i.test(url)) {
            setPreviewTarget({ kind: 'web', url });
            setPreviewOpen(true);
            if (reqId) void client.replyClientPerform(reqId, { ok: true }).catch(() => {});
          } else if (filePath) {
            setPreviewTarget({ kind: 'file', path: filePath });
            setPreviewOpen(true);
            if (reqId) void client.replyClientPerform(reqId, { ok: true }).catch(() => {});
          }
        }
        return;
      }

      if (topType === 'session_event') {
        const sessionId = String(data.session_id ?? '');
        if (!sessionId) return;
        const inner = ((data.event as Record<string, unknown> | undefined) ?? data) as {
          type?: string;
          payload?: Record<string, unknown>;
        };
        const innerType = inner.type;
        const innerData = (inner.payload ?? inner) as Record<string, unknown>;

        if (
          innerType === 'session_view_changed' ||
          innerType === 'window_label_changed' ||
          innerType === 'block_label_changed'
        ) {
          const rev =
            typeof innerData.revision === 'number'
              ? innerData.revision
              : typeof data.revision === 'number'
                ? data.revision
                : undefined;
          void refreshSessionView(hostId, client, sessionId, rev);
          return;
        }

        if (innerType === 'window_created') {
          const rev = typeof innerData.revision === 'number' ? innerData.revision : undefined;
          void refreshSessionView(hostId, client, sessionId, rev);
          return;
        }

        if (innerType === 'window_closed') {
          const windowId = String(innerData.window_id ?? '');
          if (windowId) {
            updateRuntime(hostId, (rt) => {
              const view = rt.views[sessionId];
              if (!view) return rt;
              return {
                ...rt,
                views: {
                  ...rt.views,
                  [sessionId]: {
                    ...view,
                    windows: view.windows.filter((w) => w.window_id !== windowId),
                  },
                },
              };
            });
          }
          const rev = typeof innerData.revision === 'number' ? innerData.revision : undefined;
          void refreshSessionView(hostId, client, sessionId, rev);
          return;
        }

        if (innerType === 'active_window_changed') {
          const windowId = (innerData.window_id as string | null | undefined) ?? null;
          updateRuntime(hostId, (rt) => {
            const view = rt.views[sessionId];
            if (!view) return rt;
            return {
              ...rt,
              views: {
                ...rt.views,
                [sessionId]: { ...view, active_window_id: windowId },
              },
            };
          });
          return;
        }

        if (innerType === 'block_created') {
          const blockId = String(
            innerData.block_id ??
              (innerData.block as { block_id?: string } | undefined)?.block_id ??
              '',
          );
          const rev = typeof innerData.revision === 'number' ? innerData.revision : undefined;
          void refreshSessionView(hostId, client, sessionId, rev);
          if (blockId) {
            void hydrateBlockMeta(hostId, client, sessionId, blockId);
          }
          return;
        }

        if (innerType === 'block_closed') {
          const blockId = String(innerData.block_id ?? '');
          if (blockId) {
            updateRuntime(hostId, (rt) => {
              const nextMeta = { ...rt.blockMeta };
              delete nextMeta[blockId];
              return { ...rt, blockMeta: nextMeta };
            });
            setTicketMaps((prev) => {
              const hostTickets = prev[hostId];
              if (!hostTickets || !(blockId in hostTickets)) return prev;
              const nextHost = { ...hostTickets };
              delete nextHost[blockId];
              return { ...prev, [hostId]: nextHost };
            });
          }
          const rev = typeof innerData.revision === 'number' ? innerData.revision : undefined;
          void refreshSessionView(hostId, client, sessionId, rev);
          return;
        }

        if (innerType === 'block_event') {
          const blockId = String(innerData.block_id ?? '');
          if (!blockId) return;
          const bev = ((innerData.event as Record<string, unknown> | undefined) ?? innerData) as {
            type?: string;
            payload?: Record<string, unknown>;
          };
          const bevType = String(bev.type ?? '');
          const bevData = (bev.payload ?? bev) as Record<string, unknown>;

          const patch: Partial<TerminalBlockMeta> = {};

          if (bevType === 'title' || bevType === 'title_changed') {
            if (typeof bevData.title === 'string') patch.title = bevData.title;
          } else if (
            bevType === 'pwd' ||
            bevType === 'pwd_changed' ||
            bevType === 'cwd' ||
            bevType === 'cwd_changed'
          ) {
            const p = bevData.pwd ?? bevData.cwd;
            if (typeof p === 'string') patch.pwd = p;
          } else if (
            bevType === 'process' ||
            bevType === 'process_changed' ||
            bevType === 'foreground_process'
          ) {
            const fg = bevData.foreground as { name?: string } | undefined;
            const name = fg?.name ?? (typeof bevData.name === 'string' ? bevData.name : undefined);
            if (name) patch.processName = name;
          } else if (
            bevType === 'program_status' ||
            bevType === 'program_status_changed' ||
            bevType === 'status'
          ) {
            let statusVal = typeof bevData.status === 'string' ? bevData.status : undefined;
            let msgVal =
              typeof bevData.message === 'string'
                ? bevData.message
                : typeof bevData.text === 'string'
                  ? bevData.text
                  : undefined;
            const statuses = bevData.statuses as
              | Array<{ status?: string; message?: string; text?: string }>
              | undefined;
            if (Array.isArray(statuses) && statuses.length > 0) {
              const latest = statuses[statuses.length - 1];
              statusVal = latest?.status ?? statusVal;
              msgVal = latest?.message ?? latest?.text ?? msgVal;
            }
            if (statusVal !== undefined) patch.status = statusVal;
            if (msgVal !== undefined) patch.statusMessage = msgVal;
            const waiting = statusVal === 'blocked' || statusVal === 'waiting';
            if (waiting || bevData.needs_attention === true) {
              patch.needsAttention = true;
            } else if (statusVal === 'working' || statusVal === 'idle' || statusVal === 'done') {
              patch.needsAttention = false;
            }
          } else if (bevType === 'bell' || bevType === 'notification' || bevType === 'attention') {
            patch.needsAttention = true;
            const note = bevData.message ?? bevData.body ?? bevData.title;
            if (typeof note === 'string' && note) patch.statusMessage = note;
          } else if (bevType === 'input_mode' || bevType === 'input_mode_changed') {
            if (typeof bevData.echo === 'boolean') patch.echo = bevData.echo;
            if (typeof bevData.canonical === 'boolean') patch.canonical = bevData.canonical;
          } else if (
            bevType === 'modes' ||
            bevType === 'modes_changed' ||
            bevType === 'screen_changed'
          ) {
            if (typeof bevData.screen === 'string') {
              patch.altScreen = bevData.screen === 'alternate';
            } else if (typeof bevData.alt_screen === 'boolean') {
              patch.altScreen = bevData.alt_screen;
            }
          } else if (bevType === 'ports_changed' || bevType === 'ports') {
            const rawPorts = Array.isArray(bevData.ports) ? bevData.ports : [];
            const rawProcs = Array.isArray(bevData.processes) ? bevData.processes : [];
            const procByPid = new Map<number, string>();
            for (const p of rawProcs as Array<{ pid?: number; script?: string; argv0?: string; name?: string }>) {
              if (typeof p.pid === 'number') {
                procByPid.set(p.pid, p.script || p.argv0 || p.name || '');
              }
            }
            const parsedPorts: TerminalPort[] = (
              rawPorts as Array<{
                port?: number;
                address?: string;
                protocol?: string;
                first_seen_at?: string;
                pid?: number;
              }>
            )
              .filter((p) => typeof p.port === 'number' && p.protocol === 'tcp')
              .map((p) => ({
                port: p.port!,
                address: p.address || '127.0.0.1',
                protocol: p.protocol || 'tcp',
                first_seen_at: p.first_seen_at,
                pid: p.pid,
                processName: typeof p.pid === 'number' ? procByPid.get(p.pid) || undefined : undefined,
              }));
            patch.ports = parsedPorts;
          } else if (bevType === 'clipboard_written' || bevType === 'selection_copied') {
            const directText = typeof bevData.text === 'string' ? bevData.text : '';
            const copyId = typeof bevData.id === 'number' ? bevData.id : undefined;
            const hostRuntime = runtimesRef.current[hostId];
            const hostLabel = hostRuntime?.host.label || hostId;
            const hostIcon = hostRuntime?.host.icon || 'server';
            const syncCtx = { gatewayUrl, authToken, appMode };
            const recordOsc52 = (text: string) => {
              if (!text.trim()) return;
              void recordClipboardEntry(
                {
                  text,
                  deviceId: hostId,
                  deviceLabel: hostLabel,
                  deviceIcon: hostIcon,
                  source: 'osc52',
                },
                syncCtx,
              );
              if (typeof document !== 'undefined' && document.hasFocus()) {
                void navigator.clipboard?.writeText(text).catch(() => {});
              }
            };
            if (directText) {
              recordOsc52(directText);
            } else if (copyId !== undefined || (typeof bevData.bytes === 'number' && bevData.bytes > 0)) {
              void client
                .readClipboard(sessionId, blockId, copyId)
                .then(recordOsc52)
                .catch(() => {});
            }
          } else if (bevType === 'child_exited' || bevType === 'exited') {
            patch.exited = true;
            patch.exitCode = typeof bevData.exit_code === 'number' ? bevData.exit_code : null;
          } else {
            // Handle generic updates that carry direct fields
            if (typeof bevData.title === 'string') patch.title = bevData.title;
            if (typeof bevData.pwd === 'string') patch.pwd = bevData.pwd;
          }

          if (Object.keys(patch).length > 0) {
            updateRuntime(hostId, (rt) => ({
              ...rt,
              blockMeta: {
                ...rt.blockMeta,
                [blockId]: {
                  ...rt.blockMeta[blockId],
                  ...patch,
                },
              },
            }));
          }
        }
      }
    },
    [appMode, authToken, gatewayUrl, hydrateBlockMeta, hydrateSessionBlocks, refreshSessionView, updateRuntime],
  );

  // Manage RexControlClient instances per configured host
  useEffect(() => {
    if (authPhase !== 'ready') {
      for (const client of clientsRef.current.values()) {
        client.disconnect();
      }
      clientsRef.current.clear();
      return;
    }

    const activeHostIds = new Set(hosts.map((h) => h.id));

    // Tear down removed hosts
    for (const [id, client] of clientsRef.current.entries()) {
      if (!activeHostIds.has(id)) {
        client.disconnect();
        clientsRef.current.delete(id);
      }
    }

    // Sync runtime entries with hosts metadata
    setRuntimesMap((prev) => {
      const next: Record<string, RexHostRuntime> = {};
      for (const h of hosts) {
        if (prev[h.id]) {
          next[h.id] = { ...prev[h.id], host: h };
        } else {
          next[h.id] = {
            host: h,
            state: 'connecting',
            sessions: [],
            views: {},
            blockMeta: {},
          };
        }
      }
      return next;
    });

    // Spawn control clients for newly added hosts (or recreate if direct endpoint changed)
    for (const host of hosts) {
      const targetDirectEndpoint = resolveDirectEndpoint(host, appMode, directFallbackIds);
      const isOpportunisticDirect =
        Boolean(targetDirectEndpoint) && appMode === 'gateway' && host.connectionMode !== 'direct';
      const existingClient = clientsRef.current.get(host.id);
      if (existingClient) {
        if (existingClient.getDirectEndpoint() === targetDirectEndpoint) continue;
        existingClient.disconnect();
        clientsRef.current.delete(host.id);
      }

      const hostId = host.id;
      const client = new RexControlClient(
        hostId,
        gatewayUrl,
        authToken,
        {
          onStateChange: (state, error) => {
            updateRuntime(hostId, (rt) => ({
              ...rt,
              state,
              error: state === 'connected' ? undefined : error ?? rt.error,
            }));
          },
          onRtt: (rttMs) => {
            updateRuntime(hostId, (rt) => ({ ...rt, rttMs }));
          },
          ...(isOpportunisticDirect
            ? {
                onDirectFailed: () => {
                  setDirectFallbackIds((prev) =>
                    prev[hostId] ? prev : { ...prev, [hostId]: true },
                  );
                },
              }
            : {}),
          onWelcome: (welcome) => {
            updateRuntime(hostId, (rt) => ({
              ...rt,
              clientId: welcome.client?.id ?? rt.clientId,
            }));

            void (async () => {
              try {
                const boot = await client.bootstrap();
                const initialViews: Record<string, SessionView> = {};
                for (const item of boot.attached) {
                  initialViews[item.session.session_id] = item.view;
                }

                const tickets: Record<string, string> = {};
                for (const dt of boot.dataTickets) {
                  if (dt.block_id && dt.ticket) {
                    tickets[dt.block_id] = dt.ticket;
                  }
                }

                if (Object.keys(tickets).length > 0) {
                  setTicketMaps((prev) => ({
                    ...prev,
                    [hostId]: { ...(prev[hostId] || {}), ...tickets },
                  }));
                }

                updateRuntime(hostId, (rt) => ({
                  ...rt,
                  serverStatus: boot.serverStatus,
                  sessions: boot.sessions,
                  views: { ...rt.views, ...initialViews },
                }));

                // Hydrate blocks from already-attached sessions
                for (const view of Object.values(initialViews)) {
                  hydrateSessionBlocks(hostId, client, view, false);
                }

                // Attach to any remaining sessions so all sessions' windows appear immediately
                const remaining = boot.sessions.filter((s) => !initialViews[s.session_id]);
                if (remaining.length > 0) {
                  const results = await Promise.allSettled(
                    remaining.map(async (sess) => {
                      const view = await client.attachSession(sess.session_id);
                      return { sessionId: sess.session_id, view };
                    }),
                  );

                  const extraViews: Record<string, SessionView> = {};
                  for (const r of results) {
                    if (r.status === 'fulfilled') {
                      extraViews[r.value.sessionId] = r.value.view;
                    }
                  }

                  if (Object.keys(extraViews).length > 0) {
                    updateRuntime(hostId, (rt) => ({
                      ...rt,
                      views: { ...rt.views, ...extraViews },
                    }));
                    for (const view of Object.values(extraViews)) {
                      hydrateSessionBlocks(hostId, client, view, false);
                    }
                  }
                }
              } catch (err) {
                updateRuntime(hostId, (rt) => ({
                  ...rt,
                  error: err instanceof Error ? err.message : 'Bootstrap failed',
                }));
              }
            })();
          },
          onEvent: (ev) => {
            handleControlEvent(hostId, client, ev);
          },
        },
        targetDirectEndpoint ? { directEndpoint: targetDirectEndpoint } : {},
      );

      clientsRef.current.set(hostId, client);
      void client.connect().catch(() => {});
    }
  }, [
    appMode,
    authPhase,
    authToken,
    directFallbackIds,
    gatewayUrl,
    handleControlEvent,
    hosts,
    hydrateSessionBlocks,
    updateRuntime,
  ]);

  // Disconnect all clients when mode/gatewayUrl/authToken changes or component unmounts
  useEffect(() => {
    return () => {
      for (const client of clientsRef.current.values()) {
        client.disconnect();
      }
      clientsRef.current.clear();
    };
  }, [appMode, gatewayUrl, authToken]);

  // Auto-select first available window on desktop (or clear invalid active selection)
  useEffect(() => {
    if (active && targetExists(runtimesMap, active)) {
      return;
    }
    if (!isMobile) {
      const next = findFirstAvailableTarget(runtimes);
      if (next) {
        setActive(next);
      } else if (active) {
        setActive(null);
      }
    } else if (active && !targetExists(runtimesMap, active)) {
      setActive(null);
    }
  }, [active, isMobile, runtimes, runtimesMap]);

  // Keep up to 12 recently-visited windows mounted across tab switches (MRU eviction, stable DOM order)
  useEffect(() => {
    setMountedWindows((prev) => {
      const next = prev.filter((item) => {
        const alive = targetExists(runtimesMap, item);
        if (!alive) {
          mountedLastUsedRef.current.delete(targetKey(item));
        }
        return alive;
      });

      if (active && targetExists(runtimesMap, active)) {
        const aKey = targetKey(active);
        mountedLastUsedRef.current.set(aKey, Date.now());
        if (!next.some((item) => targetKey(item) === aKey)) {
          next.push(active);
        }
        while (next.length > MAX_MOUNTED_WINDOWS) {
          let evictIdx = -1;
          let oldestTs = Infinity;
          for (let i = 0; i < next.length; i++) {
            const k = targetKey(next[i]);
            if (k === aKey) continue;
            const ts = mountedLastUsedRef.current.get(k) ?? 0;
            if (ts < oldestTs) {
              oldestTs = ts;
              evictIdx = i;
            }
          }
          if (evictIdx === -1) break;
          mountedLastUsedRef.current.delete(targetKey(next[evictIdx]));
          next.splice(evictIdx, 1);
        }
      }

      if (
        next.length === prev.length &&
        next.every((item, idx) => targetKey(item) === targetKey(prev[idx]))
      ) {
        return prev;
      }
      return next;
    });
  }, [active, runtimesMap]);

  const renderMountedWindows = useMemo<ActiveTarget[]>(() => {
    const alive = mountedWindows.filter((item) => targetExists(runtimesMap, item));
    if (active && targetExists(runtimesMap, active)) {
      const aKey = targetKey(active);
      if (!alive.some((item) => targetKey(item) === aKey)) {
        return [...alive, active];
      }
    }
    return alive;
  }, [active, mountedWindows, runtimesMap]);

  // Actions
  const handleSelectWindow = useCallback(
    (hostId: string, sessionId: string, windowId: string) => {
      setActive({ hostId, sessionId, windowId });
      const client = clientsRef.current.get(hostId);
      if (client) {
        void client.focusWindow(sessionId, windowId).catch(() => {});
      }
      // Clear attention dot on blocks inside the selected window
      const view = runtimesRef.current[hostId]?.views[sessionId];
      const win = view?.windows.find((w) => w.window_id === windowId);
      if (win) {
        const blockIds = collectWindowBlocks(win).map((b) => b.block_id);
        if (blockIds.length > 0) {
          updateRuntime(hostId, (rt) => {
            let changed = false;
            const nextMeta = { ...rt.blockMeta };
            for (const bid of blockIds) {
              if (nextMeta[bid]?.needsAttention) {
                nextMeta[bid] = { ...nextMeta[bid], needsAttention: false };
                changed = true;
              }
            }
            return changed ? { ...rt, blockMeta: nextMeta } : rt;
          });
        }
      }
    },
    [updateRuntime],
  );

  const handleCreateSession = useCallback(
    async (hostId: string) => {
      const client = clientsRef.current.get(hostId);
      if (!client) return;
      try {
        const created = await client.createSession();
        const sessionId = created.session_id;
        const view = await client.attachSession(sessionId);
        updateRuntime(hostId, (rt) => {
          const exists = rt.sessions.some((s) => s.session_id === sessionId);
          return {
            ...rt,
            sessions: exists
              ? rt.sessions
              : [...rt.sessions, { session_id: sessionId, label: view.label || 'session' }],
            views: { ...rt.views, [sessionId]: view },
          };
        });
        hydrateSessionBlocks(hostId, client, view, false);
        const firstWin = view.windows[0];
        if (firstWin) {
          setActive({ hostId, sessionId, windowId: firstWin.window_id });
        }
      } catch {
        // ignore
      }
    },
    [hydrateSessionBlocks, updateRuntime],
  );

  const handleDestroySession = useCallback(
    async (hostId: string, sessionId: string) => {
      const client = clientsRef.current.get(hostId);
      if (!client) return;
      try {
        await client.destroySession(sessionId);
        updateRuntime(hostId, (rt) => {
          const nextViews = { ...rt.views };
          delete nextViews[sessionId];
          return {
            ...rt,
            sessions: rt.sessions.filter((s) => s.session_id !== sessionId),
            views: nextViews,
          };
        });
      } catch {
        // ignore
      }
    },
    [updateRuntime],
  );

  const handleRenameSession = useCallback(
    async (hostId: string, sessionId: string, label: string) => {
      const trimmed = label.trim();
      if (!trimmed) return;
      const client = clientsRef.current.get(hostId);
      if (!client) return;
      try {
        await client.renameSession(sessionId, trimmed);
        updateRuntime(hostId, (rt) => ({
          ...rt,
          sessions: rt.sessions.map((s) =>
            s.session_id === sessionId ? { ...s, label: trimmed } : s,
          ),
          views: rt.views[sessionId]
            ? {
                ...rt.views,
                [sessionId]: { ...rt.views[sessionId], label: trimmed },
              }
            : rt.views,
        }));
      } catch {
        // ignore
      }
    },
    [updateRuntime],
  );

  const handleCreateWindow = useCallback(
    async (hostId: string, sessionId: string) => {
      const client = clientsRef.current.get(hostId);
      if (!client) return;
      try {
        const res = await client.newWindow(sessionId);
        const newWinId = typeof res?.window_id === 'string' ? res.window_id : undefined;
        const view = await client.getSessionView(sessionId);
        updateRuntime(hostId, (rt) => ({
          ...rt,
          views: { ...rt.views, [sessionId]: view },
        }));
        hydrateSessionBlocks(hostId, client, view, true);
        const targetWin =
          (newWinId ? view.windows.find((w) => w.window_id === newWinId) : undefined) ||
          view.windows[view.windows.length - 1];
        if (targetWin) {
          setActive({ hostId, sessionId, windowId: targetWin.window_id });
        }
      } catch {
        // ignore
      }
    },
    [hydrateSessionBlocks, updateRuntime],
  );

  const handleUndoClose = useCallback(
    async (preferredHostId?: string) => {
      const hostId = preferredHostId || lastUndoHostRef.current || activeRef.current?.hostId;
      if (!hostId) {
        pushToast({ message: 'Nothing to reopen', tone: 'default' }, 2500);
        return;
      }
      const client = clientsRef.current.get(hostId);
      if (!client) return;
      try {
        const res = await client.undoClose();
        if (res.session_id) {
          const view = await client.getSessionView(res.session_id);
          updateRuntime(hostId, (rt) => {
            const hasSess = rt.sessions.some((s) => s.session_id === res.session_id);
            return {
              ...rt,
              sessions: hasSess
                ? rt.sessions
                : [...rt.sessions, { session_id: res.session_id!, label: view.label || 'session' }],
              views: { ...rt.views, [res.session_id!]: view },
            };
          });
          hydrateSessionBlocks(hostId, client, view, true);
          const targetWinId = res.window_id || view.active_window_id || view.windows[0]?.window_id;
          if (targetWinId) {
            setActive({ hostId, sessionId: res.session_id, windowId: targetWinId });
          }
        }
        pushToast({ message: 'Restored closed item', tone: 'success' }, 2800);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Nothing recent left to undo';
        pushToast({ message: 'Cannot undo close', detail: msg, tone: 'error' }, 3200);
      }
    },
    [hydrateSessionBlocks, pushToast, updateRuntime],
  );

  const showUndoToast = useCallback(
    (hostId: string, label: string) => {
      lastUndoHostRef.current = hostId;
      pushToast(
        {
          message: `Closed ${label}`,
          detail: 'Process kept alive for ~60s on Rex server',
          actionLabel: 'Undo',
          onAction: () => {
            void handleUndoClose(hostId);
          },
        },
        7500,
      );
    },
    [handleUndoClose, pushToast],
  );

  const handleRenameWindow = useCallback(
    async (hostId: string, sessionId: string, windowId: string, label: string) => {
      const trimmed = label.trim();
      if (!trimmed) return;
      const client = clientsRef.current.get(hostId);
      if (!client) return;
      try {
        await client.renameWindow(sessionId, windowId, trimmed);
        updateRuntime(hostId, (rt) => {
          const view = rt.views[sessionId];
          if (!view) return rt;
          return {
            ...rt,
            views: {
              ...rt.views,
              [sessionId]: {
                ...view,
                windows: view.windows.map((w) =>
                  w.window_id === windowId ? { ...w, label: trimmed } : w,
                ),
              },
            },
          };
        });
      } catch {
        // ignore
      }
    },
    [updateRuntime],
  );

  const handleMoveWindow = useCallback(
    async (hostId: string, sessionId: string, windowId: string, beforeWindowId?: string) => {
      const client = clientsRef.current.get(hostId);
      if (!client) return;
      try {
        await client.moveWindow(sessionId, windowId, beforeWindowId);
        void refreshSessionView(hostId, client, sessionId);
      } catch {
        // ignore
      }
    },
    [refreshSessionView],
  );

  const handleTransferWindow = useCallback(
    async (toSessionId: string) => {
      const cur = activeRef.current;
      if (!cur || cur.sessionId === toSessionId) return;
      const client = clientsRef.current.get(cur.hostId);
      if (!client) return;
      try {
        await client.transferWindow(cur.sessionId, cur.windowId, toSessionId);
        await Promise.allSettled([
          refreshSessionView(cur.hostId, client, cur.sessionId),
          refreshSessionView(cur.hostId, client, toSessionId),
        ]);
        setActive({ hostId: cur.hostId, sessionId: toSessionId, windowId: cur.windowId });
        pushToast({ message: 'Moved window to session', tone: 'success' }, 2500);
      } catch {
        // ignore
      }
    },
    [pushToast, refreshSessionView],
  );

  const handleCloseWindow = useCallback(
    async (hostId: string, sessionId: string, windowId: string) => {
      const client = clientsRef.current.get(hostId);
      if (!client) return;
      try {
        await client.closeWindow(sessionId, windowId, true);
        showUndoToast(hostId, 'window');
      } catch {
        // ignore
      }
    },
    [showUndoToast],
  );

  const handleReconnectHost = useCallback((hostId: string) => {
    const client = clientsRef.current.get(hostId);
    if (!client) return;
    client.disconnect();
    void client.connect().catch(() => {});
  }, []);

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => nextTheme(prev));
  }, []);

  const handleCycleLocalEcho = useCallback(() => {
    setLocalEchoMode((prev) => (prev === 'auto' ? 'on' : prev === 'on' ? 'off' : 'auto'));
  }, []);

  const handleToggleHaptics = useCallback(() => {
    setHapticsEnabledState((prev) => {
      const next = !prev;
      setHapticsEnabled(next);
      if (next) haptic('tap');
      return next;
    });
  }, []);

  const handleSignOut = useCallback(() => {
    if (tailscaleLogin) {
      // Nothing to sign out of (identity comes from Tailscale); just reconnect.
      window.location.reload();
      return;
    }
    for (const client of clientsRef.current.values()) {
      client.disconnect();
    }
    clientsRef.current.clear();
    setAuthToken('');
    localStorage.removeItem(STORAGE_KEYS.authToken);
    if (appMode === 'direct') {
      setTailscaleApiKey('');
      localStorage.removeItem(STORAGE_KEYS.tailscaleApiKey);
    }
    setHosts([]);
    setTailscale(null);
    setRuntimesMap({});
    setTicketMaps({});
    setActive(null);
    setMountedWindows([]);
    mountedLastUsedRef.current.clear();
    setAuthError(undefined);
    setAuthPhase('login');
  }, [appMode, tailscaleLogin]);

  const handleDirectConnect = useCallback(async (opts: DirectConnectOptions) => {
    setAuthLoading(true);
    setAuthError(undefined);
    try {
      if (opts.tailscaleApiKey) {
        const cleanKey = opts.tailscaleApiKey.trim();
        const discovered = await discoverTailscaleViaApi(cleanKey);
        localStorage.setItem(STORAGE_KEYS.tailscaleApiKey, cleanKey);
        setTailscaleApiKey(cleanKey);
        setTailscale(discovered);

        const rexDevices = (discovered.devices || []).filter((d) => d.rex_detected);
        const merged = mergeDiscoveredDirectHosts(loadDirectHosts(), discovered.devices || []);
        saveDirectHosts(merged);
        setHosts(merged);

        localStorage.setItem(STORAGE_KEYS.appMode, 'direct');
        skipNextBootCheckRef.current = true;
        setAppMode('direct');
        setModeResolved(true);
        setAuthPhase('ready');
        haptic('success');

        if (rexDevices.length === 0) {
          setHostsModalOpen(true);
        }
        return;
      }

      if (opts.directUrl) {
        const normalizedEndpoint = normalizeDirectEndpoint(opts.directUrl);
        if (!normalizedEndpoint) {
          throw new Error('Please enter a valid Rex machine URL.');
        }
        const label = inferDirectHostLabel(normalizedEndpoint, opts.label);
        const newHost: HostConfig = {
          id: makeDirectHostId(normalizedEndpoint, label),
          label,
          icon: 'server',
          platform: 'linux',
          transport: normalizedEndpoint.startsWith('ws://') ? 'ws' : 'wss',
          endpoint: normalizedEndpoint,
          source: 'manual',
          connectionMode: 'direct',
          connection_kind: 'direct',
          ...(normalizedEndpoint.toLowerCase().includes('.ts.net')
            ? { tailscale_rex_url: normalizedEndpoint }
            : {}),
        };

        const existing = loadDirectHosts();
        const epLower = normalizedEndpoint.toLowerCase();
        const idx = existing.findIndex(
          (h) => h.id === newHost.id || h.endpoint.toLowerCase() === epLower,
        );
        const next =
          idx >= 0
            ? existing.map((h, i) => (i === idx ? { ...h, ...newHost } : h))
            : [...existing, newHost];
        saveDirectHosts(next);
        setHosts(next);

        localStorage.setItem(STORAGE_KEYS.appMode, 'direct');
        skipNextBootCheckRef.current = true;
        setAppMode('direct');
        setModeResolved(true);
        setAuthPhase('ready');
        haptic('success');
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Failed to connect directly to Rex');
    } finally {
      setAuthLoading(false);
    }
  }, []);

  const handleSwitchToGateway = useCallback(() => {
    setAuthError(undefined);
    skipNextBootCheckRef.current = true;
    setAppMode('gateway');
    setModeResolved(true);
  }, []);

  const handleLoginSubmit = useCallback(
    async (nextGatewayUrl: string, username: string, password: string) => {
      const cleanUrl = nextGatewayUrl.trim().replace(/\/+$/, '');
      setAuthLoading(true);
      setAuthError(undefined);
      try {
        // Persist chosen gateway URL
        if (cleanUrl) {
          localStorage.setItem(STORAGE_KEYS.gatewayUrl, cleanUrl);
        } else {
          localStorage.removeItem(STORAGE_KEYS.gatewayUrl);
        }

        // If password is blank, check if target gateway has auth disabled
        if (!password) {
          const st = await fetchAuthStatus(cleanUrl, '');
          if (!st.auth_enabled || st.authenticated) {
            localStorage.setItem(STORAGE_KEYS.appMode, 'gateway');
            skipNextBootCheckRef.current = true;
            setAppMode('gateway');
            setModeResolved(true);
            setGatewayUrl(cleanUrl);
            setAuthPhase('ready');
            haptic('success');
            return;
          }
        }

        const res = await loginGateway(cleanUrl, username, password);
        localStorage.setItem(STORAGE_KEYS.authToken, res.token);
        localStorage.setItem(STORAGE_KEYS.appMode, 'gateway');
        skipNextBootCheckRef.current = true;
        setAppMode('gateway');
        setModeResolved(true);
        setAuthToken(res.token);
        setGatewayUrl(cleanUrl);
        setAuthPhase('ready');
        haptic('success');
      } catch (err) {
        setAuthError(err instanceof Error ? err.message : 'Sign in failed');
      } finally {
        setAuthLoading(false);
      }
    },
    [],
  );

  const handleSaveTailscaleApiKey = useCallback(
    async (key: string) => {
      const trimmed = key.trim();
      if (!trimmed) {
        localStorage.removeItem(STORAGE_KEYS.tailscaleApiKey);
        setTailscaleApiKey('');
        setTailscale(null);
        return;
      }
      await refreshDirectTailscale(trimmed);
      localStorage.setItem(STORAGE_KEYS.tailscaleApiKey, trimmed);
      setTailscaleApiKey(trimmed);
    },
    [refreshDirectTailscale],
  );

  const handleSaveHost = useCallback(
    async (host: Partial<HostConfig>) => {
      if (appMode === 'direct') {
        const endpoint = normalizeDirectEndpoint(host.endpoint || '');
        if (!endpoint) {
          throw new Error('Please enter a valid Rex machine URL.');
        }
        const label = inferDirectHostLabel(endpoint, host.label);
        const isTailscale = endpoint.toLowerCase().includes('.ts.net');
        const fullHost: HostConfig = {
          id: host.id || makeDirectHostId(endpoint, label),
          label,
          icon: host.icon || 'server',
          platform: host.platform || 'linux',
          transport: host.transport || (endpoint.startsWith('ws://') ? 'ws' : 'wss'),
          endpoint,
          source: host.source || 'manual',
          connectionMode: 'direct',
          connection_kind: host.connection_kind || (isTailscale ? 'tailscale-native' : 'direct'),
          ...(host.tailscale_rex_url || isTailscale
            ? { tailscale_rex_url: host.tailscale_rex_url || endpoint }
            : {}),
          ...(host.tailscale ? { tailscale: host.tailscale } : {}),
        };
        setHosts((prev) => {
          const epLower = fullHost.endpoint.toLowerCase();
          const idx = prev.findIndex(
            (h) => h.id === fullHost.id || h.endpoint.toLowerCase() === epLower,
          );
          const next =
            idx >= 0
              ? prev.map((h, i) => (i === idx ? { ...h, ...fullHost } : h))
              : [...prev, fullHost];
          saveDirectHosts(next);
          return next;
        });
        return;
      }
      await saveHost(gatewayUrl, authToken, host);
      await reloadHosts();
    },
    [appMode, authToken, gatewayUrl, reloadHosts],
  );

  const handleDeleteHost = useCallback(
    async (hostId: string) => {
      if (appMode === 'direct') {
        setHosts((prev) => {
          const next = prev.filter((h) => h.id !== hostId);
          saveDirectHosts(next);
          return next;
        });
        return;
      }
      await deleteHost(gatewayUrl, authToken, hostId);
      await reloadHosts();
    },
    [appMode, authToken, gatewayUrl, reloadHosts],
  );

  const handleUpdateGatewayUrl = useCallback((nextUrl: string) => {
    const clean = nextUrl.trim().replace(/\/+$/, '');
    if (clean) {
      localStorage.setItem(STORAGE_KEYS.gatewayUrl, clean);
    } else {
      localStorage.removeItem(STORAGE_KEYS.gatewayUrl);
    }
    setGatewayUrl(clean);
  }, []);

  const splitActiveBlock = useCallback((side: 'right' | 'bottom'): boolean => {
    const cur = activeRef.current;
    if (!cur) return false;
    const rt = runtimesRef.current[cur.hostId];
    const win = rt?.views[cur.sessionId]?.windows.find((w) => w.window_id === cur.windowId);
    if (!win) return false;
    const blocks = collectWindowBlocks(win);
    const focusedBlockId = win.focused_block_id || blocks[0]?.block_id;
    const client = clientsRef.current.get(cur.hostId);
    if (!focusedBlockId || !client) return false;
    void client.newSplit(cur.sessionId, focusedBlockId, side).catch(() => {});
    return true;
  }, []);

  const toggleZoomActiveBlock = useCallback((): boolean => {
    const cur = activeRef.current;
    if (!cur) return false;
    const rt = runtimesRef.current[cur.hostId];
    const win = rt?.views[cur.sessionId]?.windows.find((w) => w.window_id === cur.windowId);
    if (!win) return false;
    const blocks = collectWindowBlocks(win);
    const focusedBlockId = win.focused_block_id || blocks[0]?.block_id;
    const client = clientsRef.current.get(cur.hostId);
    if (!focusedBlockId || !client) return false;
    void client.zoomBlock(cur.sessionId, focusedBlockId).catch(() => {});
    return true;
  }, []);

  const closeActivePaneOrWindow = useCallback(
    (forceWindow = false): boolean => {
      const cur = activeRef.current;
      if (!cur) return false;
      const rt = runtimesRef.current[cur.hostId];
      const win = rt?.views[cur.sessionId]?.windows.find((w) => w.window_id === cur.windowId);
      const blocks = win ? collectWindowBlocks(win) : [];
      const focusedBlockId = win?.focused_block_id || blocks[0]?.block_id;
      const client = clientsRef.current.get(cur.hostId);
      if (!forceWindow && blocks.length > 1 && focusedBlockId && client) {
        void client
          .closeBlock(cur.sessionId, focusedBlockId, true)
          .then(() => showUndoToast(cur.hostId, 'pane'))
          .catch(() => {});
        return true;
      }
      void handleCloseWindow(cur.hostId, cur.sessionId, cur.windowId);
      return true;
    },
    [handleCloseWindow, showUndoToast],
  );

  const handleFocusNextPane = useCallback(() => {
    const cur = activeRef.current;
    if (!cur) return;
    const client = clientsRef.current.get(cur.hostId);
    if (!client) return;
    void client.focusNextPane(cur.sessionId).catch(() => {});
  }, []);

  const handleFocusPrevPane = useCallback(() => {
    const cur = activeRef.current;
    if (!cur) return;
    const client = clientsRef.current.get(cur.hostId);
    if (!client) return;
    void client.focusPreviousPane(cur.sessionId).catch(() => {});
  }, []);

  const handleFocusDirection = useCallback((dir: 'left' | 'right' | 'up' | 'down') => {
    const cur = activeRef.current;
    if (!cur) return;
    const client = clientsRef.current.get(cur.hostId);
    if (!client) return;
    void client.focusDirection(cur.sessionId, dir).catch(() => {});
  }, []);

  const handleSwapActivePane = useCallback(() => {
    const cur = activeRef.current;
    if (!cur) return;
    const rt = runtimesRef.current[cur.hostId];
    const win = rt?.views[cur.sessionId]?.windows.find((w) => w.window_id === cur.windowId);
    if (!win) return;
    const tiled = win.layers.find((l) => l.kind === 'tiled') || win.layers[0];
    const blocks = tiled?.blocks || [];
    if (blocks.length < 2) return;
    const focusedId = win.focused_block_id || blocks[0].block_id;
    const idx = blocks.findIndex((b) => b.block_id === focusedId);
    const other = blocks[((idx >= 0 ? idx : 0) + 1) % blocks.length];
    const client = clientsRef.current.get(cur.hostId);
    if (!client || !other || other.block_id === focusedId) return;
    void client.swapBlocks(cur.sessionId, focusedId, other.block_id).catch(() => {});
  }, []);

  const handleFloatActivePane = useCallback(() => {
    const cur = activeRef.current;
    if (!cur) return;
    const rt = runtimesRef.current[cur.hostId];
    const win = rt?.views[cur.sessionId]?.windows.find((w) => w.window_id === cur.windowId);
    const blocks = win ? collectWindowBlocks(win) : [];
    const focusedId = win?.focused_block_id || blocks[0]?.block_id;
    const client = clientsRef.current.get(cur.hostId);
    if (!client || !focusedId) return;
    void client.floatBlock(cur.sessionId, focusedId, [0.12, 0.1, 0.76, 0.76]).catch(() => {});
  }, []);

  const handleNewFloatingPane = useCallback(() => {
    const cur = activeRef.current;
    if (!cur) return;
    const client = clientsRef.current.get(cur.hostId);
    if (!client) return;
    void client.newFloatingLayer(cur.sessionId, [0.14, 0.12, 0.72, 0.72]).catch(() => {});
  }, []);

  const handleClearActiveTerminal = useCallback(() => {
    const cur = activeRef.current;
    if (!cur) return;
    const rt = runtimesRef.current[cur.hostId];
    const win = rt?.views[cur.sessionId]?.windows.find((w) => w.window_id === cur.windowId);
    const blocks = win ? collectWindowBlocks(win) : [];
    const focusedId = win?.focused_block_id || blocks[0]?.block_id;
    const client = clientsRef.current.get(cur.hostId);
    if (!client || !focusedId) return;
    void client.clearTerminal(cur.sessionId, focusedId).catch(() => {});
  }, []);

  const handleResetActiveTerminal = useCallback(() => {
    const cur = activeRef.current;
    if (!cur) return;
    const rt = runtimesRef.current[cur.hostId];
    const win = rt?.views[cur.sessionId]?.windows.find((w) => w.window_id === cur.windowId);
    const blocks = win ? collectWindowBlocks(win) : [];
    const focusedId = win?.focused_block_id || blocks[0]?.block_id;
    const client = clientsRef.current.get(cur.hostId);
    if (!client || !focusedId) return;
    void client.resetTerminal(cur.sessionId, focusedId).catch(() => {});
  }, []);

  const handleOpenPreview = useCallback((target?: PreviewTarget, blockId?: string) => {
    if (blockId) setPreviewBlockId(blockId);
    if (target) {
      setPreviewTarget(target);
      setPreviewOpen(true);
    } else {
      setPreviewOpen((v) => !v);
    }
  }, []);

  const handleCaptureLocalClipboard = useCallback(
    (text: string, source: 'local' | 'paste') => {
      if (!text.trim()) return;
      const dev = getLocalDeviceInfo();
      void recordClipboardEntry(
        {
          text,
          deviceId: dev.deviceId,
          deviceLabel: dev.deviceLabel,
          deviceIcon: dev.deviceIcon,
          source,
        },
        { gatewayUrl, authToken, appMode },
      );
    },
    [appMode, authToken, gatewayUrl],
  );

  // Platform-aware global desktop keyboard shortcuts
  // Mac: Cmd+{k,b,t,d,w,[,],l} (+ Cmd+Shift+{D,Enter,W,T,V,P}, Cmd+Alt+Arrows)
  // Linux/Windows: Ctrl+Shift+{k,b,t,d,e,o,w,z,u,y,p,[,],l} so plain Ctrl+* always reaches the shell!
  useEffect(() => {
    if (authPhase !== 'ready') return;
    const isMac = detectIsMac();

    const onKeyDown = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();

      if (isMac) {
        if (e.metaKey && e.altKey && !e.ctrlKey && !e.shiftKey) {
          if (key === 'arrowleft') {
            e.preventDefault();
            handleFocusDirection('left');
          } else if (key === 'arrowright') {
            e.preventDefault();
            handleFocusDirection('right');
          } else if (key === 'arrowup') {
            e.preventDefault();
            handleFocusDirection('up');
          } else if (key === 'arrowdown') {
            e.preventDefault();
            handleFocusDirection('down');
          }
          return;
        }
        if (!e.metaKey || e.ctrlKey || e.altKey) return;

        if (key === 'k' && !e.shiftKey) {
          e.preventDefault();
          setPaletteOpen((v) => !v);
          return;
        }
        if (key === 'b' && !e.shiftKey) {
          e.preventDefault();
          setSidebarOpen((v) => !v);
          return;
        }
        if (key === 'v' && e.shiftKey) {
          e.preventDefault();
          setClipboardOpen((v) => !v);
          return;
        }
        if (key === 'p' && e.shiftKey) {
          e.preventDefault();
          setPreviewOpen((v) => !v);
          return;
        }
        if (paletteOpen || hostsModalOpen || clipboardOpen) return;

        if (key === 't' && e.shiftKey) {
          e.preventDefault();
          void handleUndoClose();
          return;
        }
        if (key === 't' && !e.shiftKey) {
          e.preventDefault();
          const cur = activeRef.current;
          if (cur) {
            void handleCreateWindow(cur.hostId, cur.sessionId);
          } else if (hosts[0]) {
            void handleCreateSession(hosts[0].id);
          }
          return;
        }
        if (key === 'd') {
          if (splitActiveBlock(e.shiftKey ? 'bottom' : 'right')) {
            e.preventDefault();
          }
          return;
        }
        if (key === 'enter' && e.shiftKey) {
          if (toggleZoomActiveBlock()) {
            e.preventDefault();
          }
          return;
        }
        if (key === ']' && !e.shiftKey) {
          e.preventDefault();
          handleFocusNextPane();
          return;
        }
        if (key === '[' && !e.shiftKey) {
          e.preventDefault();
          handleFocusPrevPane();
          return;
        }
        if (key === 'l' && !e.shiftKey) {
          e.preventDefault();
          handleClearActiveTerminal();
          return;
        }
        if (key === 'w') {
          if (closeActivePaneOrWindow(e.shiftKey)) {
            e.preventDefault();
          }
        }
        return;
      }

      // Linux / Windows: require Ctrl+Shift without Alt/Meta
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;

      if (key === 'k') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (key === 'b') {
        e.preventDefault();
        setSidebarOpen((v) => !v);
        return;
      }
      if (key === 'y') {
        e.preventDefault();
        setClipboardOpen((v) => !v);
        return;
      }
      if (key === 'p') {
        e.preventDefault();
        setPreviewOpen((v) => !v);
        return;
      }
      if (paletteOpen || hostsModalOpen || clipboardOpen) return;

      if (key === 'u') {
        e.preventDefault();
        void handleUndoClose();
        return;
      }
      if (key === 't') {
        e.preventDefault();
        const cur = activeRef.current;
        if (cur) {
          void handleCreateWindow(cur.hostId, cur.sessionId);
        } else if (hosts[0]) {
          void handleCreateSession(hosts[0].id);
        }
        return;
      }
      if (key === 'd' || key === 'e') {
        if (splitActiveBlock('right')) {
          e.preventDefault();
        }
        return;
      }
      if (key === 'o') {
        if (splitActiveBlock('bottom')) {
          e.preventDefault();
        }
        return;
      }
      if (key === 'z') {
        if (toggleZoomActiveBlock()) {
          e.preventDefault();
        }
        return;
      }
      if (key === ']' || key === '}') {
        e.preventDefault();
        handleFocusNextPane();
        return;
      }
      if (key === '[' || key === '{') {
        e.preventDefault();
        handleFocusPrevPane();
        return;
      }
      if (key === 'l') {
        e.preventDefault();
        handleClearActiveTerminal();
        return;
      }
      if (key === 'w') {
        if (closeActivePaneOrWindow(false)) {
          e.preventDefault();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    authPhase,
    clipboardOpen,
    closeActivePaneOrWindow,
    handleClearActiveTerminal,
    handleCreateSession,
    handleCreateWindow,
    handleFocusDirection,
    handleFocusNextPane,
    handleFocusPrevPane,
    handleUndoClose,
    hosts,
    hostsModalOpen,
    paletteOpen,
    splitActiveBlock,
    toggleZoomActiveBlock,
  ]);

  // Mobile accessory bar handlers (tri-state modifier latch: off -> once -> lock -> off)
  const handleToggleCtrl = useCallback(() => {
    setModifierLatch((prev) => {
      const next: ModifierLatch = { ...prev, ctrl: cycleLatchState(prev.ctrl) };
      modifierLatchRef.current = next;
      return next;
    });
  }, []);

  const handleToggleAlt = useCallback(() => {
    setModifierLatch((prev) => {
      const next: ModifierLatch = { ...prev, alt: cycleLatchState(prev.alt) };
      modifierLatchRef.current = next;
      return next;
    });
  }, []);

  const handleConsumeModifiers = useCallback(() => {
    setModifierLatch((prev) => {
      const nextCtrl: LatchState = prev.ctrl === 'once' ? 'off' : prev.ctrl;
      const nextAlt: LatchState = prev.alt === 'once' ? 'off' : prev.alt;
      if (nextCtrl === prev.ctrl && nextAlt === prev.alt) return prev;
      const next: ModifierLatch = { ctrl: nextCtrl, alt: nextAlt };
      modifierLatchRef.current = next;
      return next;
    });
  }, []);

  const handleRegisterFocusedInput = useCallback((fn: ((input: TermInput) => void) | null) => {
    focusedInputRef.current = fn;
  }, []);

  const activeRuntime = active ? runtimesMap[active.hostId] : undefined;
  const activeSession = active
    ? activeRuntime?.sessions.find((s) => s.session_id === active.sessionId)
    : undefined;
  const activeView = active ? activeRuntime?.views[active.sessionId] : undefined;
  const activeWindow = active
    ? activeView?.windows.find((w) => w.window_id === active.windowId)
    : undefined;
  const activeControl = active ? clientsRef.current.get(active.hostId) : undefined;
  const activeBlocks = activeWindow ? collectWindowBlocks(activeWindow) : [];
  const activeFocusedBlockId =
    activeWindow?.focused_block_id || activeBlocks[0]?.block_id || null;

  const handleMobileSendKey = useCallback(
    (input: TermInput) => {
      if (focusedInputRef.current) {
        focusedInputRef.current(input);
        return;
      }
      if (active && activeControl && activeFocusedBlockId) {
        if (typeof input === 'string') {
          activeControl.writeTerminal(active.sessionId, activeFocusedBlockId, input);
        } else if ('paste' in input) {
          activeControl.pasteTerminal(active.sessionId, activeFocusedBlockId, input.paste);
        } else {
          const seq = encodeTermKey(input.key, {
            shift: input.shift,
            ctrl: input.ctrl,
            alt: input.alt,
          });
          activeControl.writeTerminal(active.sessionId, activeFocusedBlockId, seq);
        }
      }
    },
    [active, activeControl, activeFocusedBlockId],
  );

  const handleMobilePaste = useCallback(() => {
    if (!active || !activeControl || !activeFocusedBlockId) return;
    void navigator.clipboard
      ?.readText()
      .then((text) => {
        if (text) {
          activeControl.pasteTerminal(active.sessionId, activeFocusedBlockId, text);
        }
      })
      .catch(() => {});
  }, [active, activeControl, activeFocusedBlockId]);

  // Checking auth state
  if (authPhase === 'checking') {
    return (
      <div className="rex-login-screen">
        <div className="rex-empty-state">
          <img src="/rex-icon.svg" alt="Rex" />
          <div style={{ fontSize: 13, color: 'var(--rex-txt-2)' }}>
            {modeResolved && appMode === 'gateway'
              ? 'Connecting to Rex Gateway…'
              : 'Connecting to Rex…'}
          </div>
        </div>
      </div>
    );
  }

  // Login / Direct Connect screen
  if (authPhase === 'login') {
    return (
      <LoginScreen
        mode={appMode}
        gatewayUrl={gatewayUrl}
        defaultUsername={defaultUsername}
        error={authError}
        loading={authLoading}
        onSubmit={handleLoginSubmit}
        onDirectConnect={handleDirectConnect}
        onSwitchToGateway={handleSwitchToGateway}
      />
    );
  }

  const attentionCount = runtimes.reduce((acc, rt) => {
    return (
      acc +
      Object.values(rt.blockMeta).filter(
        (m) => m.needsAttention || m.status === 'blocked' || m.status === 'waiting',
      ).length
    );
  }, 0);

  const activeWindowInfo =
    activeWindow && activeRuntime
      ? getWindowTitle(activeWindow, activeRuntime.blockMeta)
      : null;

  return (
    <>
      {isMobile ? (
        active && activeRuntime && activeWindow && activeControl ? (
          <div className="rex-mobile-term-shell">
            <header className="rex-mobile-term-header">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  minWidth: 0,
                  flex: 1,
                }}
              >
                <button
                  type="button"
                  className="rex-icon-btn"
                  title="Back to Sessions"
                  onClick={() => setActive(null)}
                >
                  <ChevronLeft size={18} strokeWidth={2} />
                </button>

                {activeWindowInfo && (
                  <>
                    {(() => {
                      const vis = resolveBlockVisual(
                        activeWindowInfo.title,
                        activeWindowInfo.processName,
                      );
                      return (
                        <span
                          className="rex-app-badge"
                          style={{
                            width: 18,
                            height: 18,
                            borderRadius: 5,
                            background: vis.bg,
                            color: vis.fg,
                          }}
                        >
                          {vis.glyph}
                        </span>
                      );
                    })()}
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        minWidth: 0,
                        flex: 1,
                        lineHeight: 1.2,
                      }}
                    >
                      <span className="rex-pane-title" style={{ color: 'var(--rex-txt-1)' }}>
                        {activeWindowInfo.title}
                      </span>
                      <span
                        style={{
                          fontSize: 10.5,
                          color: 'var(--rex-txt-3)',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        <HostIcon icon={activeRuntime.host.icon} size={10} />
                        <span>{activeRuntime.host.label}</span>
                        {activeWindowInfo.pwd && <span>· {activeWindowInfo.pwd}</span>}
                      </span>
                    </div>
                  </>
                )}
              </div>

              <div className="rex-pane-actions">
                <button
                  type="button"
                  className={`rex-icon-btn ${previewOpen ? 'active' : ''}`}
                  title="Leaf Preview (Files & Web)"
                  onClick={() => handleOpenPreview({ kind: 'files', path: activeFocusedBlockId ? activeRuntime.blockMeta[activeFocusedBlockId]?.pwd : undefined }, activeFocusedBlockId || undefined)}
                >
                  <BookOpen size={15} strokeWidth={1.7} />
                </button>
                <button
                  type="button"
                  className="rex-icon-btn"
                  title="Clipboard History"
                  onClick={() => setClipboardOpen(true)}
                >
                  <ClipboardList size={15} strokeWidth={1.7} />
                </button>
                {activeFocusedBlockId && (
                  <>
                    <button
                      type="button"
                      className="rex-icon-btn"
                      title="Split Right"
                      onClick={() =>
                        void activeControl
                          .newSplit(active.sessionId, activeFocusedBlockId, 'right')
                          .catch(() => {})
                      }
                    >
                      <Columns2 size={15} strokeWidth={1.7} />
                    </button>
                    <button
                      type="button"
                      className="rex-icon-btn"
                      title="Split Down"
                      onClick={() =>
                        void activeControl
                          .newSplit(active.sessionId, activeFocusedBlockId, 'bottom')
                          .catch(() => {})
                      }
                    >
                      <Rows2 size={15} strokeWidth={1.7} />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="rex-icon-btn"
                  title={activeBlocks.length > 1 ? 'Close Pane' : 'Close Window'}
                  onClick={() => {
                    if (activeBlocks.length > 1 && activeFocusedBlockId) {
                      void activeControl
                        .closeBlock(active.sessionId, activeFocusedBlockId)
                        .catch(() => {});
                    } else {
                      void handleCloseWindow(active.hostId, active.sessionId, active.windowId);
                    }
                  }}
                >
                  <X size={16} strokeWidth={1.8} />
                </button>
              </div>
            </header>

            {activeBlocks.length > 1 && (
              <div className="rex-mobile-pane-tabs" role="tablist" aria-label="Window panes">
                {activeBlocks.map((b, idx) => {
                  const meta = activeRuntime.blockMeta[b.block_id];
                  const label = meta?.title || b.label || meta?.processName || `Pane ${idx + 1}`;
                  const isFocused = b.block_id === activeFocusedBlockId;
                  return (
                    <button
                      key={b.block_id}
                      type="button"
                      role="tab"
                      aria-selected={isFocused}
                      className={`rex-pane-chip ${isFocused ? 'active' : ''}`}
                      onClick={() =>
                        void activeControl.focusBlock(active.sessionId, b.block_id).catch(() => {})
                      }
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            )}

            <div style={{ flex: 1, minHeight: 0, display: 'flex', overflow: 'hidden' }}>
              {renderMountedWindows.map((target) => {
                const rt = runtimesMap[target.hostId];
                const view = rt?.views[target.sessionId];
                const win = view?.windows.find((w) => w.window_id === target.windowId);
                const ctrl = clientsRef.current.get(target.hostId);
                if (!rt || !win || !ctrl) return null;
                const isActiveWin =
                  active.hostId === target.hostId &&
                  active.sessionId === target.sessionId &&
                  active.windowId === target.windowId;
                return (
                  <div
                    key={targetKey(target)}
                    style={
                      isActiveWin
                        ? { display: 'flex', flex: 1, minHeight: 0, width: '100%', height: '100%' }
                        : { display: 'none' }
                    }
                  >
                    <SplitLayout
                      hostId={target.hostId}
                      sessionId={target.sessionId}
                      windowView={win}
                      blockMeta={rt.blockMeta}
                      theme={theme}
                      fontSize={fontSize}
                      rttMs={rt.rttMs}
                      localEchoMode={localEchoMode}
                      gatewayUrl={gatewayUrl}
                      authToken={authToken}
                      control={ctrl}
                      ticketMap={ticketMaps[target.hostId] || {}}
                      directEndpoint={resolveDirectEndpoint(rt.host, appMode, directFallbackIds)}
                      isMobile={true}
                      visible={isActiveWin}
                      modifierLatchRef={modifierLatchRef}
                      onConsumeModifiers={handleConsumeModifiers}
                      onRegisterFocusedInput={handleRegisterFocusedInput}
                      onOpenPreview={handleOpenPreview}
                      onCopyCapture={handleCaptureLocalClipboard}
                      onUploadStatus={(message, detail, tone) =>
                        pushToast({ message, detail, tone }, tone === 'error' ? 5000 : 3200)
                      }
                      onPaneClosed={(label) => showUndoToast(target.hostId, label)}
                    />
                  </div>
                );
              })}
            </div>

            <MobileAccessoryBar
              latch={modifierLatch}
              onToggleCtrl={handleToggleCtrl}
              onToggleAlt={handleToggleAlt}
              onSendKey={handleMobileSendKey}
              onPaste={handleMobilePaste}
              onHideKeyboard={() => {
                (document.activeElement as HTMLElement | null)?.blur?.();
              }}
            />
          </div>
        ) : limitsOpen ? (
          <LimitsPage
            runtimes={runtimes}
            limitsMap={limitsMap}
            gatewayUrl={gatewayUrl}
            loading={limitsLoading}
            error={limitsError}
            onRefresh={() => void loadLimits(true)}
            onBack={() => setLimitsOpen(false)}
          />
        ) : (
          <MobileHome
            runtimes={runtimes}
            attentionOnly={attentionOnly}
            theme={theme}
            batteries={batteries}
            tailscaleDevices={tailscale?.devices || []}
            tailnet={tailscale?.tailnet}
            refreshingTailscale={refreshingTailscale}
            onSelectWindow={handleSelectWindow}
            onCreateSession={(hostId) => void handleCreateSession(hostId)}
            onDestroySession={(hostId, sessionId) => void handleDestroySession(hostId, sessionId)}
            onRenameSession={(hostId, sessionId, label) =>
              void handleRenameSession(hostId, sessionId, label)
            }
            onCreateWindow={(hostId, sessionId) => void handleCreateWindow(hostId, sessionId)}
            onReconnectHost={handleReconnectHost}
            onRefreshTailscale={() => void handleRefreshTailscale()}
            onToggleTheme={handleToggleTheme}
            onToggleAttentionOnly={() => setAttentionOnly((v) => !v)}
            onOpenPalette={() => setPaletteOpen(true)}
            onOpenLimits={() => setLimitsOpen(true)}
            onOpenHosts={() => setHostsModalOpen(true)}
          />
        )
      ) : (
        <div className="rex-shell">
          <Sidebar
            collapsed={!sidebarOpen}
            runtimes={runtimes}
            active={active}
            attentionOnly={attentionOnly}
            theme={theme}
            batteries={batteries}
            localEchoMode={localEchoMode}
            tailscaleDevices={tailscale?.devices || []}
            tailnet={tailscale?.tailnet}
            refreshingTailscale={refreshingTailscale}
            onToggleCollapse={() => setSidebarOpen(false)}
            onToggleAttentionOnly={() => setAttentionOnly((v) => !v)}
            onOpenPalette={() => setPaletteOpen(true)}
            onSelectWindow={handleSelectWindow}
            onCreateSession={(hostId) => void handleCreateSession(hostId)}
            onDestroySession={(hostId, sessionId) => {
              void handleDestroySession(hostId, sessionId).then(() => showUndoToast(hostId, 'session'));
            }}
            onRenameSession={(hostId, sessionId, label) =>
              void handleRenameSession(hostId, sessionId, label)
            }
            onRenameWindow={(hostId, sessionId, windowId, label) =>
              void handleRenameWindow(hostId, sessionId, windowId, label)
            }
            onCreateWindow={(hostId, sessionId) => void handleCreateWindow(hostId, sessionId)}
            onCloseWindow={(hostId, sessionId, windowId) =>
              void handleCloseWindow(hostId, sessionId, windowId)
            }
            onReconnectHost={handleReconnectHost}
            onRefreshTailscale={() => void handleRefreshTailscale()}
            onToggleTheme={handleToggleTheme}
            onCycleLocalEcho={handleCycleLocalEcho}
            onOpenHosts={() => setHostsModalOpen(true)}
            onOpenLimits={() => setLimitsOpen((v) => !v)}
            limitsOpen={limitsOpen}
            onOpenClipboard={() => setClipboardOpen(true)}
            onTogglePreview={() => handleOpenPreview()}
            previewOpen={previewOpen}
            onSignOut={handleSignOut}
          />

          <main className="rex-workspace">
            {!sidebarOpen && (
              <TopTabBar
                activeRuntime={activeRuntime}
                activeSession={activeSession}
                activeView={activeView}
                active={active}
                attentionOnly={attentionOnly}
                attentionCount={attentionCount}
                previewOpen={previewOpen}
                onExpandSidebar={() => setSidebarOpen(true)}
                onToggleAttentionOnly={() => setAttentionOnly((v) => !v)}
                onOpenPalette={() => setPaletteOpen(true)}
                onOpenClipboard={() => setClipboardOpen(true)}
                onTogglePreview={() => handleOpenPreview()}
                onSelectWindow={handleSelectWindow}
                onRenameWindow={(hostId, sessionId, windowId, label) =>
                  void handleRenameWindow(hostId, sessionId, windowId, label)
                }
                onMoveWindow={(hostId, sessionId, windowId, beforeWindowId) =>
                  void handleMoveWindow(hostId, sessionId, windowId, beforeWindowId)
                }
                onCreateWindow={() => {
                  if (active) {
                    void handleCreateWindow(active.hostId, active.sessionId);
                  } else if (runtimes[0]) {
                    void handleCreateSession(runtimes[0].host.id);
                  }
                }}
                onCloseWindow={(hostId, sessionId, windowId) =>
                  void handleCloseWindow(hostId, sessionId, windowId)
                }
              />
            )}

            {limitsOpen && (
              <LimitsPage
                runtimes={runtimes}
                limitsMap={limitsMap}
                gatewayUrl={gatewayUrl}
                loading={limitsLoading}
                error={limitsError}
                onRefresh={() => void loadLimits(true)}
                onBack={() => setLimitsOpen(false)}
              />
            )}

            {active && activeRuntime && activeWindow && activeControl ? (
              <div className="rex-workspace-body" style={limitsOpen ? { display: 'none' } : undefined}>
                <div className="rex-workspace-windows">
                  {renderMountedWindows.map((target) => {
                    const rt = runtimesMap[target.hostId];
                    const view = rt?.views[target.sessionId];
                    const win = view?.windows.find((w) => w.window_id === target.windowId);
                    const ctrl = clientsRef.current.get(target.hostId);
                    if (!rt || !win || !ctrl) return null;
                    const isActiveWin =
                      active.hostId === target.hostId &&
                      active.sessionId === target.sessionId &&
                      active.windowId === target.windowId;
                    return (
                      <div
                        key={targetKey(target)}
                        style={
                          isActiveWin
                            ? { display: 'flex', flex: 1, minHeight: 0, width: '100%', height: '100%' }
                            : { display: 'none' }
                        }
                      >
                        <SplitLayout
                          hostId={target.hostId}
                          sessionId={target.sessionId}
                          windowView={win}
                          blockMeta={rt.blockMeta}
                          theme={theme}
                          fontSize={fontSize}
                          rttMs={rt.rttMs}
                          localEchoMode={localEchoMode}
                          gatewayUrl={gatewayUrl}
                          authToken={authToken}
                          control={ctrl}
                          ticketMap={ticketMaps[target.hostId] || {}}
                          directEndpoint={resolveDirectEndpoint(rt.host, appMode, directFallbackIds)}
                          isMobile={false}
                          visible={isActiveWin}
                          onOpenPreview={handleOpenPreview}
                          onCopyCapture={handleCaptureLocalClipboard}
                          onUploadStatus={(message, detail, tone) =>
                            pushToast({ message, detail, tone }, tone === 'error' ? 5000 : 3200)
                          }
                          onPaneClosed={(label) => showUndoToast(target.hostId, label)}
                        />
                      </div>
                    );
                  })}
                </div>
                {previewOpen && activeFocusedBlockId && (
                  <LeafPreviewPane
                    open={previewOpen}
                    target={previewTarget}
                    hostId={active.hostId}
                    hostLabel={activeRuntime.host.label}
                    sessionId={active.sessionId}
                    blockId={
                      previewBlockId && activeBlocks.some((b) => b.block_id === previewBlockId)
                        ? previewBlockId
                        : activeFocusedBlockId
                    }
                    initialPwd={activeRuntime.blockMeta[activeFocusedBlockId]?.pwd}
                    ports={activeBlocks.flatMap((b) => activeRuntime.blockMeta[b.block_id]?.ports || [])}
                    gatewayUrl={gatewayUrl}
                    authToken={authToken}
                    directEndpoint={resolveDirectEndpoint(activeRuntime.host, appMode, directFallbackIds)}
                    control={activeControl}
                    isMobile={false}
                    widthPx={previewWidth}
                    onResizeWidth={setPreviewWidth}
                    onChangeTarget={setPreviewTarget}
                    onClose={() => setPreviewOpen(false)}
                  />
                )}
              </div>
            ) : (
              <div className="rex-empty-state">
                <img src="/rex-icon.svg" alt="Rex" />
                <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--rex-txt-1)' }}>
                  No terminal window selected
                </div>
                <div style={{ maxWidth: 340, fontSize: 12.5 }}>
                  Start a new Rex session on any connected machine or manage your machines.
                </div>
                <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
                  {(() => {
                    const preferredHost =
                      runtimes.find((r) => r.state === 'connected') || runtimes[0];
                    if (!preferredHost) return null;
                    return (
                      <button
                        type="button"
                        className="rex-btn-primary"
                        disabled={preferredHost.state !== 'connected'}
                        onClick={() => void handleCreateSession(preferredHost.host.id)}
                      >
                        <Plus size={14} strokeWidth={2} />
                        New Session on {preferredHost.host.label}
                      </button>
                    );
                  })()}
                  <button
                    type="button"
                    className="rex-btn-secondary"
                    onClick={() => setHostsModalOpen(true)}
                  >
                    <Server size={14} strokeWidth={1.7} />
                    Manage Machines
                  </button>
                </div>
              </div>
            )}
          </main>
        </div>
      )}

      <CommandPalette
        open={paletteOpen}
        runtimes={runtimes}
        active={active}
        theme={theme}
        localEchoMode={localEchoMode}
        onClose={() => setPaletteOpen(false)}
        onSelectWindow={(hostId, sessionId, windowId) => {
          handleSelectWindow(hostId, sessionId, windowId);
          setPaletteOpen(false);
        }}
        onCreateSession={(hostId) => {
          void handleCreateSession(hostId);
          setPaletteOpen(false);
        }}
        onDestroySession={(hostId, sessionId) => {
          void handleDestroySession(hostId, sessionId);
          setPaletteOpen(false);
        }}
        onNewWindow={() => {
          const cur = activeRef.current;
          if (cur) {
            void handleCreateWindow(cur.hostId, cur.sessionId);
          } else if (hosts[0]) {
            void handleCreateSession(hosts[0].id);
          }
        }}
        onSplitRight={() => {
          splitActiveBlock('right');
        }}
        onSplitDown={() => {
          splitActiveBlock('bottom');
        }}
        onToggleZoom={() => {
          toggleZoomActiveBlock();
        }}
        onClosePane={() => {
          closeActivePaneOrWindow(false);
        }}
        onUndoClose={() => {
          void handleUndoClose();
        }}
        onFocusNextPane={handleFocusNextPane}
        onFocusPrevPane={handleFocusPrevPane}
        onSwapPane={handleSwapActivePane}
        onFloatPane={handleFloatActivePane}
        onNewFloatingPane={handleNewFloatingPane}
        onClearTerminal={handleClearActiveTerminal}
        onResetTerminal={handleResetActiveTerminal}
        onTransferWindow={(toSessionId) => {
          void handleTransferWindow(toSessionId);
        }}
        onOpenPreview={() => {
          handleOpenPreview();
        }}
        onOpenClipboard={() => {
          setClipboardOpen(true);
        }}
        onOpenLimits={() => {
          setPaletteOpen(false);
          setLimitsOpen(true);
        }}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        onToggleTheme={handleToggleTheme}
        onCycleLocalEcho={handleCycleLocalEcho}
        onOpenHosts={() => {
          setPaletteOpen(false);
          setHostsModalOpen(true);
        }}
      />

      <ClipboardModal
        open={clipboardOpen}
        gatewayUrl={gatewayUrl}
        authToken={authToken}
        appMode={appMode}
        hasActiveTerminal={Boolean(active && activeControl && activeFocusedBlockId)}
        onPasteToTerminal={(text) => {
          if (active && activeControl && activeFocusedBlockId) {
            activeControl.pasteTerminal(active.sessionId, activeFocusedBlockId, text);
            pushToast({ message: 'Pasted to terminal', tone: 'success' }, 2000);
          }
        }}
        onClose={() => setClipboardOpen(false)}
      />

      {isMobile && previewOpen && active && activeRuntime && activeControl && activeFocusedBlockId && (
        <LeafPreviewPane
          open={previewOpen}
          target={previewTarget}
          hostId={active.hostId}
          hostLabel={activeRuntime.host.label}
          sessionId={active.sessionId}
          blockId={
            previewBlockId && activeBlocks.some((b) => b.block_id === previewBlockId)
              ? previewBlockId
              : activeFocusedBlockId
          }
          initialPwd={activeRuntime.blockMeta[activeFocusedBlockId]?.pwd}
          ports={activeBlocks.flatMap((b) => activeRuntime.blockMeta[b.block_id]?.ports || [])}
          gatewayUrl={gatewayUrl}
          authToken={authToken}
          directEndpoint={resolveDirectEndpoint(activeRuntime.host, appMode, directFallbackIds)}
          control={activeControl}
          isMobile={true}
          widthPx={previewWidth}
          onResizeWidth={setPreviewWidth}
          onChangeTarget={setPreviewTarget}
          onClose={() => setPreviewOpen(false)}
        />
      )}

      <ToastBar toasts={toasts} isMobile={isMobile} onDismiss={dismissToast} />

      <HostsModal
        open={hostsModalOpen}
        hosts={hosts}
        runtimes={runtimes}
        tailscaleDevices={tailscale?.devices || []}
        tailscaleAvailable={tailscale?.available}
        tailnet={tailscale?.tailnet}
        selfIp={tailscale?.self_ip}
        refreshingTailscale={refreshingTailscale}
        gatewayUrl={gatewayUrl}
        localEchoMode={localEchoMode}
        fontSize={fontSize}
        appMode={appMode}
        tailscaleApiKey={tailscaleApiKey}
        onSaveTailscaleApiKey={handleSaveTailscaleApiKey}
        hapticsEnabled={hapticsEnabled}
        onToggleHaptics={handleToggleHaptics}
        onClose={() => setHostsModalOpen(false)}
        onRefreshTailscale={() => void handleRefreshTailscale()}
        onSaveHost={handleSaveHost}
        onDeleteHost={handleDeleteHost}
        onUpdateGatewayUrl={handleUpdateGatewayUrl}
        onSetLocalEchoMode={setLocalEchoMode}
        onSetFontSize={setFontSize}
      />
    </>
  );
}
