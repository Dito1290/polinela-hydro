import { describe, expect, it } from 'vitest';
import { RELAYS, relayByChannel } from '../src/config/hardware.js';
import { RelayError, interlockReason, type InterlockInputs } from '../src/domain/relays.js';
import { event, livePlant, makePlant, telemetry } from './helpers.js';

const operator = (plant: ReturnType<typeof livePlant>['plant']) => ({
  role: 'operator' as const,
  deviceReady: plant.deviceReady(),
  interlock: plant.interlockInputs(),
});

async function rejection(p: Promise<unknown>): Promise<RelayError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof RelayError) return err;
    throw err;
  }
  throw new Error('expected RelayError');
}

const safe: InterlockInputs = { levelPct: 60, ec: 1700, airRh: 60, doseState: 'idle', activeAlarms: [] };

describe('interlocks', () => {
  const pump = relayByChannel(1)!;
  const mist = relayByChannel(2)!;
  const light = relayByChannel(4)!;

  it('never allows the disabled grow light, not even OFF', () => {
    expect(light.enabled).toBe(false);
    expect(interlockReason(light, 'on', safe)?.code).toBe('relay_disabled');
    expect(interlockReason(light, 'off', safe)?.code).toBe('relay_disabled');
  });

  it('blocks the nutrient pump on low, unknown or critical level, locked dosing and high EC', () => {
    expect(interlockReason(pump, 'on', safe)).toBeNull();
    expect(interlockReason(pump, 'on', { ...safe, levelPct: 8 })?.code).toBe('interlock_level_low');
    expect(interlockReason(pump, 'on', { ...safe, levelPct: null })?.code).toBe('interlock_level_unknown');
    expect(interlockReason(pump, 'on', { ...safe, activeAlarms: ['C10'] })?.code).toBe('interlock_level_low');
    expect(interlockReason(pump, 'on', { ...safe, doseState: 'locked' })?.code).toBe('interlock_dose_locked');
    expect(interlockReason(pump, 'on', { ...safe, ec: 2000 })?.code).toBe('interlock_ec_high');
  });

  it('blocks misting above 75 %RH and always allows OFF on enabled channels', () => {
    expect(interlockReason(mist, 'on', { ...safe, airRh: 80 })?.code).toBe('interlock_humidity');
    expect(interlockReason(mist, 'off', { ...safe, airRh: 99 })).toBeNull();
    expect(interlockReason(pump, 'off', { ...safe, levelPct: null })).toBeNull();
  });

  it('matches the configured maximum durations', () => {
    expect(RELAYS.map((r) => r.maxOnMs)).toEqual([5_000, 30_000, 600_000, 0]);
  });
});

