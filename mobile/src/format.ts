const pad = (n: number) => String(n).padStart(2, '0');

export function formatClock(ms: number, withSeconds = true): string {
  const d = new Date(ms);
  const base = `${pad(d.getHours())}.${pad(d.getMinutes())}`;
  return withSeconds ? `${base}.${pad(d.getSeconds())}` : base;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

export function formatDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${formatClock(ms, false)}`;
}

export function formatAge(ms: number | null): string {
  if (ms === null) return '—';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} dtk lalu`;
  if (s < 3600) return `${Math.floor(s / 60)} mnt lalu`;
  if (s < 86400) return `${Math.floor(s / 3600)} jam lalu`;
  return `${Math.floor(s / 86400)} hari lalu`;
}

export function formatNumber(v: number, decimals: number): string {
  return v.toLocaleString('id-ID', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

export function formatDuration(ms: number): string {
  if (ms <= 0) return '—';
  if (ms < 60_000) return `${Math.round(ms / 1000)} detik`;
  return `${Math.round(ms / 60_000)} menit`;
}
