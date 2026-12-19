# Architecture

## Data flow

```
 RS485 / Modbus RTU (9600 8N1)
 ASAIR(1) LUX(2) CWT03S(3) ECTDS(4) PH(5) CWTHXXS(6) WT53R(7)
                │ polling by the firmware
                ▼
 ┌──────────────────────────────┐      relay GPIO 21/47/14/(38 disabled)
 │ ESP32-S3 HydroController      │────► pump · misting · fan · grow light
 │ - validates sensors (null)    │
 │ - duration guard, dosing,     │ ◄── safety authority
 │   level lock, hysteresis      │
 └──────────────┬───────────────┘
                │ WiFi · MQTT 1883 (no TLS)
                ▼
      sdp.polinela.ac.id broker
   {base}/telemetry  (60 s)   ──►
   {base}/status     (60 s, retained, LWT) ──►
   {base}/alarm      ──►
   {base}/event      ──►
   {base}/cmd        ◄── "r2on", "r3off", "auto"
                │
                ▼
 ┌──────────────────────────────────────────────┐
 │ backend/ (Node 22+, TypeScript, Express 5)    │
 │  mqtt/gateway.ts   connect, subscribe, QoS1   │
 │  mqtt/contract.ts  payload parsers (never     │
 │                    throw, validate ranges)    │
 │  domain/plant.ts   hub: routes messages,      │
 │                    backend alarms, persistence│
 │   ├ telemetry.ts   latest, history, freshness,│
 │   │                cross-check diagnostics    │
 │   ├ device.ts      heartbeat/LWT, events      │
 │   ├ alarms.ts      active + history           │
 │   └ relays.ts      reported state, commands,  │
 │                    interlocks                 │
 │  assistant/        Gemini (retry, fallback),  │
 │                    prompt + context           │
 │  http/app.ts       REST API, auth, rate limit │
 │  data/state.json   7-day history (atomic)     │
 └──────────────┬───────────────────────────────┘
                │ HTTP (LAN / tunnel) · Bearer token
                ▼
 ┌──────────────────────────────────────────────┐
 │ mobile/ Expo SDK 58 (Expo Go)                 │
 │  state/hydro.tsx   polling 5/10/30 s, command │
 │                    tracking until resolved    │
 │  viewmodel.ts      pure display logic (tested)│
 │  screens/          Dashboard, Sensors,        │
 │                    Equipment, Alarms,         │
 │                    Assistant, Settings        │
 └──────────────────────────────────────────────┘
```

## Design decisions

| Decision | Reason |
|---|---|
| Backend built fresh in `Polinela-backup`, with the MQTT contract taken from **Smart-Hydroponics-Dashboard** (SHD) and the Gemini client, history handling and UI components from **smart-greenhouse-aitec** | Both earlier repos are tested. SHD is the only source that knows the HydroController payloads. Neither repo was changed. |
| No database. History lives in RAM plus `data/state.json` (written atomically every 60 s and on shutdown) | 60 s telemetry × 7 days ≈ 10k points, small. No native dependency (better-sqlite3) or extra service needed. |
| `latest` isn't restored after a restart | Prevents old data being shown as current. |
| The backend uses its own MQTT client id | The firmware uses `hydro`. Reusing it makes the broker disconnect the ESP32. |
| Commands return 202 + id; the app polls `/api/commands/:id` | MQTT PUBACK only proves the broker received the message. Confirmation must come from the firmware. |
| Relay interlocks in the backend | Defence in depth if a modified client calls the API directly. They don't replace the firmware. |
| `reset` isn't exposed | It clears safety latches and should be done on site. |
| Polling instead of WebSocket | Firmware data changes every 60 s. Polling is simpler, works through tunnels and is robust in Expo Go. |
| Gemini without tools/function calling | The model has no path to actuators. |
| The AI context is a summary (latest + 6 h min/max/first/last), not raw history | Saves tokens and sends only data that's needed. |

## Freshness model

| State | Definition |
|---|---|
| `none` | No telemetry since the backend started |
| `fresh` | Last telemetry ≤ `TELEMETRY_STALE_MS` (150 s = 2.5 × the 60 s interval) |
| `stale` | Older than that. Values are dimmed and labelled "stale", and the interlocks treat them as unknown |
| Controller `online` | Non-retained heartbeat/telemetry ≤ 150 s ago and no LWT `offline` |
| Controller `unknown` | Backend is off the broker, or hasn't heard from the device yet. Never reported as "offline" without evidence |

## Command lifecycle

```
POST /api/relays/:ch/command
  ├─ 403 forbidden (viewer) / relay_disabled (K4)
  ├─ 409 interlock_* / busy
  ├─ 503 broker_disconnected / device_not_ready
  └─ publish QoS1 {base}/cmd "r{ch}{on|off}"
        ├─ broker failure/timeout  → failed (502)
        └─ PUBACK → awaiting_ack (202)
               ├─ event manual_on/off (not buffered, not dwin_*) → confirmed
               ├─ telemetry relay[ch-1] == requested              → confirmed
               ├─ event manual_denied                             → denied
               └─ 75 s with no evidence                           → timeout
  confirmed ── telemetry shows the output                          → verifiedAt ("Terverifikasi")
            ├─ dwin_manual_* / guard_trip opposite within 15 s     → overridden + 60 s lockout of the same action
            └─ telemetry shows the output unchanged                → overridden (output_mismatch)
```
See [FIRMWARE_RELAY_SYNC.md](FIRMWARE_RELAY_SYNC.md) for the panel/guard findings from 2026-10-26.

## Backend alarms (separate from firmware codes)

| Code | Condition |
|---|---|
| B01 | Backend not connected to the broker (after a 15 s start-up grace period) |
| B02 | Telemetry stale |
| B03 | Controller offline (LWT or heartbeat missing) |
| B04 | Relay command failed/denied/timed out (history entry, not "active") |
| B05 | Firmware level % doesn't match distance × calibration (> 10 percentage points) |
| B06 | Firmware event flood (≥ 20 identical events ≤ 5 s apart; history entry) |

Firmware alarms (C01a…C10, W01…W20) come only from `{base}/alarm` and the `alarms` summary in telemetry. They're cleared from the summary only when `alarm_n` matches the number of codes.

## Security model and limitations

- **MQTT 1883 has no TLS.** Broker credentials and relay commands travel in plaintext on the network between the backend and the broker, and between the ESP32 and the broker. On 2026-10-26 port 8883 on `sdp.polinela.ac.id` refused connections, so the broker doesn't currently offer TLS. The backend supports `MQTT_TLS=true` once it's available. Until then, anyone who can see the network path, or who holds broker credentials with write access to `{base}/cmd`, can send commands straight to the ESP32 and **bypass the backend**. The firmware interlocks are the only protection on that path. Recommendation: a per-device broker ACL (the ESP32 may only subscribe to `cmd`, and only the backend account may publish there) plus TLS.
- **App ↔ backend uses HTTP on the LAN.** Use HTTPS through a tunnel (Cloudflare Tunnel/ngrok) or a reverse proxy for access outside the LAN. Tokens are compared with `timingSafeEqual`, stored in the device keychain (SecureStore) and never logged.
- **Rate limits:** 300 requests/min overall, 20/min relay commands, 10/min auto, 15/min assistant.
- **Secrets:** `.env` is git-ignored. `.env.example` holds no values. The backend logger redacts API keys and bearer tokens. The Wi-Fi SSID/password aren't stored anywhere in this repository.
- **Prompt injection:** the sensor context is marked as server data, not instructions. The model has no tools, so the worst outcome is a wrong text answer, not an action.
