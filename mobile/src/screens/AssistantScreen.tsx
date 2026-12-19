import { Ionicons } from '@expo/vector-icons';
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  useAudioRecorderState,
  type RecordingOptions,
} from 'expo-audio';
import { File } from 'expo-file-system';
import * as Speech from 'expo-speech';
import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Linking, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, View } from 'react-native';
import { ApiError, apiRequest } from '../api';
import { streamChat } from '../stream';
import { historyFor, SUGGESTIONS } from '../chat';
import { Markdown } from '../components/Markdown';
import { Banner, Button, Pill, styles as ui } from '../components/ui';
import { formatClock } from '../format';
import { useHydro } from '../state/hydro';
import { useSettings } from '../state/settings';
import { colors, radius, space } from '../theme';
import type { ChatMessage, Freshness } from '../types';
import { chunkForSpeech, cleanForSpeech, takeSpeakable } from '../voice';

// Mono 16 kHz AAC keeps a 30 s question around 120 kB, well under the backend's upload limit.
const RECORDING: RecordingOptions = { ...RecordingPresets.HIGH_QUALITY, numberOfChannels: 1, sampleRate: 16000, bitRate: 32000 };
const MAX_RECORD_MS = 30_000;
const MIN_RECORD_MS = 700;

type Phase = 'idle' | 'recording' | 'transcribing' | 'thinking';

const DATA_LABEL: Record<Freshness, string> = { fresh: 'data segar', stale: 'data lama', none: 'tanpa data sensor' };
let seq = 0;
const newId = () => `${Date.now()}-${seq++}`;

