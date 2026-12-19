import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AssistantError, NO_SPEECH, type Assistant } from '../assistant/gemini.js';
import { normalizeHistory, type HistoryLimits } from '../assistant/history.js';
import { buildUserTurn } from '../assistant/prompt.js';
import { FIELD_KEYS, FIELDS, RELAYS, THRESHOLDS, type FieldKey } from '../config/hardware.js';
import type { Plant } from '../domain/plant.js';
import { RelayError, type Role } from '../domain/relays.js';
import { logger } from '../logger.js';

export interface AppDeps {
  plant: Plant;
  assistant: Assistant;
  tokens: { operator: string; viewer?: string };
  mqtt: { baseTopic: string };
  history?: HistoryLimits;
  version?: string;
}

const MAX_MESSAGE_CHARS = 2000;
const MAX_HISTORY_POINTS = 500;
const DEFAULT_HISTORY: HistoryLimits = { maxTurns: 12, maxChars: 16000 };

const chatSchema = z.object({
  message: z.string().trim().min(1).max(MAX_MESSAGE_CHARS),
  // Entries are validated and trimmed by normalizeHistory; bad entries are dropped, not fatal.
  history: z.array(z.unknown()).max(100).default([]),
});

// expo-audio records AAC in an .m4a container on iOS and Android.
const AUDIO_MIME = ['audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/aac', 'audio/mpeg', 'audio/wav', 'audio/webm', 'audio/3gpp', 'audio/ogg'] as const;

const transcribeSchema = z.object({
  // ~4.5 MB of audio after base64; a 30 s mono 32 kbit/s clip is ~120 kB.
  audioBase64: z.string().min(100).max(6_000_000).regex(/^[A-Za-z0-9+/=\s]+$/),
  mimeType: z.enum(AUDIO_MIME),
});

const commandSchema = z.object({ action: z.enum(['on', 'off']) }).strict();

const hoursParam = (raw: unknown, def: number, max: number) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : def;
};

function tokenMatches(given: string, expected: string | undefined) {
  if (!expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function limiter(limit: number, windowMs = 60_000) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: 'rate_limited', message: 'Terlalu banyak permintaan. Coba lagi sebentar lagi.' },
  });
}

const role = (res: Response) => res.locals.role as Role;

function assistantFailure(res: Response, err: unknown) {
  if (!(err instanceof AssistantError)) throw err;
  res.status(err.httpStatus).json({
    error: err.code,
    message: err.message,
    retryable: err.retryable,
    retryAfterSec: err.retryAfterMs ? Math.ceil(err.retryAfterMs / 1000) : null,
  });
}

