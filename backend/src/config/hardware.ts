/**
 * Hardware and firmware contract as far as it is known.
 *
 * PROVENANCE — the ESP32 firmware source (config.h / HydroController.ino) was NOT available
 * when this was written. Values come from two secondary sources and must be re-checked
 * against the firmware before deployment:
 *   [prd]  configuration copied into docs/PRD.md by the project owner (2026-10-26)
 *   [shd]  Smart-Hydroponics-Dashboard backend, which cites HydroController.ino line numbers
 * Nothing here is enforced on the device; the firmware remains the safety authority.
 */

export type RelayChannel = 1 | 2 | 3 | 4;

export interface RelayDef {
  channel: RelayChannel;
  /** Name the firmware uses in event `detail` fields [shd]. */
  key: 'pompa_nutrisi' | 'misting' | 'exhaust_fan' | 'lampu_grow';
  label: string;
  /** Firmware GPIO, documentation only — never sent to clients as something controllable [prd]. */
  gpio: number;
  /**
   * Disabled channels are rejected by the backend for every command. Deliberately a constant,
   * not an env var, so the grow light cannot be enabled by a config typo [prd].
   */
  enabled: boolean;
  /** Firmware guard cut-off [prd]; 0 = channel disabled. */
  maxOnMs: number;
}

export const RELAYS: readonly RelayDef[] = [
  { channel: 1, key: 'pompa_nutrisi', label: 'Pompa nutrisi', gpio: 21, enabled: true, maxOnMs: 5_000 },
  { channel: 2, key: 'misting', label: 'Misting', gpio: 47, enabled: true, maxOnMs: 30_000 },
  { channel: 3, key: 'exhaust_fan', label: 'Exhaust fan', gpio: 14, enabled: true, maxOnMs: 600_000 },
  { channel: 4, key: 'lampu_grow', label: 'Grow light', gpio: 38, enabled: false, maxOnMs: 0 },
] as const;

export function relayByChannel(ch: number): RelayDef | undefined {
  return RELAYS.find((r) => r.channel === ch);
}

export function relayByKey(key: string): RelayDef | undefined {
  return RELAYS.find((r) => r.key === key);
}

export type FieldKey = 'air_t' | 'air_rh' | 'lux' | 'ec' | 'tds' | 'ph' | 'water_t' | 'dist_mm' | 'level_pct';

export interface FieldDef {
  key: FieldKey;
  label: string;
  unit: string;
  decimals: number;
  /** Plausibility range; values outside are reported as invalid, not clamped. */
  min: number;
  max: number;
  /** Which Modbus device(s) feed it [shd README]. */
  source: string;
}

export const FIELDS: readonly FieldDef[] = [
  { key: 'air_t', label: 'Suhu udara', unit: '°C', decimals: 1, min: -20, max: 70, source: 'ASAIR (ID 1), CWT03S (ID 3), CWTHXXS (ID 6) — diolah firmware' },
  { key: 'air_rh', label: 'Kelembapan udara', unit: '%RH', decimals: 1, min: 0, max: 100, source: 'ASAIR (ID 1), CWT03S (ID 3), CWTHXXS (ID 6) — diolah firmware' },
  { key: 'lux', label: 'Intensitas cahaya', unit: 'lx', decimals: 0, min: 0, max: 200_000, source: 'LUX (ID 2)' },
  { key: 'ec', label: 'EC larutan', unit: 'µS/cm', decimals: 0, min: 0, max: 5_000, source: 'ECTDS (ID 4)' },
  { key: 'tds', label: 'TDS larutan', unit: 'ppm', decimals: 0, min: 0, max: 5_000, source: 'Dihitung firmware dari EC × faktor TDS' },
  { key: 'ph', label: 'pH larutan', unit: 'pH', decimals: 2, min: 0, max: 14, source: 'PH (ID 5)' },
  { key: 'water_t', label: 'Suhu larutan', unit: '°C', decimals: 1, min: -5, max: 60, source: 'ECTDS (ID 4) / PH (ID 5)' },
  { key: 'dist_mm', label: 'Jarak permukaan air', unit: 'mm', decimals: 0, min: 40, max: 4_000, source: 'WT53R-485 (ID 7)' },
  { key: 'level_pct', label: 'Level tandon', unit: '%', decimals: 0, min: 0, max: 100, source: 'Dihitung firmware dari jarak WT53R' },
] as const;

export const FIELD_KEYS = FIELDS.map((f) => f.key);

export function fieldDef(key: FieldKey): FieldDef {
  return FIELDS.find((f) => f.key === key)!;
}

