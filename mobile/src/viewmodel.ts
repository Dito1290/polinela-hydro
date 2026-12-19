import { normalizeBaseUrl } from './api';
import { formatNumber } from './format';
import type { Tone } from './theme';
import type { CommandRecord, CommandStatus, FieldReading, Freshness, LatestResponse, RelayView, StatusResponse } from './types';

/**
 * Pure presentation logic, kept out of components so it can be unit-tested.
 * Nothing here invents a value: missing data always renders as missing.
 */

export type DashboardKind = 'unconfigured' | 'loading' | 'error' | 'empty' | 'stale' | 'live';

export interface DashboardState {
  kind: DashboardKind;
  tone: Tone;
  title: string;
  message: string;
}

export function dashboardState(input: {
  configured: boolean;
  reachable: boolean | null;
  errorMessage: string | null;
  status: StatusResponse | null;
  latest: LatestResponse | null;
  dataState: Freshness;
}): DashboardState {
  if (!input.configured) {
    return { kind: 'unconfigured', tone: 'info', title: 'Server belum diatur', message: 'Isi alamat backend dan token akses di tab Pengaturan.' };
  }
  if (input.reachable === false) {
    return {
      kind: 'error',
      tone: 'danger',
      title: 'Backend tidak dapat dihubungi',
      message: `${input.errorMessage ?? 'Galat jaringan.'} Angka di bawah (jika ada) adalah data terakhir, bukan kondisi sekarang.`,
    };
  }
  if (!input.status || !input.latest) return { kind: 'loading', tone: 'neutral', title: 'Memuat data…', message: 'Menghubungi backend.' };
  if (!input.status.broker.connected) {
    return { kind: 'error', tone: 'danger', title: 'Backend terputus dari broker MQTT', message: 'Data dari controller tidak bisa diterima sampai koneksi broker pulih.' };
  }
  if (input.dataState === 'none') {
    return {
      kind: 'empty',
      tone: 'neutral',
      title: 'Belum ada telemetri',
      message: `Backend belum menerima telemetri sejak berjalan. ${input.status.device.reason}`,
    };
  }
  if (input.dataState === 'stale') {
    return { kind: 'stale', tone: 'warn', title: 'Data telemetri lama', message: 'Kondisi saat ini tidak diketahui. Periksa daya dan WiFi controller ESP32.' };
  }
  return { kind: 'live', tone: 'good', title: 'Data langsung', message: 'Telemetri diterima dalam interval normal (60 detik).' };
}

/** Reference bands taken from the firmware alarm catalog (W/C codes); only colour the card, never raise alarms. */
const BANDS: Partial<Record<FieldReading['key'], { warnLow?: number; warnHigh?: number; dangerLow?: number; dangerHigh?: number }>> = {
  ec: { dangerLow: 50, warnLow: 1500, warnHigh: 2000, dangerHigh: 2800 },
  ph: { dangerLow: 4.5, warnLow: 5.5, warnHigh: 6.8, dangerHigh: 8.0 },
  water_t: { warnLow: 18, warnHigh: 30, dangerHigh: 33 },
  air_t: { warnHigh: 32, dangerHigh: 35 },
  air_rh: { warnLow: 50, warnHigh: 85 },
  level_pct: { dangerLow: 10, warnLow: 30 },
};

export function valueTone(key: FieldReading['key'], v: number): Tone {
  const b = BANDS[key];
  if (!b) return 'good';
  if ((b.dangerLow !== undefined && v < b.dangerLow) || (b.dangerHigh !== undefined && v > b.dangerHigh)) return 'danger';
  if ((b.warnLow !== undefined && v < b.warnLow) || (b.warnHigh !== undefined && v > b.warnHigh)) return 'warn';
  return 'good';
}

export interface CardView {
  value: string;
  unit: string;
  badge: string;
  tone: Tone;
  /** Grey the number out: it is not a current reading. */
  dim: boolean;
}