describe('relay command lifecycle', () => {
  it('publishes the exact firmware command and waits for evidence', async () => {
    const { plant, publisher } = livePlant();
    const cmd = await plant.relays.send(2, 'on', operator(plant));
    expect(publisher.sent).toEqual([{ topic: 'hydro/lab/cmd', payload: 'r2on' }]);
    expect(cmd.status).toBe('awaiting_ack');
    expect(cmd.evidence).toBeNull();
  });

  it('is confirmed by the firmware manual_on event', async () => {
    const { plant } = livePlant();
    const cmd = await plant.relays.send(2, 'on', operator(plant));
    plant.handle('event', event('manual_on', 'misting'), false);
    expect(plant.relays.get(cmd.id)).toMatchObject({ status: 'confirmed', evidence: 'event manual_on' });
    expect(plant.relays.snapshot()[1].reported).toMatchObject({ state: 'on', manual: true, source: 'event' });
  });

  it('is confirmed by later telemetry showing the requested state', async () => {
    const { plant, clock } = livePlant();
    const cmd = await plant.relays.send(3, 'off', operator(plant));
    clock.advance(30_000);
    plant.handle('telemetry', telemetry({ relay: [0, 0, 0, 0] }), false);
    expect(plant.relays.get(cmd.id)).toMatchObject({ status: 'confirmed', evidence: 'telemetri relay[2]=0' });
  });

  it('is marked denied when the firmware refuses', async () => {
    const { plant } = livePlant();
    const cmd = await plant.relays.send(1, 'on', operator(plant));
    plant.handle('event', event('manual_denied', 'pompa_nutrisi'), false);
    expect(plant.relays.get(cmd.id)?.status).toBe('denied');
    expect(plant.alarms.historyList()[0]).toMatchObject({ code: 'B04', state: 'event' });
  });

  it('marks a command overridden when the HMI panel switches it back right after (seen live on 2026-10-26)', async () => {
    const { plant, clock } = livePlant();
    const cmd = await plant.relays.send(2, 'on', operator(plant));
    plant.handle('event', event('manual_on', 'misting'), false);
    clock.advance(1_000);
    plant.handle('event', event('dwin_manual_off', 'misting'), false);
    const after = plant.relays.get(cmd.id)!;
    expect(after.status).toBe('overridden');
    expect(after.error).toContain('panel HMI');
    expect(plant.relays.snapshot()[1].reported).toMatchObject({ state: 'off', note: 'Dimatikan dari panel HMI.' });
    expect(plant.alarms.historyList()[0]).toMatchObject({ code: 'B04', state: 'event' });
  });

  it('does not call a later, unrelated panel action an override', async () => {
    const { plant, clock } = livePlant();
    const cmd = await plant.relays.send(2, 'on', operator(plant));
    plant.handle('event', event('manual_on', 'misting'), false);
    clock.advance(60_000);
    plant.handle('event', event('dwin_manual_off', 'misting'), false);
    expect(plant.relays.get(cmd.id)?.status).toBe('confirmed');
  });

  it('times out without evidence instead of assuming success', async () => {
    const { plant, clock } = livePlant();
    const cmd = await plant.relays.send(3, 'on', operator(plant));
    // Telemetry still shows the fan's old state; panel and buffered events must not confirm.
    plant.handle('event', event('dwin_manual_on', 'exhaust_fan'), false);
    plant.handle('event', event('manual_on', 'exhaust_fan', { buffered: true }), false);
    clock.advance(76_000);
    plant.evaluate();
    expect(plant.relays.get(cmd.id)?.status).toBe('timeout');
  });

  it('rejects a second command while one is pending', async () => {
    const { plant } = livePlant();
    await plant.relays.send(2, 'on', operator(plant));
    const err = await rejection(plant.relays.send(2, 'off', operator(plant)));
    expect(err.code).toBe('busy');
    expect(err.httpStatus).toBe(409);
  });

  it('rejects viewers, unknown channels, disabled channels and an offline controller', async () => {
    const { plant } = livePlant();
    expect((await rejection(plant.relays.send(2, 'on', { ...operator(plant), role: 'viewer' }))).httpStatus).toBe(403);
    expect((await rejection(plant.relays.send(7, 'on', operator(plant)))).code).toBe('unknown_relay');
    expect((await rejection(plant.relays.send(4, 'on', operator(plant)))).code).toBe('relay_disabled');
    const { plant: cold } = makePlant();
    expect((await rejection(cold.relays.send(2, 'on', operator(cold)))).code).toBe('device_not_ready');
  });

  it('reports a broker failure as failed, never as sent', async () => {
    const { plant, publisher } = livePlant();
    publisher.failWith = new Error('publish_timeout');
    const err = await rejection(plant.relays.send(3, 'on', operator(plant)));
    expect(err.code).toBe('publish_failed');
    expect(err.record?.status).toBe('failed');
    expect(err.message).toContain('mungkin tetap sampai');
  });

  it('treats guard trips and manual_expire as state changes without inventing a final state', () => {
    const { plant } = livePlant();
    plant.handle('event', event('guard_trip', 'pompa_nutrisi'), false);
    expect(plant.relays.snapshot()[0].reported.state).toBe('off');
    plant.handle('event', event('manual_expire', 'misting'), false);
    expect(plant.relays.snapshot()[1].reported.state).toBeNull();
  });

  it('confirms "auto" only through the manual_auto event', async () => {
    const { plant, publisher } = livePlant();
    const cmd = await plant.relays.sendAuto({ role: 'operator', deviceReady: true });
    expect(publisher.sent.at(-1)?.payload).toBe('auto');
    plant.handle('event', event('manual_auto'), false);
    expect(plant.relays.get(cmd.id)?.status).toBe('confirmed');
  });
});

