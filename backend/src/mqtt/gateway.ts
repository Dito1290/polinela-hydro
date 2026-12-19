import mqtt, { type MqttClient } from 'mqtt';
import { randomBytes } from 'node:crypto';
import { logger } from '../logger.js';

export interface BrokerStatus {
  connected: boolean;
  host: string;
  port: number;
  tls: boolean;
  lastConnectedAt: number | null;
  lastDisconnectedAt: number | null;
  lastError: string | null;
  reconnectAttempts: number;
}

export interface Publisher {
  isConnected(): boolean;
  publish(topic: string, payload: string, timeoutMs: number): Promise<void>;
}

/** Topic suffixes the firmware publishes under {MQTT_BASE}. `cmd` is ours and is not subscribed. */
export const INBOUND = ['telemetry', 'status', 'alarm', 'event'] as const;
export type InboundKind = (typeof INBOUND)[number];

export interface GatewayOptions {
  host: string;
  port: number;
  tls: boolean;
  username?: string;
  password?: string;
  clientId?: string;
  baseTopic: string;
  onMessage: (kind: InboundKind, payload: string, retained: boolean) => void;
  onConnectionChange?: (connected: boolean) => void;
}

const BASE_RETRY_MS = 2000;
const MAX_RETRY_MS = 60000;

export class MqttGateway implements Publisher {
  private client: MqttClient | null = null;
  private status: BrokerStatus;

  constructor(private readonly opts: GatewayOptions) {
    this.status = {
      connected: false,
      host: opts.host,
      port: opts.port,
      tls: opts.tls,
      lastConnectedAt: null,
      lastDisconnectedAt: null,
      lastError: null,
      reconnectAttempts: 0,
    };
  }

  get cmdTopic() {
    return `${this.opts.baseTopic}/cmd`;
  }

  start() {
    const clientId = this.opts.clientId ?? `hydro-backend-${randomBytes(4).toString('hex')}`;
    const client = mqtt.connect({
      host: this.opts.host,
      port: this.opts.port,
      protocol: this.opts.tls ? 'mqtts' : 'mqtt',
      username: this.opts.username,
      password: this.opts.password,
      clientId,
      clean: true,
      keepalive: 30,
      connectTimeout: 10000,
      reconnectPeriod: BASE_RETRY_MS,
      reconnectOnConnackError: true,
      // Relay commands must never be replayed later from an offline queue.
      queueQoSZero: false,
    });
    this.client = client;
    const topics = INBOUND.map((k) => `${this.opts.baseTopic}/${k}`);

    client.on('connect', () => {
      this.status.connected = true;
      this.status.lastConnectedAt = Date.now();
      this.status.lastError = null;
      this.status.reconnectAttempts = 0;
      client.options.reconnectPeriod = BASE_RETRY_MS;
      logger.info('mqtt connected', { host: this.opts.host, port: this.opts.port, clientId });
      client.subscribe(topics, { qos: 1 }, (err) => {
        if (err) {
          this.status.lastError = `subscribe gagal: ${err.message}`;
          logger.error('mqtt subscribe failed', { error: err.message });
        } else {
          logger.info('mqtt subscribed', { topics: topics.join(',') });
        }
      });
      this.opts.onConnectionChange?.(true);
    });

    client.on('message', (topic, payload, packet) => {
      const kind = topic.slice(this.opts.baseTopic.length + 1) as InboundKind;
      if (topic.startsWith(`${this.opts.baseTopic}/`) && INBOUND.includes(kind)) {
        this.opts.onMessage(kind, payload.toString('utf8'), packet.retain);
      }
    });

    client.on('close', () => {
      if (this.status.connected) {
        this.status.lastDisconnectedAt = Date.now();
        logger.warn('mqtt disconnected');
        this.status.connected = false;
        this.opts.onConnectionChange?.(false);
      }
    });

    client.on('reconnect', () => {
      this.status.reconnectAttempts++;
      client.options.reconnectPeriod = Math.min(BASE_RETRY_MS * 2 ** this.status.reconnectAttempts, MAX_RETRY_MS);
    });

    client.on('error', (err) => {
      this.status.lastError = err.message;
      logger.error('mqtt error', { error: err.message, attempts: this.status.reconnectAttempts });
    });
  }

  getStatus(): BrokerStatus {
    return { ...this.status };
  }

  isConnected() {
    return !!this.client?.connected;
  }

  publish(topic: string, payload: string, timeoutMs: number): Promise<void> {
    const client = this.client;
    if (!client || !client.connected) return Promise.reject(new Error('broker_disconnected'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('publish_timeout')), timeoutMs);
      // QoS 1: the callback fires on PUBACK — the broker accepted it, not that the relay switched.
      client.publish(topic, payload, { qos: 1, retain: false }, (err) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      });
    });
  }

  async stop() {
    if (!this.client) return;
    await this.client.endAsync(false).catch(() => this.client?.end(true));
    this.client = null;
  }
}
