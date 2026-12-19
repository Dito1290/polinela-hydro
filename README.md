# Hydro Polinela — Hydroponic Greenhouse AI

A monitoring and control platform for a large-scale hydroponic greenhouse: ESP32-S3 + RS485/Modbus sensors → MQTT → backend (Node/TypeScript) → Expo mobile app, with a Gemini assistant running on the backend.

```
backend/   MQTT gateway, REST API, alarms, history, Gemini assistant
mobile/    Expo SDK 58 app (runs in Expo Go)
firmware/  ESP32-S3 HydroController firmware (Arduino, arduino-cli; secrets.h is git-ignored)
docs/      PRD.md · ARCHITECTURE.md · API.md
```

> ⚠️ The firmware contract (topics, payloads, thresholds) **hasn't been verified against the firmware source**. See [docs/PRD.md §5](docs/PRD.md) for the list of open questions.

## 1. Backend

Requires Node.js ≥ 22.

```bash
cd backend
npm install
cp .env.example .env
# Fill in .env:
#   APP_OPERATOR_TOKEN=$(openssl rand -hex 24)
#   APP_VIEWER_TOKEN=$(openssl rand -hex 24)      # optional, read-only
#   MQTT_USERNAME / MQTT_PASSWORD                 # from the firmware's config.h, never committed
#   MQTT_BASE_TOPIC=hydroponik/unit01             # topic used by the live ESP32
#   GEMINI_API_KEY=...                            # create a key at https://aistudio.google.com/apikey
npm run dev            # development (tsx watch)
# or
npm run build && npm start
```

The backend listens on `0.0.0.0:5060`. Check it with `curl http://localhost:5060/api/health`.

**Voice messages:** in the Asisten tab, tap the microphone, speak (max 30 s), and tap ■ to send. The audio goes to `/api/assistant/transcribe` (Gemini turns it into text), the text is asked like a typed question, and the answer is read aloud in Indonesian (`expo-speech`, can be switched off). Allow microphone access when iOS asks.

**Speed:** answers are streamed (`/api/assistant/chat/stream`) and read aloud sentence by sentence while still being written. If the main model sends no text within `GEMINI_FIRST_TOKEN_MS` (8 s), the backend switches to the fallback model. Measured 2026-10-26 with real data: `gemini-3.5-flash-lite` first text ~2 s, long answer done in ~3–4 s; transcription (`GEMINI_TRANSCRIBE_MODEL`, flash-lite MINIMAL) ~2–3 s.

**Gemini:** the default model is `gemini-3.8-flash` (newest stable Flash on ai.google.dev, checked 2026-10-26), with `GEMINI_FALLBACK_MODEL=gemini-3.5-flash-lite` when the primary is busy or out of quota. Create a valid Gemini API key at https://aistudio.google.com/apikey and put it in `GEMINI_API_KEY` in `backend/.env`; do not use the example placeholder or share the key in chat. Without a valid key, the assistant endpoint returns `503 not_configured` and the rest of the app still works.

## 2. Mobile app (Expo Go on iPhone)

```bash
cd mobile
npm install
npx expo start         # scan the QR code with the iPhone camera → opens in Expo Go
```

1. Install **Expo Go** from the App Store. It must support SDK 58.
2. Connect the iPhone and the backend computer to the **same Wi-Fi network**. If the network blocks client-to-client traffic, use `npx expo start --tunnel` and expose the backend through a tunnel (e.g. `cloudflared tunnel --url http://localhost:5060`).
3. Find the computer's LAN IP: `ipconfig getifaddr en0` (macOS).
4. In the app → **Atur** tab → server address `http://<LAN-IP>:5060` (**not** `localhost`, which on the iPhone means the iPhone itself) → token → **Uji & simpan**.
5. Allow incoming connections to Node in the macOS firewall when prompted.

Optional: `EXPO_PUBLIC_API_URL=http://192.168.x.x:5060 npx expo start` pre-fills the address. Don't put a token in `EXPO_PUBLIC_*`, because it gets bundled into the app.

## 3. Firmware Wi-Fi

The ESP32 Wi-Fi SSID/password and the MQTT credentials belong **only** in the firmware's local configuration (`firmware/**/secrets.h`, git-ignored). They aren't stored anywhere in this repository. See [firmware/README.md](firmware/README.md).

## 4. Tests

```bash
cd backend && npm test && npm run typecheck && npm run build
cd mobile  && npm test && npm run typecheck
```

The backend tests use a fake MQTT publisher, a local aedes broker (end-to-end) and a fake fetch for Gemini. **No physical relay is ever touched and no real API key is needed.**

## 5. Security

- `.env` and `secrets.h` are git-ignored. `.env.example` holds no values.
- The mobile app contains no Gemini key or MQTT credentials (checked against the export bundle).
- Relay commands need the operator token, pass backend interlocks, and only count as successful after firmware evidence.
- MQTT 1883 has **no TLS** (port 8883 on the broker refused connections on 2026-10-26). See the limitations and recommendations in [ARCHITECTURE.md](docs/ARCHITECTURE.md#security-model-and-limitations).

## Origin

The MQTT contract and alarm catalogue come from **Smart-Hydroponics-Dashboard** (backend for the same HydroController). The Gemini client, chat-history handling and UI components come from **smart-greenhouse-aitec**. Both repositories were left unchanged.