export function AssistantScreen({ active, onOpenSettings }: { active: boolean; onOpenSettings: () => void }) {
  const { conn, status } = useHydro();
  const { settings, update } = useSettings();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [voiceError, setVoiceError] = useState<{ text: string; openSettings?: boolean } | null>(null);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [hasIndonesianVoice, setHasIndonesianVoice] = useState<boolean | null>(null);
  const recorder = useAudioRecorder(RECORDING);
  const recState = useAudioRecorderState(recorder, 250);
  const autoStop = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  // Read through a ref so the auto-stop timer sees the current conversation.
  const messagesRef = useRef<ChatMessage[]>([]);
  messagesRef.current = messages;
  // Utterances queued in the TTS engine, and the streaming answer (if any) whose sentences are still being spoken.
  const queued = useRef(0);
  const liveSpeech = useRef<string | null>(null);
  const inflight = useRef<AbortController | null>(null);
  const configured = !!conn.baseUrl && !!conn.token;
  const busy = phase !== 'idle';

  useEffect(() => {
    Speech.getAvailableVoicesAsync()
      .then((v) => setHasIndonesianVoice(v.length === 0 ? null : v.some((x) => x.language?.toLowerCase().startsWith('id'))))
      .catch(() => setHasIndonesianVoice(null));
  }, []);

  const stopSpeaking = useCallback(() => {
    liveSpeech.current = null;
    queued.current = 0;
    void Speech.stop();
    setSpeakingId(null);
  }, []);

  // Stop talking when the operator leaves the assistant tab.
  useEffect(() => {
    if (!active) stopSpeaking();
  }, [active, stopSpeaking]);

  /** Queue text behind whatever is already being spoken (the TTS engine plays utterances in order). */
  const enqueueSpeech = useCallback((id: string, text: string) => {
    const chunks = chunkForSpeech(cleanForSpeech(text), Math.min(Speech.maxSpeechInputLength || 3000, 3000));
    if (!chunks.length) return;
    setSpeakingId(id);
    for (const c of chunks) {
      queued.current++;
      const done = () => {
        queued.current = Math.max(0, queued.current - 1);
        if (queued.current === 0 && liveSpeech.current !== id) setSpeakingId((cur) => (cur === id ? null : cur));
      };
      Speech.speak(c, { language: 'id-ID', rate: 1.0, onDone: done, onError: done, onStopped: done });
    }
  }, []);

  /** Replay a whole answer from the start. */
  const speak = useCallback(
    (m: ChatMessage) => {
      stopSpeaking();
      enqueueSpeech(m.id, m.text);
    },
    [enqueueSpeech, stopSpeaking],
  );

  const ask = useCallback(
    async (text: string, source: 'voice' | 'text', prior: ChatMessage[] = messagesRef.current) => {
      const question = text.trim();
      if (!question || !configured) return;
      stopSpeaking();
      inflight.current?.abort();
      const ctrl = new AbortController();
      inflight.current = ctrl;
      const user: ChatMessage = { id: newId(), role: 'user', text: question, at: Date.now(), source };
      const replyId = newId();
      const patch = (p: Partial<ChatMessage>) => setMessages((prev) => prev.map((m) => (m.id === replyId ? { ...m, ...p } : m)));
      setMessages([...prior, user, { id: replyId, role: 'model', text: '', at: Date.now(), pending: true }]);
      setInput('');
      setPhase('thinking');
      if (settings.autoSpeak) liveSpeech.current = replyId;
      let answer = '';
      let unspoken = '';
      let cutOff: ChatMessage['error'];
      try {
        await streamChat(
          conn,
          { message: question, history: historyFor(prior) },
          (ev) => {
            if (ev.type === 'delta') {
              answer += ev.text;
              patch({ text: answer });
              if (liveSpeech.current === replyId) {
                // Start speaking as soon as the first sentence is complete instead of after the whole answer.
                const { ready, rest } = takeSpeakable(unspoken + ev.text);
                unspoken = rest;
                if (ready.trim()) enqueueSpeech(replyId, ready);
              }
            } else if (ev.type === 'done') {
              patch({ meta: { model: ev.model, dataState: ev.context.dataState, truncated: ev.truncated } });
            } else {
              cutOff = { message: ev.message, retryable: ev.retryable };
            }
          },
          { timeoutMs: 75_000, signal: ctrl.signal },
        );
        if (liveSpeech.current === replyId && unspoken.trim()) enqueueSpeech(replyId, unspoken);
        patch({ text: answer.trim(), pending: false, error: cutOff });
      } catch (err) {
        if (ctrl.signal.aborted) return; // replaced by a newer question or "Baru"
        const e = err instanceof ApiError ? err : new ApiError('unknown', 'Galat tidak dikenal.');
        const wait = e.retryAfterSec ? ` Coba lagi dalam ±${e.retryAfterSec} detik.` : '';
        const message = answer ? `Jawaban terputus: ${e.message}` : e.message + wait;
        patch({ text: answer.trim(), pending: false, error: { message, retryable: e.retryable ?? (e.code === 'timeout' || e.code === 'network') } });
      } finally {
        if (liveSpeech.current === replyId) {
          liveSpeech.current = null;
          if (queued.current === 0) setSpeakingId((cur) => (cur === replyId ? null : cur));
        }
        if (inflight.current === ctrl) {
          inflight.current = null;
          setPhase('idle');
        }
        setTimeout(() => scroll.current?.scrollToEnd({ animated: true }), 50);
      }
    },
    [conn, configured, settings.autoSpeak, enqueueSpeech, stopSpeaking],
  );

  /** Retry the question whose answer failed, dropping the failed pair. */
  const retry = (failedIndex: number) => {
    const q = messages[failedIndex - 1];
    if (q?.role === 'user') void ask(q.text, q.source ?? 'text', messages.slice(0, failedIndex - 1));
  };

  const finishRecording = useCallback(
    async (discard = false) => {
      if (autoStop.current) clearTimeout(autoStop.current);
      autoStop.current = null;
      const duration = recorder.currentTime * 1000;
      try {
        await recorder.stop();
      } catch {
        // Already stopped.
      }
      // Leave record mode so the spoken answer plays through the loudspeaker at full volume (iOS).
      await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }).catch(() => {});
      if (discard) {
        setPhase('idle');
        return;
      }
      const uri = recorder.uri;
      if (!uri || duration < MIN_RECORD_MS) {
        setPhase('idle');
        setVoiceError({ text: 'Rekaman terlalu singkat. Tekan mikrofon, bicara, lalu tekan lagi untuk mengirim.' });
        return;
      }
      setPhase('transcribing');
      try {
        const audioBase64 = await new File(uri).base64();
        const res = await apiRequest<{ text: string }>(conn, '/api/assistant/transcribe', {
          method: 'POST',
          body: { audioBase64, mimeType: 'audio/mp4' },
          timeoutMs: 45000,
        });
        setPhase('idle');
        await ask(res.text, 'voice');
      } catch (err) {
        setPhase('idle');
        setVoiceError({ text: `${err instanceof ApiError ? err.message : 'Transkripsi gagal.'} Anda tetap bisa mengetik pertanyaan.` });
      }
    },
    [recorder, conn, ask],
  );

  const startRecording = useCallback(async () => {
    setVoiceError(null);
    stopSpeaking();
    if (!configured) {
      setVoiceError({ text: 'Server belum diatur. Buka Pengaturan untuk mengisi alamat server dan token.' });
      return;
    }
    try {
      const perm = await requestRecordingPermissionsAsync();
      if (!perm.granted) {
        setVoiceError({
          text: perm.canAskAgain
            ? 'Izin mikrofon ditolak. Tekan mikrofon lagi untuk memberi izin, atau ketik pertanyaan.'
            : 'Izin mikrofon ditolak permanen. Aktifkan di Pengaturan iPhone, atau ketik pertanyaan.',
          openSettings: !perm.canAskAgain,
        });
        return;
      }
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync();
      recorder.record();
      setPhase('recording');
      autoStop.current = setTimeout(() => void finishRecording(), MAX_RECORD_MS);
    } catch {
      setPhase('idle');
      await setAudioModeAsync({ allowsRecording: false }).catch(() => {});
      setVoiceError({ text: 'Mikrofon tidak dapat digunakan saat ini. Silakan ketik pertanyaan.' });
    }
  }, [configured, recorder, finishRecording, stopSpeaking]);

  useEffect(
    () => () => {
      if (autoStop.current) clearTimeout(autoStop.current);
      inflight.current?.abort();
      void Speech.stop();
    },
    [],
  );

  const onMic = () => {
    if (phase === 'recording') void finishRecording();
    else if (phase === 'idle') void startRecording();
  };

  const seconds = Math.floor((recState.durationMillis ?? 0) / 1000);

  return (
    <KeyboardAvoidingView style={s.fill} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <View style={s.header}>
        <View style={{ flex: 1 }}>
          <Text style={s.title}>Asisten AI</Text>
          <Text style={ui.muted}>Gemini via backend · tanya dengan suara atau teks</Text>
        </View>
        {messages.length > 0 && <Button label="Baru" icon="add" variant="ghost" onPress={() => {
              inflight.current?.abort();
              inflight.current = null;
              stopSpeaking();
              setMessages([]);
              setPhase('idle');
            }}
            disabled={phase === 'recording' || phase === 'transcribing'}
          />}
      </View>
      <View style={s.autoSpeak}>
        <Ionicons name="volume-high-outline" size={16} color={colors.textMuted} />
        <Text style={s.autoSpeakLabel}>Bacakan jawaban otomatis</Text>
        <Switch
          value={settings.autoSpeak}
          onValueChange={(v) => {
            if (!v) stopSpeaking();
            void update({ autoSpeak: v });
          }}
          trackColor={{ true: colors.primary }}
          accessibilityLabel="Bacakan jawaban otomatis"
        />
      </View>

      <ScrollView ref={scroll} style={s.fill} contentContainerStyle={s.list} keyboardShouldPersistTaps="handled" onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: true })}>
        {!configured && (
          <>
            <Banner tone="info" icon="settings-outline" title="Server belum diatur">
              Asisten berjalan di backend. Atur alamat server dan token dulu.
            </Banner>
            <Button label="Buka Pengaturan" onPress={onOpenSettings} />
          </>
        )}
        {configured && status && !status.assistant.configured && (
          <Banner tone="warn" icon="key-outline" title="Gemini belum dikonfigurasi di server">
            Admin perlu mengisi GEMINI_API_KEY di backend/.env. Kunci API tidak pernah disimpan di aplikasi.
          </Banner>
        )}
        {configured && messages.length === 0 && (
          <View style={{ gap: space.sm }}>
            <Text style={ui.muted}>
              Tekan tombol mikrofon lalu bicara, atau ketik pertanyaan. Asisten membaca telemetri, alarm, status relay, dan ringkasan riwayat saat pertanyaan dikirim. Asisten tidak dapat mengendalikan relay.
            </Text>
            {SUGGESTIONS.map((q) => (
              <Pressable key={q} onPress={() => void ask(q, 'text')} style={s.suggestion} accessibilityRole="button">
                <Ionicons name="sparkles-outline" size={16} color={colors.primary} />
                <Text style={s.suggestionText}>{q}</Text>
              </Pressable>
            ))}
          </View>
        )}
        {messages.map((m, i) => {
          if (m.role === 'user') {
            return (
              <View key={m.id} style={s.userBubble}>
                {m.source === 'voice' && (
                  <View style={s.voiceTag}>
                    <Ionicons name="mic" size={11} color="#FFFFFFCC" />
                    <Text style={s.voiceTagText}>pesan suara</Text>
                  </View>
                )}
                <Text style={s.userText}>{m.text}</Text>
              </View>
            );
          }
          if (m.error && !m.text) {
            return (
              <View key={m.id} style={s.errorBox}>
                <Text style={s.errorText}>{m.error.message}</Text>
                {m.error.retryable && i === messages.length - 1 && <Button label="Coba lagi" icon="refresh" variant="secondary" onPress={() => retry(i)} disabled={busy} />}
              </View>
            );
          }
          const speaking = speakingId === m.id;
          return (
            <View key={m.id} style={s.modelBubble}>
              {m.pending && !m.text ? (
                <View style={s.thinking}>
                  <ActivityIndicator color={colors.primary} />
                  <Text style={ui.muted}>Menganalisis data greenhouse…</Text>
                </View>
              ) : (
                <Markdown text={m.text} />
              )}
              {m.error ? <Text style={s.cutOff}>{m.error.message}</Text> : null}
              <View style={s.metaRow}>
                {!m.pending && (
                  <Pressable onPress={() => (speaking ? stopSpeaking() : speak(m))} style={s.speakBtn} accessibilityRole="button" accessibilityLabel={speaking ? 'Hentikan suara' : 'Dengarkan jawaban'}>
                    <Ionicons name={speaking ? 'stop-circle' : 'volume-high-outline'} size={16} color={colors.primaryDark} />
                    <Text style={s.speakText}>{speaking ? 'Hentikan' : 'Dengarkan'}</Text>
                  </Pressable>
                )}
                {m.meta && <Pill tone={m.meta.dataState === 'fresh' ? 'good' : 'warn'} label={DATA_LABEL[m.meta.dataState]} />}
                <Text style={s.meta}>
                  {formatClock(m.at, false)}
                  {m.meta?.truncated ? ' · terpotong' : ''}
                </Text>
              </View>
            </View>
          );
        })}
      </ScrollView>

      {voiceError && (
        <View style={s.voiceError}>
          <Text style={s.voiceErrorText}>{voiceError.text}</Text>
          {voiceError.openSettings && <Button label="Buka Pengaturan iPhone" variant="secondary" onPress={() => void Linking.openSettings()} />}
          <Pressable onPress={() => setVoiceError(null)} accessibilityRole="button" accessibilityLabel="Tutup pesan">
            <Text style={s.dismiss}>Tutup</Text>
          </Pressable>
        </View>
      )}
      {settings.autoSpeak && hasIndonesianVoice === false && (
        <Text style={s.hint}>Suara Bahasa Indonesia tidak ditemukan di HP; jawaban dibacakan dengan suara bawaan. Tambahkan suara Indonesia di Pengaturan › Aksesibilitas › Konten Lisan.</Text>
      )}

      <View style={s.inputArea}>
        {phase === 'recording' ? (
          <View style={s.statusRow}>
            <View style={s.recDot} />
            <Text style={s.statusText}>Merekam… {seconds} dtk (maks {MAX_RECORD_MS / 1000}). Tekan ■ untuk mengirim.</Text>
            <Pressable onPress={() => void finishRecording(true)} accessibilityRole="button" style={s.cancel}>
              <Text style={s.cancelText}>Batal</Text>
            </Pressable>
          </View>
        ) : phase === 'transcribing' ? (
          <View style={s.statusRow}>
            <ActivityIndicator color={colors.primary} />
            <Text style={s.statusText}>Mengubah suara menjadi teks…</Text>
          </View>
        ) : speakingId ? (
          <View style={s.statusRow}>
            <Ionicons name="volume-high" size={16} color={colors.primary} />
            <Text style={s.statusText}>Membacakan jawaban…</Text>
            <Pressable onPress={stopSpeaking} accessibilityRole="button" style={s.cancel}>
              <Text style={s.cancelText}>Hentikan</Text>
            </Pressable>
          </View>
        ) : null}
        <View style={s.inputRow}>
          <Pressable
            onPress={onMic}
            disabled={!configured || phase === 'transcribing' || phase === 'thinking'}
            style={[s.mic, phase === 'recording' && s.micOn, (!configured || phase === 'transcribing' || phase === 'thinking') && { opacity: 0.4 }]}
            accessibilityRole="button"
            accessibilityLabel={phase === 'recording' ? 'Selesai bicara dan kirim' : 'Mulai bicara'}
          >
            <Ionicons name={phase === 'recording' ? 'stop' : 'mic'} size={24} color={phase === 'recording' ? '#FFFFFF' : colors.primaryDark} />
          </Pressable>
          <TextInput
            style={s.input}
            value={input}
            onChangeText={setInput}
            placeholder={phase === 'recording' ? 'Sedang merekam…' : 'Ketik atau tekan mikrofon…'}
            placeholderTextColor={colors.textFaint}
            multiline
            maxLength={2000}
            editable={configured && phase === 'idle'}
            accessibilityLabel="Pertanyaan untuk asisten"
          />
          <Pressable
            onPress={() => void ask(input, 'text')}
            disabled={!configured || busy || !input.trim()}
            style={[s.send, (!configured || busy || !input.trim()) && { opacity: 0.4 }]}
            accessibilityRole="button"
            accessibilityLabel="Kirim pertanyaan"
          >
            <Ionicons name="send" size={20} color="#FFFFFF" />
          </Pressable>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  fill: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: space.lg, paddingTop: space.lg, paddingBottom: space.xs },
  title: { fontSize: 24, fontWeight: '800', color: colors.text },
  autoSpeak: { flexDirection: 'row', alignItems: 'center', gap: space.sm, paddingHorizontal: space.lg, paddingBottom: space.sm },
  autoSpeakLabel: { flex: 1, fontSize: 13.5, color: colors.textMuted },
  list: { padding: space.lg, gap: space.md },
  suggestion: { flexDirection: 'row', gap: space.sm, alignItems: 'center', backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, padding: space.md },
  suggestionText: { fontSize: 14, color: colors.text, flex: 1 },
  userBubble: { alignSelf: 'flex-end', maxWidth: '85%', backgroundColor: colors.primary, borderRadius: radius.lg, borderBottomRightRadius: 4, padding: space.md, gap: 4 },
  userText: { color: '#FFFFFF', fontSize: 15, lineHeight: 21 },
  voiceTag: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  voiceTagText: { color: '#FFFFFFCC', fontSize: 11 },
  modelBubble: { alignSelf: 'stretch', backgroundColor: colors.surface, borderWidth: 1, borderColor: colors.border, borderRadius: radius.lg, padding: space.md, gap: space.sm },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm, flexWrap: 'wrap' },
  speakBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingVertical: 4, paddingHorizontal: 8, borderRadius: 999, backgroundColor: colors.primarySoft },
  speakText: { fontSize: 12.5, fontWeight: '600', color: colors.primaryDark },
  meta: { fontSize: 11.5, color: colors.textFaint },
  errorBox: { backgroundColor: colors.dangerSoft, borderRadius: radius.md, padding: space.md, gap: space.sm },
  errorText: { color: colors.danger, fontSize: 14, lineHeight: 20 },
  thinking: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  cutOff: { fontSize: 12.5, color: colors.danger },
  voiceError: { marginHorizontal: space.md, marginBottom: space.sm, padding: space.md, borderRadius: radius.md, backgroundColor: colors.warnSoft, gap: space.sm },
  voiceErrorText: { fontSize: 13.5, color: colors.warn, lineHeight: 19 },
  dismiss: { fontSize: 13, fontWeight: '600', color: colors.textMuted },
  hint: { fontSize: 12, color: colors.textMuted, paddingHorizontal: space.lg, paddingBottom: space.xs },
  inputArea: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, backgroundColor: colors.surface, padding: space.md, gap: space.sm },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: space.sm },
  statusText: { flex: 1, fontSize: 13, color: colors.text },
  recDot: { width: 10, height: 10, borderRadius: 5, backgroundColor: colors.danger },
  cancel: { paddingHorizontal: space.sm, paddingVertical: 4 },
  cancelText: { fontSize: 13, fontWeight: '700', color: colors.danger },
  inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: space.sm },
  mic: { width: 48, height: 48, borderRadius: 24, borderWidth: 1.5, borderColor: colors.primary, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.primarySoft },
  micOn: { backgroundColor: colors.danger, borderColor: colors.danger },
  input: { flex: 1, minHeight: 48, maxHeight: 120, borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, paddingHorizontal: space.md, paddingVertical: 12, fontSize: 15, color: colors.text, backgroundColor: colors.bg },
  send: { width: 48, height: 48, borderRadius: 24, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center' },
});