/** Operational thresholds [prd]. Displayed and used for backend interlocks/diagnostics only. */
export const THRESHOLDS = {
  level: { emptyMm: 800, fullMm: 150, warnPct: 30, criticalPct: 10, resumePct: 20 },
  dosing: {
    ecStartUs: 1600,
    ecStopUs: 1900,
    ecMaxUs: 2000,
    doseMs: 2_000,
    mixWaitMs: 600_000,
    maxDosesPer24h: 12,
    tdsFactor: 0.5,
  },
  climate: {
    tempOnC: 32,
    tempOffC: 30,
    mistMaxRh: 75,
    fanRhOn: 85,
    fanRhOff: 78,
    mistBurstMs: 20_000,
    mistCycleMs: 600_000,
  },
  floatSwitchInstalled: false,
  modbus: { baud: 9600, serial: 'SERIAL_8N1', timeoutMs: 300, gapMs: 8, rxGpio: 16, txGpio: 15, deGpio: -1 },
  slaves: { ASAIR: 1, LUX: 2, CWT03S: 3, ECTDS: 4, PH: 5, CWTHXXS: 6, LEVEL: 7 },
} as const;

/**
 * Level the firmware should report for a distance, with the downward-facing sensor:
 * distance shrinks as the tank fills. Used only to flag disagreement with the firmware's own value.
 */
export function expectedLevelPct(distMm: number): number {
  const { emptyMm, fullMm } = THRESHOLDS.level;
  const pct = ((emptyMm - distMm) / (emptyMm - fullMm)) * 100;
  return Math.min(100, Math.max(0, pct));
}

/** Firmware alarm codes [shd]. Unknown codes are still shown, with the level the firmware sent. */
export const ALARM_CATALOG: Record<string, { description: string; level: 'critical' | 'warning' }> = {
  C01a: { description: 'EC sangat rendah (< 50 µS/cm) — probe kering atau putus', level: 'critical' },
  C01b: { description: 'EC sangat tinggi (> 2800 µS/cm)', level: 'critical' },
  C02: { description: 'Lonjakan EC drastis — pembacaan ditolak firmware', level: 'critical' },
  C04: { description: 'Safety guard relay trip — aktuator dipaksa mati', level: 'critical' },
  C05: { description: 'Suhu larutan ekstrem (> 33 °C)', level: 'critical' },
  C06: { description: 'Sensor Modbus tidak merespons (> 5× gagal)', level: 'critical' },
  C07: { description: 'Nilai sensor beku (≥ 60× identik)', level: 'critical' },
  C08: { description: 'Pelampung batas atas aktif (tandon penuh)', level: 'critical' },
  C09: { description: 'pH larutan ekstrem (< 4.5 atau > 8.0)', level: 'critical' },
  C10: { description: 'Level tandon kritis (< 10%) — pompa dikunci', level: 'critical' },
  W01: { description: 'EC di bawah target (< 1500 µS/cm)', level: 'warning' },
  W02: { description: 'EC di atas target (> 2000 µS/cm)', level: 'warning' },
  W02b: { description: 'EC melebihi batas (> 2300 µS/cm)', level: 'warning' },
  W03: { description: 'pH terlalu asam (< 5.5)', level: 'warning' },
  W04: { description: 'pH terlalu basa (> 6.8)', level: 'warning' },
  W06: { description: 'Suhu larutan hangat (> 30 °C)', level: 'warning' },
  W07: { description: 'Suhu larutan dingin (< 18 °C)', level: 'warning' },
  W08: { description: 'Selisih suhu air antar sensor besar — dugaan sirkulasi mati', level: 'warning' },
  W09: { description: 'Suhu udara panas (> 32 °C)', level: 'warning' },
  W10: { description: 'Suhu udara sangat panas (> 35 °C)', level: 'warning' },
  W11: { description: 'Kelembapan udara tinggi (> 85%)', level: 'warning' },
  W12: { description: 'Kelembapan udara rendah (< 50%)', level: 'warning' },
  W13: { description: 'Selisih antar sensor udara terlalu jauh', level: 'warning' },
  W15: { description: 'Rasio galat bus RS-485 tinggi (> 5%)', level: 'warning' },
  W16: { description: 'WiFi controller terputus', level: 'warning' },
  W20: { description: 'Level tandon rendah (< 30%)', level: 'warning' },
};

/** Alarms raised by the backend itself, never by the firmware. Prefixed B to avoid collisions. */
export const BACKEND_ALARMS = {
  B01: { description: 'Backend terputus dari broker MQTT', level: 'critical' },
  B02: { description: 'Telemetri tidak diperbarui (data lama)', level: 'warning' },
  B03: { description: 'Controller ESP32 offline (LWT atau heartbeat hilang)', level: 'critical' },
  B04: { description: 'Perintah relay gagal atau tidak terkonfirmasi', level: 'warning' },
  B05: { description: 'Level tandon dari firmware tidak cocok dengan jarak terukur', level: 'warning' },
  B06: { description: 'Firmware mengirim event yang sama berulang sangat cepat (flood)', level: 'warning' },
} as const satisfies Record<string, { description: string; level: 'critical' | 'warning' }>;

export type BackendAlarmCode = keyof typeof BACKEND_ALARMS;