describe('output verification and lockouts', () => {
  it('confirms by event first, then verifies the output from telemetry', async () => {
    const { plant, clock } = livePlant({ relay: [0, 0, 0, 0] });
    const cmd = await plant.relays.send(2, 'on', operator(plant));
    plant.handle('event', event('manual_on', 'misting'), false);
    expect(plant.relays.get(cmd.id)?.verifiedAt ?? null).toBeNull();
    clock.advance(5_000);
    plant.handle('telemetry', telemetry({ relay: [0, 1, 0, 0] }), false);
    expect(plant.relays.get(cmd.id)).toMatchObject({ status: 'confirmed', verifiedAt: clock.t });
  });

  it('marks a confirmed command overridden when telemetry shows the output never changed', async () => {
    const { plant, clock } = livePlant({ relay: [0, 0, 0, 0] });
    const cmd = await plant.relays.send(3, 'on', operator(plant));
    plant.handle('event', event('manual_on', 'exhaust_fan'), false);
    clock.advance(5_000);
    plant.handle('telemetry', telemetry({ relay: [0, 0, 0, 0] }), false);
    expect(plant.relays.get(cmd.id)?.status).toBe('overridden');
    expect(plant.relays.lockoutFor(3)?.code).toBe('output_mismatch');
  });

  it('does not treat the pump switching off at its 5 s limit as a mismatch', async () => {
    const { plant, clock } = livePlant({ relay: [0, 0, 0, 0] });
    const cmd = await plant.relays.send(1, 'on', operator(plant));
    plant.handle('event', event('manual_on', 'pompa_nutrisi'), false);
    clock.advance(6_000);
    plant.handle('telemetry', telemetry({ relay: [0, 0, 0, 0] }), false);
    expect(plant.relays.get(cmd.id)?.status).toBe('confirmed');
  });

  it('locks the same action for 60 s after a panel reversal, never locks OFF, and clears when the panel agrees', async () => {
    const { plant, clock } = livePlant();
    await plant.relays.send(2, 'on', operator(plant));
    plant.handle('event', event('manual_on', 'misting'), false);
    clock.advance(1_000);
    plant.handle('event', event('dwin_manual_off', 'misting'), false);
    expect((await rejection(plant.relays.send(2, 'on', operator(plant)))).code).toBe('panel_conflict');
    plant.handle('event', event('dwin_manual_on', 'misting'), false);
    expect(plant.relays.lockoutFor(2)).toBeNull();
  });

  it('expires the lockout after 60 s', async () => {
    const { plant, clock } = livePlant();
    plant.handle('event', event('guard_trip', 'misting'), false);
    expect((await rejection(plant.relays.send(2, 'on', operator(plant)))).code).toBe('guard_recent');
    const off = await plant.relays.send(2, 'off', operator(plant));
    plant.handle('event', event('manual_off', 'misting'), false);
    expect(plant.relays.get(off.id)?.status).toBe('confirmed');
    clock.advance(61_000);
    plant.handle('status', '{"status":"online","uptime_s":1,"rssi":-50,"heap":1,"bus_tx":1,"bus_err":0,"bus_err_pct":0,"maint":0}', false);
    plant.handle('telemetry', telemetry(), false);
    expect(plant.relays.lockoutFor(2)).toBeNull();
    await expect(plant.relays.send(2, 'on', operator(plant))).resolves.toMatchObject({ status: 'awaiting_ack' });
  });
});

describe('event flood (live: 496 guard_trip, device ts 2 ms apart)', () => {
  it('stores one record with a count, keeps older evidence, and notes B06 once', () => {
    const { plant } = livePlant();
    plant.handle('event', event('manual_on', 'misting'), false);
    for (let i = 0; i < 496; i++) plant.handle('event', JSON.stringify({ kind: 'guard_trip', detail: 'misting', ts: 21670313 + i * 2 }), false);
    plant.handle('event', event('dwin_manual_off', 'misting'), false);
    const list = plant.events.list(10);
    expect(list.map((e) => e.kind)).toEqual(['dwin_manual_off', 'guard_trip', 'manual_on']);
    expect(list[1]).toMatchObject({ count: 496, deviceTs: 21670313, lastDeviceTs: 21670313 + 495 * 2 });
    expect(plant.alarms.historyList().filter((a) => a.code === 'B06')).toHaveLength(1);
  });
});
