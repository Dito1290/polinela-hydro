import { useCallback, useEffect, useState } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';
import { apiRequest } from '../api';
import { Screen } from '../components/Screen';
import { Banner, Button, Card, Pill, SectionTitle, styles as ui } from '../components/ui';
import { formatAge, formatDateTime, formatDuration } from '../format';
import { useHydro, type CommandUi } from '../state/hydro';
import { colors, space } from '../theme';
import type { CommandRecord, RelayView } from '../types';
import { commandView, isOpenCommand, relayStateView } from '../viewmodel';

function confirm(title: string, message: string, ok: string, onOk: () => void) {
  Alert.alert(title, message, [
    { text: 'Batal', style: 'cancel' },
    { text: ok, style: 'destructive', onPress: onOk },
  ]);
}

function CommandLine({ ui: u, fallback, now }: { ui: CommandUi | undefined; fallback: CommandRecord | null; now: number }) {
  if (u?.submitting) return <Pill tone="info" icon="hourglass-outline" label="Mengirim ke backend…" />;
  if (u?.error) return <Text style={[s.cmdText, { color: colors.danger }]}>{u.error}</Text>;
  const cmd = u?.command ?? fallback;
  if (!cmd) return null;
  const meta = commandView(cmd);
  return (
    <View style={{ gap: 4 }}>
      <View style={s.row}>
        <Pill tone={meta.tone} label={`"${cmd.payload}" · ${meta.label}`} />
        <Text style={s.cmdAge}>{formatAge(now - cmd.requestedAt)}</Text>
      </View>
      {cmd.evidence ? <Text style={s.cmdText}>Bukti: {cmd.evidence}</Text> : null}
      {cmd.error ? <Text style={s.cmdText}>{cmd.error}</Text> : null}
      {isOpenCommand(cmd.status) ? <Text style={s.cmdText}>Broker sudah menerima perintah; menunggu event atau telemetri dari firmware.</Text> : null}
    </View>
  );
}

function RelayCard({ r }: { r: RelayView }) {
  const { relays, commandUi, sendRelay, now } = useHydro();
  const v = relayStateView(r);
  const u = commandUi[r.channel];
  const busy = !!u?.submitting || !!r.pendingCommand || (!!u?.command && isOpenCommand(u.command.status));
  const canControl = !!relays?.canControl && r.enabled;
  const ready = !!relays?.deviceReady;
  // The backend refuses this anyway; disabling the button stops the operator from making the relay chatter.
  const lock = r.lockout && r.lockout.until > now ? r.lockout : null;
  const locked = (action: 'on' | 'off') => lock?.action === action;

  const ask = (action: 'on' | 'off') => {
    const limit = formatDuration(r.maxOnMs);
    confirm(
      `${action === 'on' ? 'Nyalakan' : 'Matikan'} ${r.label}?`,
      action === 'on'
        ? `Perintah r${r.channel}on dikirim ke controller. Firmware memutus otomatis setelah maksimal ${limit} dan dapat menolak perintah bila interlock aktif.`
        : `Perintah r${r.channel}off dikirim ke controller.`,
      action === 'on' ? 'Nyalakan' : 'Matikan',
      () => void sendRelay(r.channel, action),
    );
  };

  return (
    <Card style={[s.card, !r.enabled && { opacity: 0.7 }]}>
      <View style={s.rowBetween}>
        <View style={{ flex: 1 }}>
          <Text style={s.name}>
            K{r.channel} · {r.label}
          </Text>
          <Text style={ui.muted}>{r.enabled ? `Batas durasi firmware ${formatDuration(r.maxOnMs)}` : 'Dinonaktifkan di konfigurasi'}</Text>
        </View>
        <Pill tone={v.tone} label={v.label} />
      </View>
      <Text style={[ui.muted, { marginTop: space.sm }]}>
        {v.detail}
        {r.reported.at ? ` · ${formatDateTime(r.reported.at)}` : ''}
      </Text>
      <View style={{ marginTop: space.sm }}>
        <CommandLine ui={u} fallback={r.pendingCommand ?? r.lastCommand} now={now} />
      </View>
      {lock && (
        <View style={s.lock}>
          <Text style={s.lockText}>
            {lock.action.toUpperCase()} dikunci ±{Math.max(1, Math.ceil((lock.until - now) / 1000))} detik: {lock.message}
          </Text>
        </View>
      )}
      {r.enabled && (
        <View style={[s.row, { marginTop: space.md }]}>
          <Button label="ON" icon="power" style={{ flex: 1 }} disabled={!canControl || !ready || busy || locked('on')} onPress={() => ask('on')} />
          <Button label="OFF" variant="secondary" style={{ flex: 1 }} disabled={!canControl || !ready || busy || locked('off')} onPress={() => ask('off')} />
        </View>
      )}
    </Card>
  );
}

