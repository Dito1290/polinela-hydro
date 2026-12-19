# Firmware ESP32-S3 (HydroController)

Source: `Firmware TERBARU/HydroController` from the archive `FIRMWARE GREENHOUSE KESELURUHAN.rar`
(20 Sep 2026, last commit `61eec0e` "feat: add WiFiManager and web OTA with manual relay control",
repo `github.com/Hafish23758042/SmartHidroponik`). The other versions in the archive (29 Aug, `Firmware_Hidroponik*`)
are older and use a different `MQTT_BASE`.

## Files

- `HydroController.ino`, `config.h`, `types.h`: the sketch.
- `secrets.h`: `OTA_PASSWORD`, `MQTT_HOST`, `MQTT_USER`, `MQTT_PASS`. **Git-ignored, never commit it.**
- `secrets.h.example`: template. On a new machine: `cp secrets.h.example secrets.h`, then fill in the values.

The credentials were committed in `config.h` in the source repo (3 commits). If that repo is public, rotate the MQTT and OTA passwords.

## Compiling

```bash
brew install arduino-cli
arduino-cli core install esp32:esp32          # tested: 3.3.12
arduino-cli lib install WiFiManager PubSubClient   # tested: 2.0.17, 2.8.0
arduino-cli compile --fqbn esp32:esp32:esp32s3 firmware/HydroController
```
Result on 2026-10-29: compiles; 1,074,049 B flash (81%), 55,984 B RAM (17%).

## Match with the backend (checked 2026-10-29)

Matches:
- `MQTT_BASE "hydroponik/unit01"` = `MQTT_BASE_TOPIC` in `backend/.env`.
- `telemetry`, `status`, `alarm` and `event` payloads match `docs/API.md` field for field.
- Commands `r{1-4}on/off`, `auto`, `reset`, `maint_on/off` on `{base}/cmd`. Events `manual_on/off/denied` are sent as confirmation.
- Relay limits K1–K3 (5 s / 30 s / 10 min), GPIOs, level/EC/dosing/climate thresholds and the RS-485 pins/baud match `backend/src/config/hardware.ts`.
- Telemetry every 60 s (+ on change), heartbeat 60 s: still under `TELEMETRY_STALE_MS`/`HEARTBEAT_STALE_MS` = 150 s.

**Does not match (needs a decision):**
1. **Relay K4**: the firmware has it **enabled** as `pompa_utama` (main pump) with **no time limit** (`RELAY_MAX_ON_MS[3] = 0`).
   The backend still treats it as the grow light `lampu_grow`, disabled. The app will label it wrong, and its events (`detail: "pompa_utama"`) won't map to a relay.
2. **Second control path**: the firmware also listens on `polinela/lab/relay/{1-4,all}` (`ON/OFF/TOGGLE`) and publishes `.../state`.
   Commands there skip the backend interlocks (level, EC, humidity). Only the firmware's own `manualAllowed()` checks still apply.
3. `RELAY_LOCK_ENABLED false`: critical alarms no longer lock K1. `AUTO_DOSING_ENABLED false`: auto dosing is off.
4. Minor: alarm `C03` and event `resetwifi` are not in the backend catalog (shown as unknown). `MODBUS_TIMEOUT_MS` is 150 / gap 12 ms (backend notes 300 / 8). The C07 freeze limit is `STUCK_LIMIT 900` (catalog says ≥60×).
