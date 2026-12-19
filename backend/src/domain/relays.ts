import { randomUUID } from 'node:crypto';
import { RELAYS, THRESHOLDS, relayByChannel, relayByKey, type RelayChannel, type RelayDef } from '../config/hardware.js';
import { logger } from '../logger.js';
import type { Publisher } from '../mqtt/gateway.js';
import type { EventRecord } from './device.js';
import type { TelemetryRecord } from './telemetry.js';

export type RelayAction = 'on' | 'off';
export type Role = 'viewer' | 'operator';

/**
 * sending       — being handed to the broker
 * awaiting_ack  — broker accepted it (PUBACK); no evidence yet that the firmware acted on it
 * confirmed     — firmware event or telemetry shows the requested state
 * denied        — firmware refused it (manual_denied event)
 * timeout       — no evidence within COMMAND_ACK_TIMEOUT_MS; actual state unknown
 * failed        — never reached the broker
 * overridden    — confirmed, but switched back within seconds by the HMI panel or the firmware guard
 */
export type CommandStatus = 'sending' | 'awaiting_ack' | 'confirmed' | 'denied' | 'timeout' | 'failed' | 'overridden';

export interface CommandRecord {
  id: string;
  channel: RelayChannel | null;
  relayKey: RelayDef['key'] | null;
  action: RelayAction | 'auto';
  /** Exact string published to {MQTT_BASE}/cmd. */
  payload: string;
  status: CommandStatus;
  role: Role;
  requestedAt: number;
  publishedAt: number | null;
  resolvedAt: number | null;
  /** What proved the outcome, e.g. "event manual_on" or "telemetri relay[2]=1". */
  evidence: string | null;
  error: string | null;
  /** Telemetry after confirmation showed the requested output state. An event alone only proves the firmware accepted it. */
  verifiedAt?: number | null;
}

/** Temporary refusal of one action on one relay after the panel or the guard reversed it. */
export interface Lockout {
  action: RelayAction;
  until: number;
  code: 'panel_conflict' | 'guard_recent' | 'output_mismatch';
  message: string;
}

export interface ReportedRelay {
  /** Output state as the firmware reports it (GPIO logic, not a current sensor). null = unknown. */
  state: 'on' | 'off' | null;
  manual: boolean | null;
  source: 'telemetry' | 'event' | null;
  at: number | null;
  note: string | null;
}

export class RelayError extends Error {
  constructor(
    readonly code: string,
    readonly httpStatus: number,
    message: string,
    readonly record?: CommandRecord,
  ) {
    super(message);
  }
}

/** Live readings the interlocks look at. Values are null unless fresh and valid. */
export interface InterlockInputs {
  levelPct: number | null;
  ec: number | null;
  airRh: number | null;
  doseState: string | null;
  activeAlarms: string[];
}

/**
 * Backend-side refusals. They duplicate (never replace) the firmware's own interlocks so that a
 * modified client cannot ask for something the configuration forbids. Turning OFF is always allowed
 * on enabled channels.
 */
export function interlockReason(def: RelayDef, action: RelayAction, x: InterlockInputs): { code: string; message: string } | null {
  if (!def.enabled) return { code: 'relay_disabled', message: `${def.label} dinonaktifkan di konfigurasi perangkat; perintah apa pun ditolak.` };
  if (action === 'off') return null;
  if (def.key === 'pompa_nutrisi') {
    const { criticalPct } = THRESHOLDS.level;
    if (x.levelPct === null) return { code: 'interlock_level_unknown', message: 'Level tandon tidak diketahui (data tidak ada, tidak valid, atau lama). Pompa nutrisi tidak dinyalakan.' };
    if (x.levelPct < criticalPct) return { code: 'interlock_level_low', message: `Level tandon ${x.levelPct.toFixed(0)}% di bawah batas kritis ${criticalPct}%. Pompa nutrisi dikunci.` };
    if (x.activeAlarms.includes('C10')) return { code: 'interlock_level_low', message: 'Alarm C10 (level tandon kritis) aktif. Pompa nutrisi dikunci.' };
    if (x.doseState === 'locked') return { code: 'interlock_dose_locked', message: 'Firmware melaporkan dosing terkunci. Selesaikan penyebabnya di lokasi sebelum memompa nutrisi.' };
    if (x.ec !== null && x.ec >= THRESHOLDS.dosing.ecMaxUs) {
      return { code: 'interlock_ec_high', message: `EC ${x.ec} µS/cm sudah ≥ batas maksimum ${THRESHOLDS.dosing.ecMaxUs} µS/cm. Menambah nutrisi berisiko overdosis.` };
    }
  }
  if (def.key === 'misting' && x.airRh !== null && x.airRh > THRESHOLDS.climate.mistMaxRh) {
    return { code: 'interlock_humidity', message: `Kelembapan ${x.airRh.toFixed(0)}% di atas batas misting ${THRESHOLDS.climate.mistMaxRh}%.` };
  }
  return null;
}

