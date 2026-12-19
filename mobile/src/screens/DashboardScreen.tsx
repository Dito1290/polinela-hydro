import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { ConnectionStrip } from '../components/ConnectionStrip';
import { MetricCard } from '../components/MetricCard';
import { Screen } from '../components/Screen';
import { Banner, Button, Card, Pill, SectionTitle, styles as ui, type IconName } from '../components/ui';
import { formatDateTime, formatNumber } from '../format';
import { useHydro } from '../state/hydro';
import { useSettings } from '../state/settings';
import { colors, space, toneColors } from '../theme';
import type { FieldKey } from '../types';
import { COMMAND_LABEL, dashboardState, fieldCard, relayStateView } from '../viewmodel';

const CARDS: { key: FieldKey; icon: IconName }[] = [
  { key: 'air_t', icon: 'thermometer-outline' },
  { key: 'air_rh', icon: 'water-outline' },
  { key: 'ec', icon: 'flash-outline' },
  { key: 'tds', icon: 'beaker-outline' },
  { key: 'ph', icon: 'flask-outline' },
  { key: 'water_t', icon: 'thermometer' },
  { key: 'level_pct', icon: 'cube-outline' },
  { key: 'lux', icon: 'sunny-outline' },
];

const DOSE_LABEL: Record<string, string> = { idle: 'Siaga', dosing: 'Sedang dosing', mixing: 'Pengadukan', locked: 'Terkunci' };

export function DashboardScreen({ onNavigate }: { onNavigate: (tab: 'equipment' | 'alarms' | 'settings' | 'sensors') => void }) {
  const { configured } = useSettings();
  const { status, latest, relays, alarms, link, dataState, refresh } = useHydro();
  const state = dashboardState({ configured, reachable: link.reachable, errorMessage: link.error?.message ?? null, status, latest, dataState });
  const field = (k: FieldKey) => latest?.fields.find((f) => f.key === k);
  const dist = field('dist_mm');

  return (
    <Screen title="Hydro Polinela" subtitle="Greenhouse hidroponik · pemantauan operasional" onRefresh={refresh}>
      <ConnectionStrip />
      {state.kind !== 'live' && (
        <Banner tone={state.tone} icon={state.kind === 'loading' ? 'hourglass-outline' : state.kind === 'unconfigured' ? 'settings-outline' : 'alert-circle-outline'} title={state.title}>
          {state.message}
        </Banner>
      )}
      {state.kind === 'unconfigured' && <Button label="Buka Pengaturan" icon="settings-outline" onPress={() => onNavigate('settings')} />}

      {alarms.length > 0 && (
        <Pressable onPress={() => onNavigate('alarms')} accessibilityRole="button" accessibilityLabel={`${alarms.length} alarm aktif, buka daftar alarm`}>
          <Card style={[s.alarmCard, { borderColor: alarms.some((a) => a.level === 'critical') ? colors.danger : colors.warn }]}>
            <View style={s.rowBetween}>
              <Text style={s.alarmTitle}>{alarms.length} alarm aktif</Text>
              <Ionicons name="chevron-forward" size={18} color={colors.textMuted} />
            </View>
            {alarms.slice(0, 3).map((a) => (
              <View key={a.code} style={s.alarmRow}>
                <Pill tone={a.level === 'critical' ? 'danger' : 'warn'} label={a.code} />
                <Text style={s.alarmText} numberOfLines={2}>
                  {a.description}
                </Text>
              </View>
            ))}
          </Card>
        </Pressable>
      )}

      {latest && (
        <>
          <SectionTitle right={latest.receivedAt ? <Text style={ui.muted}>{formatDateTime(latest.receivedAt)}</Text> : null}>Kondisi terkini</SectionTitle>
          <View style={s.grid}>
            {CARDS.map(({ key, icon }) => {
              const f = field(key);
              const sub =
                key === 'level_pct' && dist?.value != null
                  ? `jarak ${formatNumber(dist.value, 0)} mm`
                  : key === 'tds'
                    ? 'dihitung dari EC × 0,5'
                    : null;
              return <MetricCard key={key} label={f?.label ?? key} icon={icon} view={fieldCard(f, dataState)} sub={sub} />;
            })}
          </View>

          {latest.dose && (
            <>
              <SectionTitle>Dosing nutrisi (firmware)</SectionTitle>
              <Card>
                <View style={s.rowBetween}>
                  <Text style={s.big}>{DOSE_LABEL[latest.dose.state] ?? latest.dose.state}</Text>
                  <Pill tone={latest.dose.state === 'locked' ? 'danger' : dataState === 'fresh' ? 'info' : 'warn'} label={dataState === 'fresh' ? 'dari telemetri' : 'data lama'} />
                </View>
                <Text style={ui.muted}>Dosis tercatat firmware: {latest.dose.count ?? '—'} (batas 12 per 24 jam)</Text>
                {latest.dose.lock ? <Text style={[ui.muted, { color: colors.danger }]}>Alasan kunci: {latest.dose.lock}</Text> : null}
              </Card>
            </>
          )}
        </>
      )}

      {relays && (
        <>
          <SectionTitle right={<Button label="Kelola" variant="ghost" onPress={() => onNavigate('equipment')} />}>Peralatan</SectionTitle>
          <Card style={{ gap: space.sm }}>
            {relays.relays.map((r) => {
              const v = relayStateView(r);
              const pending = r.pendingCommand ? COMMAND_LABEL[r.pendingCommand.status] : null;
              return (
                <View key={r.channel} style={s.relayRow}>
                  <Text style={[s.relayName, !r.enabled && { color: colors.textFaint }]}>{r.label}</Text>
                  <View style={{ alignItems: 'flex-end', gap: 2 }}>
                    <Pill tone={v.tone} label={v.label} />
                    {pending ? <Text style={[s.pending, { color: toneColors[pending.tone].fg }]}>{pending.label}</Text> : null}
                  </View>
                </View>
              );
            })}
            <Text style={ui.muted}>Status adalah output yang dilaporkan firmware, bukan pengukuran arus.</Text>
          </Card>
        </>
      )}
    </Screen>
  );
}

const s = StyleSheet.create({
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: space.sm },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  alarmCard: { borderWidth: 1.5, gap: space.sm, marginBottom: space.sm },
  alarmTitle: { fontSize: 16, fontWeight: '700', color: colors.text },
  alarmRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  alarmText: { flex: 1, fontSize: 13, color: colors.text },
  big: { fontSize: 18, fontWeight: '700', color: colors.text },
  relayRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 4 },
  relayName: { fontSize: 15, fontWeight: '600', color: colors.text },
  pending: { fontSize: 11.5, fontWeight: '600' },
});
