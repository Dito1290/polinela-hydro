import { StyleSheet, View } from 'react-native';
import { formatAge } from '../format';
import { useHydro } from '../state/hydro';
import { space } from '../theme';
import { Pill } from './ui';

/** Backend → broker → controller → data, each with its own honest state. */
export function ConnectionStrip() {
  const { link, status, dataState, dataAgeMs } = useHydro();
  const backend = link.reachable === null ? { tone: 'neutral' as const, label: 'Backend …' } : link.reachable ? { tone: 'good' as const, label: 'Backend' } : { tone: 'danger' as const, label: 'Backend putus' };
  const broker = !status || !link.reachable ? { tone: 'neutral' as const, label: 'MQTT ?' } : status.broker.connected ? { tone: 'good' as const, label: 'MQTT' } : { tone: 'danger' as const, label: 'MQTT putus' };
  const dev = !status || !link.reachable
    ? { tone: 'neutral' as const, label: 'ESP32 ?' }
    : status.device.state === 'online'
      ? { tone: 'good' as const, label: 'ESP32 online' }
      : status.device.state === 'offline'
        ? { tone: 'danger' as const, label: 'ESP32 offline' }
        : { tone: 'neutral' as const, label: 'ESP32 ?' };
  const data =
    dataState === 'none'
      ? { tone: 'neutral' as const, label: 'Belum ada data' }
      : dataState === 'stale'
        ? { tone: 'warn' as const, label: `Data lama · ${formatAge(dataAgeMs)}` }
        : { tone: 'good' as const, label: `Data ${formatAge(dataAgeMs)}` };
  return (
    <View style={s.row}>
      <Pill tone={backend.tone} icon="server-outline" label={backend.label} />
      <Pill tone={broker.tone} icon="git-network-outline" label={broker.label} />
      <Pill tone={dev.tone} icon="hardware-chip-outline" label={dev.label} />
      <Pill tone={data.tone} icon="time-outline" label={data.label} />
    </View>
  );
}

const s = StyleSheet.create({
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: space.xs + 2, marginBottom: space.md },
});