export function fieldCard(f: FieldReading | undefined, dataState: Freshness): CardView {
  if (!f || dataState === 'none') return { value: '—', unit: f?.unit ?? '', badge: 'Tidak ada data', tone: 'neutral', dim: true };
  if (f.status === 'invalid') return { value: '—', unit: f.unit, badge: 'Tidak valid', tone: 'danger', dim: true };
  if (f.status === 'missing' || f.value === null) return { value: '—', unit: f.unit, badge: 'Sensor tidak tersedia', tone: 'neutral', dim: true };
  const value = formatNumber(f.value, f.decimals);
  if (dataState === 'stale') return { value, unit: f.unit, badge: 'Data lama', tone: 'warn', dim: true };
  return { value, unit: f.unit, badge: 'Segar', tone: valueTone(f.key, f.value), dim: false };
}

export function missingExplanation(f: FieldReading): string | null {
  if (f.status === 'missing') {
    return `Firmware mengirim null untuk ${f.label.toLowerCase()}: sensor (${f.source}) tidak merespons atau gagal validasi di firmware. Periksa kabel RS485 A/B, daya sensor, dan ID slave.`;
  }
  if (f.status === 'invalid') return `Nilai ${f.label.toLowerCase()} di luar rentang wajar, sehingga backend mengabaikannya. Kemungkinan galat bus, kalibrasi, atau skala register.`;
  return null;
}

export function relayStateView(r: RelayView): { label: string; tone: Tone; detail: string } {
  if (!r.enabled) return { label: 'Dinonaktifkan', tone: 'neutral', detail: 'Kanal ini dinonaktifkan di konfigurasi perangkat dan tidak dapat dikendalikan.' };
  const rep = r.reported;
  if (rep.state === null) return { label: 'Tidak diketahui', tone: 'neutral', detail: rep.note ?? 'Belum ada laporan status dari firmware.' };
  const mode = rep.manual === null ? '' : rep.manual ? ' · manual' : ' · otomatis';
  return {
    label: `${rep.state === 'on' ? 'ON' : 'OFF'}${mode}`,
    tone: rep.state === 'on' ? 'good' : 'neutral',
    detail: rep.note ?? `Dilaporkan firmware via ${rep.source === 'telemetry' ? 'telemetri' : 'event'} (status output, bukan sensor arus).`,
  };
}

export const COMMAND_LABEL: Record<CommandStatus, { label: string; tone: Tone }> = {
  sending: { label: 'Mengirim…', tone: 'info' },
  awaiting_ack: { label: 'Menunggu konfirmasi firmware', tone: 'info' },
  confirmed: { label: 'Diterima firmware', tone: 'info' },
  denied: { label: 'Ditolak firmware', tone: 'danger' },
  timeout: { label: 'Tidak terkonfirmasi (timeout)', tone: 'warn' },
  failed: { label: 'Gagal terkirim', tone: 'danger' },
  overridden: { label: 'Dibatalkan panel/guard', tone: 'warn' },
};

/** Separates "the firmware accepted it" from "telemetry shows the output really changed". */
export function commandView(cmd: CommandRecord): { label: string; tone: Tone } {
  if (cmd.status === 'confirmed' && cmd.verifiedAt) {
    return { label: cmd.action === 'auto' ? 'Terkonfirmasi' : `Terverifikasi · output ${cmd.action.toUpperCase()}`, tone: 'good' };
  }
  return COMMAND_LABEL[cmd.status];
}

export const isOpenCommand = (s: CommandStatus) => s === 'sending' || s === 'awaiting_ack';

/** Pure so it can be unit-tested: catches the most common iPhone setup mistakes. */
export function urlProblem(url: string): string | null {
  const u = normalizeBaseUrl(url);
  if (!u) return 'Alamat server kosong.';
  if (!/^https?:\/\/[^/\s]+/.test(u)) return 'Alamat harus diawali http:// atau https:// (contoh http://192.168.1.20:5060).';
  if (/\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(u)) return 'localhost di iPhone menunjuk ke iPhone itu sendiri. Gunakan IP LAN komputer backend, misalnya http://192.168.1.20:5060.';
  if (/\/api\/?$/.test(u)) return 'Jangan sertakan /api di akhir; aplikasi menambahkannya sendiri.';
  return null;
}
