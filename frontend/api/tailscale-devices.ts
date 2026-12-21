/**
 * Stateless Vercel Serverless Function for Multi-User Tailscale Device Discovery.
 *
 * - Exchanges optional OAuth client credentials or uses a user-supplied read-only
 *   Tailscale API key to query `GET https://api.tailscale.com/api/v2/tailnet/-/devices`.
 * - Normalizes peers into `TailscaleDevice[]` with native `rex-*` tsnet nodes marked
 *   as `rex_detected: true, connection_kind: 'tailscale-native', transport: 'wss'`.
 * - Zero persistence, zero secret logging, `Cache-Control: no-store`.
 */

interface IncomingReq {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: unknown;
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
}

interface ServerRes {
  statusCode: number;
  setHeader: (name: string, value: string) => void;
  end: (body?: string) => void;
  status?: (code: number) => ServerRes;
  json?: (data: unknown) => void;
}

interface RequestPayload {
  apiKey?: string;
  clientId?: string;
  clientSecret?: string;
}

interface RawTailscaleDevice {
  id?: string;
  nodeId?: string;
  name?: string;
  hostname?: string;
  addresses?: string[];
  os?: string;
  lastSeen?: string;
  connectedToControl?: boolean;
  tags?: string[];
  clientVersion?: string;
}

interface NormalizedTailscaleDevice {
  id: string;
  label: string;
  dns_name: string;
  ip: string;
  os: string;
  platform: 'windows' | 'linux' | 'macos' | string;
  icon: 'desktop' | 'laptop' | 'server' | string;
  is_self: boolean;
  online: boolean;
  last_seen?: string;
  rex_detected: boolean;
  transport: string;
  endpoint: string;
  source: 'tailscale';
  connectionMode: 'direct';
  connection_kind: 'tailscale-native' | 'ssh';
  tailscale_rex_url?: string;
}

const MOBILE_OSES = new Set(['android', 'ios']);
const ONLINE_WINDOW_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

declare const process: { env?: Record<string, string | undefined> } | undefined;

function getHeaderValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string {
  if (!headers) return '';
  const raw = headers[name] ?? headers[name.toLowerCase()];
  const val = Array.isArray(raw) ? raw[0] : raw;
  return (val || '').trim();
}

function isOriginAllowed(req: IncomingReq, origin: string): boolean {
  if (!origin) return false;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  const configured = (typeof process !== 'undefined' ? process?.env?.ALLOWED_ORIGIN : '') || '';
  if (configured.trim()) {
    const allowedList = configured
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (allowedList.includes(origin)) {
      return true;
    }
  }

  const reqHostRaw =
    getHeaderValue(req.headers, 'x-forwarded-host') || getHeaderValue(req.headers, 'host');
  const reqHost = reqHostRaw.split(',')[0].trim().toLowerCase();
  if (reqHost && parsed.host.toLowerCase() === reqHost) {
    return true;
  }
  return false;
}

