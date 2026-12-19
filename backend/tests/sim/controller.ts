import mqtt from 'mqtt';

/**
 * Minimal HydroController stand-in for tests. It reproduces two behaviours seen on the live unit on 2026-10-26
 * and the behaviour docs/FIRMWARE_RELAY_SYNC.md asks the firmware to adopt instead. It is a model, not the firmware:
 * no DWIN VP address or UART frame is assumed — "panel" is just a per-relay switch value the controller polls.
 *
 * panel 'level' (observed bug): every poll, a panel value that differs from the relay's desired state is taken as a
 *   new operator command → an app ON is undone ~1 poll later with dwin_manual_off.
 * panel 'edge'  (required fix): only a panel value that CHANGED since the previous poll is an operator command, and
 *   every non-panel change (MQTT command, guard, auto) is written back to the panel so it never holds a stale value.
 * guard 'repeat' (observed bug): while the relay is still requested ON past its limit, guard_trip is published on
 *   every loop pass (seen: 496 events, 2 ms apart).
 * guard 'latch'  (required fix): trip once, clear the request, publish one guard_trip.
 */
export interface SimOptions {
  url: string;
  base: string;
  panel: 'level' | 'edge';
  guard: 'repeat' | 'latch';
  maxOnMs?: [number, number, number, number];
  tickMs?: number;
  panelPollMs?: number;
  telemetryMs?: number;
}

const KEYS = ['pompa_nutrisi', 'misting', 'exhaust_fan', 'lampu_grow'];
const ENABLED = [true, true, true, false];

export class SimController {
  readonly desired = [0, 0, 0, 0];
  readonly tripped = [false, false, false, false];
  readonly manual = [0, 0, 0, 0];
  readonly panel = [0, 0, 0, 0];
  private lastPanelRead = [0, 0, 0, 0];
  private onSince: (number | null)[] = [null, null, null, null];
  private client!: mqtt.MqttClient;
  private timers: ReturnType<typeof setInterval>[] = [];
  readonly published: { topic: string; payload: string }[] = [];

  constructor(private readonly o: SimOptions) {}

  output(i: number) {
    return this.desired[i] && !this.tripped[i] ? 1 : 0;
  }

  async start() {
    this.client = mqtt.connect(this.o.url, { clientId: 'hydro', will: { topic: `${this.o.base}/status`, payload: Buffer.from('{"status":"offline"}'), qos: 1, retain: true } });
    await new Promise<void>((r) => this.client.once('connect', () => r()));
    await this.client.subscribeAsync(`${this.o.base}/cmd`, { qos: 1 });
    this.client.on('message', (_t, m) => this.onCommand(m.toString()));
    this.pub('status', { status: 'online', uptime_s: 1, rssi: -50, heap: 200000, bus_tx: 10, bus_err: 0, bus_err_pct: 0, maint: 0 });
    this.telemetry();
    this.timers.push(setInterval(() => this.guardTick(), this.o.tickMs ?? 2));
    this.timers.push(setInterval(() => this.panelPoll(), this.o.panelPollMs ?? 100));
    this.timers.push(setInterval(() => this.telemetry(), this.o.telemetryMs ?? 250));
  }

  async stop() {
    this.timers.forEach(clearInterval);
    await this.client?.endAsync(true);
  }

  /** An operator touching the panel switch. */
  pressPanel(i: number, v: 0 | 1) {
    this.panel[i] = v;
  }

  private pub(kind: string, obj: unknown) {
    const payload = JSON.stringify(obj);
    this.published.push({ topic: kind, payload });
    this.client.publish(`${this.o.base}/${kind}`, payload, { qos: 0 });
  }

  private event(kind: string, i: number | null) {
    this.pub('event', { kind, detail: i === null ? '' : KEYS[i], ts: Math.round(performance.now()) });
  }

  private setDesired(i: number, v: number) {
    this.desired[i] = v;
    this.tripped[i] = false;
    this.onSince[i] = v ? Date.now() : null;
  }

  /** Fixed policy only: keep the panel showing what the controller is actually doing. */
  private writeBack(i: number) {
    if (this.o.panel !== 'edge') return;
    this.panel[i] = this.output(i);
    this.lastPanelRead[i] = this.panel[i];
  }

  private onCommand(cmd: string) {
    const m = /^r([1-4])(on|off)$/.exec(cmd);
    if (m) {
      const i = Number(m[1]) - 1;
      if (!ENABLED[i]) return this.event('manual_denied', i);
      this.setDesired(i, m[2] === 'on' ? 1 : 0);
      this.manual[i] = 1;
      this.event(m[2] === 'on' ? 'manual_on' : 'manual_off', i);
      this.writeBack(i);
      return;
    }
    if (cmd === 'auto') {
      this.manual.fill(0);
      this.event('manual_auto', null);
    }
  }

  private guardTick() {
    const max = this.o.maxOnMs ?? [5000, 30000, 600000, 0];
    for (let i = 0; i < 4; i++) {
      const since = this.onSince[i];
      if (!this.desired[i] || since === null || !max[i] || Date.now() - since <= max[i]) continue;
      if (this.o.guard === 'latch') {
        if (this.tripped[i]) continue;
        this.setDesired(i, 0);
        this.tripped[i] = true;
        this.event('guard_trip', i);
        this.writeBack(i);
      } else {
        // Bug model: output forced off for this pass, request left ON → trips again on the next pass.
        this.event('guard_trip', i);
      }
    }
  }

  private panelPoll() {
    for (let i = 0; i < 4; i++) {
      if (!ENABLED[i]) continue;
      const v = this.panel[i];
      const isCommand = this.o.panel === 'level' ? v !== this.desired[i] : v !== this.lastPanelRead[i];
      this.lastPanelRead[i] = v;
      if (!isCommand) continue;
      this.setDesired(i, v);
      this.manual[i] = 1;
      this.event(v ? 'dwin_manual_on' : 'dwin_manual_off', i);
    }
  }

  private telemetry() {
    this.pub('telemetry', {
      air_t: 28, air_rh: 60, lux: 1000, ec: 1700, tds: 850, ph: 6.0, water_t: 26, dist_mm: 475, level_pct: 50,
      relay: [0, 1, 2, 3].map((i) => this.output(i)), manual: [...this.manual], dose_state: 'idle', dose_count: 0, lock: '', alarm_n: 0, alarms: '',
    });
  }
}
