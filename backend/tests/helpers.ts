import type { Assistant, AssistantReply, ChatTurn } from '../src/assistant/gemini.js';
import { Plant } from '../src/domain/plant.js';
import type { BrokerStatus, Publisher } from '../src/mqtt/gateway.js';

/** Telemetry shaped like the firmware's publishTelemetry() output (synthetic test values). */
export function telemetry(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    air_t: 29.4,
    air_rh: 68.2,
    lux: 18450,
    ec: 1750,
    tds: 875,
    ph: 6.1,
    water_t: 26.3,
    dist_mm: 475,
    level_pct: 50,
    relay: [0, 0, 1, 0],
    dose_state: 'idle',
    dose_count: 3,
    manual: [0, 0, 0, 0],
    lock: '',
    alarm_n: 0,
    alarms: '',
    ...over,
  });
}

export const heartbeat = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ status: 'online', uptime_s: 3600, rssi: -61, heap: 210000, bus_tx: 5000, bus_err: 12, bus_err_pct: 0.24, maint: 0, ...over });

export const event = (kind: string, detail = '', over: Record<string, unknown> = {}) => JSON.stringify({ kind, detail, ts: 123456, ...over });

export class FakePublisher implements Publisher {
  connected = true;
  sent: { topic: string; payload: string }[] = [];
  failWith: Error | null = null;
  isConnected() {
    return this.connected;
  }
  async publish(topic: string, payload: string) {
    if (this.failWith) throw this.failWith;
    this.sent.push({ topic, payload });
  }
}

export class Clock {
  constructor(public t = 1_800_000_000_000) {}
  now = () => this.t;
  advance(ms: number) {
    this.t += ms;
  }
}

export function makePlant(opts: { clock?: Clock; publisher?: FakePublisher; broker?: Partial<BrokerStatus> } = {}) {
  const clock = opts.clock ?? new Clock();
  const publisher = opts.publisher ?? new FakePublisher();
  const broker: BrokerStatus = {
    connected: true, host: 'test', port: 1883, tls: false, lastConnectedAt: clock.t, lastDisconnectedAt: null, lastError: null, reconnectAttempts: 0,
    ...opts.broker,
  };
  const plant = new Plant({
    publisher,
    brokerStatus: () => ({ ...broker, connected: publisher.connected }),
    cmdTopic: 'hydro/lab/cmd',
    telemetryStaleMs: 150_000,
    heartbeatStaleMs: 150_000,
    ackTimeoutMs: 75_000,
    historyMs: 7 * 86_400_000,
    now: clock.now,
  });
  return { plant, clock, publisher };
}

/** A plant with a live controller: heartbeat + fresh telemetry. */
export function livePlant(over: Record<string, unknown> = {}) {
  const ctx = makePlant();
  ctx.plant.handle('status', heartbeat(), false);
  ctx.plant.handle('telemetry', telemetry(over), false);
  return ctx;
}

export class FakeAssistant implements Assistant {
  readonly model = 'fake-model';
  calls: { userTurn: string; history: ChatTurn[] }[] = [];
  reply = 'jawaban uji';
  transcript = 'bagaimana kondisi nutrisi sekarang';
  transcribeCalls: { audioBase64: string; mimeType: string }[] = [];
  failWith: Error | null = null;
  constructor(private configured = true) {}
  async transcribe(audioBase64: string, mimeType: string) {
    this.transcribeCalls.push({ audioBase64, mimeType });
    if (this.failWith) throw this.failWith;
    return this.transcript;
  }
  isConfigured() {
    return this.configured;
  }
  /** Pieces streamed by answerStream; failAfter = throw failWith after that many pieces. */
  pieces = ['jawaban ', 'uji'];
  failAfter: number | null = null;
  async answerStream(userTurn: string, history: ChatTurn[], onDelta: (t: string) => void): Promise<AssistantReply> {
    this.calls.push({ userTurn, history });
    for (const [i, p] of this.pieces.entries()) {
      if (this.failWith && this.failAfter === i) throw this.failWith;
      onDelta(p);
    }
    if (this.failWith && this.failAfter === null) throw this.failWith;
    return { text: this.pieces.join(''), model: this.model, attempts: 1, truncated: false };
  }
  async answer(userTurn: string, history: ChatTurn[]): Promise<AssistantReply> {
    this.calls.push({ userTurn, history });
    if (this.failWith) throw this.failWith;
    return { text: this.reply, model: this.model, attempts: 1, truncated: false };
  }
}
