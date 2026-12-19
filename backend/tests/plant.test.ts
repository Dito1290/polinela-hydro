import { describe, expect, it } from 'vitest';
import { expectedLevelPct } from '../src/config/hardware.js';
import { heartbeat, livePlant, makePlant, telemetry } from './helpers.js';

describe('freshness', () => {
  it('reports none before any telemetry, fresh after, stale once the interval is missed', () => {
    const { plant, clock } = makePlant();
    expect(plant.telemetry.freshness().state).toBe('none');
    plant.handle('telemetry', telemetry(), false);
    expect(plant.telemetry.freshness().state).toBe('fresh');
    clock.advance(151_000);
    expect(plant.telemetry.freshness().state).toBe('stale');
    expect(plant.telemetry.freshValue('ec')).toBeNull();
    plant.evaluate();
    expect(plant.alarms.isActive('B02')).toBe(true);
  });

  it('counts rejected payloads without touching the latest reading', () => {
    const { plant } = makePlant();
    plant.handle('telemetry', telemetry(), false);
    plant.handle('telemetry', '{broken', false);
    expect(plant.telemetry.latest?.values.ec).toBe(1750);
    expect(plant.ingest.rejected).toBe(1);
    expect(plant.ingest.lastRejection?.reason).toBe('invalid_json');
  });
});

describe('device state', () => {
  it('is unknown until heard from, online after heartbeat, offline on LWT', () => {
    const { plant } = makePlant();
    expect(plant.device.snapshot(true).state).toBe('unknown');
    plant.handle('status', heartbeat(), false);
    expect(plant.device.snapshot(true).state).toBe('online');
    plant.handle('status', '{"status":"offline"}', false);
    expect(plant.device.snapshot(true).state).toBe('offline');
    plant.evaluate();
    expect(plant.alarms.isActive('B03')).toBe(true);
  });

  it('does not treat a retained "online" heartbeat as proof of life', () => {
    const { plant } = makePlant();
    plant.handle('status', heartbeat(), true);
    expect(plant.device.snapshot(true).state).toBe('unknown');
  });

  it('goes offline when heartbeats stop', () => {
    const { plant, clock } = makePlant();
    plant.handle('status', heartbeat(), false);
    clock.advance(160_000);
    expect(plant.device.snapshot(true).state).toBe('offline');
  });

  it('is unknown, not offline, while the backend itself is off the broker', () => {
    const { plant, publisher, clock } = livePlant();
    publisher.connected = false;
    expect(plant.device.snapshot(false).state).toBe('unknown');
    plant.evaluate();
    expect(plant.alarms.isActive('B01')).toBe(false); // start-up grace
    clock.advance(16_000);
    plant.evaluate();
    expect(plant.alarms.isActive('B01')).toBe(true);
    expect(plant.alarms.isActive('B03')).toBe(false);
  });
});

describe('alarms', () => {
  it('raises and clears firmware alarms from the alarm topic', () => {
    const { plant } = makePlant();
    plant.handle('alarm', '{"code":"C09","state":"active","level":"critical","ts":1}', false);
    expect(plant.alarms.list()[0]).toMatchObject({ code: 'C09', source: 'firmware', level: 'critical' });
    plant.handle('alarm', '{"code":"C09","state":"clear","level":"critical","ts":2}', false);
    expect(plant.alarms.list()).toHaveLength(0);
    expect(plant.alarms.historyList().map((h) => h.state)).toEqual(['clear', 'active']);
  });

  it('syncs with the telemetry summary and only clears when the summary is complete', () => {
    const { plant } = makePlant();
    plant.handle('telemetry', telemetry({ alarm_n: 2, alarms: 'C10,W20' }), false);
    expect(plant.alarms.list().map((a) => a.code).sort()).toEqual(['C10', 'W20']);
    // Truncated summary (count says 3, list has 1): nothing is cleared.
    plant.handle('telemetry', telemetry({ alarm_n: 3, alarms: 'W20' }), false);
    expect(plant.alarms.isActive('C10')).toBe(true);
    plant.handle('telemetry', telemetry({ alarm_n: 1, alarms: 'W20' }), false);
    expect(plant.alarms.isActive('C10')).toBe(false);
  });

  it('shows unknown firmware codes instead of hiding them', () => {
    const { plant } = makePlant();
    plant.handle('alarm', '{"code":"C99","state":"active","level":"critical","ts":1}', false);
    expect(plant.alarms.list()[0].description).toContain('tidak ada di katalog');
  });
});

describe('diagnostics', () => {
  it('computes the expected level for the downward-facing sensor', () => {
    expect(expectedLevelPct(800)).toBe(0);
    expect(expectedLevelPct(150)).toBe(100);
    expect(expectedLevelPct(475)).toBe(50);
    expect(expectedLevelPct(1200)).toBe(0);
  });

  it('flags a firmware level that disagrees with the measured distance', () => {
    const { plant } = livePlant({ dist_mm: 700, level_pct: 80 });
    expect(plant.telemetry.diagnostics().map((d) => d.code)).toContain('level_mismatch');
    plant.evaluate();
    expect(plant.alarms.isActive('B05')).toBe(true);
  });

  it('flags TDS that does not match EC × 0.5, a dry EC probe and invalid values', () => {
    const { plant } = livePlant({ ec: 30, tds: 15, ph: 22 });
    const codes = plant.telemetry.diagnostics().map((d) => d.code);
    expect(codes).toContain('ec_probe_dry');
    expect(codes).toContain('invalid_value');
    const { plant: p2 } = livePlant({ ec: 1800, tds: 1260 });
    expect(p2.telemetry.diagnostics().map((d) => d.code)).toContain('tds_factor_mismatch');
  });
});

describe('history and reports', () => {
  it('keeps one history point per minute although telemetry arrives every ~5 s', () => {
    const { plant, clock } = makePlant();
    for (let i = 0; i < 24; i++) {
      plant.handle('telemetry', telemetry({ ec: 1700 + i }), false);
      clock.advance(5_000);
    }
    expect(plant.telemetry.getHistory(3600_000)).toHaveLength(2);
    expect(plant.telemetry.latest?.values.ec).toBe(1723);
  });

  it('keeps history, prunes old points and summarises a window', () => {
    const { plant, clock } = makePlant();
    for (let i = 0; i < 5; i++) {
      plant.handle('telemetry', telemetry({ ec: 1600 + i * 50 }), false);
      clock.advance(60_000);
    }
    plant.handle('event', '{"kind":"dose_start","detail":"","ts":1}', false);
    const s = plant.summary(1);
    expect(s.readings).toBe(5);
    expect(s.fields.ec).toMatchObject({ min: 1600, max: 1800, first: 1600, last: 1800, count: 5 });
    expect(s.dosing.doseStarts).toBe(1);
    expect(s.fields.ph?.count).toBe(5);
    clock.advance(8 * 86_400_000);
    plant.handle('telemetry', telemetry(), false);
    expect(plant.telemetry.getHistory(30 * 86_400_000)).toHaveLength(1);
  });

  it('round-trips state to disk without restoring a stale "latest"', async () => {
    const { plant } = livePlant();
    const file = `${process.env.TMPDIR ?? '/tmp'}/hydro-state-${process.pid}.json`;
    await plant.save(file);
    const { plant: fresh } = makePlant();
    await fresh.load(file);
    expect(fresh.telemetry.getHistory(86_400_000)).toHaveLength(1);
    expect(fresh.telemetry.latest).toBeNull();
  });
});
