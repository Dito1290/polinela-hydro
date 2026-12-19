import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { AssistantError } from '../src/assistant/gemini.js';
import { createApp } from '../src/http/app.js';
import { FakeAssistant, event, livePlant, makePlant } from './helpers.js';

const OPERATOR = 'operator-token-0123456789';
const VIEWER = 'viewer-token-0123456789ab';
const op = { Authorization: `Bearer ${OPERATOR}` };
const view = { Authorization: `Bearer ${VIEWER}` };

function setup(ctx = livePlant(), assistant = new FakeAssistant()) {
  const app = createApp({ plant: ctx.plant, assistant, tokens: { operator: OPERATOR, viewer: VIEWER }, mqtt: { baseTopic: 'hydro/lab' } });
  return { app, assistant, ...ctx };
}

describe('auth', () => {
  it('serves health without a token but nothing else', async () => {
    const { app } = setup();
    expect((await request(app).get('/api/health')).body.ok).toBe(true);
    expect((await request(app).get('/api/status')).status).toBe(401);
    expect((await request(app).get('/api/status').set({ Authorization: 'Bearer wrong' })).status).toBe(401);
  });

  it('lets viewers read but not command', async () => {
    const { app, publisher } = setup();
    const status = await request(app).get('/api/status').set(view);
    expect(status.body.role).toBe('viewer');
    const relays = await request(app).get('/api/relays').set(view);
    expect(relays.body.canControl).toBe(false);
    const res = await request(app).post('/api/relays/2/command').set(view).send({ action: 'on' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('forbidden');
    expect(publisher.sent).toHaveLength(0);
  });
});

describe('status and telemetry', () => {
  it('reports an honest empty state before any telemetry', async () => {
    const { app } = setup(makePlant());
    const latest = await request(app).get('/api/telemetry/latest').set(op);
    expect(latest.body.freshness.state).toBe('none');
    expect(latest.body.receivedAt).toBeNull();
    expect(latest.body.fields.every((f: { value: unknown; status: string }) => f.value === null && f.status === 'missing')).toBe(true);
    const status = await request(app).get('/api/status').set(op);
    expect(status.body.device.state).toBe('unknown');
    expect(status.body.deviceReady).toBe(false);
  });

  it('returns fields with units, status and diagnostics', async () => {
    const { app } = setup(livePlant({ ph: null }));
    const res = await request(app).get('/api/telemetry/latest').set(op);
    const ec = res.body.fields.find((f: { key: string }) => f.key === 'ec');
    expect(ec).toMatchObject({ value: 1750, unit: 'µS/cm', status: 'ok' });
    expect(res.body.fields.find((f: { key: string }) => f.key === 'ph').status).toBe('missing');
    expect(res.body.freshness.state).toBe('fresh');
  });

  it('validates history field names and limits points', async () => {
    const { app } = setup();
    expect((await request(app).get('/api/telemetry/history?fields=ec,bogus').set(op)).status).toBe(400);
    const res = await request(app).get('/api/telemetry/history?hours=6&fields=ec,ph').set(op);
    expect(res.body.points).toHaveLength(1);
    expect(Object.keys(res.body.points[0].v)).toEqual(['ec', 'ph']);
  });

  it('exposes config without secrets or GPIO controls', async () => {
    const { app } = setup();
    const res = await request(app).get('/api/config').set(op);
    const text = JSON.stringify(res.body);
    expect(res.body.relays.find((r: { channel: number }) => r.channel === 4).enabled).toBe(false);
    expect(text).not.toMatch(/password|MQTT_PASS|GEMINI_API_KEY|gpio/i);
  });
});

describe('relay commands over HTTP', () => {
  it('returns 202 with a pending command, then reports confirmation', async () => {
    const { app, plant, publisher } = setup();
    const res = await request(app).post('/api/relays/2/command').set(op).send({ action: 'on' });
    expect(res.status).toBe(202);
    expect(res.body.command.status).toBe('awaiting_ack');
    expect(publisher.sent.at(-1)?.payload).toBe('r2on');
    plant.handle('event', event('manual_on', 'misting'), false);
    const poll = await request(app).get(`/api/commands/${res.body.command.id}`).set(op);
    expect(poll.body.command.status).toBe('confirmed');
  });

  it('rejects bad bodies, unknown channels, the disabled relay and unsafe requests', async () => {
    const { app, publisher } = setup(livePlant({ level_pct: 5, dist_mm: 768 }));
    expect((await request(app).post('/api/relays/2/command').set(op).send({ action: 'toggle' })).status).toBe(400);
    expect((await request(app).post('/api/relays/2/command').set(op).send({ action: 'on', durationMs: 999999 })).status).toBe(400);
    expect((await request(app).post('/api/relays/9/command').set(op).send({ action: 'on' })).status).toBe(404);
    expect((await request(app).post('/api/relays/abc/command').set(op).send({ action: 'on' })).status).toBe(404);
    const light = await request(app).post('/api/relays/4/command').set(op).send({ action: 'on' });
    expect(light.status).toBe(403);
    expect(light.body.error).toBe('relay_disabled');
    const pump = await request(app).post('/api/relays/1/command').set(op).send({ action: 'on' });
    expect(pump.status).toBe(409);
    expect(pump.body.error).toBe('interlock_level_low');
    expect(publisher.sent).toHaveLength(0);
  });

  it('refuses to send when the broker is down', async () => {
    const ctx = livePlant();
    ctx.publisher.connected = false;
    const { app } = setup(ctx);
    const res = await request(app).post('/api/relays/3/command').set(op).send({ action: 'on' });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe('broker_disconnected');
  });
});

describe('assistant', () => {
  it('sends the question with live context and bounded history', async () => {
    const { app, assistant } = setup();
    const history = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'model' : 'user', text: `pesan ${i}` }));
    const res = await request(app).post('/api/assistant/chat').set(view).send({ message: 'Bagaimana kondisi nutrisi?', history });
    expect(res.status).toBe(200);
    expect(res.body.reply).toBe('jawaban uji');
    expect(res.body.context.dataState).toBe('fresh');
    const call = assistant.calls[0];
    expect(call.userTurn).toContain('EC larutan [ec; ECTDS (ID 4)]: 1750 µS/cm');
    expect(call.userTurn).toContain('TDS larutan');
    expect(call.userTurn).toContain('K4 Grow light: DINONAKTIFKAN');
    expect(call.userTurn).toContain('PERTANYAAN OPERATOR:\nBagaimana kondisi nutrisi?');
    expect(call.history.length).toBeLessThanOrEqual(12);
  });

  it('tells the model when there is no data instead of sending numbers', async () => {
    const { app, assistant } = setup(makePlant());
    await request(app).post('/api/assistant/chat').set(op).send({ message: 'halo' });
    expect(assistant.calls[0].userTurn).toContain('Status data telemetri: TIDAK ADA');
    expect(assistant.calls[0].userTurn).not.toContain('µS/cm\n');
  });

  it('returns structured provider errors without inventing a reply', async () => {
    const assistant = new FakeAssistant();
    assistant.failWith = new AssistantError('unavailable', 503, 'Layanan Gemini sedang sibuk', { retryable: true, retryAfterMs: 4000 });
    const { app } = setup(livePlant(), assistant);
    const res = await request(app).post('/api/assistant/chat').set(op).send({ message: 'cek pH' });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: 'unavailable', retryable: true, retryAfterSec: 4 });
    expect(res.body.reply).toBeUndefined();
  });

  it('validates the message', async () => {
    const { app } = setup();
    expect((await request(app).post('/api/assistant/chat').set(op).send({ message: '   ' })).status).toBe(400);
    const long = await request(app).post('/api/assistant/chat').set(op).send({ message: 'x'.repeat(2001) });
    expect(long.body.message).toContain('terlalu panjang');
    const bad = await request(app).post('/api/assistant/chat').set(op).set('Content-Type', 'application/json').send('{oops');
    expect(bad.status).toBe(400);
  });
});

