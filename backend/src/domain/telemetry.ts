import { FIELDS, THRESHOLDS, expectedLevelPct, type FieldKey } from '../config/hardware.js';
import { parseTelemetry, type Bit, type Parsed, type Telemetry } from '../mqtt/contract.js';

export interface TelemetryRecord extends Telemetry {
  /** Backend arrival time; the firmware sends no timestamp. */
  receivedAt: number;
}

export interface HistoryPoint {
  t: number;
  v: Record<FieldKey, number | null>;
  r: Bit[] | null;
}

export type Freshness = 'none' | 'fresh' | 'stale';

export interface Diagnostic {
  code: 'level_mismatch' | 'tds_factor_mismatch' | 'ec_probe_dry' | 'invalid_value';
  field: FieldKey;
  message: string;
}

const LEVEL_TOLERANCE_PCT = 10;
/** The firmware publishes telemetry every ~5 s; history keeps one point per minute so 7 days stays ~10k points. */
export const HISTORY_SAMPLE_MS = 60_000;

export class TelemetryStore {
  latest: TelemetryRecord | null = null;
  private history: HistoryPoint[] = [];
  readonly counters = { accepted: 0, rejected: 0 };
  lastRejection: { at: number; reason: string } | null = null;

  constructor(private readonly opts: { staleAfterMs: number; historyMs: number; now: () => number }) {}

  get staleAfterMs() {
    return this.opts.staleAfterMs;
  }

  ingest(raw: string): Parsed<TelemetryRecord> {
    const now = this.opts.now();
    const parsed = parseTelemetry(raw);
    if (!parsed.ok) {
      this.counters.rejected++;
      this.lastRejection = { at: now, reason: parsed.error };
      return parsed;
    }
    const record: TelemetryRecord = { ...parsed.value, receivedAt: now };
    this.latest = record;
    const last = this.history.at(-1);
    if (!last || now - last.t >= HISTORY_SAMPLE_MS) this.history.push({ t: now, v: record.values, r: record.relay });
    this.prune(now);
    this.counters.accepted++;
    return { ok: true, value: record };
  }

  private prune(now: number) {
    const cutoff = now - this.opts.historyMs;
    let i = 0;
    while (i < this.history.length && this.history[i].t < cutoff) i++;
    if (i > 0) this.history.splice(0, i);
  }

  freshness(): { state: Freshness; ageMs: number | null; staleAfterMs: number } {
    if (!this.latest) return { state: 'none', ageMs: null, staleAfterMs: this.opts.staleAfterMs };
    const ageMs = Math.max(0, this.opts.now() - this.latest.receivedAt);
    return { state: ageMs > this.opts.staleAfterMs ? 'stale' : 'fresh', ageMs, staleAfterMs: this.opts.staleAfterMs };
  }

  isFresh() {
    return this.freshness().state === 'fresh';
  }

  /** Value only when the latest telemetry is fresh and the field passed validation. */
  freshValue(key: FieldKey): number | null {
    return this.isFresh() ? (this.latest?.values[key] ?? null) : null;
  }

  getHistory(sinceMs: number): HistoryPoint[] {
    const cutoff = this.opts.now() - sinceMs;
    return this.history.filter((p) => p.t >= cutoff);
  }

  /** Cross-checks on the latest record. They flag disagreements; they never alter the firmware's numbers. */
  diagnostics(): Diagnostic[] {
    const t = this.latest;
    if (!t) return [];
    const out: Diagnostic[] = [];
    for (const f of FIELDS) {
      if (t.status[f.key] === 'invalid') {
        out.push({
          code: 'invalid_value',
          field: f.key,
          message: `${f.label} di luar rentang wajar (${f.min}–${f.max} ${f.unit}); nilai ${JSON.stringify(t.rejected[f.key])} diabaikan.`,
        });
      }
    }
    const { dist_mm: dist, level_pct: level, ec, tds } = t.values;
    if (dist !== null && level !== null) {
      const expected = expectedLevelPct(dist);
      if (Math.abs(expected - level) > LEVEL_TOLERANCE_PCT) {
        out.push({
          code: 'level_mismatch',
          field: 'level_pct',
          message: `Firmware melaporkan ${level.toFixed(0)}%, tetapi jarak ${dist} mm dengan kalibrasi kosong ${THRESHOLDS.level.emptyMm} mm / penuh ${THRESHOLDS.level.fullMm} mm setara ±${expected.toFixed(0)}%. Periksa kalibrasi level di firmware.`,
        });
      }
    }
    if (ec !== null && tds !== null && ec >= 100) {
      const expected = ec * THRESHOLDS.dosing.tdsFactor;
      if (Math.abs(tds - expected) > Math.max(20, expected * 0.1)) {
        out.push({
          code: 'tds_factor_mismatch',
          field: 'tds',
          message: `TDS ${tds} ppm tidak sesuai EC ${ec} µS/cm × faktor ${THRESHOLDS.dosing.tdsFactor} (±${expected.toFixed(0)} ppm). Satuan atau faktor konversi mungkin berbeda dari yang terdokumentasi.`,
        });
      }
    }
    if (ec !== null && ec < 50) {
      out.push({ code: 'ec_probe_dry', field: 'ec', message: `EC ${ec} µS/cm sangat rendah — kemungkinan probe EC kering, tidak terendam, atau kabel putus.` });
    }
    return out;
  }

  exportHistory(): HistoryPoint[] {
    return this.history;
  }

  restoreHistory(points: unknown) {
    if (!Array.isArray(points)) return;
    const now = this.opts.now();
    this.history = points.filter(
      (p): p is HistoryPoint => typeof p?.t === 'number' && p.t <= now && p.v && typeof p.v === 'object',
    );
    this.prune(now);
    // `latest` is deliberately not restored: after a restart there is no current reading until the device publishes.
  }
}
