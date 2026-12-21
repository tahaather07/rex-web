export type AppConnectionMode = 'direct' | 'gateway';

export interface HostTailscaleMeta {
  ip?: string;
  dns_name?: string;
  os?: string;
  online?: boolean;
  last_seen?: string;
  rex_detected?: boolean;
  is_self?: boolean;
}

export interface HostConfig {
  id: string;
  label: string;
  icon: 'desktop' | 'laptop' | 'server' | string;
  platform: 'windows' | 'linux' | 'macos' | string;
  transport: 'local' | 'ssh' | 'ws' | 'wss' | 'http' | 'https' | string;
  endpoint: string;
  ssh_key?: string;
  source?: 'tailscale' | 'manual';
  tailscale?: HostTailscaleMeta;
  connectionMode?: 'direct' | 'gateway';
  connection_kind?: 'local' | 'tailscale-native' | 'ssh' | 'direct';
  tailscale_rex_url?: string;
}

/** A host's battery, as reported to the gateway. Absent for machines without one. */
export interface HostBattery {
  percent: number;
  charging: boolean;
  plugged: boolean | null;
  minutes_left: number | null;
  updated_at: number;
}

export interface ProviderLimitWindow {
  id: string;
  label: string;
  used_percent: number;
  remaining_percent: number;
  resets_at: string | null;
}

export interface ProviderLimitEntry {
  provider: string;
  label: string;
  status: 'ok' | 'auth_expired' | 'error';
  plan: string | null;
  account: string | null;
  windows: ProviderLimitWindow[];
  extra_usage_enabled?: boolean;
  error: string | null;
}

export interface HostLimitsReport {
  providers: ProviderLimitEntry[];
  updated_at: number;
  source: 'local' | 'reported';
}

export interface TailscaleDevice {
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
  rex_version?: string;
  api_revision?: number;
  session_count?: number;
  rtt_ms?: number;
  transport?: string;
  endpoint?: string;
  source?: 'tailscale';
  connectionMode?: 'direct' | 'gateway';
  connection_kind?: 'local' | 'tailscale-native' | 'ssh' | 'direct';
  tailscale_rex_url?: string;
}

export interface TailscaleDiscoveryResponse {
  available: boolean;
  tailnet: string;
  self_ip: string;
  devices: TailscaleDevice[];
  updated_at: number;
}

export interface SessionSummary {
  session_id: string;
  label: string;
}

export interface BlockSummary {
  block_id: string;
  label?: string;
  creator_name: string;
  flavor?: string;
  host_id?: string;
  owner?: string | null;
}

export interface SplitNode {
  split_id: string;
  direction: 'horizontal' | 'vertical';
  ratio: number;
  before: LayoutNode;
  after: LayoutNode;
}

export interface LayoutNode {
  rect: [number, number, number, number];
  block_id?: string;
  split?: SplitNode;
}

export interface LayerView {
  layer_id: string;
  kind: 'tiled' | 'floating' | string;
  bounds: [number, number, number, number];
  layout: LayoutNode | null;
  blocks: BlockSummary[];
  state?: string;
}

export interface WindowView {
  window_id: string;
  label?: string;
  focused_block_id?: string | null;
  zoomed_block_id?: string | null;
  tiled_zoomed_block_id?: string | null;
  layers: LayerView[];
}

export interface SessionView {
  revision: number;
  session_id: string;
  label: string;
  active_window_id?: string | null;
  windows: WindowView[];
}

export interface DataTicket {
  session_id: string;
  block_id: string;
  data_ref_id: string;
  subprotocol?: string;
  ticket: string;
  expires_in_ms?: number;
}

export interface TerminalPort {
  port: number;
  address: string;
  protocol: string;
  first_seen_at?: string;
  pid?: number;
  processName?: string;
}

export interface DirEntry {
  name: string;
  symlink?: boolean;
  file?: boolean;
}

export interface ListDirResult {
  path: string;
  home: string;
  status: string;
  entries: DirEntry[];
  truncated: boolean;
}

export interface DownloadBeginResult {
  ticket?: string;
  expires_in_ms?: number;
  not_modified?: boolean;
  path: string;
  name: string;
  size: number;
  modified_at: string;
  version?: string;
}

export interface UploadBeginResult {
  ticket: string;
  expires_in_ms: number;
}

export interface ClipboardEntry {
  id: string;
  text: string;
  deviceId: string;
  deviceLabel: string;
  deviceIcon?: string;
  source: 'osc52' | 'local' | 'paste' | 'manual';
  pinned: boolean;
  createdAt: number;
}

export type PreviewTarget =
  | { kind: 'files'; path?: string }
  | { kind: 'file'; path: string }
  | { kind: 'web'; url: string; port?: number };

export interface UndoCloseResult {
  session_id?: string;
  window_id?: string;
  block_id?: string;
}

export interface TerminalBlockMeta {
  title?: string;
  pwd?: string;
  processName?: string;
  status?: 'working' | 'blocked' | 'waiting' | 'done' | 'idle' | string;
  statusMessage?: string;
  needsAttention?: boolean;
  exited?: boolean;
  exitCode?: number | null;
  echo?: boolean;
  canonical?: boolean;
  altScreen?: boolean;
  ports?: TerminalPort[];
}

export type ConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error';

export interface RexWelcome {
  type: 'welcome';
  protocol: string;
  limits: { max_message_bytes: number };
  client?: { id: string; reconnect_token: string; resumed?: boolean };
  api_revision?: number;
  api_server_revision?: number;
  features?: string[];
}

export interface RexServerStatus {
  rex_version?: string;
  api_revision?: number;
  session_count?: number;
  host_id?: string;
  account?: string;
}

export interface RexEventEnvelope {
  type: 'event';
  seq: number;
  payload: {
    type: string;
    payload?: Record<string, unknown>;
  };
}

export interface RexHostRuntime {
  host: HostConfig;
  state: ConnectionState;
  error?: string;
  rttMs?: number;
  serverStatus?: RexServerStatus;
  clientId?: string;
  sessions: SessionSummary[];
  views: Record<string, SessionView>;
  blockMeta: Record<string, TerminalBlockMeta>;
}