describe('voice transcription', () => {
  const audio = { audioBase64: 'QUFB'.repeat(100), mimeType: 'audio/mp4' };

  it('returns the transcript for viewers and operators', async () => {
    const { app, assistant } = setup();
    const res = await request(app).post('/api/assistant/transcribe').set(view).send(audio);
    expect(res.status).toBe(200);
    expect(res.body.text).toBe('bagaimana kondisi nutrisi sekarang');
    expect(assistant.transcribeCalls[0].mimeType).toBe('audio/mp4');
  });

  it('requires a token', async () => {
    const { app } = setup();
    expect((await request(app).post('/api/assistant/transcribe').send(audio)).status).toBe(401);
  });

  it('reports silence as no_speech instead of sending an empty question', async () => {
    const assistant = new FakeAssistant();
    assistant.transcript = '[TIDAK_TERDENGAR]';
    const { app } = setup(livePlant(), assistant);
    const res = await request(app).post('/api/assistant/transcribe').set(op).send(audio);
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('no_speech');
  });

  it('rejects bad audio and unsupported formats', async () => {
    const { app, assistant } = setup();
    expect((await request(app).post('/api/assistant/transcribe').set(op).send({ ...audio, mimeType: 'video/mp4' })).status).toBe(400);
    expect((await request(app).post('/api/assistant/transcribe').set(op).send({ ...audio, audioBase64: 'short' })).status).toBe(400);
    expect((await request(app).post('/api/assistant/transcribe').set(op).send({ ...audio, audioBase64: '<script>'.repeat(20) })).status).toBe(400);
    expect(assistant.transcribeCalls).toHaveLength(0);
  });

  it('passes Gemini failures through as structured errors', async () => {
    const assistant = new FakeAssistant();
    assistant.failWith = new AssistantError('rate_limited', 429, 'Batas permintaan Gemini tercapai', { retryable: true });
    const { app } = setup(livePlant(), assistant);
    const res = await request(app).post('/api/assistant/transcribe').set(op).send(audio);
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: 'rate_limited', retryable: true });
  });
});