function setCorsHeaders(req: IncomingReq, res: ServerRes): void {
  const origin = getHeaderValue(req.headers, 'origin');
  if (origin && isOriginAllowed(req, origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  res.setHeader('Vary', 'Origin');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function sendJson(res: ServerRes, statusCode: number, payload: unknown): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.statusCode = statusCode;
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingReq): Promise<RequestPayload> {
  if (req.body && typeof req.body === 'object') {
    return req.body as RequestPayload;
  }
  if (typeof req.body === 'string') {
    return req.body.trim() ? (JSON.parse(req.body) as RequestPayload) : {};
  }
  if (typeof req.on !== 'function') {
    return {};
  }
  const chunks: string[] = [];
  await new Promise<void>((resolve, reject) => {
    let totalBytes = 0;
    req.on!('data', (chunk: unknown) => {
      const text =
        typeof chunk === 'string'
          ? chunk
          : chunk instanceof Uint8Array
            ? new TextDecoder().decode(chunk)
            : String(chunk);
      totalBytes += text.length;
      if (totalBytes > 65_536) {
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(text);
    });
    req.on!('end', () => resolve());
    req.on!('error', (err: unknown) => reject(err));
  });
  const raw = chunks.join('').trim();
  return raw ? (JSON.parse(raw) as RequestPayload) : {};
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs = FETCH_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function normalizeOs(rawOs: string | undefined): string {
  const val = (rawOs || '').trim().toLowerCase();
  if (val === 'macos' || val === 'darwin' || val === 'osx') return 'macos';
  if (val === 'windows' || val === 'win32' || val === 'win') return 'windows';
  if (val === 'linux' || val === 'android' || val === 'ios' || val === 'freebsd') return val;
  return val || 'linux';
}

function sanitizeId(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'host';
}

function pickIpv4(addresses: string[] | undefined): string {
  if (!Array.isArray(addresses) || addresses.length === 0) return '';
  for (const ip of addresses) {
    if (ip.includes('.') && !ip.includes(':')) return ip;
  }
  return addresses[0] || '';
}

function pickIcon(osName: string, label: string, id: string): 'desktop' | 'laptop' | 'server' {
  const combined = `${label} ${id}`.toLowerCase();
  if (/(laptop|macbook|notebook|thinkpad|\bair\b|\bpro\b)/.test(combined)) {
    return 'laptop';
  }
  if (osName === 'macos') return 'laptop';
  if (osName === 'windows' || /(desktop|xps|\bpc\b|workstation)/.test(combined)) {
    return 'desktop';
  }
  return 'server';
}

function isRexNodeName(shortName: string, hostname: string): boolean {
  const s = shortName.trim().toLowerCase();
  const h = hostname.trim().toLowerCase();
  return (
    s === 'rex' ||
    s.startsWith('rex-') ||
    s.startsWith('rex_') ||
    h === 'rex' ||
    h.startsWith('rex-') ||
    h.startsWith('rex_')
  );
}

function isDeviceOnline(dev: RawTailscaleDevice): boolean {
  if (typeof dev.connectedToControl === 'boolean') {
    return dev.connectedToControl;
  }
  if (dev.lastSeen) {
    const ts = Date.parse(dev.lastSeen);
    if (Number.isFinite(ts)) {
      return Date.now() - ts <= ONLINE_WINDOW_MS;
    }
  }
  return false;
}

function normalizeLastSeen(raw: string | undefined): string | undefined {
  const val = (raw || '').trim();
  if (!val || val.startsWith('0001-01-01')) return undefined;
  return val;
}

async function exchangeOAuthToken(clientId: string, clientSecret: string): Promise<string> {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'client_credentials',
  });
  const resp = await fetchWithTimeout('https://api.tailscale.com/api/v2/oauth/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
  });
  if (!resp.ok) {
    throw new Error(
      resp.status === 401 || resp.status === 403
        ? 'Invalid Tailscale OAuth credentials.'
        : `Tailscale OAuth exchange failed (HTTP ${resp.status}).`,
    );
  }
  const data = (await resp.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error('Tailscale OAuth response did not include an access token.');
  }
  return data.access_token;
}

export default async function handler(req: IncomingReq, res: ServerRes): Promise<void> {
  setCorsHeaders(req, res);

  const method = (req.method || 'GET').toUpperCase();
  if (method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (method !== 'POST') {
    sendJson(res, 405, { available: false, error: 'Method not allowed. Use POST.' });
    return;
  }

  let body: RequestPayload;
  try {
    body = await readJsonBody(req);
  } catch {
    sendJson(res, 400, { available: false, error: 'Invalid JSON request body.' });
    return;
  }

  const rawApiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
  const clientSecret = typeof body.clientSecret === 'string' ? body.clientSecret.trim() : '';

  if (!rawApiKey && !(clientId && clientSecret)) {
    sendJson(res, 400, {
      available: false,
      error: 'Provide a Tailscale API key or OAuth clientId and clientSecret.',
    });
    return;
  }

  let accessToken = rawApiKey;
  if (!accessToken && clientId && clientSecret) {
    try {
      accessToken = await exchangeOAuthToken(clientId, clientSecret);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Tailscale OAuth error.';
      sendJson(res, 401, { available: false, error: message });
      return;
    }
  }

  try {
    const tsResp = await fetchWithTimeout('https://api.tailscale.com/api/v2/tailnet/-/devices', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });

    if (!tsResp.ok) {
      const status = tsResp.status === 401 || tsResp.status === 403 ? 401 : 502;
      const error =
        tsResp.status === 401 || tsResp.status === 403
          ? 'Tailscale rejected the API key. Check that it is valid and has devices:core:read access.'
          : `Tailscale API returned HTTP ${tsResp.status}.`;
      sendJson(res, status, { available: false, error });
      return;
    }

    const payload = (await tsResp.json()) as { devices?: RawTailscaleDevice[] };
    const rawDevices = Array.isArray(payload.devices) ? payload.devices : [];

    let tailnet = '';
    const devices: NormalizedTailscaleDevice[] = [];
    const usedIds = new Set<string>();

    for (const raw of rawDevices) {
      const dnsName = (raw.name || '').trim().replace(/\.$/, '');
      if (!tailnet && dnsName.includes('.')) {
        tailnet = dnsName.slice(dnsName.indexOf('.') + 1);
      }

      const os = normalizeOs(raw.os);
      const shortDns = dnsName ? dnsName.split('.')[0] : '';
      const hostname = (raw.hostname || '').trim();
      const rexNode = isRexNodeName(shortDns, hostname);

      // Keep all native `rex-*` nodes and desktop/server devices; skip phone peers unless rex-*
      if (!rexNode && MOBILE_OSES.has(os)) {
        continue;
      }

      const ip = pickIpv4(raw.addresses);
      const online = isDeviceOnline(raw);
      const lastSeen = normalizeLastSeen(raw.lastSeen);
      const rawShort = shortDns || hostname || raw.id || raw.nodeId || 'device';
      let id = sanitizeId(rawShort);
      if (usedIds.has(id)) {
        const suffix = sanitizeId(raw.id || raw.nodeId || String(devices.length + 1)).slice(-4);
        id = `${id}-${suffix}`;
      }
      usedIds.add(id);

      const label = rexNode
        ? rawShort.replace(/^rex[-_]/i, '') || rawShort
        : hostname || shortDns || id;

      const platform: 'windows' | 'linux' | 'macos' | string =
        os === 'windows' || os === 'macos' || os === 'linux' ? os : 'linux';
      const icon = pickIcon(os, label, id);

      if (rexNode) {
        const endpoint = dnsName ? `https://${dnsName}` : ip ? `https://${ip}` : '';
        devices.push({
          id,
          label,
          dns_name: dnsName,
          ip,
          os,
          platform,
          icon,
          is_self: false,
          online,
          last_seen: lastSeen,
          rex_detected: true,
          transport: 'wss',
          endpoint,
          source: 'tailscale',
          connectionMode: 'direct',
          connection_kind: 'tailscale-native',
          tailscale_rex_url: endpoint || undefined,
        });
      } else {
        const endpoint = ip ? `ssh://${ip}` : dnsName ? `ssh://${dnsName}` : '';
        devices.push({
          id,
          label,
          dns_name: dnsName,
          ip,
          os,
          platform,
          icon,
          is_self: false,
          online,
          last_seen: lastSeen,
          rex_detected: false,
          transport: 'ssh',
          endpoint,
          source: 'tailscale',
          connectionMode: 'direct',
          connection_kind: 'ssh',
        });
      }
    }

    // Sort: native Rex nodes first, then online devices, then alphabetical
    devices.sort((a, b) => {
      if (a.rex_detected !== b.rex_detected) return a.rex_detected ? -1 : 1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return a.label.localeCompare(b.label);
    });

    sendJson(res, 200, {
      available: true,
      tailnet,
      self_ip: '',
      devices,
      updated_at: Math.floor(Date.now() / 1000),
    });
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    sendJson(res, isAbort ? 504 : 502, {
      available: false,
      error: isAbort
        ? 'Timed out contacting Tailscale API.'
        : 'Could not reach Tailscale API.',
    });
  }
}
