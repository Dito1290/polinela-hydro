import { FIELDS, type FieldKey } from '../config/hardware.js';

/**
 * Parsers for the firmware's MQTT payloads on {MQTT_BASE}/telemetry|status|alarm|event.
 * Shapes follow the Smart-Hydroponics-Dashboard backend's reading of HydroController.ino
 * (publishTelemetry / publishHeartbeat / publishAlarm / publishEvent); see docs/API.md.
 * Parsers never throw: malformed input yields { ok: false, error }.
 */

export type FieldStatus = 'ok' | 'missing' | 'invalid';

export type Bit = 0 | 1;

export interface Telemetry {
  values: Record<FieldKey, number | null>;
  status: Record<FieldKey, FieldStatus>;
  /** Raw value for invalid fields, kept for diagnostics. */
  rejected: Partial<Record<FieldKey, unknown>>;
  /** Relay output states [pompa_nutrisi, misting, exhaust_fan, lampu_grow]; null if absent or malformed. */
  relay: Bit[] | null;
  /** Manual-override flags per channel; null if not sent. */
  manual: Bit[] | null;
  dose: { state: string; count: number | null; lock: string | null } | null;
  /** Firmware's own active-alarm summary; null if not sent. */
  alarms: { count: number | null; codes: string[] } | null;
}

export interface Heartbeat {
  status: 'online' | 'offline';
  uptimeS: number | null;
  rssi: number | null;
  heap: number | null;
  busTx: number | null;
  busErr: number | null;
  busErrPct: number | null;
  maint: boolean | null;
}

export interface AlarmMsg {
  code: string;
  state: 'active' | 'clear';
  level: 'critical' | 'warning';
  /** Device millis() — not wall-clock time. */
  deviceTs: number | null;
}

export interface EventMsg {
  kind: string;
  detail: string;
  deviceTs: number | null;
  buffered: boolean;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const MAX_PAYLOAD = 8 * 1024;

function parseObject(raw: string): Parsed<Record<string, unknown>> {
  if (raw.length > MAX_PAYLOAD) return { ok: false, error: 'too_large' };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'invalid_json' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'not_an_object' };
  return { ok: true, value: data as Record<string, unknown> };
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function bits(v: unknown, len = 4): Bit[] | null {
  if (!Array.isArray(v) || v.length !== len) return null;
  return v.every((b) => b === 0 || b === 1) ? (v as Bit[]) : null;
}

const shortText = (v: unknown, max = 64) => (typeof v === 'string' ? v.slice(0, max) : null);

export function parseTelemetry(raw: string): Parsed<Telemetry> {
  const obj = parseObject(raw);
  if (!obj.ok) return obj;
  const d = obj.value;

  const values = {} as Telemetry['values'];
  const status = {} as Telemetry['status'];
  const rejected: Telemetry['rejected'] = {};
  let present = 0;
  for (const f of FIELDS) {
    const v = d[f.key];
    if (v === undefined || v === null) {
      // The firmware sends null for a sensor that is offline or failed its own validity check.
      values[f.key] = null;
      status[f.key] = 'missing';
      continue;
    }
    present++;
    if (typeof v === 'number' && Number.isFinite(v) && v >= f.min && v <= f.max) {
      values[f.key] = v;
      status[f.key] = 'ok';
    } else {
      values[f.key] = null;
      status[f.key] = 'invalid';
      rejected[f.key] = typeof v === 'string' ? v.slice(0, 32) : v;
    }
  }

  const relay = bits(d.relay);
  if (present === 0 && relay === null) return { ok: false, error: 'no_known_fields' };

  const doseState = shortText(d.dose_state);
  const alarmText = shortText(d.alarms, 512);
  return {
    ok: true,
    value: {
      values,
      status,
      rejected,
      relay,
      manual: bits(d.manual),
      dose: doseState !== null ? { state: doseState, count: num(d.dose_count), lock: shortText(d.lock, 120) || null } : null,
      alarms:
        alarmText !== null || num(d.alarm_n) !== null
          ? {
              count: num(d.alarm_n),
              codes: (alarmText ?? '')
                .split(',')
                .map((c) => c.trim())
                .filter((c) => /^[A-Z][0-9A-Za-z]{1,7}$/.test(c)),
            }
          : null,
    },
  };
}

export function parseHeartbeat(raw: string): Parsed<Heartbeat> {
  const text = raw.trim().toLowerCase();
  // Plain-text LWT, accepted for robustness.
  if (text === 'online' || text === 'offline') {
    return {
      ok: true,
      value: { status: text, uptimeS: null, rssi: null, heap: null, busTx: null, busErr: null, busErrPct: null, maint: null },
    };
  }
  const obj = parseObject(raw);
  if (!obj.ok) return obj;
  const d = obj.value;
  if (d.status !== 'online' && d.status !== 'offline') return { ok: false, error: 'invalid_status' };
  return {
    ok: true,
    value: {
      status: d.status,
      uptimeS: num(d.uptime_s),
      rssi: num(d.rssi),
      heap: num(d.heap),
      busTx: num(d.bus_tx),
      busErr: num(d.bus_err),
      busErrPct: num(d.bus_err_pct),
      maint: d.maint === 1 ? true : d.maint === 0 ? false : null,
    },
  };
}

export function parseAlarm(raw: string): Parsed<AlarmMsg> {
  const obj = parseObject(raw);
  if (!obj.ok) return obj;
  const d = obj.value;
  if (typeof d.code !== 'string' || !/^[A-Z][0-9A-Za-z]{1,7}$/.test(d.code)) return { ok: false, error: 'invalid_code' };
  if (d.state !== 'active' && d.state !== 'clear') return { ok: false, error: 'invalid_state' };
  const level = d.level === 'critical' || d.level === 'warning' ? d.level : d.code.startsWith('C') ? 'critical' : 'warning';
  return { ok: true, value: { code: d.code, state: d.state, level, deviceTs: num(d.ts) } };
}

export function parseEvent(raw: string): Parsed<EventMsg> {
  const obj = parseObject(raw);
  if (!obj.ok) return obj;
  const d = obj.value;
  if (typeof d.kind !== 'string' || !/^[a-z0-9_]{1,32}$/.test(d.kind)) return { ok: false, error: 'invalid_kind' };
  return {
    ok: true,
    value: { kind: d.kind, detail: shortText(d.detail, 200) ?? '', deviceTs: num(d.ts), buffered: d.buffered === true },
  };
}