export function EquipmentScreen({ active }: { active: boolean }) {
  const { conn, relays, refresh, sendAuto, commandUi, now } = useHydro();
  const [history, setHistory] = useState<CommandRecord[] | null>(null);

  const loadHistory = useCallback(async () => {
    if (!conn.baseUrl || !conn.token) return;
    try {
      const res = await apiRequest<{ commands: CommandRecord[] }>(conn, '/api/commands?hours=168', { timeoutMs: 10000 });
      setHistory(res.commands);
    } catch {
      setHistory(null);
    }
  }, [conn]);

  useEffect(() => {
    if (active) void loadHistory();
  }, [active, loadHistory, commandUi]);

  const autoUi = commandUi[0];
  const autoBusy = !!autoUi?.submitting || (!!autoUi?.command && isOpenCommand(autoUi.command.status));

  return (
    <Screen title="Peralatan" subtitle="Relay aktuator dengan konfirmasi firmware" onRefresh={async () => void (await Promise.all([refresh(), loadHistory()]))}>
      {!relays && <Text style={ui.muted}>Belum terhubung ke backend.</Text>}
      {relays && !relays.canControl && (
        <Banner tone="info" icon="eye-outline" title="Mode lihat saja">
          Token ini hanya untuk melihat. Perintah relay membutuhkan token operator.
        </Banner>
      )}
      {relays && relays.canControl && !relays.deviceReady && (
        <Banner tone="warn" icon="hardware-chip-outline" title="Kontrol dinonaktifkan">
          Controller offline atau telemetri sudah lama, sehingga hasil perintah tidak bisa diverifikasi.
        </Banner>
      )}
      <Banner tone="neutral" icon="shield-checkmark-outline" title="Firmware tetap pemegang keselamatan">
        Batas durasi, kunci pompa saat level kritis, dan aturan dosing dijalankan di ESP32. Backend juga menolak perintah yang melanggar interlock. Status "terkonfirmasi" hanya muncul setelah ada event atau telemetri dari firmware.
      </Banner>

      {relays?.relays.map((r) => <RelayCard key={r.channel} r={r} />)}

      {relays?.canControl && (
        <Card style={s.card}>
          <Text style={s.name}>Kembali ke kendali otomatis</Text>
          <Text style={ui.muted}>Mengirim perintah "auto": semua override manual dilepas dan firmware kembali mengatur relay sesuai ambang.</Text>
          <View style={{ marginTop: space.sm }}>
            <CommandLine ui={autoUi} fallback={null} now={now} />
          </View>
          <Button
            label="Kembalikan ke otomatis"
            icon="sync-outline"
            variant="secondary"
            style={{ marginTop: space.md }}
            disabled={!relays.deviceReady || autoBusy}
            onPress={() => confirm('Kembalikan ke otomatis?', 'Firmware dapat langsung menyalakan relay lagi sesuai ambang otomatis.', 'Kirim', () => void sendAuto())}
          />
        </Card>
      )}

      {history && (
        <>
          <SectionTitle>Riwayat perintah (7 hari)</SectionTitle>
          <Card style={{ gap: space.sm }}>
            {history.length === 0 && <Text style={ui.muted}>Belum ada perintah.</Text>}
            {history.slice(0, 20).map((c) => {
              const meta = commandView(c);
              return (
                <View key={c.id} style={s.rowBetween}>
                  <Text style={s.histText}>
                    {formatDateTime(c.requestedAt)} · {c.payload}
                  </Text>
                  <Pill tone={meta.tone} label={meta.label} />
                </View>
              );
            })}
          </Card>
        </>
      )}
    </Screen>
  );
}

const s = StyleSheet.create({
  card: { marginBottom: space.sm },
  row: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: space.sm },
  name: { fontSize: 16, fontWeight: '700', color: colors.text },
  cmdText: { fontSize: 12.5, color: colors.textMuted, lineHeight: 17 },
  cmdAge: { fontSize: 12, color: colors.textFaint },
  histText: { fontSize: 13, color: colors.text, flex: 1 },
  lock: { marginTop: space.sm, padding: space.sm, borderRadius: 8, backgroundColor: colors.warnSoft },
  lockText: { fontSize: 12.5, color: colors.warn, lineHeight: 17 },
});
