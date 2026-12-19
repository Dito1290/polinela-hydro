import { describe, expect, it } from 'vitest';
import { AssistantError, GeminiAssistant, type GeminiOptions } from '../src/assistant/gemini.js';

// The real @google/genai SDK parses these fake SSE responses, so streaming is exercised end to end.
const FAKE_KEY = 'AIzaFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE123';

type Step = { sse: string[]; finish?: string } | { status: number; body: unknown } | { hang: true };

const chunk = (text: string, finishReason?: string) =>
  `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] }, ...(finishReason ? { finishReason } : {}) }] })}\r\n\r\n`;

function make(steps: Step[], over: Partial<GeminiOptions> = {}) {
  const calls: { url: string; model: string }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, model: /models\/([^:]+):/.exec(url)?.[1] ?? '' });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if ('hang' in step) {
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }))),
      );
    }
    if ('status' in step) return new Response(JSON.stringify(step.body), { status: step.status, headers: { 'content-type': 'application/json' } });
    const body = step.sse.map((t, i) => chunk(t, i === step.sse.length - 1 ? (step.finish ?? 'STOP') : undefined)).join('');
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as typeof fetch;
  const assistant = new GeminiAssistant({
    apiKey: FAKE_KEY, model: 'gemini-primary', fallbackModel: 'gemini-fallback', timeoutMs: 10_000, totalTimeoutMs: 45_000,
    maxRetries: 1, firstTokenMs: 150, fetch: fetchImpl, sleep: async () => {}, random: () => 0.5, ...over,
  });
  return { assistant, calls };
}

async function collect(a: GeminiAssistant, signal?: AbortSignal) {
  const deltas: string[] = [];
  const reply = await a.answerStream('pertanyaan', [], (t) => deltas.push(t), signal);
  return { reply, deltas };
}

describe('Gemini streaming', () => {
  it('delivers text piece by piece and returns the joined answer', async () => {
    const { assistant, calls } = make([{ sse: ['### Penilaian\n', 'Perlu ', 'perhatian.'] }]);
    const { reply, deltas } = await collect(assistant);
    expect(deltas).toEqual(['### Penilaian\n', 'Perlu ', 'perhatian.']);
    expect(reply).toMatchObject({ text: '### Penilaian\nPerlu perhatian.', model: 'gemini-primary', attempts: 1, truncated: false });
    expect(calls[0].url).toContain('streamGenerateContent');
  });

  it('switches to the fallback model when the primary sends nothing before the first-token deadline', async () => {
    const { assistant, calls } = make([{ hang: true }, { sse: ['jawaban cadangan'] }]);
    const { reply } = await collect(assistant);
    expect(reply.model).toBe('gemini-fallback');
    expect(calls.map((c) => c.model)).toEqual(['gemini-primary', 'gemini-fallback']);
  });

  it('retries a 503 before any text was sent', async () => {
    const { assistant, calls } = make([{ status: 503, body: { error: { code: 503, message: 'overloaded', status: 'UNAVAILABLE' } } }, { sse: ['ok'] }]);
    const { reply } = await collect(assistant);
    expect(reply.text).toBe('ok');
    expect(calls).toHaveLength(2);
  });

  it('reports a structured error when every model fails, without inventing text', async () => {
    const { assistant } = make([{ hang: true }]);
    await expect(collect(assistant)).rejects.toMatchObject({ code: 'timeout', retryable: true });
  });

  it('flags answers cut at the token limit', async () => {
    const { assistant } = make([{ sse: ['panjang'], finish: 'MAX_TOKENS' }]);
    expect((await collect(assistant)).reply.truncated).toBe(true);
  });

  it('stops immediately when the caller cancels', async () => {
    const { assistant, calls } = make([{ hang: true }], { firstTokenMs: 10_000 });
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 30);
    const err = await collect(assistant, ctrl.signal).catch((e) => e);
    expect(err).toBeInstanceOf(AssistantError);
    expect(err.code).toBe('cancelled');
    expect(calls).toHaveLength(1);
  });
});

describe('transcription model', () => {
  it('uses the dedicated fast model for speech-to-text', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'cek pH' }] }, finishReason: 'STOP' }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const a = new GeminiAssistant({ apiKey: FAKE_KEY, model: 'gemini-primary', transcribeModel: 'gemini-lite', timeoutMs: 10_000, totalTimeoutMs: 45_000, maxRetries: 0, fetch: fetchImpl });
    expect(await a.transcribe('QUFB'.repeat(50), 'audio/mp4')).toBe('cek pH');
    expect(calls[0]).toContain('models/gemini-lite:generateContent');
  });
});
