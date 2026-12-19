import { createBroker } from 'aedes';
import { createServer, type AddressInfo, type Server } from 'node:net';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { Plant } from '../src/domain/plant.js';
import { createApp } from '../src/http/app.js';
import { MqttGateway } from '../src/mqtt/gateway.js';
import { FakeAssistant } from './helpers.js';
import { SimController, type SimOptions } from './sim/controller.js';

// Full path: HTTP API → backend → real MQTT broker (aedes) → simulated controller → events/telemetry back.
// No physical relay is involved.
const TOKEN = 'sim-operator-token-0123456789';
const auth = { Authorization: `Bearer ${TOKEN}` };
const BASE = 'hydroponik/unit01';

const waitFor = async (fn: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let teardown: (() => Promise<void>) | null = null;
afterEach(async () => {
  await teardown?.();
  teardown = null;
});

async function rig(policy: Pick<SimOptions, 'panel' | 'guard' | 'maxOnMs'>) {
  const broker = createBroker();
  const server: Server = createServer(broker.handle);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  let plant!: Plant;
  const gateway = new MqttGateway({ host: '127.0.0.1', port, tls: false, baseTopic: BASE, onMessage: (k, p, r) => plant.handle(k, p, r) });
  plant = new Plant({
    publisher: gateway, brokerStatus: () => gateway.getStatus(), cmdTopic: gateway.cmdTopic,
    telemetryStaleMs: 150_000, heartbeatStaleMs: 150_000, ackTimeoutMs: 75_000, historyMs: 86_400_000,
  });
  gateway.start();
  await waitFor(() => gateway.isConnected());
  await sleep(100);
  const sim = new SimController({ url: `mqtt://127.0.0.1:${port}`, base: BASE, ...policy });
  await sim.start();
  await waitFor(() => plant.deviceReady());
  const app = createApp({ plant, assistant: new FakeAssistant(), tokens: { operator: TOKEN }, mqtt: { baseTopic: BASE } });
  teardown = async () => {
    await sim.stop();
    await gateway.stop();
    await new Promise<void>((r) => broker.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  };
  const command = (ch: number, action: 'on' | 'off') => request(app).post(`/api/relays/${ch}/command`).set(auth).send({ action });
  const status = (id: string) => plant.relays.get(id)?.status;
  return { plant, sim, app, command, status };
}

describe('relay sync with the HMI panel', () => {
  it('reproduces the live bug: a stale panel value undoes an app ON, and retrying is refused', async () => {
    const { plant, sim, command, status } = await rig({ panel: 'level', guard: 'latch' });
    const res = await command(2, 'on');
    expect(res.status).toBe(202);
    await waitFor(() => status(res.body.command.id) === 'overridden');
    const cmd = plant.relays.get(res.body.command.id)!;
    expect(cmd.evidence).toMatch(/manual_on.*dwin_manual_off/);
    expect(sim.output(1)).toBe(0);
    const retry = await command(2, 'on');
    expect(retry.status).toBe(409);
    expect(retry.body.error).toBe('panel_conflict');
    expect((await command(2, 'off')).status).toBe(202); // OFF is never locked out
  });

  it('with the required fix (edge-triggered panel + write-back), an app ON stays ON and is output-verified', async () => {
    const { plant, sim, command, status } = await rig({ panel: 'edge', guard: 'latch' });
    const res = await command(2, 'on');
    await waitFor(() => !!plant.relays.get(res.body.command.id)?.verifiedAt);
    await sleep(600); // several panel polls
    expect(status(res.body.command.id)).toBe('confirmed');
    expect(sim.output(1)).toBe(1);
    expect(sim.panel[1]).toBe(1); // panel was updated to match
  });

  it('a real panel press still wins and is reported with its source; the app can then turn it back', async () => {
    const { plant, sim, command } = await rig({ panel: 'edge', guard: 'latch' });
    const on = await command(3, 'on');
    await waitFor(() => !!plant.relays.get(on.body.command.id)?.verifiedAt);
    sim.pressPanel(2, 0);
    await waitFor(() => plant.relays.snapshot()[2].reported.state === 'off');
    expect(plant.relays.snapshot()[2].reported.note).toBe('Dimatikan dari panel HMI.');
    const off = await command(3, 'off');
    await waitFor(() => plant.relays.get(off.body.command.id)?.status === 'confirmed');
    sim.pressPanel(2, 1);
    await waitFor(() => sim.output(2) === 1 && plant.relays.snapshot()[2].reported.state === 'on');
  });

  it('"auto" clears manual overrides and backend lockouts', async () => {
    const { plant, command } = await rig({ panel: 'level', guard: 'latch' });
    const res = await command(2, 'on');
    await waitFor(() => plant.relays.get(res.body.command.id)?.status === 'overridden');
    expect(plant.relays.lockoutFor(2)).not.toBeNull();
    const auto = await plant.relays.sendAuto({ role: 'operator', deviceReady: true });
    await waitFor(() => plant.relays.get(auto.id)?.status === 'confirmed');
    expect(plant.relays.lockoutFor(2)).toBeNull();
  });
});

describe('safety guard', () => {
  it('reproduces the live guard_trip flood; the backend stores it as one record, flags it, and locks ON', async () => {
    const { plant, command } = await rig({ panel: 'edge', guard: 'repeat', maxOnMs: [5000, 150, 600000, 0] });
    const res = await command(2, 'on');
    await waitFor(() => plant.events.list(5).some((e) => e.kind === 'guard_trip' && (e.count ?? 1) >= 20), 4000);
    const stored = plant.events.list(500).filter((e) => e.kind === 'guard_trip');
    expect(stored).toHaveLength(1); // coalesced: the flood cannot push older evidence out
    expect(plant.alarms.historyList().some((a) => a.code === 'B06')).toBe(true);
    expect(plant.relays.get(res.body.command.id)?.status).toBe('overridden');
    const retry = await command(2, 'on');
    expect(retry.body.error).toBe('guard_recent');
  });

  it('with the required fix (latched guard), one guard_trip is sent and the relay stays off', async () => {
    const { plant, sim, command } = await rig({ panel: 'edge', guard: 'latch', maxOnMs: [5000, 150, 600000, 0] });
    await command(2, 'on');
    await waitFor(() => plant.events.list(5).some((e) => e.kind === 'guard_trip'));
    await sleep(400);
    expect(sim.published.filter((p) => p.payload.includes('guard_trip'))).toHaveLength(1);
    expect(sim.output(1)).toBe(0);
    expect(sim.panel[1]).toBe(0);
  });
});
