// Mirrors the backend responses documented in docs/API.md.

export type FieldKey = 'air_t' | 'air_rh' | 'lux' | 'ec' | 'tds' | 'ph' | 'water_t' | 'dist_mm' | 'level_pct';
export type FieldStatus = 'ok' | 'missing' | 'invalid';
export type Freshness = 'none' | 'fresh' | 'stale';
export type Role = 'viewer' | 'operator';

export interface FieldReading {
  key: FieldKey;
  label: string;
  unit: string;
  decimals: number;
  source: string;
  value: number | null;
  status: FieldStatus;
}

export interface Diagnostic {
  code: string;
  field: FieldKey;
  message: string;
}

export interface LatestResponse {
  serverTime: number;
  freshness: { state: Freshness; ageMs: number | null; staleAfterMs: number };
  receivedAt: number | null;
  fields: FieldReading[];
  dose: { state: string; count: number | null; lock: string | null } | null;
  diagnostics: Diagnostic[];
}

export interface BrokerStatus {
  connected: boolean;
  host: string;
  port: number;
  tls: boolean;
  lastConnectedAt: number | null;
  lastDisconnectedAt: number | null;
  lastError: string | null;
}

export interface Heartbeat {
  status: 'online' | 'offline';
  receivedAt: number;
  uptimeS: number | null;
  rssi: number | null;
  heap: number | null;
  busTx: number | null;
  busErr: number | null;
  busErrPct: number | null;
  maint: boolean | null;
}

export interface StatusResponse {
  serverTime: number;
  role: Role;
  version: string;
  broker: BrokerStatus;
  device: { state: 'online' | 'offline' | 'unknown'; reason: string; lastSeenAt: number | null; heartbeat: Heartbeat | null };
  telemetry: { state: Freshness; ageMs: number | null; staleAfterMs: number };
  lastTelemetryAt: number | null;
  deviceReady: boolean;
  ingest: { rejected: number; lastRejection: { at: number; topic: string; reason: string } | null };
  alarms: { active: number; critical: number };
  assistant: { configured: boolean; model: string };
}

export type CommandStatus = 'sending' | 'awaiting_ack' | 'confirmed' | 'denied' | 'timeout' | 'failed' | 'overridden';

export interface CommandRecord {
  id: string;
  channel: number | null;
  relayKey: string | null;
  action: 'on' | 'off' | 'auto';
  payload: string;
  status: CommandStatus;
  role: Role;
  requestedAt: number;
  publishedAt: number | null;
  resolvedAt: number | null;
  evidence: string | null;
  error: string | null;
  /** Telemetry showed the requested output state after confirmation. */
  verifiedAt?: number | null;
}

export interface Lockout {
  action: 'on' | 'off';
  until: number;
  code: 'panel_conflict' | 'guard_recent' | 'output_mismatch';
  message: string;
}

export interface RelayView {
  channel: number;
  key: string;
  label: string;
  enabled: boolean;
  maxOnMs: number;
  reported: { state: 'on' | 'off' | null; manual: boolean | null; source: 'telemetry' | 'event' | null; at: number | null; note: string | null };
  pendingCommand: CommandRecord | null;
  lastCommand: CommandRecord | null;
  /** Backend refuses `action` on this relay until `until` (panel/guard just reversed it). */
  lockout?: Lockout | null;
}

export interface RelaysResponse {
  serverTime: number;
  deviceReady: boolean;
  canControl: boolean;
  relays: RelayView[];
}

export interface ActiveAlarm {
  code: string;
  level: 'critical' | 'warning';
  description: string;
  source: 'firmware' | 'backend';
  since: number;
  detail?: string;
}

export interface AlarmHistoryEntry {
  at: number;
  code: string;
  level: 'critical' | 'warning';
  description: string;
  source: 'firmware' | 'backend';
  state: 'active' | 'clear' | 'event';
  detail?: string;
}

export interface EventRecord {
  kind: string;
  detail: string;
  buffered: boolean;
  receivedAt: number;
  /** Identical events merged into one record (firmware flood). */
  count?: number;
  lastAt?: number;
}

export interface HistoryResponse {
  hours: number;
  total: number;
  fields: { key: FieldKey; label: string; unit: string; decimals: number }[];
  points: { t: number; v: Partial<Record<FieldKey, number | null>> }[];
}

export interface SummaryResponse {
  hours: number;
  from: number;
  to: number;
  readings: number;
  coveragePct: number;
  fields: Record<FieldKey, { min: number; max: number; avg: number; count: number; first: number; last: number } | null>;
  alarms: { critical: number; warning: number; codes: string[] };
  commands: { total: number; byStatus: Record<string, number> };
  dosing: { doseStarts: number; locks: number };
  guardTrips: { at: number; relay: string; label: string }[];
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'model';
  text: string;
  at: number;
  /** How a user question was entered. */
  source?: 'voice' | 'text';
  error?: { message: string; retryable: boolean };
  /** Answer still streaming in. */
  pending?: boolean;
  meta?: { model: string; dataState: Freshness; truncated: boolean };
}
