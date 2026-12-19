import { describe, expect, it } from 'vitest';
import { parseAlarm, parseEvent, parseHeartbeat, parseTelemetry } from '../src/mqtt/contract.js';
import { telemetry } from './helpers.js';

describe('telemetry parsing', () => {
  it('accepts the firmware payload and keeps EC and TDS in their own units', () => {
    const r = parseTelemetry(telemetry());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.values.ec).toBe(1750);
    expect(r.value.values.tds).toBe(875);
    expect(r.value.status.ec).toBe('ok');
    expect(r.value.relay).toEqual([0, 0, 1, 0]);
    expect(r.value.dose).toEqual({ state: 'idle', count: 3, lock: null });
  });

  it('marks null and absent sensors as missing, never as zero', () => {
    const r = parseTelemetry(telemetry({ ph: null, lux: undefined }));
    if (!r.ok) throw new Error('expected ok');
    expect(r.value.values.ph).toBeNull();
    expect(r.value.status.ph).toBe('missing');
    expect(r.value.status.lux).toBe('missing');
  });

  it('marks out-of-range and non-numeric values invalid and keeps the raw value for diagnostics', () => {
    const r = parseTelemetry(telemetry({ ph: 19.5, air_rh: '68', dist_mm: 12 }));
    if (!r.ok) throw new Error('expected ok');
    expect(r.value.status.ph).toBe('invalid');
    expect(r.value.values.ph).toBeNull();
    expect(r.value.rejected.ph).toBe(19.5);
    expect(r.value.status.air_rh).toBe('invalid');
    expect(r.value.status.dist_mm).toBe('invalid'); // below the WT53R 40 mm minimum
  });

  it('keeps sensor data but drops a malformed relay array', () => {
    const r = parseTelemetry(telemetry({ relay: [0, 2, 1] }));
    if (!r.ok) throw new Error('expected ok');
    expect(r.value.relay).toBeNull();
    expect(r.value.values.ec).toBe(1750);
  });

  it('parses the firmware alarm summary', () => {
    const r = parseTelemetry(telemetry({ alarm_n: 2, alarms: 'C10,W20' }));
    if (!r.ok) throw new Error('expected ok');
    expect(r.value.alarms).toEqual({ count: 2, codes: ['C10', 'W20'] });
  });

  it('rejects non-JSON, arrays and payloads with no known fields', () => {
    expect(parseTelemetry('not json')).toEqual({ ok: false, error: 'invalid_json' });
    expect(parseTelemetry('[1,2]')).toEqual({ ok: false, error: 'not_an_object' });
    expect(parseTelemetry('{"foo":1}')).toEqual({ ok: false, error: 'no_known_fields' });
    expect(parseTelemetry(`{"x":"${'a'.repeat(9000)}"}`)).toEqual({ ok: false, error: 'too_large' });
  });
});

describe('status, alarm and event parsing', () => {
  it('parses heartbeat JSON and the LWT', () => {
    const hb = parseHeartbeat('{"status":"online","rssi":-60,"bus_err_pct":0.5,"maint":1}');
    expect(hb.ok && hb.value).toMatchObject({ status: 'online', rssi: -60, busErrPct: 0.5, maint: true });
    expect(parseHeartbeat('{"status":"offline"}')).toMatchObject({ ok: true, value: { status: 'offline' } });
    expect(parseHeartbeat('offline')).toMatchObject({ ok: true, value: { status: 'offline' } });
    expect(parseHeartbeat('{"status":"maybe"}').ok).toBe(false);
  });

  it('parses alarms and infers level from the code prefix when missing', () => {
    expect(parseAlarm('{"code":"C10","state":"active","level":"critical","ts":5}')).toMatchObject({ ok: true, value: { code: 'C10', state: 'active' } });
    expect(parseAlarm('{"code":"W03","state":"clear"}')).toMatchObject({ ok: true, value: { level: 'warning' } });
    expect(parseAlarm('{"code":"<script>","state":"active"}').ok).toBe(false);
    expect(parseAlarm('{"code":"C10","state":"on"}').ok).toBe(false);
  });

  it('parses events including the buffered flag', () => {
    expect(parseEvent('{"kind":"manual_on","detail":"misting","ts":1,"buffered":true}')).toMatchObject({
      ok: true,
      value: { kind: 'manual_on', detail: 'misting', buffered: true },
    });
    expect(parseEvent('{"kind":"Bad Kind"}').ok).toBe(false);
  });
});

describe('payloads captured from the live HydroController (sdp.polinela.ac.id, hydroponik/unit01, 2026-10-26)', () => {
  const LIVE_TELEMETRY =
    '{"air_t":29.2,"air_rh":73.6,"lux":1509,"ec":2260,"tds":1130,"ph":7.15,"water_t":33.40,"dist_mm":null,"level_pct":null,"dose_state":"manual_off","dose_count":0,"relay":[0,0,0,0],"manual":[0,1,1,0],"lock":"","alarm_n":8,"alarms":"C02,C04,C05,C06,W02,W04,W06,W15"}';
  const LIVE_STATUS = '{"status":"online","uptime_s":17408,"rssi":-65,"heap":232792,"bus_tx":33944,"bus_err":3996,"bus_err_pct":11.77,"maint":0}';

  it('parses the real telemetry, including the offline level sensor and the full alarm list', () => {
    const r = parseTelemetry(LIVE_TELEMETRY);
    if (!r.ok) throw new Error(r.error);
    expect(r.value.values).toMatchObject({ ec: 2260, tds: 1130, ph: 7.15, water_t: 33.4, dist_mm: null, level_pct: null });
    expect(r.value.status.dist_mm).toBe('missing');
    expect(r.value.manual).toEqual([0, 1, 1, 0]);
    expect(r.value.dose).toEqual({ state: 'manual_off', count: 0, lock: null });
    expect(r.value.alarms).toEqual({ count: 8, codes: ['C02', 'C04', 'C05', 'C06', 'W02', 'W04', 'W06', 'W15'] });
  });

  it('parses the real heartbeat', () => {
    expect(parseHeartbeat(LIVE_STATUS)).toMatchObject({ ok: true, value: { status: 'online', rssi: -65, busErrPct: 11.77, maint: false } });
  });
});