const MAX_COMMANDS = 300;
const PUBLISH_TIMEOUT_MS = 5000;
const OPEN: CommandStatus[] = ['sending', 'awaiting_ack'];
/** A reversal this soon after confirmation means something else is fighting the command (seen live: DWIN panel, ~1 s). */
const OVERRIDE_WINDOW_MS = 15_000;
/** Telemetry arrives every ~5 s; a confirmed command is checked against telemetry for this long. */
const VERIFY_WINDOW_MS = 20_000;
/** Retrying while the panel or guard keeps reversing it would only make the relay chatter. */
const LOCKOUT_MS = 60_000;

export class RelayService {
  private reported = new Map<RelayChannel, ReportedRelay>(
    RELAYS.map((r) => [r.channel, { state: null, manual: null, source: null, at: null, note: null }]),
  );
  private commands: CommandRecord[] = [];
  private lockouts = new Map<RelayChannel, Lockout>();

  constructor(
    private readonly publisher: Publisher,
    private readonly opts: {
      cmdTopic: string;
      ackTimeoutMs: number;
      now: () => number;
      onProblem?: (cmd: CommandRecord) => void;
    },
  ) {}

  private set(ch: RelayChannel, patch: Partial<ReportedRelay>) {
    this.reported.set(ch, { ...this.reported.get(ch)!, ...patch });
  }

  onTelemetry(t: TelemetryRecord) {
    if (!t.relay) return;
    for (const def of RELAYS) {
      const bit = t.relay[def.channel - 1];
      this.set(def.channel, {
        state: bit ? 'on' : 'off',
        manual: t.manual ? t.manual[def.channel - 1] === 1 : null,
        source: 'telemetry',
        at: t.receivedAt,
        note: null,
      });
      for (const cmd of this.open(def.channel)) {
        if (cmd.publishedAt !== null && t.receivedAt >= cmd.publishedAt && cmd.action === (bit ? 'on' : 'off')) {
          this.resolve(cmd, 'confirmed', `telemetri relay[${def.channel - 1}]=${bit}`);
          cmd.verifiedAt = t.receivedAt;
        }
      }
      this.verifyOutput(def, bit, t.receivedAt);
    }
  }

  /** Second stage: a command confirmed by event is "verified" only when telemetry shows the output state. */
  private verifyOutput(def: RelayDef, bit: number, at: number) {
    const cmd = this.latest(def.channel);
    if (!cmd || cmd.status !== 'confirmed' || cmd.verifiedAt || cmd.resolvedAt === null || cmd.action === 'auto') return;
    const after = at - cmd.resolvedAt;
    if (after < 0 || after > VERIFY_WINDOW_MS) return;
    if ((bit === 1) === (cmd.action === 'on')) {
      cmd.verifiedAt = at;
      cmd.evidence = `${cmd.evidence}; output terverifikasi telemetri`;
      return;
    }
    // An ON that legitimately ended at the firmware's duration limit (pump: 5 s) is not a mismatch.
    if (cmd.action === 'on' && after >= def.maxOnMs) return;
    this.override(cmd, def.channel, 'output_mismatch', `telemetri menunjukkan output ${bit ? 'ON' : 'OFF'} ${Math.max(1, Math.round(after / 1000))} detik setelah konfirmasi`,
      'Firmware menerima perintah, tetapi telemetri berikutnya menunjukkan output tidak berubah. Periksa panel HMI, mode AUTO, dan interlock firmware.');
  }

