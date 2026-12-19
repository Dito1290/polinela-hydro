import { parseEvent, parseHeartbeat, type EventMsg, type Heartbeat, type Parsed } from '../mqtt/contract.js';

export type DeviceState = 'online' | 'offline' | 'unknown';

export interface DeviceSnapshot {
  state: DeviceState;
  reason: string;
  lastSeenAt: number | null;
  heartbeat: (Heartbeat & { receivedAt: number }) | null;
}

/** Tracks the controller's heartbeat / LWT on {MQTT_BASE}/status. */
export class DeviceMonitor {
  private heartbeat: (Heartbeat & { receivedAt: number }) | null = null;
  private lastSeenAt: number | null = null;
  private offlineAt: number | null = null;

  constructor(private readonly opts: { staleAfterMs: number; now: () => number }) {}

  ingest(raw: string, retained: boolean): Parsed<Heartbeat> {
    const parsed = parseHeartbeat(raw);
    if (!parsed.ok) return parsed;
    const now = this.opts.now();
    const hb = parsed.value;
    if (hb.status === 'offline') {
      this.offlineAt = now;
      this.lastSeenAt = null;
      this.heartbeat = { ...(this.heartbeat ?? hb), status: 'offline', receivedAt: now };
      return parsed;
    }
    this.heartbeat = { ...hb, receivedAt: now };
    // A retained "online" may be hours old; it shows diagnostics but is no proof the device is alive.
    if (!retained) {
      this.lastSeenAt = now;
      this.offlineAt = null;
    }
    return parsed;
  }

  /** Telemetry from the device is also proof of life. */
  sawDevice(at: number) {
    this.lastSeenAt = Math.max(this.lastSeenAt ?? 0, at);
    this.offlineAt = null;
  }

  snapshot(brokerConnected: boolean): DeviceSnapshot {
    const now = this.opts.now();
    const base = { lastSeenAt: this.lastSeenAt, heartbeat: this.heartbeat };
    if (!brokerConnected) return { ...base, state: 'unknown', reason: 'Backend tidak terhubung ke broker; status controller tidak diketahui.' };
    if (this.offlineAt !== null) return { ...base, state: 'offline', reason: 'Controller mengirim pesan offline (LWT).' };
    if (this.lastSeenAt === null) return { ...base, state: 'unknown', reason: 'Belum ada heartbeat atau telemetri dari controller sejak backend berjalan.' };
    if (now - this.lastSeenAt > this.opts.staleAfterMs) {
      return { ...base, state: 'offline', reason: `Tidak ada heartbeat/telemetri selama ${Math.round((now - this.lastSeenAt) / 1000)} detik.` };
    }
    return { ...base, state: 'online', reason: 'Heartbeat/telemetri diterima.' };
  }
}

export interface EventRecord extends EventMsg {
  receivedAt: number;
  /** Identical events merged into this record; set only when > 1 (firmware floods, seen live: 496 guard_trip in 1 s). */
  count?: number;
  lastAt?: number;
  lastDeviceTs?: number | null;
}

const MAX_EVENTS = 500;
/** Identical consecutive events this close together are stored as one record with a count. */
const COALESCE_MS = 5_000;

export class EventLog {
  private events: EventRecord[] = [];

  constructor(private readonly now: () => number) {}

  /**
   * `value` is this occurrence (for state handling); `stored` is the history record it was merged into.
   * Coalescing only affects storage, so a flood cannot push older evidence out of the 500-event history.
   */
  ingest(raw: string): { ok: true; value: EventRecord; stored: EventRecord } | { ok: false; error: string } {
    const parsed = parseEvent(raw);
    if (!parsed.ok) return parsed;
    const now = this.now();
    const value: EventRecord = { ...parsed.value, receivedAt: now };
    const prev = this.events.at(-1);
    if (prev && prev.kind === value.kind && prev.detail === value.detail && prev.buffered === value.buffered && now - (prev.lastAt ?? prev.receivedAt) <= COALESCE_MS) {
      prev.count = (prev.count ?? 1) + 1;
      prev.lastAt = now;
      prev.lastDeviceTs = value.deviceTs;
      return { ok: true, value, stored: prev };
    }
    this.push(value);
    return { ok: true, value, stored: value };
  }

  push(record: EventRecord) {
    this.events.push(record);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
  }

  list(limit = 100, sinceMs?: number): EventRecord[] {
    const cutoff = sinceMs === undefined ? -Infinity : this.now() - sinceMs;
    return this.events.filter((e) => e.receivedAt >= cutoff).slice(-limit).reverse();
  }

  export() {
    return this.events;
  }

  restore(data: unknown) {
    if (!Array.isArray(data)) return;
    this.events = data.filter((e): e is EventRecord => typeof e?.kind === 'string' && typeof e?.receivedAt === 'number').slice(-MAX_EVENTS);
  }
}
