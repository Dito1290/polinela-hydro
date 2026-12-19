import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors } from '../theme';
import type { IconName } from './ui';

export type TabKey = 'dashboard' | 'sensors' | 'equipment' | 'alarms' | 'assistant' | 'settings';

const TABS: { key: TabKey; label: string; icon: IconName; iconActive: IconName }[] = [
  { key: 'dashboard', label: 'Dasbor', icon: 'home-outline', iconActive: 'home' },
  { key: 'sensors', label: 'Sensor', icon: 'stats-chart-outline', iconActive: 'stats-chart' },
  { key: 'equipment', label: 'Peralatan', icon: 'toggle-outline', iconActive: 'toggle' },
  { key: 'alarms', label: 'Alarm', icon: 'notifications-outline', iconActive: 'notifications' },
  { key: 'assistant', label: 'Asisten', icon: 'chatbubbles-outline', iconActive: 'chatbubbles' },
  { key: 'settings', label: 'Atur', icon: 'settings-outline', iconActive: 'settings' },
];

export function TabBar({ active, onChange, badges }: { active: TabKey; onChange: (k: TabKey) => void; badges?: Partial<Record<TabKey, { count: number; critical: boolean }>> }) {
  const insets = useSafeAreaInsets();
  return (
    <View style={[s.bar, { paddingBottom: Math.max(insets.bottom, 8) }]} accessibilityRole="tablist">
      {TABS.map((t) => {
        const on = t.key === active;
        const badge = badges?.[t.key];
        return (
          <Pressable
            key={t.key}
            onPress={() => onChange(t.key)}
            style={s.tab}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            accessibilityLabel={badge?.count ? `${t.label}, ${badge.count} aktif` : t.label}
          >
            <View>
              <Ionicons name={on ? t.iconActive : t.icon} size={22} color={on ? colors.primary : colors.textFaint} />
              {badge && badge.count > 0 ? (
                <View style={[s.badge, { backgroundColor: badge.critical ? colors.danger : colors.warn }]}>
                  <Text style={s.badgeText}>{badge.count > 9 ? '9+' : badge.count}</Text>
                </View>
              ) : null}
            </View>
            <Text numberOfLines={1} style={[s.label, { color: on ? colors.primaryDark : colors.textFaint, fontWeight: on ? '700' : '500' }]}>
              {t.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const s = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    paddingTop: 6,
  },
  tab: { flex: 1, alignItems: 'center', justifyContent: 'center', minHeight: 52, gap: 2 },
  label: { fontSize: 10.5 },
  badge: { position: 'absolute', top: -4, right: -10, minWidth: 16, height: 16, borderRadius: 8, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 3 },
  badgeText: { color: '#FFFFFF', fontSize: 10, fontWeight: '700' },
});
