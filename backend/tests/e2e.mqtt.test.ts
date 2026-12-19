import { createBroker } from 'aedes';
import mqtt from 'mqtt';
import { createServer, type AddressInfo, type Server } from 'node:net';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Plant } from '../src/domain/plant.js';
import { createApp } from '../src/http/app.js';
import { MqttGateway } from '../src/mqtt/gateway.js';
import { FakeAssistant, event, heartbeat, telemetry } from './helpers.js';

// A local broker stands in for sdp.polinela.ac.id; a raw MQTT client plays the ESP32.
// No physical relay is involved.
const TOKEN = 'e2e-operator-token-0123456789';
const auth = { Authorization: `Bearer ${TOKEN}` };
const BASE = 'hydro/lab';

const waitFor = async (fn: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
};

describe('end-to-end over a real MQTT broker', () => {
  const broker = createBroker({
    authenticate: (_c, user, pass, done) => done(null, user === 'hydro-user' && pass?.toString() === 'secret'),
  });
  let server: Server;
  let gateway: MqttGateway;
  let device: mqtt.MqttClient;
  let plant: Plant;
  let app: ReturnType<typeof createApp>;
  const deviceReceived: string[] = [];

  beforeAll(async () => {
    server = createServer(broker.handle);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;

    gateway = new MqttGateway({
      host: '127.0.0.1', port, tls: false, username: 'hydro-user', password: 'secret', baseTopic: BASE,
      onMessage: (kind, payload, retained) => plant.handle(kind, payload, retained),
    });
    plant = new Plant({
      publisher: gateway, brokerStatus: () => gateway.getStatus(), cmdTopic: gateway.cmdTopic,
      telemetryStaleMs: 150_000, heartbeatStaleMs: 150_000, ackTimeoutMs: 75_000, historyMs: 86_400_000,
    });
    gateway.start();
    app = createApp({ plant, assistant: new FakeAssistant(), tokens: { operator: TOKEN }, mqtt: { baseTopic: BASE } });

    device = mqtt.connect({
      host: '127.0.0.1', port, username: 'hydro-user', password: 'secret', clientId: 'hydro',
      will: { topic: `${BASE}/status`, payload: Buffer.from('{"status":"offline"}'), qos: 1, retain: true },
    });
    await new Promise<void>((r) => device.on('connect', () => r()));
    await device.subscribeAsync(`${BASE}/cmd`);
    device.on('message', (_t, m) => deviceReceived.push(m.toString()));
    await waitFor(() => gateway.isConnected());
    await new Promise((r) => setTimeout(r, 100)); // let the backend's SUBACK land
  });

  afterAll(async () => {
    await device?.endAsync();
    await gateway?.stop();
    await new Promise<void>((r) => broker.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('flows telemetry from device to API', async () => {
    await device.publishAsync(`${BASE}/status`, heartbeat(), { qos: 1 });
    await device.publishAsync(`${BASE}/telemetry`, telemetry({ ec: 1820 }), { qos: 1 });
    await waitFor(() => plant.telemetry.latest?.values.ec === 1820);
    const res = await request(app).get('/api/telemetry/latest').set(auth);
    expect(res.body.fields.find((f: { key: string }) => f.key === 'ec').value).toBe(1820);
    const status = await request(app).get('/api/status').set(auth);
    expect(status.body.broker.connected).toBe(true);
    expect(status.body.deviceReady).toBe(true);
  });

  it('delivers a relay command and confirms it only after the device answers', async () => {
    const res = await request(app).post('/api/relays/3/command').set(auth).send({ action: 'off' });
    expect(res.status).toBe(202);
    await waitFor(() => deviceReceived.includes('r3off'));
    expect(plant.relays.get(res.body.command.id)?.status).toBe('awaiting_ack');
    await device.publishAsync(`${BASE}/event`, event('manual_off', 'exhaust_fan'), { qos: 1 });
    await waitFor(() => plant.relays.get(res.body.command.id)?.status === 'confirmed');
  });

  it('never publishes a grow-light command', async () => {
    const res = await request(app).post('/api/relays/4/command').set(auth).send({ action: 'on' });
    expect(res.status).toBe(403);
    await new Promise((r) => setTimeout(r, 100));
    expect(deviceReceived.some((m) => m.startsWith('r4'))).toBe(false);
  });

  it('sees the device LWT when it drops', async () => {
    device.stream.destroy(); // ungraceful disconnect → broker publishes the will
    await waitFor(() => plant.device.snapshot(true).state === 'offline');
    plant.evaluate();
    expect(plant.alarms.isActive('B03')).toBe(true);
  });
});