  private latest(ch: RelayChannel) {
    for (let i = this.commands.length - 1; i >= 0; i--) if (this.commands[i].channel === ch) return this.commands[i];
    return null;
  }

  private override(cmd: CommandRecord, ch: RelayChannel, code: Lockout['code'], evidence: string, error: string) {
    cmd.status = 'overridden';
    cmd.evidence = `${cmd.evidence}; lalu ${evidence}`;
    cmd.error = error;
    this.lockouts.set(ch, { action: cmd.action as RelayAction, until: this.opts.now() + LOCKOUT_MS, code, message: error });
    logger.warn('relay command overridden', { id: cmd.id, payload: cmd.payload, code });
    this.opts.onProblem?.(cmd);
  }

  lockoutFor(ch: RelayChannel): Lockout | null {
    const l = this.lockouts.get(ch);
    if (!l || l.until <= this.opts.now()) return null;
    return l;
  }

  onEvent(e: EventRecord) {
    // Buffered events were queued while offline; they describe the past, not the current state.
    if (e.buffered) return;
    if (e.kind === 'manual_auto') {
      this.lockouts.clear();
      for (const def of RELAYS) this.set(def.channel, { manual: false, state: null, source: 'event', at: e.receivedAt, note: 'Kembali ke otomatis; menunggu telemetri.' });
      return;
    }
    const def = relayByKey(e.detail);
    if (!def) return;
    const ch = def.channel;
    switch (e.kind) {
      case 'manual_on':
      case 'dwin_manual_on':
        this.set(ch, { state: 'on', manual: true, source: 'event', at: e.receivedAt, note: e.kind.startsWith('dwin') ? 'Dinyalakan dari panel HMI.' : null });
        break;
      case 'manual_off':
      case 'dwin_manual_off':
        this.set(ch, { state: 'off', manual: true, source: 'event', at: e.receivedAt, note: e.kind.startsWith('dwin') ? 'Dimatikan dari panel HMI.' : null });
        break;
      case 'guard_trip':
        this.set(ch, { state: 'off', source: 'event', at: e.receivedAt, note: 'Dipaksa mati oleh safety guard firmware (batas durasi).' });
        this.lockouts.set(ch, {
          action: 'on',
          until: e.receivedAt + LOCKOUT_MS,
          code: 'guard_recent',
          message: `Safety guard firmware baru saja memutus ${def.label}. Tunggu dan periksa penyebabnya sebelum menyalakan lagi.`,
        });
        break;
      case 'relay':
      case 'manual_expire':
        // These events carry no final state; wait for the next telemetry.
        this.set(ch, { state: null, manual: e.kind === 'manual_expire' ? false : this.reported.get(ch)!.manual, source: 'event', at: e.receivedAt, note: 'Status berubah; menunggu telemetri berikutnya.' });
        break;
    }
    // The panel now agrees with an action we were refusing: the conflict is over.
    const panelState = e.kind === 'dwin_manual_on' ? 'on' : e.kind === 'dwin_manual_off' ? 'off' : null;
    const lock = this.lockouts.get(ch);
    if (panelState && lock?.code === 'panel_conflict' && lock.action === panelState) this.lockouts.delete(ch);
    this.detectOverride(def.channel, e);
    // Only the MQTT command path's own events confirm a backend command; dwin_* comes from the panel.
    for (const cmd of this.open(ch)) {
      if (cmd.publishedAt === null || e.receivedAt < cmd.publishedAt) continue;
      if (e.kind === 'manual_denied') this.resolve(cmd, 'denied', 'event manual_denied');
      else if ((e.kind === 'manual_on' && cmd.action === 'on') || (e.kind === 'manual_off' && cmd.action === 'off')) {
        this.resolve(cmd, 'confirmed', `event ${e.kind}`);
      }
    }
  }

