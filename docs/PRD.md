# PRD — Hydroponic Greenhouse AI (Polinela)

Status: implementation v1.0 · 2026-10-26

## 1. Purpose

An operations platform for a **large-scale hydroponic greenhouse**: operators monitor the climate, nutrient solution and reservoir from an iPhone or Android phone, follow alarms, operate the actuator relays safely, and ask a Gemini-based assistant questions about the live data.

## 2. Users and roles

| Role | Token | Can do |
|---|---|---|
| Operator | `APP_OPERATOR_TOKEN` | Everything: monitoring, history, assistant, relay commands, "back to automatic" |
| Viewer | `APP_VIEWER_TOKEN` (optional) | Monitoring, history, alarms, assistant. **No** relay commands (HTTP 403) |

## 3. Scope

### Included in v1.0

| # | Requirement | Status |
|---|---|---|
| 1 | Real-time monitoring of air temperature and humidity, light, EC, TDS, pH, solution temperature, reservoir level and distance | ✅ Backend + Dashboard/Sensor tabs |
| 2 | Monitoring the 7 RS485/Modbus sensors | ✅ Through the firmware's aggregated telemetry (sensor source shown per field) |
| 3 | Nutrient monitoring and dosing safety | ✅ `dose_state/dose_count/lock` shown; backend interlock on the nutrient pump |
| 4 | Reservoir level and pump protection | ✅ Level + raw distance, distance↔% cross-check (B05), pump interlock below 10% |
| 5 | Relay control with validation and safety limits | ✅ Command → firmware evidence (confirmed/denied/timeout) |
| 6 | Climate control and misting | ✅ Shown/explained; automatic control stays in the firmware. Backend refuses misting ON above 75 %RH |
| 7 | MQTT telemetry and events | ✅ `telemetry`, `status`, `alarm`, `event`, `cmd` |
| 8 | Gemini analysis and troubleshooting | ✅ Backend-only, Indonesian, bounded history, retry + fallback |
| 9 | History, alarms, reports | ✅ 7-day JSON storage, charts, summaries, alarm/event/command history |
| 10 | Mobile dashboard for operators | ✅ Expo SDK 58, 6 tabs |

### Out of scope / not done

- **Firmware changes.** The firmware source isn't in this repository (see §5). No firmware was written or changed.
- Push notifications (Expo Go doesn't support remote push for SDK ≥ 53 without a development build).
- Multiple greenhouses/units, per-user accounts, editing thresholds from the app.
- A remote `reset` command (it clears safety latches). It's deliberately **not** exposed and must be done on site or from the HMI panel.

## 4. Key behaviour requirements

1. **No invented data.** A sensor that sends `null` is shown as "not available", a value out of range as "invalid", and data older than 150 s as "stale". The app never shows numbers before the first telemetry arrives.
2. **Command ≠ physical state.** HTTP 202 only means the broker accepted the command. "Confirmed" appears only after a `manual_on/manual_off` event or telemetry showing the requested state. With no evidence within 75 s the status becomes `timeout`.
3. **The grow light (K4) is always refused**, including OFF. This is a code constant, not an env var.
4. **The firmware is the safety authority.** Backend interlocks only add a layer. They never replace the ESP32's duration guard, dosing lock or level lock.
5. **The AI cannot control relays.** It has no tools or function calls, and the prompt forbids claiming any action was taken.

## 5. Hardware and firmware contract — verification status

The source of every value is noted in `backend/src/config/hardware.ts`.

| Item | Value used | Source | Verified against firmware? |
|---|---|---|---|
| Board | ESP32-S3 (GPIO 38/47 only exist on the S3) | Smart-Hydroponics-Dashboard README | ❌ |
| RS485 | RX 16, TX 15, DE −1, 9600 8N1, timeout 300 ms, gap 8 ms | PRD configuration | ❌ |
| Slave IDs | ASAIR 1, LUX 2, CWT03S 3, ECTDS 4, PH 5, CWTHXXS 6, LEVEL 7 | PRD configuration | ❌ |
| Register map/scaling | Not used by the backend (the firmware sends engineering units) | — | ❌ not needed by the backend |
| Relays | K1 pump GPIO21 5 s · K2 misting GPIO47 30 s · K3 fan GPIO14 10 min · K4 grow light GPIO38 **disabled** | PRD + SHD | ❌ |
| Level | empty 800 mm, full 150 mm, valid 40–4000 mm, warning 30%, critical 10%, resume 20% | PRD | ❌ (the backend cross-checks the firmware's %) |
| Dosing | EC start 1600, stop 1900, max 2000 µS/cm, 2 s, mix 10 min, 12×/24 h, TDS factor 0.50 | PRD | ❌ |
| Climate | 32/30 °C, misting ≤ 75 %RH, fan 85/78 %RH, burst 20 s/10 min | PRD | ❌ |
| Float switch | Not installed (`FLOAT_HIGH_PIN = -1`) | PRD | ❌ |
| MQTT topics/payloads | `{base}/telemetry|status|alarm|event|cmd`, see API.md | SHD backend + live capture 2026-10-26 | ✅ telemetry/status/alarm/event match the parser (tests in `contract.test.ts`); `cmd` not yet tested |
| MQTT base | `hydroponik/unit01` | **Observed on the broker** 2026-10-26 (nothing is published under `hydro/lab`) | ✅ live |
| Alarm codes | C01a…C10, W01…W20 | SHD backend | ❌ |

**Open questions for physical validation:**
1. The 7 slave IDs vs the "6-sensor sweep" comment in config.h. Is LEVEL (ID 7) polled in the same sweep or separately?
2. GPIO 15/16 for UART RS485 on the S3: is that pair free of conflicts with USB/JTAG/strapping on the board in use?
3. Does the EC sensor actually report µS/cm or mS/cm×1000? The backend flags it when `tds ≠ ec × 0.5`.
4. ~~Base topic~~ → resolved: `hydroponik/unit01`. Telemetry is sent every **~5 s** (not 60 s). History is sampled once per minute.
5. Does the firmware publish `manual_on/manual_off/manual_denied` immediately after `r{n}on/off`? Without them, commands only confirm through telemetry (up to 60 s).

## 6. Acceptance criteria

| Criterion | Status |
|---|---|
| Launches through Expo Go | ✅ iOS bundle exported, `expo install --check` clean; ⏳ not yet opened on a physical iPhone |
| Connects to the backend | ✅ Settings → "Test & save", with localhost/format validation |
| Shows actual telemetry | ✅ end-to-end test with a local broker; ⏳ real ESP32 not yet tested |
| Connection and freshness indicators | ✅ Backend/MQTT/ESP32/data strip |
| Relays follow restrictions | ✅ 30+ unit/integration tests |
| Gemini uses real context | ✅ tested with a fake model; ⏳ not yet tested with a real API key |
| Failures shown clearly | ✅ structured errors + banners |
| No secrets in the bundle | ✅ checked against the exported bundle |
