import { ThinkingLevel } from '@google/genai';
import { GeminiAssistant } from './assistant/gemini.js';
import { loadConfig } from './config/env.js';
import { Plant } from './domain/plant.js';
import { createApp } from './http/app.js';
import { logger } from './logger.js';
import { MqttGateway } from './mqtt/gateway.js';

const SAVE_INTERVAL_MS = 60_000;
const EVALUATE_INTERVAL_MS = 5_000;

async function main() {
  const config = loadConfig();

  // The plant needs the gateway (to publish) and the gateway needs the plant (to deliver messages).
  let plant: Plant | null = null;
  const gateway = new MqttGateway({
    host: config.MQTT_HOST,
    port: config.MQTT_PORT,
    tls: config.MQTT_TLS,
    username: config.MQTT_USERNAME,
    password: config.MQTT_PASSWORD,
    clientId: config.MQTT_CLIENT_ID,
    baseTopic: config.MQTT_BASE_TOPIC,
    onMessage: (kind, payload, retained) => plant?.handle(kind, payload, retained),
    onConnectionChange: () => plant?.evaluate(),
  });

  plant = new Plant({
    publisher: gateway,
    brokerStatus: () => gateway.getStatus(),
    cmdTopic: gateway.cmdTopic,
    telemetryStaleMs: config.TELEMETRY_STALE_MS,
    heartbeatStaleMs: config.HEARTBEAT_STALE_MS,
    ackTimeoutMs: config.COMMAND_ACK_TIMEOUT_MS,
    historyMs: config.HISTORY_DAYS * 86_400_000,
  });
  await plant.load(config.STATE_FILE);

  const assistant = new GeminiAssistant({
    apiKey: config.GEMINI_API_KEY,
    model: config.GEMINI_MODEL,
    fallbackModel: config.GEMINI_FALLBACK_MODEL,
    timeoutMs: config.GEMINI_TIMEOUT_MS,
    totalTimeoutMs: config.GEMINI_TOTAL_TIMEOUT_MS,
    maxRetries: config.GEMINI_MAX_RETRIES,
    thinkingLevel: ThinkingLevel[config.GEMINI_THINKING_LEVEL],
    firstTokenMs: config.GEMINI_FIRST_TOKEN_MS,
    transcribeModel: config.GEMINI_TRANSCRIBE_MODEL,
    transcribeThinkingLevel: ThinkingLevel[config.GEMINI_TRANSCRIBE_THINKING_LEVEL],
  });
  if (!assistant.isConfigured()) logger.warn('GEMINI_API_KEY not set; assistant endpoint will return 503');
  if (!config.MQTT_USERNAME || !config.MQTT_PASSWORD) logger.warn('MQTT credentials not set; the broker may reject the connection');
  if (!config.MQTT_TLS) logger.warn('MQTT without TLS: credentials and commands travel in plaintext');

  const app = createApp({
    plant,
    assistant,
    tokens: { operator: config.APP_OPERATOR_TOKEN, viewer: config.APP_VIEWER_TOKEN },
    mqtt: { baseTopic: config.MQTT_BASE_TOPIC },
    history: { maxTurns: config.CHAT_HISTORY_TURNS, maxChars: config.CHAT_HISTORY_CHARS },
  });

  gateway.start();
  const server = app.listen(config.PORT, config.HOST, () => {
    logger.info('backend listening', { host: config.HOST, port: config.PORT, baseTopic: config.MQTT_BASE_TOPIC, model: config.GEMINI_MODEL });
  });
  // The assistant can take up to GEMINI_TOTAL_TIMEOUT_MS; everything else answers immediately.
  server.requestTimeout = config.GEMINI_TOTAL_TIMEOUT_MS + 10_000;
  server.headersTimeout = 15_000;

  const evaluateTimer = setInterval(() => plant?.evaluate(), EVALUATE_INTERVAL_MS);
  const saveTimer = setInterval(() => {
    plant?.save(config.STATE_FILE).catch((err) => logger.warn('state save failed', { error: err.message }));
  }, SAVE_INTERVAL_MS);

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info('shutting down', { signal });
    clearInterval(evaluateTimer);
    clearInterval(saveTimer);
    server.close();
    await Promise.allSettled([gateway.stop(), plant!.save(config.STATE_FILE)]);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