  /** A just-confirmed command reversed by the panel or the guard: report it instead of leaving "confirmed". */
  private detectOverride(ch: RelayChannel, e: EventRecord) {
    const reversal: Record<string, { action: RelayAction; by: string }> = {
      dwin_manual_off: { action: 'on', by: 'panel HMI (DWIN) mematikannya lagi' },
      dwin_manual_on: { action: 'off', by: 'panel HMI (DWIN) menyalakannya lagi' },
      guard_trip: { action: 'on', by: 'safety guard firmware memutusnya' },
    };
    const r = reversal[e.kind];
    if (!r) return;
    const cmd = this.latest(ch);
    if (!cmd || cmd.status !== 'confirmed' || cmd.action !== r.action || cmd.resolvedAt === null) return;
    const after = e.receivedAt - cmd.resolvedAt;
    if (after < 0 || after > OVERRIDE_WINDOW_MS) return;
    const secs = Math.max(1, Math.round(after / 1000));
    if (e.kind === 'guard_trip') {
      this.override(cmd, ch, 'guard_recent', `event guard_trip ${secs} detik kemudian`, 'Relay sempat menyala, lalu safety guard firmware memutusnya.');
    } else {
      this.override(cmd, ch, 'panel_conflict', `event ${e.kind} ${secs} detik kemudian`,
        `Firmware menjalankan perintah, tetapi ${r.by} ${secs} detik kemudian. Samakan sakelar di panel HMI dengan perintah ini (atau set ke AUTO) sebelum mencoba lagi.`);
    }
  }

  private open(ch: RelayChannel) {
    return this.commands.filter((c) => c.channel === ch && OPEN.includes(c.status));
  }

  private resolve(cmd: CommandRecord, status: CommandStatus, evidence: string | null, error?: string) {
    cmd.status = status;
    cmd.resolvedAt = this.opts.now();
    cmd.evidence = evidence;
    if (error) cmd.error = error;
    logger.info('relay command resolved', { id: cmd.id, payload: cmd.payload, status, evidence });
    if (status !== 'confirmed') this.opts.onProblem?.(cmd);
  }

  /** Marks commands with no evidence after the ack window as timed out. Call periodically. */
  sweep() {
    const now = this.opts.now();
    for (const cmd of this.commands) {
      if (cmd.status === 'awaiting_ack' && cmd.publishedAt !== null && now - cmd.publishedAt > this.opts.ackTimeoutMs) {
        this.resolve(cmd, 'timeout', null, 'Tidak ada bukti dari firmware dalam batas waktu; status fisik tidak diketahui.');
      }
    }
  }

  private push(cmd: CommandRecord) {
    this.commands.push(cmd);
    if (this.commands.length > MAX_COMMANDS) this.commands.splice(0, this.commands.length - MAX_COMMANDS);
  }

  private async publish(cmd: CommandRecord) {
    this.push(cmd);
    try {
      await this.publisher.publish(this.opts.cmdTopic, cmd.payload, PUBLISH_TIMEOUT_MS);
      cmd.publishedAt = this.opts.now();
      cmd.status = 'awaiting_ack';
      logger.info('relay command published', { id: cmd.id, payload: cmd.payload });
    } catch (err) {
      const reason = (err as Error).message;
      this.resolve(
        cmd,
        'failed',
        null,
        reason === 'publish_timeout'
          ? 'Broker tidak mengonfirmasi penerimaan dalam 5 detik. Perintah mungkin tetap sampai; periksa status sebelum mengulang.'
          : 'Perintah gagal dikirim ke broker MQTT.',
      );
      throw new RelayError('publish_failed', 502, cmd.error!, { ...cmd });
    }
    return { ...cmd };
  }

