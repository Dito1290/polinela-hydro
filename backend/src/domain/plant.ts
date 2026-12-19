import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { FIELDS, relayByKey, type FieldKey } from '../config/hardware.js';
import { logger } from '../logger.js';
import { parseAlarm } from '../mqtt/contract.js';
import type { BrokerStatus, InboundKind, Publisher } from '../mqtt/gateway.js';
import { AlarmBook } from './alarms.js';
import { DeviceMonitor, EventLog } from './device.js';
import { RelayService, type InterlockInputs } from './relays.js';
import { TelemetryStore } from './telemetry.js';

const STARTUP_GRACE_MS = 15_000;
/** Repeats of one event that count as a firmware flood (a healthy controller sends one event per change). */
const FLOOD_THRESHOLD = 20;

export interface PlantOptions {
  publisher: Publisher;
  brokerStatus: () => BrokerStatus;
  cmdTopic: string;
  telemetryStaleMs: number;
  heartbeatStaleMs: number;
  ackTimeoutMs: number;
  historyMs: number;
  now?: () => number;
}

/** Everything the backend knows about the greenhouse, fed by MQTT, read by the API and the assistant. */
export class Plant {
  readonly now: () => number;
  readonly telemetry: TelemetryStore;
  readonly device: DeviceMonitor;
  readonly events: EventLog;
  readonly alarms: AlarmBook;
  readonly relays: RelayService;
  private readonly startedAt: number;
  readonly ingest = { rejected: 0, lastRejection: null as { at: number; topic: InboundKind; reason: string } | null };

  constructor(private readonly opts: PlantOptions) {
    this.now = opts.now ?? Date.now;
    this.startedAt = this.now();
    this.telemetry = new TelemetryStore({ staleAfterMs: opts.telemetryStaleMs, historyMs: opts.historyMs, now: this.now });
    this.device = new DeviceMonitor({ staleAfterMs: opts.heartbeatStaleMs, now: this.now });
    this.events = new EventLog(this.now);
    this.alarms = new AlarmBook(this.now);
    this.relays = new RelayService(opts.publisher, {
      cmdTopic: opts.cmdTopic,
      ackTimeoutMs: opts.ackTimeoutMs,
      now: this.now,
      onProblem: (cmd) => this.alarms.note('B04', `${cmd.payload}: ${cmd.status}${cmd.error ? ` — ${cmd.error}` : ''}`),
    });
  }

  brokerStatus() {
    return this.opts.brokerStatus();
  }

  handle(kind: InboundKind, raw: string, retained: boolean) {
    const reject = (reason: string) => {
      this.ingest.rejected++;
      this.ingest.lastRejection = { at: this.now(), topic: kind, reason };
      logger.warn('mqtt payload rejected', { topic: kind, reason, bytes: raw.length });
    };
    switch (kind) {
      case 'telemetry': {
        const r = this.telemetry.ingest(raw);
        if (!r.ok) return reject(r.error);
        // A retained telemetry message can be old; store it but don't treat it as proof of life.
        if (!retained) this.device.sawDevice(r.value.receivedAt);
        this.relays.onTelemetry(r.value);
        if (r.value.alarms) this.alarms.syncFromTelemetry(r.value.alarms);
        break;
      }
      case 'status': {
        const r = this.device.ingest(raw, retained);
        if (!r.ok) return reject(r.error);
        break;
      }
      case 'alarm': {
        const r = parseAlarm(raw);
        if (!r.ok) return reject(r.error);
        this.alarms.fromFirmware(r.value);
        break;
      }
      case 'event': {
        const r = this.events.ingest(raw);
        if (!r.ok) return reject(r.error);
        if (r.stored.count === FLOOD_THRESHOLD) {
          const spanMs = r.value.receivedAt - r.stored.receivedAt;
          const devSpan = r.stored.lastDeviceTs != null && r.stored.deviceTs != null ? `, ${r.stored.lastDeviceTs - r.stored.deviceTs} ms waktu perangkat` : '';
          this.alarms.note('B06', `${r.value.kind} ${r.value.detail}: ${FLOOD_THRESHOLD}× dalam ${(spanMs / 1000).toFixed(1)} detik${devSpan}`);
          logger.warn('firmware event flood', { kind: r.value.kind, detail: r.value.detail, count: FLOOD_THRESHOLD, spanMs });
        }
        this.relays.onEvent(r.value);
        this.relays.onAutoEvent(r.value);
        break;
      }
    }
    this.evaluate();
  }

