import { ALARM_CATALOG, BACKEND_ALARMS, type BackendAlarmCode } from '../config/hardware.js';
import type { AlarmMsg } from '../mqtt/contract.js';

export type AlarmLevel = 'critical' | 'warning';
export type AlarmSource = 'firmware' | 'backend';

export interface ActiveAlarm {
  code: string;
  level: AlarmLevel;
  description: string;
  source: AlarmSource;
  since: number;
  detail?: string;
}

export interface AlarmHistoryEntry {
  at: number;
  code: string;
  level: AlarmLevel;
  description: string;
  source: AlarmSource;
  /** `event` = one-off occurrence that is never "active" (e.g. a failed relay command). */
  state: 'active' | 'clear' | 'event';
  detail?: string;
}

const MAX_HISTORY = 1000;

function describe(code: string, fallbackLevel: AlarmLevel) {
  const known = ALARM_CATALOG[code] ?? (BACKEND_ALARMS as Record<string, { description: string; level: AlarmLevel }>)[code];
  return known ?? { description: `Alarm ${code} (kode tidak ada di katalog)`, level: fallbackLevel };
}

/**
 * Active alarms and their history. Firmware alarms are only ever raised from firmware messages;
 * backend alarms (B..) only from backend observations — the two are never mixed up.
 */
export class AlarmBook {
  private active = new Map<string, ActiveAlarm>();
  private history: AlarmHistoryEntry[] = [];

  constructor(private readonly now: () => number) {}

  private record(entry: AlarmHistoryEntry) {
    this.history.push(entry);
    if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY);
  }

  private raise(code: string, level: AlarmLevel, source: AlarmSource, detail?: string) {
    if (this.active.has(code)) return false;
    const meta = describe(code, level);
    const alarm: ActiveAlarm = { code, level: meta.level, description: meta.description, source, since: this.now(), detail };
    this.active.set(code, alarm);
    this.record({ at: alarm.since, code, level: alarm.level, description: alarm.description, source, state: 'active', detail });
    return true;
  }

  private clear(code: string) {
    const alarm = this.active.get(code);
    if (!alarm) return false;
    this.active.delete(code);
    this.record({ at: this.now(), code, level: alarm.level, description: alarm.description, source: alarm.source, state: 'clear' });
    return true;
  }

  fromFirmware(msg: AlarmMsg) {
    if (msg.state === 'active') this.raise(msg.code, msg.level, 'firmware');
    else this.clear(msg.code);
  }

  /**
   * Reconciles with the telemetry's own alarm summary. Codes listed there are raised; firmware
   * alarms missing from it are cleared only when the summary is complete (alarm_n matches).
   */
  syncFromTelemetry(summary: { count: number | null; codes: string[] }) {
    for (const code of summary.codes) this.raise(code, code.startsWith('C') ? 'critical' : 'warning', 'firmware');
    if (summary.count === summary.codes.length) {
      for (const a of [...this.active.values()]) {
        if (a.source === 'firmware' && !summary.codes.includes(a.code)) this.clear(a.code);
      }
    }
  }

  setBackend(code: BackendAlarmCode, on: boolean, detail?: string) {
    if (on) this.raise(code, BACKEND_ALARMS[code].level, 'backend', detail);
    else this.clear(code);
  }

  /** One-off occurrence for the history only. */
  note(code: BackendAlarmCode, detail: string) {
    const meta = BACKEND_ALARMS[code];
    this.record({ at: this.now(), code, level: meta.level, description: meta.description, source: 'backend', state: 'event', detail });
  }

  isActive(code: string) {
    return this.active.has(code);
  }

  list(): ActiveAlarm[] {
    return [...this.active.values()].sort((a, b) => (a.level === b.level ? b.since - a.since : a.level === 'critical' ? -1 : 1));
  }

  historyList(limit = 200, sinceMs?: number): AlarmHistoryEntry[] {
    const cutoff = sinceMs === undefined ? -Infinity : this.now() - sinceMs;
    return this.history.filter((h) => h.at >= cutoff).slice(-limit).reverse();
  }

  exportHistory() {
    return this.history;
  }

  restoreHistory(data: unknown) {
    if (!Array.isArray(data)) return;
    this.history = data.filter((h): h is AlarmHistoryEntry => typeof h?.code === 'string' && typeof h?.at === 'number').slice(-MAX_HISTORY);
  }
}
