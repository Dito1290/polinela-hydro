import { useState, type ReactNode } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { colors, space } from '../theme';

export function Screen({ title, subtitle, right, onRefresh, children }: { title: string; subtitle?: string; right?: ReactNode; onRefresh?: () => Promise<void>; children: ReactNode }) {
  const [refreshing, setRefreshing] = useState(false);
  const pull = onRefresh
    ? async () => {
        setRefreshing(true);
        try {
          await onRefresh();
        } finally {
          setRefreshing(false);
        }
      }
    : undefined;
  return (
    <ScrollView
      style={s.fill}
      contentContainerStyle={s.content}
      keyboardShouldPersistTaps="handled"
      refreshControl={pull ? <RefreshControl refreshing={refreshing} onRefresh={pull} tintColor={colors.primary} /> : undefined}
    >
      <View style={s.header}>
        <View style={{ flex: 1 }}>
          <Text style={s.title} accessibilityRole="header">
            {title}
          </Text>
          {subtitle ? <Text style={s.subtitle}>{subtitle}</Text> : null}
        </View>
        {right}
      </View>
      {children}
    </ScrollView>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  content: { padding: space.lg, paddingBottom: space.xl * 2 },
  header: { flexDirection: 'row', alignItems: 'center', marginBottom: space.md },
  title: { fontSize: 24, fontWeight: '800', color: colors.text },
  subtitle: { fontSize: 13, color: colors.textMuted, marginTop: 2 },
});
