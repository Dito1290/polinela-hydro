import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, Text, View } from 'react-native';
import { colors, radius, space, toneColors } from '../theme';
import type { CardView } from '../viewmodel';
import type { IconName } from './ui';

export function MetricCard({ label, icon, view, sub }: { label: string; icon: IconName; view: CardView; sub?: string | null }) {
  const c = toneColors[view.tone];
  return (
    <View style={s.card} accessible accessibilityLabel={`${label}: ${view.value === '—' ? view.badge : `${view.value} ${view.unit}, ${view.badge}`}`}>
      <View style={s.head}>
        <Ionicons name={icon} size={16} color={colors.textMuted} />
        <Text style={s.label} numberOfLines={1}>
          {label}
        </Text>
      </View>
      <View style={s.valueRow}>
        <Text style={[s.value, view.dim && s.dim]} numberOfLines={1} adjustsFontSizeToFit>
          {view.value}
        </Text>
        {view.value !== '—' ? <Text style={s.unit}>{view.unit}</Text> : null}
      </View>
      {sub ? <Text style={s.sub}>{sub}</Text> : null}
      <View style={[s.badge, { backgroundColor: c.bg }]}>
        <View style={[s.dot, { backgroundColor: c.fg }]} />
        <Text style={[s.badgeText, { color: c.fg }]} numberOfLines={1}>
          {view.badge}
        </Text>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  card: {
    flexBasis: '47%',
    flexGrow: 1,
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    padding: space.md,
    gap: 6,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  label: { fontSize: 13, color: colors.textMuted, fontWeight: '600', flex: 1 },
  valueRow: { flexDirection: 'row', alignItems: 'baseline', gap: 4 },
  value: { fontSize: 26, fontWeight: '700', color: colors.text, fontVariant: ['tabular-nums'] },
  dim: { color: colors.textFaint },
  unit: { fontSize: 13, color: colors.textMuted, fontWeight: '600' },
  sub: { fontSize: 12, color: colors.textMuted },
  badge: { flexDirection: 'row', alignItems: 'center', gap: 5, alignSelf: 'flex-start', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  badgeText: { fontSize: 11.5, fontWeight: '600' },
});
