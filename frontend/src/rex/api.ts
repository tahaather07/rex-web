import type {
  ClipboardEntry,
  HostBattery,
  HostConfig,
  HostLimitsReport,
  TailscaleDiscoveryResponse,
} from './types';

export interface AuthStatus {
  /** 'tailscale': the gateway authenticates via Tailscale identity headers (no token, no login screen). */
  auth_mode?: 'password' | 'tailscale';
  login?: string;
  auth_enabled: boolean;
  password_login: boolean;
  authenticated: boolean;
  username: string;
}

const DEFAULT_GATEWAY_TIMEOUT_MS = 6000;
const GATEWAY_DETECT_TIMEOUT_MS = 2500;
const TAILSCALE_API_TIMEOUT_MS = 12000;

export async function gatewayFetch<T = unknown>(
  gatewayUrl: string,
  path: string,
  opts: {
    method?: string;
    token?: string;
    body?: unknown;
    timeoutMs?: number;
  } = {},
): Promise<T> {
  const base = gatewayUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {};
  if (opts.token) {
    headers['Authorization'] = `Bearer ${opts.token}`;
  }
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_GATEWAY_TIMEOUT_MS;
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  let resp: Response;
  try {
    resp = await fetch(`${base}${path}`, {
      method: opts.method || 'GET',
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Gateway request timed out after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }

  const text = await resp.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text || `HTTP ${resp.status}` };
  }
  if (!resp.ok) {
    const errMsg = (data as { error?: string })?.error || `HTTP ${resp.status}`;
    const err = new Error(errMsg) as Error & { status?: number };
    err.status = resp.status;
    throw err;
  }
  return data as T;
}