  /** Backend-observed alarms; run on every message and on a timer so staleness is detected without traffic. */
  evaluate() {
    const broker = this.opts.brokerStatus();
    // Grace period so the normal first connect after start-up isn't logged as an outage.
    const brokerDown = !broker.connected && (broker.lastDisconnectedAt !== null || this.now() - this.startedAt > STARTUP_GRACE_MS);
    this.alarms.setBackend('B01', brokerDown, broker.lastError ?? undefined);
    const fresh = this.telemetry.freshness();
    this.alarms.setBackend('B02', fresh.state === 'stale', fresh.ageMs ? `umur data ${Math.round(fresh.ageMs / 1000)} detik` : undefined);
    const dev = this.device.snapshot(broker.connected);
    this.alarms.setBackend('B03', dev.state === 'offline', dev.reason);
    const mismatch = this.telemetry.diagnostics().find((d) => d.code === 'level_mismatch');
    this.alarms.setBackend('B05', fresh.state === 'fresh' && !!mismatch, mismatch?.message);
    this.relays.sweep();
  }

  deviceReady() {
    const broker = this.opts.brokerStatus();
    return this.device.snapshot(broker.connected).state === 'online' && this.telemetry.isFresh();
  }

  interlockInputs(): InterlockInputs {
    const latest = this.telemetry.isFresh() ? this.telemetry.latest : null;
    return {
      levelPct: this.telemetry.freshValue('level_pct'),
      ec: this.telemetry.freshValue('ec'),
      airRh: this.telemetry.freshValue('air_rh'),
      doseState: latest?.dose?.state ?? null,
      activeAlarms: this.alarms.list().map((a) => a.code),
    };
  }

  latestView() {
    const latest = this.telemetry.latest;
    return {
      freshness: this.telemetry.freshness(),
      receivedAt: latest?.receivedAt ?? null,
      fields: FIELDS.map((f) => ({
        key: f.key,
        label: f.label,
        unit: f.unit,
        decimals: f.decimals,
        source: f.source,
        value: latest?.values[f.key] ?? null,
        status: latest ? latest.status[f.key] : ('missing' as const),
      })),
      dose: latest?.dose ?? null,
      firmwareAlarmSummary: latest?.alarms ?? null,
      diagnostics: this.telemetry.diagnostics(),
      counters: this.telemetry.counters,
      lastRejection: this.telemetry.lastRejection,
    };
  }

  summary(hours: number) {
    const sinceMs = hours * 3600_000;
    const points = this.telemetry.getHistory(sinceMs);
    const stats = {} as Record<FieldKey, { min: number; max: number; avg: number; count: number; first: number; last: number } | null>;
    for (const f of FIELDS) {
      const vals = points.map((p) => p.v[f.key]).filter((v): v is number => typeof v === 'number');
      stats[f.key] = vals.length
        ? {
            min: Math.min(...vals),
            max: Math.max(...vals),
            avg: vals.reduce((a, b) => a + b, 0) / vals.length,
            count: vals.length,
            first: vals[0],
            last: vals.at(-1)!,
          }
        : null;
    }
    const alarms = this.alarms.historyList(1000, sinceMs).filter((a) => a.state !== 'clear');
    const commands = this.relays.list(300, sinceMs);
    const events = this.events.list(500, sinceMs);
    const byStatus: Record<string, number> = {};
    for (const c of commands) byStatus[c.status] = (byStatus[c.status] ?? 0) + 1;
    return {
      hours,
      from: this.now() - sinceMs,
      to: this.now(),
      readings: points.length,
      // Firmware publishes every 60 s; coverage shows how much of the window actually has data.
      coveragePct: Math.min(100, (points.length / (hours * 60)) * 100),
      fields: stats,
      alarms: {
        critical: alarms.filter((a) => a.level === 'critical').length,
        warning: alarms.filter((a) => a.level === 'warning').length,
        codes: [...new Set(alarms.map((a) => a.code))],
      },
      commands: { total: commands.length, byStatus },
      dosing: {
        doseStarts: events.filter((e) => e.kind === 'dose_start').length,
        locks: events.filter((e) => e.kind === 'dose_lock').length,
      },
      guardTrips: events
        .filter((e) => e.kind === 'guard_trip')
        .map((e) => ({ at: e.receivedAt, relay: e.detail, label: relayByKey(e.detail)?.label ?? e.detail })),
    };
  }

  async save(file: string) {
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    await writeFile(
      tmp,
      JSON.stringify({
        version: 1,
        savedAt: this.now(),
        telemetry: this.telemetry.exportHistory(),
        alarms: this.alarms.exportHistory(),
        events: this.events.export(),
        commands: this.relays.export(),
      }),
    );
    await rename(tmp, file);
  }

  async load(file: string) {
    try {
      const data = JSON.parse(await readFile(file, 'utf8'));
      if (data?.version !== 1) return;
      this.telemetry.restoreHistory(data.telemetry);
      this.alarms.restoreHistory(data.alarms);
      this.events.restore(data.events);
      this.relays.restore(data.commands);
      logger.info('state loaded', { points: Array.isArray(data.telemetry) ? data.telemetry.length : 0 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn('state file unreadable, starting empty', { error: (err as Error).message });
    }
  }
}

