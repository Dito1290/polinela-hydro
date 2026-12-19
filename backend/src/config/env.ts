import 'dotenv/config';
import { z } from 'zod';

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const optionalGeminiApiKey = optionalString.transform((v) =>
  v?.toUpperCase() === 'ISI_API_KEY_GEMINI' ? undefined : v,
);

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(5060),
  HOST: z.string().default('0.0.0.0'),

  /** Full access: read + relay commands. */
  APP_OPERATOR_TOKEN: z
    .string({ error: 'APP_OPERATOR_TOKEN wajib diisi' })
    .min(16, 'APP_OPERATOR_TOKEN minimal 16 karakter'),
  /** Optional read-only token (dashboard, history, assistant). */
  APP_VIEWER_TOKEN: optionalString.refine((v) => !v || v.length >= 16, 'APP_VIEWER_TOKEN minimal 16 karakter'),

  // Must match the firmware's MQTT_HOST / MQTT_BASE. The backend uses its own client id:
  // reusing the firmware's id ("hydro") would make the broker kick the ESP32 off.
  MQTT_HOST: z.string().default('sdp.polinela.ac.id'),
  MQTT_PORT: z.coerce.number().int().positive().default(1883),
  MQTT_TLS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  MQTT_USERNAME: optionalString,
  MQTT_PASSWORD: optionalString,
  MQTT_CLIENT_ID: optionalString,
  MQTT_BASE_TOPIC: z
    .string()
    .trim()
    .min(1)
    .refine((v) => !/[#+]/.test(v) && !v.endsWith('/'), 'MQTT_BASE_TOPIC tanpa wildcard dan tanpa "/" di akhir')
    // Observed live on sdp.polinela.ac.id on 2026-10-26; nothing is published under the PRD's "hydro/lab".
    .default('hydroponik/unit01'),

  /** Firmware telemetry interval is 60 s; data counts as stale after ~2.5 missed intervals. */
  TELEMETRY_STALE_MS: z.coerce.number().int().min(10_000).default(150_000),
  /** Firmware heartbeat interval is 60 s. */
  HEARTBEAT_STALE_MS: z.coerce.number().int().min(10_000).default(150_000),
  /** How long a relay command waits for firmware evidence (event or telemetry) before it is marked timeout. */
  COMMAND_ACK_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(600_000).default(75_000),

  GEMINI_API_KEY: optionalGeminiApiKey,
  // Checked against ai.google.dev/gemini-api/docs/models on 2026-10-26: gemini-3.8-flash is the newest stable Flash.
  GEMINI_MODEL: z.string().trim().min(1).default('gemini-3.8-flash'),
  GEMINI_FALLBACK_MODEL: optionalString,
  GEMINI_TIMEOUT_MS: z.coerce.number().int().min(5000).default(30000),
  /** Keep below the app's 60 s chat timeout. */
  GEMINI_TOTAL_TIMEOUT_MS: z.coerce.number().int().min(5000).max(55000).default(45000),
  GEMINI_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  GEMINI_THINKING_LEVEL: z.enum(['MINIMAL', 'LOW', 'MEDIUM', 'HIGH']).default('LOW'),
  /** Streaming: switch to the fallback model when the primary has produced no text after this long. */
  GEMINI_FIRST_TOKEN_MS: z.coerce.number().int().min(2000).max(30000).default(8000),
  // Measured 2026-10-26: gemini-3.5-flash-lite with MINIMAL thinking answers in ~1–4 s.
  GEMINI_TRANSCRIBE_MODEL: z.string().trim().min(1).default('gemini-3.5-flash-lite'),
  GEMINI_TRANSCRIBE_THINKING_LEVEL: z.enum(['MINIMAL', 'LOW', 'MEDIUM', 'HIGH']).default('MINIMAL'),
  CHAT_HISTORY_TURNS: z.coerce.number().int().min(0).max(40).default(12),
  CHAT_HISTORY_CHARS: z.coerce.number().int().min(1000).max(60000).default(16000),

  STATE_FILE: z.string().default('./data/state.json'),
  HISTORY_DAYS: z.coerce.number().min(1).max(30).default(7),
});

export type AppConfig = z.infer<typeof envSchema>;

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    // Only report variable names and messages, never values.
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Konfigurasi tidak valid:\n  - ${problems.join('\n  - ')}`);
  }
  if (parsed.data.APP_VIEWER_TOKEN && parsed.data.APP_VIEWER_TOKEN === parsed.data.APP_OPERATOR_TOKEN) {
    throw new Error('Konfigurasi tidak valid:\n  - APP_VIEWER_TOKEN harus berbeda dari APP_OPERATOR_TOKEN');
  }
  return parsed.data;
}
