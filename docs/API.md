# Contract: MQTT and HTTP API

## 1. MQTT (firmware ↔ backend)

> **Status:** these payloads come from the Smart-Hydroponics-Dashboard backend, which cites `HydroController.ino` (publishTelemetry L936-967, publishHeartbeat L969-979, onMqtt L982-1029, publishAlarm L893-904, publishEvent L884-891). **They haven't been verified against the firmware source.** The base topic is set by `MQTT_BASE_TOPIC` (default `hydroponik/unit01`, observed live on the broker 2026-10-26). The telemetry/status/alarm/event payloads match the live capture.

### `{base}/telemetry` — firmware → backend, observed every ~5 s

```json
{
  "air_t": 29.4, "air_rh": 68.2, "lux": 18450,
  "ec": 1750, "tds": 875, "ph": 6.1, "water_t": 26.3,
  "dist_mm": 475, "level_pct": 50,
  "relay": [0, 0, 1, 0],
  "manual": [0, 0, 0, 0],
  "dose_state": "idle", "dose_count": 3, "lock": "",
  "alarm_n": 0, "alarms": ""
}
```
(example values; synthetic)

| Field | Unit | Valid range in the backend | Notes |
|---|---|---|---|
| `air_t` | °C | −20…70 | aggregated from IDs 1/3/6 by the firmware |
| `air_rh` | %RH | 0…100 | |
| `lux` | lx | 0…200000 | ID 2 |
| `ec` | µS/cm | 0…5000 | ID 4 |
| `tds` | ppm | 0…5000 | firmware: EC × 0.50. Flagged if it doesn't match |
| `ph` | pH | 0…14 | ID 5 |
| `water_t` | °C | −5…60 | |
| `dist_mm` | mm | 40…4000 | ID 7, sensor faces down |
| `level_pct` | % | 0…100 | firmware: (800 − d)/(800 − 150). Flagged if it doesn't match |
| `relay` | 0/1 ×4 | | output state [pump, misting, fan, grow light] |
| `manual` | 0/1 ×4 | | manual override active |
| `dose_state` | | | `idle` / `dosing` / `mixing` / `locked` |

`null` or a missing field → status `missing`. A non-numeric or out-of-range value → `invalid` (value ignored, raw value kept for diagnostics). A malformed `relay` drops only the relay feedback, not the sensors. The firmware sends no timestamp, so the backend stamps arrival time.

### `{base}/status` — heartbeat every 60 s (retained) + LWT

```json
{"status":"online","uptime_s":3600,"rssi":-61,"heap":210000,"bus_tx":5000,"bus_err":12,"bus_err_pct":0.24,"maint":0}
```
LWT: `{"status":"offline"}`. A retained `online` message is **not** treated as proof the device is alive.

### `{base}/alarm`

```json
{"code":"C10","state":"active","level":"critical","ts":123456}
```
`ts` = device `millis()`, not wall-clock time.

### `{base}/event`

```json
{"kind":"manual_on","detail":"misting","ts":123456,"buffered":false}
```
Known `kind` values: `boot, relay, guard_trip, reset, maint, alarm, dose_start, dose_end, dose_lock, manual_on, manual_off, manual_denied, manual_expire, manual_auto, dwin_manual_on, dwin_manual_off, dwin_manual_denied`. `detail` for relays: `pompa_nutrisi | misting | exhaust_fan | lampu_grow`. `buffered: true` events don't change the current state.

### `{base}/cmd` — backend → firmware (plain text, QoS 1, not retained)

| Payload | Sent by the backend? |
|---|---|
| `r1on` `r1off` `r2on` `r2off` `r3on` `r3off` | ✅ operator, after interlock checks |
| `r4on` `r4off` | ❌ never (grow light disabled) |
| `auto` | ✅ operator |
| `reset`, `maint_on`, `maint_off` | ❌ deliberately not exposed |

## 2. HTTP API (backend ↔ mobile)

Base: `http://<lan-ip>:5060`. Every `/api/*` path except `/api/health` requires `Authorization: Bearer <token>`.
Error format: `{"error":"<code>","message":"<Indonesian text>"}`. No stack traces.