export function createApp(deps: AppDeps) {
  const { plant } = deps;
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');

  // Unauthenticated liveness probe: reveals nothing about the greenhouse.
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, serverTime: Date.now() });
  });

  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    const header = req.get('authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (token && tokenMatches(token, deps.tokens.operator)) res.locals.role = 'operator';
    else if (token && tokenMatches(token, deps.tokens.viewer)) res.locals.role = 'viewer';
    else {
      res.status(401).json({ error: 'unauthorized', message: 'Token akses tidak valid.' });
      return;
    }
    next();
  });
  app.use('/api', limiter(300));

  app.get('/api/status', (_req, res) => {
    const broker = plant.brokerStatus();
    res.json({
      serverTime: Date.now(),
      role: role(res),
      version: deps.version ?? '1.0.0',
      broker,
      device: plant.device.snapshot(broker.connected),
      telemetry: plant.telemetry.freshness(),
      lastTelemetryAt: plant.telemetry.latest?.receivedAt ?? null,
      deviceReady: plant.deviceReady(),
      ingest: { telemetry: plant.telemetry.counters, rejected: plant.ingest.rejected, lastRejection: plant.ingest.lastRejection },
      alarms: { active: plant.alarms.list().length, critical: plant.alarms.list().filter((a) => a.level === 'critical').length },
      assistant: { configured: deps.assistant.isConfigured(), model: deps.assistant.model },
    });
  });

  app.get('/api/telemetry/latest', (_req, res) => {
    res.json({ serverTime: Date.now(), ...plant.latestView() });
  });

  app.get('/api/telemetry/history', (req, res) => {
    const hours = hoursParam(req.query.hours, 24, 24 * 30);
    const requested = typeof req.query.fields === 'string' ? req.query.fields.split(',').map((f) => f.trim()) : FIELD_KEYS;
    const unknown = requested.filter((f) => !FIELD_KEYS.includes(f as FieldKey));
    if (unknown.length) {
      res.status(400).json({ error: 'invalid_fields', message: `Field tidak dikenal: ${unknown.join(', ')}.` });
      return;
    }
    const fields = requested as FieldKey[];
    let points = plant.telemetry.getHistory(hours * 3600_000);
    const total = points.length;
    if (points.length > MAX_HISTORY_POINTS) {
      const step = Math.ceil(points.length / MAX_HISTORY_POINTS);
      points = points.filter((_, i) => i % step === 0 || i === points.length - 1);
    }
    res.json({
      serverTime: Date.now(),
      hours,
      total,
      fields: FIELDS.filter((f) => fields.includes(f.key)).map(({ key, label, unit, decimals }) => ({ key, label, unit, decimals })),
      points: points.map((p) => ({ t: p.t, v: Object.fromEntries(fields.map((f) => [f, p.v[f] ?? null])) })),
    });
  });

  app.get('/api/alarms/active', (_req, res) => {
    res.json({ serverTime: Date.now(), alarms: plant.alarms.list() });
  });

  app.get('/api/alarms/history', (req, res) => {
    const hours = hoursParam(req.query.hours, 24 * 7, 24 * 30);
    res.json({ serverTime: Date.now(), hours, entries: plant.alarms.historyList(300, hours * 3600_000) });
  });

  app.get('/api/events', (req, res) => {
    const hours = hoursParam(req.query.hours, 24, 24 * 30);
    res.json({ serverTime: Date.now(), hours, events: plant.events.list(200, hours * 3600_000) });
  });

  app.get('/api/relays', (_req, res) => {
    res.json({ serverTime: Date.now(), deviceReady: plant.deviceReady(), canControl: role(res) === 'operator', relays: plant.relays.snapshot() });
  });

  const relayFailure = (res: Response, err: unknown) => {
    if (err instanceof RelayError) {
      res.status(err.httpStatus).json({ error: err.code, message: err.message, command: err.record ?? null });
      return;
    }
    throw err;
  };

  app.post('/api/relays/:channel/command', limiter(20), express.json({ limit: '1kb' }), async (req, res) => {
    const parsed = commandSchema.safeParse(req.body);
    if (!/^[1-9]$/.test(String(req.params.channel))) {
      res.status(404).json({ error: 'unknown_relay', message: 'Kanal relay tidak dikenal (1–4).' });
      return;
    }
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_action', message: 'Body harus {"action":"on"} atau {"action":"off"}.' });
      return;
    }
    try {
      const command = await plant.relays.send(Number(req.params.channel), parsed.data.action, {
        role: role(res),
        deviceReady: plant.deviceReady(),
        interlock: plant.interlockInputs(),
      });
      // 202: the broker has it; the outcome is reported later via GET /api/commands/:id.
      res.status(202).json({ command });
    } catch (err) {
      relayFailure(res, err);
    }
  });

  app.post('/api/system/auto', limiter(10), async (_req, res) => {
    try {
      const command = await plant.relays.sendAuto({ role: role(res), deviceReady: plant.deviceReady() });
      res.status(202).json({ command });
    } catch (err) {
      relayFailure(res, err);
    }
  });

  app.get('/api/commands', (req, res) => {
    const hours = hoursParam(req.query.hours, 24 * 7, 24 * 30);
    res.json({ serverTime: Date.now(), commands: plant.relays.list(200, hours * 3600_000) });
  });

  app.get('/api/commands/:id', (req, res) => {
    const command = plant.relays.get(String(req.params.id));
    if (!command) {
      res.status(404).json({ error: 'not_found', message: 'Perintah tidak ditemukan.' });
      return;
    }
    res.json({ command });
  });

  app.get('/api/reports/summary', (req, res) => {
    res.json({ serverTime: Date.now(), ...plant.summary(hoursParam(req.query.hours, 24, 24 * 30)) });
  });

  app.get('/api/config', (_req, res) => {
    res.json({
      provenance: 'Konfigurasi terdokumentasi di docs/PRD.md; belum diverifikasi terhadap kode firmware.',
      mqtt: { baseTopic: deps.mqtt.baseTopic, telemetryIntervalMs: 60_000, heartbeatIntervalMs: 60_000 },
      freshness: { telemetryStaleMs: plant.telemetry.staleAfterMs },
      relays: RELAYS.map(({ channel, key, label, enabled, maxOnMs }) => ({ channel, key, label, enabled, maxOnMs })),
      fields: FIELDS,
      thresholds: { level: THRESHOLDS.level, dosing: THRESHOLDS.dosing, climate: THRESHOLDS.climate, floatSwitchInstalled: THRESHOLDS.floatSwitchInstalled },
      modbus: { baud: THRESHOLDS.modbus.baud, serial: THRESHOLDS.modbus.serial, timeoutMs: THRESHOLDS.modbus.timeoutMs, gapMs: THRESHOLDS.modbus.gapMs },
      slaves: THRESHOLDS.slaves,
    });
  });

  const historyLimits = deps.history ?? DEFAULT_HISTORY;

  /** Validates a chat body; on failure the 400 is already sent and null is returned. */
  const parseChat = (req: Request, res: Response) => {
    const parsed = chatSchema.safeParse(req.body);
    if (!parsed.success) {
      const tooLong = typeof req.body?.message === 'string' && req.body.message.trim().length > MAX_MESSAGE_CHARS;
      res.status(400).json({
        error: 'invalid_request',
        message: tooLong ? `Pertanyaan terlalu panjang (maks ${MAX_MESSAGE_CHARS} karakter).` : 'Pertanyaan kosong atau format permintaan tidak valid.',
      });
      return null;
    }
    return { message: parsed.data.message, history: normalizeHistory(parsed.data.history, historyLimits) };
  };

  const chatContext = (historyUsed: number) => ({
    dataState: plant.telemetry.freshness().state,
    readingAt: plant.telemetry.latest?.receivedAt ?? null,
    activeAlarms: plant.alarms.list().length,
    historyUsed,
  });

  app.post('/api/assistant/chat', limiter(15), express.json({ limit: '128kb' }), async (req, res) => {
    const chat = parseChat(req, res);
    if (!chat) return;
    try {
      const reply = await deps.assistant.answer(buildUserTurn(chat.message, plant), chat.history);
      res.json({ reply: reply.text, model: reply.model, truncated: reply.truncated, context: chatContext(chat.history.length) });
    } catch (err) {
      assistantFailure(res, err);
    }
  });

  /**
   * Streaming chat as NDJSON lines: {"type":"delta","text"}… then {"type":"done",…} or {"type":"error",…}.
   * Errors before the first text keep their normal HTTP status and JSON body, like /api/assistant/chat.
   */
  app.post('/api/assistant/chat/stream', limiter(15), express.json({ limit: '128kb' }), async (req, res) => {
    const chat = parseChat(req, res);
    if (!chat) return;
    const abort = new AbortController();
    // The operator closed the app or started a new question: stop paying for tokens nobody reads.
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    let started = false;
    const line = (obj: unknown) => res.write(`${JSON.stringify(obj)}\n`);
    const start = () => {
      if (started) return;
      started = true;
      res.status(200).set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
      res.flushHeaders();
    };
    try {
      const reply = await deps.assistant.answerStream(
        buildUserTurn(chat.message, plant),
        chat.history,
        (text) => {
          start();
          line({ type: 'delta', text });
        },
        abort.signal,
      );
      start();
      line({ type: 'done', model: reply.model, truncated: reply.truncated, context: chatContext(chat.history.length) });
      res.end();
    } catch (err) {
      if (abort.signal.aborted) return;
      if (!started) {
        assistantFailure(res, err);
        return;
      }
      if (err instanceof AssistantError) line({ type: 'error', error: err.code, message: `Jawaban terputus: ${err.message}`, retryable: err.retryable });
      else {
        logger.error('stream failed', { error: (err as Error).message });
        line({ type: 'error', error: 'internal', message: 'Jawaban terputus karena galat di server.', retryable: true });
      }
      res.end();
    }
  });

  // Voice questions: audio → text only. The text is then sent through /api/assistant/chat like a typed question.
  app.post('/api/assistant/transcribe', limiter(15), express.json({ limit: '8mb' }), async (req, res) => {
    const parsed = transcribeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_audio', message: 'Rekaman tidak valid atau terlalu besar (maks ±4 MB).' });
      return;
    }
    try {
      const text = (await deps.assistant.transcribe(parsed.data.audioBase64, parsed.data.mimeType)).trim();
      if (!text || text.includes(NO_SPEECH)) {
        res.status(422).json({ error: 'no_speech', message: 'Suara tidak terdengar jelas. Coba bicara lebih dekat ke mikrofon.' });
        return;
      }
      res.json({ text: text.slice(0, MAX_MESSAGE_CHARS) });
    } catch (err) {
      assistantFailure(res, err);
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not_found', message: 'Endpoint tidak ditemukan.' });
  });

  app.use((err: Error & { type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (err.type === 'entity.too.large') {
      res.status(413).json({ error: 'too_large', message: 'Permintaan terlalu besar.' });
      return;
    }
    if (err.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'bad_body', message: 'Isi permintaan bukan JSON yang valid.' });
      return;
    }
    logger.error('unhandled request error', { error: err.message });
    res.status(500).json({ error: 'internal', message: 'Terjadi galat di server.' });
  });

  return app;
}