  async send(
    channel: number,
    action: RelayAction,
    ctx: { role: Role; deviceReady: boolean; interlock: InterlockInputs },
  ): Promise<CommandRecord> {
    const def = relayByChannel(channel);
    if (!def) throw new RelayError('unknown_relay', 404, 'Kanal relay tidak dikenal (1–4).');
    if (ctx.role !== 'operator') throw new RelayError('forbidden', 403, 'Token ini hanya untuk melihat data. Perintah relay butuh token operator.');
    const blocked = interlockReason(def, action, ctx.interlock);
    if (blocked) throw new RelayError(blocked.code, blocked.code === 'relay_disabled' ? 403 : 409, blocked.message);
    const lock = this.lockoutFor(def.channel);
    if (lock && lock.action === action) {
      const secs = Math.ceil((lock.until - this.opts.now()) / 1000);
      throw new RelayError(lock.code, 409, `${lock.message} (perintah yang sama dikunci ±${secs} detik lagi)`);
    }
    if (this.open(def.channel).length) throw new RelayError('busy', 409, `Perintah sebelumnya untuk ${def.label} masih menunggu konfirmasi.`);
    if (!this.publisher.isConnected()) throw new RelayError('broker_disconnected', 503, 'Backend tidak terhubung ke broker MQTT. Perintah tidak dikirim.');
    if (!ctx.deviceReady) throw new RelayError('device_not_ready', 503, 'Controller offline atau telemetri sudah lama. Perintah tidak dikirim karena hasilnya tidak bisa diverifikasi.');

    return this.publish({
      id: randomUUID(),
      channel: def.channel,
      relayKey: def.key,
      action,
      payload: `r${def.channel}${action}`,
      status: 'sending',
      role: ctx.role,
      requestedAt: this.opts.now(),
      publishedAt: null,
      resolvedAt: null,
      evidence: null,
      error: null,
      verifiedAt: null,
    });
  }

  /** "auto" returns every manual override to automatic control. The firmware sends no ack we can match. */
  async sendAuto(ctx: { role: Role; deviceReady: boolean }): Promise<CommandRecord> {
    if (ctx.role !== 'operator') throw new RelayError('forbidden', 403, 'Token ini hanya untuk melihat data. Perintah butuh token operator.');
    if (this.commands.some((c) => c.action === 'auto' && OPEN.includes(c.status))) throw new RelayError('busy', 409, 'Perintah otomatis sebelumnya masih diproses.');
    if (!this.publisher.isConnected()) throw new RelayError('broker_disconnected', 503, 'Backend tidak terhubung ke broker MQTT. Perintah tidak dikirim.');
    if (!ctx.deviceReady) throw new RelayError('device_not_ready', 503, 'Controller offline atau telemetri sudah lama. Perintah tidak dikirim.');
    const cmd = await this.publish({
      id: randomUUID(), channel: null, relayKey: null, action: 'auto', payload: 'auto', status: 'sending', role: ctx.role,
      requestedAt: this.opts.now(), publishedAt: null, resolvedAt: null, evidence: null, error: null,
    });
    return cmd;
  }

  /** "auto" is confirmed by a manual_auto event; handled here so onEvent stays per-channel. */
  onAutoEvent(e: EventRecord) {
    if (e.buffered || e.kind !== 'manual_auto') return;
    for (const cmd of this.commands) {
      if (cmd.action === 'auto' && cmd.status === 'awaiting_ack' && cmd.publishedAt !== null && e.receivedAt >= cmd.publishedAt) {
        this.resolve(cmd, 'confirmed', 'event manual_auto');
      }
    }
  }

  snapshot() {
    return RELAYS.map((def) => ({
      channel: def.channel,
      key: def.key,
      label: def.label,
      enabled: def.enabled,
      maxOnMs: def.maxOnMs,
      reported: this.reported.get(def.channel)!,
      pendingCommand: this.open(def.channel)[0] ?? null,
      lockout: this.lockoutFor(def.channel),
      lastCommand: [...this.commands].reverse().find((c) => c.channel === def.channel) ?? null,
    }));
  }

  get(id: string) {
    return this.commands.find((c) => c.id === id) ?? null;
  }

  list(limit = 100, sinceMs?: number) {
    const cutoff = sinceMs === undefined ? -Infinity : this.opts.now() - sinceMs;
    return this.commands.filter((c) => c.requestedAt >= cutoff).slice(-limit).reverse();
  }

  export() {
    return this.commands;
  }

  restore(data: unknown) {
    if (!Array.isArray(data)) return;
    this.commands = data
      .filter((c): c is CommandRecord => typeof c?.id === 'string' && typeof c?.requestedAt === 'number')
      .slice(-MAX_COMMANDS)
      .map((c) =>
        // Evidence for commands open at shutdown can no longer be matched reliably.
        OPEN.includes(c.status) ? { ...c, status: 'timeout', error: 'Backend dimulai ulang sebelum ada konfirmasi.' } : c,
      );
  }
}