export async function detectLocalGateway(baseUrl: string): Promise<boolean> {
  const base = baseUrl.replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), GATEWAY_DETECT_TIMEOUT_MS);
  try {
    const resp = await fetch(`${base}/api/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!resp.ok) return false;
    const data = (await resp.json()) as { ok?: boolean; service?: string };
    return data?.service === 'rex-web-gateway';
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function discoverTailscaleViaApi(
  apiKey: string,
): Promise<TailscaleDiscoveryResponse> {
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new Error('Please enter a Tailscale API key.');
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), TAILSCALE_API_TIMEOUT_MS);
  let resp: Response;
  try {
    resp = await fetch('/api/tailscale-devices', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ apiKey: trimmedKey }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Timed out contacting Tailscale discovery endpoint.');
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }

  const text = await resp.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text || `HTTP ${resp.status}` };
  }
  if (!resp.ok) {
    const errMsg = (data as { error?: string })?.error || `HTTP ${resp.status}`;
    const err = new Error(errMsg) as Error & { status?: number };
    err.status = resp.status;
    throw err;
  }
  return data as TailscaleDiscoveryResponse;
}

export async function fetchAuthStatus(gatewayUrl: string, token: string): Promise<AuthStatus> {
  return gatewayFetch<AuthStatus>(gatewayUrl, '/api/auth/status', { token });
}

export async function loginGateway(
  gatewayUrl: string,
  username: string,
  password: string,
): Promise<{ token: string; expires_at: number }> {
  return gatewayFetch(gatewayUrl, '/api/auth/login', {
    method: 'POST',
    body: { username, password },
  });
}

export async function fetchHosts(
  gatewayUrl: string,
  token: string,
  refresh = false,
): Promise<HostConfig[]> {
  const path = refresh ? '/api/hosts?refresh=1' : '/api/hosts';
  const res = await gatewayFetch<{ hosts: HostConfig[] }>(gatewayUrl, path, {
    token,
    timeoutMs: 15000,
  });
  return res.hosts || [];
}

/** Battery per host id; hosts without a battery (desktops) are left out. */
export async function fetchBatteries(
  gatewayUrl: string,
  token: string,
): Promise<Record<string, HostBattery>> {
  const res = await gatewayFetch<{ batteries?: Record<string, HostBattery> }>(gatewayUrl, '/api/battery', {
    token,
    timeoutMs: 15000,
  });
  return res.batteries || {};
}

/** Provider usage limits per host id. */
export async function fetchLimits(
  gatewayUrl: string,
  token: string,
  refresh = false,
): Promise<Record<string, HostLimitsReport>> {
  const path = refresh ? '/api/limits?refresh=1' : '/api/limits';
  const res = await gatewayFetch<{ limits?: Record<string, HostLimitsReport> }>(gatewayUrl, path, {
    token,
    timeoutMs: 20000,
  });
  return res.limits || {};
}

export async function fetchTailscaleDevices(
  gatewayUrl: string,
  token: string,
  refresh = false,
): Promise<TailscaleDiscoveryResponse> {
  if (refresh) {
    return gatewayFetch<TailscaleDiscoveryResponse>(gatewayUrl, '/api/tailscale/refresh', {
      method: 'POST',
      token,
      timeoutMs: 15000,
    });
  }
  return gatewayFetch<TailscaleDiscoveryResponse>(gatewayUrl, '/api/tailscale/devices', {
    token,
    timeoutMs: 15000,
  });
}

export async function saveHost(
  gatewayUrl: string,
  token: string,
  host: Partial<HostConfig>,
): Promise<HostConfig> {
  const res = await gatewayFetch<{ host: HostConfig }>(gatewayUrl, '/api/hosts', {
    method: 'POST',
    token,
    body: host,
  });
  return res.host;
}

export async function deleteHost(gatewayUrl: string, token: string, hostId: string): Promise<void> {
  await gatewayFetch(gatewayUrl, `/api/hosts/${encodeURIComponent(hostId)}`, {
    method: 'DELETE',
    token,
  });
}

export async function fetchClipboardEntries(
  gatewayUrl: string,
  token: string,
  deviceId?: string,
): Promise<ClipboardEntry[]> {
  const qs = deviceId && deviceId !== 'all' ? `?device=${encodeURIComponent(deviceId)}` : '';
  const res = await gatewayFetch<{ entries?: ClipboardEntry[] }>(
    gatewayUrl,
    `/api/clipboard${qs}`,
    { token },
  );
  return Array.isArray(res?.entries) ? res.entries : [];
}

export async function postClipboardEntry(
  gatewayUrl: string,
  token: string,
  entry: {
    text: string;
    deviceId: string;
    deviceLabel: string;
    deviceIcon?: string;
    source: ClipboardEntry['source'];
  },
): Promise<ClipboardEntry | null> {
  const res = await gatewayFetch<{ entry?: ClipboardEntry | null }>(gatewayUrl, '/api/clipboard', {
    method: 'POST',
    token,
    body: entry,
  });
  return res?.entry ?? null;
}

export async function pinClipboardEntryApi(
  gatewayUrl: string,
  token: string,
  id: string,
): Promise<ClipboardEntry | null> {
  const res = await gatewayFetch<{ entry?: ClipboardEntry | null }>(
    gatewayUrl,
    `/api/clipboard/${encodeURIComponent(id)}/pin`,
    {
      method: 'POST',
      token,
    },
  );
  return res?.entry ?? null;
}

export async function deleteClipboardEntryApi(
  gatewayUrl: string,
  token: string,
  id: string,
): Promise<void> {
  await gatewayFetch(gatewayUrl, `/api/clipboard/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token,
  });
}

export async function clearClipboardEntriesApi(
  gatewayUrl: string,
  token: string,
  deviceId?: string,
): Promise<void> {
  const qs = deviceId && deviceId !== 'all' ? `?device=${encodeURIComponent(deviceId)}` : '';
  await gatewayFetch(gatewayUrl, `/api/clipboard${qs}`, {
    method: 'DELETE',
    token,
  });
}

export function buildPortProxyUrl(
  gatewayUrl: string,
  hostId: string,
  port: number,
  token?: string,
  subpath = '',
): string {
  const base = gatewayUrl.replace(/\/+$/, '');
  const cleanPort = Math.trunc(port);
  const rawSub = subpath.trim();
  const normalizedSub = !rawSub ? '/' : rawSub.startsWith('/') ? rawSub : `/${rawSub}`;
  let url = `${base}/api/hosts/${encodeURIComponent(hostId)}/port/${cleanPort}${normalizedSub}`;
  if (token) {
    const sep = url.includes('?') ? '&' : '?';
    url += `${sep}token=${encodeURIComponent(token)}`;
  }
  return url;
}

export function buildWebProxyUrl(
  gatewayUrl: string,
  targetUrl: string,
  token?: string,
): string {
  const base = gatewayUrl.replace(/\/+$/, '');
  const params = new URLSearchParams({ url: targetUrl });
  if (token) params.set('token', token);
  return `${base}/api/web-proxy?${params.toString()}`;
}
