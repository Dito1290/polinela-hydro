import { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ApiError, apiRequest } from '../api';
import { Screen } from '../components/Screen';
import { Banner, Card, Pill, SectionTitle, styles as ui } from '../components/ui';
import { formatAge, formatDateTime } from '../format';
import { useHydro } from '../state/hydro';
import { colors, radius, space } from '../theme';
import type { AlarmHistoryEntry, EventRecord } from '../types';

const EVENT_LABEL: Record<string, string> = {
  boot: 'Controller dinyalakan',
  relay: 'Relay berubah',
  guard_trip: 'Safety guard memutus relay',
  reset: 'Reset latch',
  maint: 'Mode pemeliharaan',
  alarm: 'Alarm',
  dose_start: 'Dosing dimulai',
  dose_end: 'Dosing selesai',
  dose_lock: 'Dosing dikunci',
  manual_on: 'Manual ON',
  manual_off: 'Manual OFF',
  manual_denied: 'Perintah manual ditolak',
  manual_expire: 'Override manual habis',
  manual_auto: 'Kembali ke otomatis',
  dwin_manual_on: 'Manual ON dari panel HMI',
  dwin_manual_off: 'Manual OFF dari panel HMI',
  dwin_manual_denied: 'Panel HMI ditolak',
};

type Tab = 'alarms' | 'events';

export function AlarmsScreen({ active }: { active: boolean }) {
  const { conn, alarms, link, now, refresh } = useHydro();
  const [tab, setTab] = useState<Tab>('alarms');
  const [history, setHistory] = useState<AlarmHistoryEntry[] | null>(null);
  const [events, setEvents] = useState<EventRecord[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!conn.baseUrl || !conn.token) return;
    try {
      const [h, e] = await Promise.all([
        apiRequest<{ entries: AlarmHistoryEntry[] }>(conn, '/api/alarms/history?hours=168', { timeoutMs: 10000 }),
        apiRequest<{ events: EventRecord[] }>(conn, '/api/events?hours=48', { timeoutMs: 10000 }),
      ]);
      setHistory(h.entries);
      setEvents(e.events);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Gagal memuat riwayat.');
    }
  }, [conn]);

  useEffect(() => {
    if (active) void load();
  }, [active, load]);

  return (
    <Screen title="Alarm & Event" subtitle="Dari firmware dan pemantauan backend" onRefresh={async () => void (await Promise.all([refresh(), load()]))}>
      {link.reachable === false && (
        <Banner tone="danger" icon="cloud-offline-outline" title="Backend tidak terhubung">
          Daftar alarm di bawah adalah keadaan terakhir yang diketahui, bukan kondisi sekarang.
        </Banner>
      )}

      <SectionTitle>Alarm aktif</SectionTitle>
      {alarms.length === 0 ? (
        <Card>
          <Text style={ui.muted}>{link.reachable ? 'Tidak ada alarm aktif yang dilaporkan firmware maupun backend.' : 'Status alarm tidak diketahui.'}</Text>
        </Card>
      ) : (
        alarms.map((a) => (
          <Card key={a.code} style={[s.alarm, { borderLeftColor: a.level === 'critical' ? colors.danger : colors.warn }]}>
            <View style={s.row}>
              <Pill tone={a.level === 'critical' ? 'danger' : 'warn'} label={`${a.code} · ${a.level === 'critical' ? 'Kritis' : 'Peringatan'}`} />
              <Text style={s.source}>{a.source === 'firmware' ? 'firmware' : 'backend'}</Text>
            </View>
            <Text style={s.desc}>{a.description}</Text>
            {a.detail ? <Text style={ui.muted}>{a.detail}</Text> : null}
            <Text style={s.time}>
              Sejak {formatDateTime(a.since)} ({formatAge(now - a.since)})
            </Text>
          </Card>
        ))
      )}

      <View style={s.tabs}>
        {(['alarms', 'events'] as Tab[]).map((t) => (
          <Pressable key={t} onPress={() => setTab(t)} style={[s.tab, tab === t && s.tabOn]} accessibilityRole="tab" accessibilityState={{ selected: tab === t }}>
            <Text style={[s.tabText, tab === t && s.tabTextOn]}>{t === 'alarms' ? 'Riwayat alarm (7 hari)' : 'Event firmware (48 jam)'}</Text>
          </Pressable>
        ))}
      </View>
      {error && <Banner tone="danger" icon="alert-circle-outline" title="Riwayat tidak dapat dimuat">{error}</Banner>}

      {tab === 'alarms' && history && (
        <Card style={{ gap: space.sm }}>
          {history.length === 0 && <Text style={ui.muted}>Belum ada riwayat alarm.</Text>}
          {history.slice(0, 100).map((h, i) => (
            <View key={`${h.at}-${h.code}-${i}`} style={s.histRow}>
              <Pill tone={h.state === 'clear' ? 'good' : h.level === 'critical' ? 'danger' : 'warn'} label={`${h.code} ${h.state === 'clear' ? 'pulih' : h.state === 'event' ? 'kejadian' : 'aktif'}`} />
              <View style={{ flex: 1 }}>
                <Text style={s.histText}>{h.description}</Text>
                {h.detail ? <Text style={s.histDetail}>{h.detail}</Text> : null}
                <Text style={s.time}>{formatDateTime(h.at)}</Text>
              </View>
            </View>
          ))}
        </Card>
      )}

      {tab === 'events' && events && (
        <Card style={{ gap: space.sm }}>
          {events.length === 0 && <Text style={ui.muted}>Belum ada event dari firmware.</Text>}
          {events.slice(0, 100).map((e, i) => (
            <View key={`${e.receivedAt}-${i}`} style={s.histRow}>
              <View style={{ flex: 1 }}>
                <Text style={s.histText}>
                  {EVENT_LABEL[e.kind] ?? e.kind}
                  {e.detail ? ` · ${e.detail}` : ''}
                  {e.count && e.count > 1 ? ` · ×${e.count} dalam ${(((e.lastAt ?? e.receivedAt) - e.receivedAt) / 1000).toFixed(1)} dtk` : ''}
                </Text>
                <Text style={s.time}>
                  {formatDateTime(e.receivedAt)}
                  {e.buffered ? ' · tertunda (dikirim setelah koneksi pulih, waktu kejadian sebenarnya lebih awal)' : ''}
                </Text>
              </View>
            </View>
          ))}
        </Card>
      )}
    </Screen>
  );
}

const s = StyleSheet.create({
  alarm: { borderLeftWidth: 4, gap: 6, marginBottom: space.sm },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  source: { fontSize: 11.5, color: colors.textFaint, fontWeight: '600', textTransform: 'uppercase' },
  desc: { fontSize: 15, fontWeight: '600', color: colors.text },
  time: { fontSize: 12, color: colors.textFaint },
  tabs: { flexDirection: 'row', backgroundColor: colors.surfaceAlt, borderRadius: radius.md, padding: 3, marginTop: space.xl, marginBottom: space.sm },
  tab: { flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: radius.sm },
  tabOn: { backgroundColor: colors.surface },
  tabText: { fontSize: 12.5, color: colors.textMuted, fontWeight: '600' },
  tabTextOn: { color: colors.primaryDark },
  histRow: { flexDirection: 'row', gap: space.sm, alignItems: 'flex-start' },
  histText: { fontSize: 13.5, color: colors.text },
  histDetail: { fontSize: 12, color: colors.textMuted },
});
