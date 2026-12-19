import { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ApiError, apiRequest } from '../api';
import { LineChart } from '../components/LineChart';
import { Screen } from '../components/Screen';
import { Banner, Card, Pill, SectionTitle, styles as ui } from '../components/ui';
import { formatDateTime, formatNumber } from '../format';
import { useHydro } from '../state/hydro';
import { colors, radius, space } from '../theme';
import type { FieldKey, HistoryResponse, SummaryResponse } from '../types';
import { fieldCard, missingExplanation } from '../viewmodel';

const RANGES = [
  { hours: 6, label: '6 jam' },
  { hours: 24, label: '24 jam' },
  { hours: 168, label: '7 hari' },
];

/** Firmware publishes every 60 s; a gap of 3 intervals breaks the line instead of interpolating. */
const GAP_MS = 180_000;

export function SensorsScreen({ active }: { active: boolean }) {
  const { conn, latest, dataState, status, refresh } = useHydro();
  const [hours, setHours] = useState(24);
  const [history, setHistory] = useState<HistoryResponse | null>(null);
  const [summary, setSummary] = useState<SummaryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    if (!conn.baseUrl || !conn.token) return;
    setLoading(true);
    try {
      const [h, sm] = await Promise.all([
        apiRequest<HistoryResponse>(conn, `/api/telemetry/history?hours=${hours}`, { timeoutMs: 15000 }),
        apiRequest<SummaryResponse>(conn, `/api/reports/summary?hours=${hours}`, { timeoutMs: 15000 }),
      ]);
      setHistory(h);
      setSummary(sm);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Gagal memuat riwayat.');
    } finally {
      setLoading(false);
    }
  }, [conn, hours]);

  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  const end = history ? Date.now() : 0;
  const start = end - hours * 3600_000;
  const series = (key: FieldKey) => (history?.points ?? []).map((p) => ({ t: p.t, v: p.v[key] ?? null }));
  const bus = status?.device.heartbeat?.busErrPct;

  return (
    <Screen title="Sensor" subtitle="Pembacaan, kesegaran data, dan riwayat" onRefresh={async () => void (await Promise.all([refresh(), load()]))}>
      <View style={s.ranges} accessibilityRole="radiogroup">
        {RANGES.map((r) => (
          <Pressable
            key={r.hours}
            onPress={() => setHours(r.hours)}
            style={[s.range, hours === r.hours && s.rangeOn]}
            accessibilityRole="radio"
            accessibilityState={{ selected: hours === r.hours }}
          >
            <Text style={[s.rangeText, hours === r.hours && s.rangeTextOn]}>{r.label}</Text>
          </Pressable>
        ))}
      </View>

      {error && <Banner tone="danger" icon="cloud-offline-outline" title="Riwayat tidak dapat dimuat">{error}</Banner>}
      {!latest && !error && <Text style={ui.muted}>{loading ? 'Memuat…' : 'Belum terhubung ke backend.'}</Text>}
      {latest && dataState === 'none' && (
        <Banner tone="neutral" icon="hourglass-outline" title="Belum ada telemetri">
          Backend belum menerima telemetri. Kartu di bawah kosong karena memang tidak ada data, bukan karena nilainya nol.
        </Banner>
      )}

      {bus != null && (
        <Card style={{ marginBottom: space.sm }}>
          <View style={s.rowBetween}>
            <Text style={s.fieldLabel}>Bus RS485 (Modbus 9600 8N1)</Text>
            <Pill tone={bus > 5 ? 'warn' : 'good'} label={`galat ${formatNumber(bus, 2)}%`} />
          </View>
          <Text style={ui.muted}>
            {status?.device.heartbeat?.busErr ?? '—'} galat dari {status?.device.heartbeat?.busTx ?? '—'} transaksi (heartbeat firmware). Di atas 5% memicu peringatan W15.
          </Text>
        </Card>
      )}

      {latest?.diagnostics.map((d) => (
        <Banner key={d.code + d.field} tone="warn" icon="construct-outline" title="Diagnostik">
          {d.message}
        </Banner>
      ))}

      {latest?.fields.map((f) => {
        const view = fieldCard(f, dataState);
        const why = dataState !== 'none' ? missingExplanation(f) : null;
        const pts = series(f.key);
        return (
          <Card key={f.key} style={s.fieldCard}>
            <View style={s.rowBetween}>
              <View style={{ flex: 1 }}>
                <Text style={s.fieldLabel}>{f.label}</Text>
                <Text style={s.source}>{f.source}</Text>
              </View>
              <Pill tone={view.tone} label={view.badge} />
            </View>
            {why && <Text style={[ui.muted, { marginTop: space.sm }]}>{why}</Text>}
            {history && pts.some((p) => p.v !== null) ? (
              <View style={{ marginTop: space.sm }}>
                <LineChart points={pts} startT={start} endT={end} gapMs={GAP_MS} formatY={(v) => `${formatNumber(v, f.decimals)} ${f.unit}`} />
              </View>
            ) : (
              <Text style={[ui.muted, { marginTop: space.sm }]}>
                {view.value !== '—' ? `${view.value} ${view.unit} · ` : ''}
                {history ? 'Tidak ada riwayat pada rentang ini.' : ''}
              </Text>
            )}
          </Card>
        );
      })}

      {summary && (
        <>
          <SectionTitle>Ringkasan {RANGES.find((r) => r.hours === hours)?.label}</SectionTitle>
          <Card style={{ gap: space.sm }}>
            <Text style={ui.muted}>
              {formatDateTime(summary.from)} – {formatDateTime(summary.to)} · {summary.readings} pembacaan · cakupan {formatNumber(summary.coveragePct, 0)}% dari interval 60 detik
            </Text>
            {latest?.fields.map((f) => {
              const st = summary.fields[f.key];
              return (
                <View key={f.key} style={s.sumRow}>
                  <Text style={s.sumLabel}>{f.label}</Text>
                  <Text style={s.sumVal}>
                    {st
                      ? `${formatNumber(st.min, f.decimals)}–${formatNumber(st.max, f.decimals)} · rata ${formatNumber(st.avg, f.decimals)} ${f.unit}`
                      : 'tidak ada data'}
                  </Text>
                </View>
              );
            })}
            <View style={s.divider} />
            <Text style={s.sumLine}>
              Alarm: {summary.alarms.critical} kritis, {summary.alarms.warning} peringatan{summary.alarms.codes.length ? ` (${summary.alarms.codes.join(', ')})` : ''}
            </Text>
            <Text style={s.sumLine}>
              Dosing dimulai {summary.dosing.doseStarts}× · terkunci {summary.dosing.locks}× · guard trip {summary.guardTrips.length}×
            </Text>
            <Text style={s.sumLine}>
              Perintah relay: {summary.commands.total}
              {Object.entries(summary.commands.byStatus)
                .map(([k, n]) => ` · ${k} ${n}`)
                .join('')}
            </Text>
          </Card>
        </>
      )}
    </Screen>
  );
}

const s = StyleSheet.create({
  ranges: { flexDirection: 'row', backgroundColor: colors.surfaceAlt, borderRadius: radius.md, padding: 3, marginBottom: space.md },
  range: { flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: radius.sm },
  rangeOn: { backgroundColor: colors.surface },
  rangeText: { fontSize: 13.5, color: colors.textMuted, fontWeight: '600' },
  rangeTextOn: { color: colors.primaryDark },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm },
  fieldCard: { marginBottom: space.sm },
  fieldLabel: { fontSize: 15, fontWeight: '700', color: colors.text },
  source: { fontSize: 11.5, color: colors.textFaint, marginTop: 1 },
  sumRow: { flexDirection: 'row', justifyContent: 'space-between', gap: space.sm },
  sumLabel: { fontSize: 13, color: colors.textMuted, flexShrink: 0 },
  sumVal: { fontSize: 13, color: colors.text, flexShrink: 1, textAlign: 'right' },
  sumLine: { fontSize: 13, color: colors.text },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border },
});
