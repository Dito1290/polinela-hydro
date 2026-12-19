import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { ApiError, apiRequest, normalizeBaseUrl } from '../api';
import { urlProblem } from '../viewmodel';
import { Screen } from '../components/Screen';
import { Banner, Button, Card, Pill, SectionTitle, styles as ui } from '../components/ui';
import { formatAge, formatDateTime } from '../format';
import { useHydro } from '../state/hydro';
import { POLL_OPTIONS, useSettings } from '../state/settings';
import { colors, radius, space } from '../theme';
import type { StatusResponse } from '../types';

type TestResult = { ok: boolean; message: string } | null;

function Row({ label, value }: { label: string; value: string }) {
  return (
    <View style={s.row}>
      <Text style={s.rowLabel}>{label}</Text>
      <Text style={s.rowValue}>{value}</Text>
    </View>
  );
}

export function SettingsScreen() {
  const { settings, update } = useSettings();
  const { status, link, now } = useHydro();
  const [url, setUrl] = useState(settings.baseUrl);
  const [token, setToken] = useState(settings.token);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<TestResult>(null);

  useEffect(() => {
    setUrl(settings.baseUrl);
    setToken(settings.token);
  }, [settings.baseUrl, settings.token]);

  const problem = url ? urlProblem(url) : null;
  const dirty = normalizeBaseUrl(url) !== settings.baseUrl || token !== settings.token;

  const testAndSave = async () => {
    setTesting(true);
    setResult(null);
    const conn = { baseUrl: normalizeBaseUrl(url), token: token.trim() };
    try {
      await apiRequest(conn, '/api/health', { auth: false, timeoutMs: 6000 });
      const st = await apiRequest<StatusResponse>(conn, '/api/status', { timeoutMs: 8000 });
      await update({ baseUrl: conn.baseUrl, token: conn.token });
      setResult({ ok: true, message: `Terhubung sebagai ${st.role === 'operator' ? 'operator (boleh mengendalikan relay)' : 'viewer (lihat saja)'}. Broker MQTT ${st.broker.connected ? 'terhubung' : 'TIDAK terhubung'}.` });
    } catch (err) {
      const e = err instanceof ApiError ? err : new ApiError('unknown', 'Galat tidak dikenal.');
      setResult({ ok: false, message: e.code === 'network' ? `${e.message} Pastikan iPhone dan backend di jaringan WiFi yang sama dan port tidak diblokir firewall.` : e.message });
    } finally {
      setTesting(false);
    }
  };

  const hb = status?.device.heartbeat;

  return (
    <Screen title="Pengaturan" subtitle="Koneksi, asisten, dan diagnostik">
      <SectionTitle>Server backend</SectionTitle>
      <Card style={{ gap: space.sm }}>
        <Text style={s.label}>Alamat server</Text>
        <TextInput
          style={s.input}
          value={url}
          onChangeText={setUrl}
          placeholder="http://192.168.1.20:5060"
          placeholderTextColor={colors.textFaint}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          accessibilityLabel="Alamat server backend"
        />
        {problem && <Text style={[ui.muted, { color: colors.warn }]}>{problem}</Text>}
        <Text style={s.label}>Token akses</Text>
        <TextInput
          style={s.input}
          value={token}
          onChangeText={setToken}
          placeholder="APP_OPERATOR_TOKEN atau APP_VIEWER_TOKEN"
          placeholderTextColor={colors.textFaint}
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          accessibilityLabel="Token akses"
        />
        <Text style={ui.muted}>Token disimpan di keychain perangkat (SecureStore) dan tidak pernah ditampilkan atau dicatat.</Text>
        <Button label={dirty ? 'Uji & simpan' : 'Uji koneksi'} icon="pulse-outline" loading={testing} disabled={!url || !token || !!problem} onPress={() => void testAndSave()} />
        {result && (
          <Banner tone={result.ok ? 'good' : 'danger'} icon={result.ok ? 'checkmark-circle-outline' : 'close-circle-outline'} title={result.ok ? 'Berhasil' : 'Gagal'}>
            {result.message}
          </Banner>
        )}
      </Card>

      <SectionTitle>Pembaruan data</SectionTitle>
      <Card style={{ gap: space.sm }}>
        <View style={s.segment}>
          {POLL_OPTIONS.map((sec) => (
            <Pressable key={sec} onPress={() => void update({ pollSeconds: sec })} style={[s.seg, settings.pollSeconds === sec && s.segOn]} accessibilityRole="radio" accessibilityState={{ selected: settings.pollSeconds === sec }}>
              <Text style={[s.segText, settings.pollSeconds === sec && s.segTextOn]}>{sec} detik</Text>
            </Pressable>
          ))}
        </View>
        <Text style={ui.muted}>Seberapa sering aplikasi bertanya ke backend. Firmware sendiri mengirim telemetri tiap 60 detik, jadi angka sensor tidak berubah lebih cepat dari itu.</Text>
      </Card>

      <SectionTitle>Asisten AI</SectionTitle>
      <Card style={{ gap: space.xs }}>
        <Row label="Status" value={status ? (status.assistant.configured ? 'Siap' : 'GEMINI_API_KEY belum diisi di server') : '—'} />
        <Row label="Model" value={status?.assistant.model ?? '—'} />
        <Text style={ui.muted}>Kunci Gemini hanya ada di backend. Aplikasi mengirim pertanyaan ke backend, dan backend menambahkan data sensor terkini.</Text>
      </Card>

      <SectionTitle>Diagnostik</SectionTitle>
      <Card style={{ gap: space.xs }}>
        <Row label="Backend" value={link.reachable ? `terhubung · ${link.lastOkAt ? formatAge(now - link.lastOkAt) : ''}` : link.reachable === false ? `gagal · ${link.error?.message ?? ''}` : '—'} />
        <Row label="Peran token" value={status?.role ?? '—'} />
        <Row label="Broker MQTT" value={status ? `${status.broker.host}:${status.broker.port} · ${status.broker.connected ? 'terhubung' : 'terputus'}${status.broker.tls ? ' · TLS' : ' · tanpa TLS'}` : '—'} />
        {status?.broker.lastError ? <Row label="Galat broker" value={status.broker.lastError} /> : null}
        <Row label="Controller" value={status ? `${status.device.state} · ${status.device.reason}` : '—'} />
        <Row label="Telemetri terakhir" value={status?.lastTelemetryAt ? formatDateTime(status.lastTelemetryAt) : 'belum ada'} />
        {hb && (
          <>
            <Row label="RSSI WiFi" value={hb.rssi !== null ? `${hb.rssi} dBm` : '—'} />
            <Row label="Uptime" value={hb.uptimeS !== null ? `${Math.round(hb.uptimeS / 3600)} jam` : '—'} />
            <Row label="Heap bebas" value={hb.heap !== null ? `${Math.round(hb.heap / 1024)} KB` : '—'} />
            <Row label="Mode pemeliharaan" value={hb.maint === null ? '—' : hb.maint ? 'aktif' : 'mati'} />
          </>
        )}
        <Row label="Payload ditolak" value={status ? `${status.ingest.rejected}${status.ingest.lastRejection ? ` (terakhir: ${status.ingest.lastRejection.topic} · ${status.ingest.lastRejection.reason})` : ''}` : '—'} />
        {status && !status.broker.tls && (
          <View style={{ marginTop: space.sm }}>
            <Pill tone="warn" icon="lock-open-outline" label="MQTT 1883 tanpa enkripsi" />
          </View>
        )}
      </Card>

      <SectionTitle>Tentang</SectionTitle>
      <Card style={{ gap: space.xs }}>
        <Row label="Aplikasi" value="Hydro Polinela 1.0.0" />
        <Row label="Backend" value={status?.version ?? '—'} />
        <Text style={ui.muted}>
          Aplikasi ini tidak mengirim perintah langsung ke perangkat. Semua perintah divalidasi backend dan firmware ESP32. Ambang batas berasal dari konfigurasi terdokumentasi yang belum diverifikasi terhadap kode firmware.
        </Text>
      </Card>
    </Screen>
  );
}

const s = StyleSheet.create({
  label: { fontSize: 13, fontWeight: '600', color: colors.textMuted },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: space.md, minHeight: 46, fontSize: 15, color: colors.text, backgroundColor: colors.bg },
  row: { flexDirection: 'row', justifyContent: 'space-between', gap: space.md, paddingVertical: 3 },
  rowLabel: { fontSize: 13, color: colors.textMuted },
  rowValue: { fontSize: 13, color: colors.text, flexShrink: 1, textAlign: 'right' },
  segment: { flexDirection: 'row', backgroundColor: colors.surfaceAlt, borderRadius: radius.md, padding: 3 },
  seg: { flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: radius.sm },
  segOn: { backgroundColor: colors.surface },
  segText: { fontSize: 13.5, color: colors.textMuted, fontWeight: '600' },
  segTextOn: { color: colors.primaryDark },
});