| Method | Path | Role | Description |
|---|---|---|---|
| GET | `/api/health` | — | `{ok, serverTime}`, liveness only |
| GET | `/api/status` | viewer | role, broker, device (state + reason + heartbeat), telemetry freshness, `deviceReady`, ingest counters, alarm count, assistant status |
| GET | `/api/telemetry/latest` | viewer | `freshness`, `receivedAt`, `fields[]` (key, label, unit, decimals, source, value, status), `dose`, `diagnostics[]` |
| GET | `/api/telemetry/history?hours=24&fields=ec,ph` | viewer | `points[{t, v}]`, max 500 points (stride), max 720 hours. Unknown field → 400 |
| GET | `/api/alarms/active` | viewer | active alarms, critical first |
| GET | `/api/alarms/history?hours=168` | viewer | `active/clear/event` entries, newest first |
| GET | `/api/events?hours=24` | viewer | firmware events |
| GET | `/api/relays` | viewer | `deviceReady`, `canControl`, per channel: `enabled`, `maxOnMs`, `reported{state,manual,source,at,note}`, `pendingCommand`, `lastCommand` |
| POST | `/api/relays/:channel/command` | **operator** | body exactly `{"action":"on"|"off"}`. **202** `{command}` |
| POST | `/api/system/auto` | **operator** | publishes `auto`. **202** `{command}` |
| GET | `/api/commands?hours=168` | viewer | command history |
| GET | `/api/commands/:id` | viewer | status of one command |
| GET | `/api/reports/summary?hours=24` | viewer | min/max/avg/first/last per field, coverage %, alarm, dosing, guard-trip and command counts |
| GET | `/api/config` | viewer | non-secret thresholds and relay configuration (no GPIOs, no credentials) |
| POST | `/api/assistant/chat` | viewer | body `{message (≤2000), history[] (≤100, trimmed to 12 turns/16k chars)}` |
| POST | `/api/assistant/chat/stream` | viewer | same body as `/chat`; response `application/x-ndjson`: `{"type":"delta","text"}`… then `{"type":"done",model,truncated,context}` or `{"type":"error",…}`. Errors before the first text keep their normal HTTP status. The app uses this endpoint |
| POST | `/api/assistant/transcribe` | viewer | body `{audioBase64, mimeType}` (`audio/mp4` from expo-audio, max ±4 MB). Gemini transcribes it → `{text}`. Silence → `422 no_speech` |

### Relay command errors

| HTTP | `error` | Cause |
|---|---|---|
| 400 | `invalid_action` | body isn't `{"action":"on"\|"off"}` (extra fields are rejected too) |
| 403 | `forbidden` | viewer token |
| 403 | `relay_disabled` | K4 grow light |
| 404 | `unknown_relay` | channel isn't 1–4 |
| 409 | `busy` | a command on that channel is still waiting for confirmation |
| 409 | `interlock_level_low` / `interlock_level_unknown` / `interlock_dose_locked` / `interlock_ec_high` | nutrient pump ON refused |
| 409 | `interlock_humidity` | misting ON while RH > 75% |
| 503 | `broker_disconnected` / `device_not_ready` | broker down / controller offline / telemetry stale |
| 502 | `publish_failed` | broker didn't PUBACK within 5 s (`command.status = failed`) |

### `CommandRecord`

```json
{
  "id": "uuid", "channel": 2, "relayKey": "misting", "action": "on", "payload": "r2on",
  "status": "awaiting_ack", "role": "operator",
  "requestedAt": 1793000000000, "publishedAt": 1793000000050, "resolvedAt": null,
  "evidence": null, "error": null
}
```
`status`: `sending → awaiting_ack → confirmed | denied | timeout`, or `failed`. A `confirmed` command can become `overridden` when the panel/guard reverses it within 15 s, or telemetry shows the output unchanged. `verifiedAt` is set when telemetry shows the requested output (an event alone = "accepted by firmware"). See [FIRMWARE_RELAY_SYNC.md](FIRMWARE_RELAY_SYNC.md).

`/api/relays` also returns `lockout {action, until, code, message}` per relay: the same action is refused (409 `panel_conflict` / `guard_recent` / `output_mismatch`) for 60 s after a reversal. OFF is never locked.

`/api/events`: identical consecutive events ≤ 5 s apart are merged into one record with `count`, `lastAt`, `lastDeviceTs`.

### Assistant

Response 200: `{reply, model, truncated, context:{dataState, readingAt, activeAlarms, historyUsed}}`.
Errors: `503 not_configured | unavailable`, `429 rate_limited | quota_exhausted`, `504 timeout`, `502 network | auth | model_config | empty | upstream`, `422 blocked`, each with `retryable` and `retryAfterSec`. Failures never return text that pretends to be an answer.
