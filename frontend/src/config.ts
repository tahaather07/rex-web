export const DEFAULT_GATEWAY_URL =
  (import.meta.env.VITE_GATEWAY_URL as string | undefined)?.replace(/\/+$/, '') ||
  '';

export const STORAGE_KEYS = {
  gatewayUrl: 'rex_web_gateway_url',
  authToken: 'rex_web_auth_token',
  theme: 'rex_web_theme',
  localEcho: 'rex_web_local_echo_v3',
  fontSize: 'rex_web_font_size',
  sidebarOpen: 'rex_web_sidebar_open',
  appMode: 'rex_web_app_mode_v1',
  directHosts: 'rex_web_direct_hosts_v1',
  tailscaleApiKey: 'rex_web_ts_api_key_v1',
} as const;

export function isLocalOrigin(): boolean {
  const h = window.location.hostname;
  if (
    h === 'localhost' ||
    h === '127.0.0.1' ||
    h.startsWith('192.168.') ||
    h.startsWith('10.') ||
    h.startsWith('100.') ||
    h.endsWith('.ts.net') ||
    h.endsWith('.local') ||
    /^\d+\.\d+\.\d+\.\d+$/.test(h)
  ) {
    return true;
  }
  return window.location.protocol === 'http:';
}

export function getInitialGatewayUrl(): string {
  const saved = localStorage.getItem(STORAGE_KEYS.gatewayUrl);
  if (saved) {
    const clean = saved.replace(/\/+$/, '');
    // Ignore stale loopback URLs when served from a Tailscale HTTPS gateway origin.
    const isRemoteTs =
      typeof window !== 'undefined' && window.location.hostname.endsWith('.ts.net');
    const isLoopbackSaved = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(clean);
    if (!isRemoteTs || !isLoopbackSaved) {
      return clean;
    }
  }
  // When running Vite dev or served directly from the local gateway, use same origin
  if (isLocalOrigin()) return '';
  return DEFAULT_GATEWAY_URL;
}

export function toWebSocketUrl(httpBase: string, path: string, token: string): string {
  const base = httpBase || window.location.origin;
  const wsBase = base.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:').replace(/\/+$/, '');
  const sep = path.includes('?') ? '&' : '?';
  const qs = token ? `${sep}token=${encodeURIComponent(token)}` : '';
  return `${wsBase}${path}${qs}`;
}

export function toDirectRexWebSocketUrl(
  endpoint: string,
  path: '/api/control' | '/api/data',
): string {
  const trimmed = endpoint.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('Direct Rex endpoint URL is required');
  }

  let normalized = trimmed;
  if (/^https:\/\//i.test(normalized)) {
    normalized = `wss://${normalized.slice('https://'.length)}`;
  } else if (/^http:\/\//i.test(normalized)) {
    normalized = `ws://${normalized.slice('http://'.length)}`;
  } else if (!/^wss?:\/\//i.test(normalized)) {
    normalized = `wss://${normalized}`;
  }

  // Strip any existing Rex API path suffix so users can paste full or base URLs cleanly
  normalized = normalized.replace(/\/api\/(?:control|data)$/i, '').replace(/\/+$/, '');
  return `${normalized}${path}`;
}