describe('streaming chat', () => {
  const lines = (text: string) => text.trim().split('\n').map((l) => JSON.parse(l));

  it('streams NDJSON deltas and a done line with context', async () => {
    const { app, assistant } = setup();
    const res = await request(app).post('/api/assistant/chat/stream').set(view).send({ message: 'Berapa EC?' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-ndjson');
    const out = lines(res.text);
    expect(out.filter((l) => l.type === 'delta').map((l) => l.text).join('')).toBe('jawaban uji');
    expect(out.at(-1)).toMatchObject({ type: 'done', model: 'fake-model', context: { dataState: 'fresh' } });
    expect(assistant.calls[0].userTurn).toContain('EC larutan');
  });

  it('keeps the normal HTTP error when Gemini fails before any text', async () => {
    const assistant = new FakeAssistant();
    assistant.failWith = new AssistantError('unavailable', 503, 'Layanan Gemini sedang sibuk', { retryable: true });
    assistant.failAfter = 0;
    const { app } = setup(livePlant(), assistant);
    const res = await request(app).post('/api/assistant/chat/stream').set(op).send({ message: 'cek' });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ error: 'unavailable', retryable: true });
  });

  it('ends with an error line when the answer is cut off mid-stream', async () => {
    const assistant = new FakeAssistant();
    assistant.failWith = new AssistantError('timeout', 504, 'Gemini tidak merespons', { retryable: true });
    assistant.failAfter = 1;
    const { app } = setup(livePlant(), assistant);
    const res = await request(app).post('/api/assistant/chat/stream').set(op).send({ message: 'cek' });
    const out = lines(res.text);
    expect(out[0]).toEqual({ type: 'delta', text: 'jawaban ' });
    expect(out.at(-1)).toMatchObject({ type: 'error', error: 'timeout' });
    expect(out.at(-1).message).toContain('terputus');
  });

  it('validates and authenticates like the normal chat', async () => {
    const { app } = setup();
    expect((await request(app).post('/api/assistant/chat/stream').send({ message: 'x' })).status).toBe(401);
    expect((await request(app).post('/api/assistant/chat/stream').set(op).send({ message: ' ' })).status).toBe(400);
  });
});
