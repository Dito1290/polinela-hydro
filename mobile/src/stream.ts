import { fetch } from 'expo/fetch';
import { ApiError, normalizeBaseUrl, type Connection } from './api';
import { createLineParser } from './ndjson';
import type { Freshness } from './types';

export type StreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'done'; model: string; truncated: boolean; context: { dataState: Freshness; readingAt: number | null; activeAlarms: number; historyUsed: number } }
  | { type: 'error'; error: string; message: string; retryable: boolean };

/**
 * POST /api/assistant/chat/stream and deliver NDJSON events as they arrive (expo/fetch streams in Expo Go, SDK 58).
 * Errors before the first byte arrive as a normal HTTP error and are thrown as ApiError, like apiRequest().
 */
export async function streamChat(
  conn: Connection,
  body: unknown,
  onEvent: (e: StreamEvent) => void,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  if (!conn.baseUrl) throw new ApiError('not_configured', 'Alamat server belum diatur di Pengaturan.');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  opts.signal?.addEventListener('abort', cancel);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, opts.timeoutMs ?? 75_000);

  try {
    let res: Awaited<ReturnType<typeof fetch>>;
    try {
      res = await fetch(`${normalizeBaseUrl(conn.baseUrl)}/api/assistant/chat/stream`, {
        method: 'POST',
        headers: { Accept: 'application/x-ndjson', 'ngrok-skip-browser-warning': '1', 'Content-Type': 'application/json', Authorization: `Bearer ${conn.token}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      if (timedOut) throw new ApiError('timeout', 'Server tidak merespons dalam batas waktu.');
      if (opts.signal?.aborted) throw new ApiError('cancelled', 'Dibatalkan.');
      throw new ApiError('network', 'Server tidak dapat dihubungi. Periksa jaringan dan alamat server.');
    }

    if (!res.ok) {
      let data: { error?: string; message?: string; retryable?: boolean; retryAfterSec?: number } | null = null;
      try {
        data = await res.json();
      } catch {
        // Non-JSON error page (proxy, tunnel).
      }
      if (res.status === 401) throw new ApiError('unauthorized', 'Token akses ditolak server. Periksa token di Pengaturan.', 401);
      throw new ApiError(data?.error ?? 'http_error', data?.message ?? `Server membalas galat ${res.status}.`, res.status, data?.retryable, data?.retryAfterSec ?? null);
    }
    if (!res.body) throw new ApiError('http_error', 'Server tidak mengirim isi jawaban.');

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    const parser = createLineParser<StreamEvent>(onEvent);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.push(decoder.decode());
      parser.end();
    } catch (err) {
      void reader.cancel().catch(() => {});
      if (timedOut) throw new ApiError('timeout', 'Jawaban terputus: server tidak selesai dalam batas waktu.');
      if (opts.signal?.aborted) throw new ApiError('cancelled', 'Dibatalkan.');
      if (err instanceof SyntaxError) throw new ApiError('bad_stream', 'Jawaban dari server rusak di tengah jalan.');
      throw new ApiError('network', 'Koneksi terputus saat menerima jawaban.');
    }
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', cancel);
  }
}
