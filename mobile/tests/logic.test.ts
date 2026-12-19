import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiRequest } from '../src/api';
import { historyFor, MAX_HISTORY_MESSAGES } from '../src/chat';
import type { ChatMessage, FieldReading, LatestResponse, RelayView, StatusResponse } from '../src/types';
import { dashboardState, fieldCard, missingExplanation, relayStateView, urlProblem, valueTone } from '../src/viewmodel';

const field = (over: Partial<FieldReading> = {}): FieldReading => ({
  key: 'ec', label: 'EC larutan', unit: 'µS/cm', decimals: 0, source: 'ECTDS (ID 4)', value: 1750, status: 'ok', ...over,
});

const status = (over: Partial<StatusResponse> = {}): StatusResponse =>
  ({
    serverTime: 0, role: 'operator', version: '1.0.0',
    broker: { connected: true, host: 'h', port: 1883, tls: false, lastConnectedAt: 0, lastDisconnectedAt: null, lastError: null },
    device: { state: 'online', reason: 'ok', lastSeenAt: 0, heartbeat: null },
    telemetry: { state: 'fresh', ageMs: 0, staleAfterMs: 150000 }, lastTelemetryAt: 0, deviceReady: true,
    ingest: { rejected: 0, lastRejection: null }, alarms: { active: 0, critical: 0 }, assistant: { configured: true, model: 'm' },
    ...over,
  }) as StatusResponse;

const latest = { serverTime: 0, freshness: { state: 'fresh', ageMs: 0, staleAfterMs: 150000 }, receivedAt: 0, fields: [], dose: null, diagnostics: [] } as LatestResponse;

describe('dashboard states', () => {
  const base = { configured: true, reachable: true as boolean | null, errorMessage: null, status: status(), latest, dataState: 'fresh' as const };

  it('asks for setup when unconfigured', () => {
    expect(dashboardState({ ...base, configured: false }).kind).toBe('unconfigured');
  });
  it('shows loading before the first response', () => {
    expect(dashboardState({ ...base, reachable: null, status: null, latest: null }).kind).toBe('loading');
  });
  it('shows an error and warns that numbers are old when the backend is unreachable', () => {
    const s = dashboardState({ ...base, reachable: false, errorMessage: 'Server tidak dapat dihubungi.' });
    expect(s.kind).toBe('error');
    expect(s.message).toContain('bukan kondisi sekarang');
  });
  it('reports a broker outage as an error even if old telemetry exists', () => {
    const s = dashboardState({ ...base, status: status({ broker: { ...status().broker, connected: false } }) });
    expect(s.kind).toBe('error');
  });
  it('distinguishes empty, stale and live', () => {
    expect(dashboardState({ ...base, dataState: 'none' }).kind).toBe('empty');
    expect(dashboardState({ ...base, dataState: 'stale' }).kind).toBe('stale');
    expect(dashboardState(base).kind).toBe('live');
  });
});

describe('metric cards', () => {
  it('never shows a number without data', () => {
    expect(fieldCard(undefined, 'none').value).toBe('—');
    expect(fieldCard(field(), 'none').value).toBe('—');
    expect(fieldCard(field({ value: null, status: 'missing' }), 'fresh')).toMatchObject({ value: '—', badge: 'Sensor tidak tersedia' });
    expect(fieldCard(field({ value: null, status: 'invalid' }), 'fresh')).toMatchObject({ value: '—', badge: 'Tidak valid', tone: 'danger' });
  });
  it('marks stale values and dims them', () => {
    expect(fieldCard(field(), 'stale')).toMatchObject({ badge: 'Data lama', dim: true, tone: 'warn' });
  });
  it('colours fresh values by the firmware alarm bands', () => {
    expect(fieldCard(field(), 'fresh')).toMatchObject({ badge: 'Segar', tone: 'good', dim: false });
    expect(valueTone('ec', 1400)).toBe('warn');
    expect(valueTone('ec', 30)).toBe('danger');
    expect(valueTone('level_pct', 8)).toBe('danger');
    expect(valueTone('ph', 6.1)).toBe('good');
  });
  it('explains missing readings with the sensor source', () => {
    expect(missingExplanation(field({ status: 'missing', value: null }))).toContain('ECTDS (ID 4)');
    expect(missingExplanation(field())).toBeNull();
  });
});

describe('relay view', () => {
  const relay = (over: Partial<RelayView> = {}): RelayView => ({
    channel: 2, key: 'misting', label: 'Misting', enabled: true, maxOnMs: 30000,
    reported: { state: 'on', manual: true, source: 'event', at: 1, note: null },
    pendingCommand: null, lastCommand: null, ...over,
  });
  it('labels disabled, unknown and reported states', () => {
    expect(relayStateView(relay({ enabled: false })).label).toBe('Dinonaktifkan');
    expect(relayStateView(relay({ reported: { state: null, manual: null, source: null, at: null, note: null } })).label).toBe('Tidak diketahui');
    expect(relayStateView(relay()).label).toBe('ON · manual');
    expect(relayStateView(relay()).detail).toContain('bukan sensor arus');
  });
});

describe('settings validation', () => {
  it('rejects localhost and malformed addresses for a physical phone', () => {
    expect(urlProblem('http://localhost:5060')).toContain('IP LAN');
    expect(urlProblem('http://127.0.0.1:5060/')).toContain('IP LAN');
    expect(urlProblem('192.168.1.20:5060')).toContain('http://');
    expect(urlProblem('http://192.168.1.20:5060/api')).toContain('/api');
    expect(urlProblem('http://192.168.1.20:5060')).toBeNull();
  });
});

describe('chat history', () => {
  const msg = (role: 'user' | 'model', text: string, error = false): ChatMessage => ({
    id: text, role, text, at: 0, ...(error ? { error: { message: 'x', retryable: true } } : {}),
  });
  it('drops failed answers and bounds the length', () => {
    expect(historyFor([msg('user', 'a'), msg('model', '', true)])).toEqual([{ role: 'user', text: 'a' }]);
    const many = Array.from({ length: 50 }, (_, i) => msg(i % 2 ? 'model' : 'user', `m${i}`));
    expect(historyFor(many)).toHaveLength(MAX_HISTORY_MESSAGES);
    expect(historyFor(many).at(-1)?.text).toBe('m49');
  });
});

describe('api client', () => {
  afterEach(() => vi.unstubAllGlobals());
  const conn = { baseUrl: 'http://192.168.1.20:5060/', token: 'tok' };

  it('sends the bearer token and parses JSON', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(apiRequest(conn, '/api/status')).resolves.toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://192.168.1.20:5060/api/status');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('maps 401, server errors, network failures and timeouts to ApiError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    await expect(apiRequest(conn, '/api/x')).rejects.toMatchObject({ code: 'unauthorized', status: 401 });

    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'relay_disabled', message: 'nonaktif' }), { status: 403 })));
    await expect(apiRequest(conn, '/api/x')).rejects.toMatchObject({ code: 'relay_disabled', message: 'nonaktif' });

    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Network request failed'); }));
    await expect(apiRequest(conn, '/api/x')).rejects.toMatchObject({ code: 'network' });

    vi.stubGlobal('fetch', vi.fn((_u: string, init: RequestInit) => new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))));
    await expect(apiRequest(conn, '/api/x', { timeoutMs: 20 })).rejects.toMatchObject({ code: 'timeout' });
  });

  it('refuses to call without a configured server', async () => {
    await expect(apiRequest({ baseUrl: '', token: '' }, '/api/x')).rejects.toBeInstanceOf(ApiError);
  });
});

describe('assistant markdown', () => {
  it('parses the structured answer format', async () => {
    const { parseMarkdown } = await import('../src/markdown');
    const blocks = parseMarkdown('### Penilaian\nPerlu perhatian\n\n- EC **1750** µS/cm\n1. Cek probe');
    expect(blocks.map((b) => b.type)).toEqual(['heading', 'paragraph', 'bullet', 'ordered']);
  });
});

describe('voice output', () => {
  it('strips markdown and spells out units', async () => {
    const { cleanForSpeech } = await import('../src/voice');
    const out = cleanForSpeech('### Penilaian\n- EC **1750 µS/cm**, RH 80%RH, suhu 29 °C');
    expect(out).not.toMatch(/[#*]/);
    expect(out).toContain('1750 mikrosiemens per sentimeter');
    expect(out).toContain('80 persen kelembapan');
    expect(out).toContain('derajat Celsius');
  });

  it('splits long answers into chunks under the TTS limit without losing text', async () => {
    const { chunkForSpeech } = await import('../src/voice');
    const text = Array.from({ length: 200 }, (_, i) => `Kalimat ${i}.`).join(' ');
    const chunks = chunkForSpeech(text, 300);
    expect(chunks.every((c) => c.length <= 300)).toBe(true);
    expect(chunks.join(' ')).toBe(text);
  });
});

describe('streaming helpers', () => {
  it('parses NDJSON split at arbitrary byte boundaries', async () => {
    const { createLineParser } = await import('../src/ndjson');
    const got: unknown[] = [];
    const p = createLineParser((v) => got.push(v));
    const wire = '{"type":"delta","text":"EC 2210 µS/cm"}\n{"type":"delta","text":" tinggi."}\n{"type":"done","model":"m"}';
    for (let i = 0; i < wire.length; i += 7) p.push(wire.slice(i, i + 7));
    p.end();
    expect(got).toEqual([{ type: 'delta', text: 'EC 2210 µS/cm' }, { type: 'delta', text: ' tinggi.' }, { type: 'done', model: 'm' }]);
  });

  it('releases only complete sentences for speech and never splits decimals', async () => {
    const { takeSpeakable } = await import('../src/voice');
    expect(takeSpeakable('pH larutan 7.15 dan EC 2210').ready).toBe('');
    const r = takeSpeakable('pH larutan 7.15 terlalu basa untuk selada. EC juga tin');
    expect(r.ready).toBe('pH larutan 7.15 terlalu basa untuk selada.');
    expect(r.rest).toBe(' EC juga tin');
    expect(takeSpeakable('sisa kalimat', true)).toEqual({ ready: 'sisa kalimat', rest: '' });
  });
});

describe('command labels', () => {
  const cmd = (over: Record<string, unknown>) =>
    ({ id: 'x', channel: 2, relayKey: 'misting', action: 'on', payload: 'r2on', status: 'confirmed', role: 'operator', requestedAt: 0, publishedAt: 0, resolvedAt: 0, evidence: null, error: null, ...over }) as never;
  it('separates "accepted by firmware" from "output verified" and names overrides', async () => {
    const { commandView } = await import('../src/viewmodel');
    expect(commandView(cmd({})).label).toBe('Diterima firmware');
    expect(commandView(cmd({ verifiedAt: 5 }))).toEqual({ label: 'Terverifikasi · output ON', tone: 'good' });
    expect(commandView(cmd({ status: 'overridden' })).label).toBe('Dibatalkan panel/guard');
    expect(commandView(cmd({ status: 'timeout' })).tone).toBe('warn');
  });
});
