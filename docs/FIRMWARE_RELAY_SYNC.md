# Relay ↔ DWIN panel sync and safety guard: findings and required firmware fix

Status: 2026-10-26 · **the root cause is in the firmware (not in this repository)**. The backend/app have been hardened; the firmware still has to be fixed.

## 1. Evidence (live data from `hydroponik/unit01`)

### A. App commands reversed by the panel

| Time (WIB) | Event from the ESP32 | Note |
|---|---|---|
| 16:46:38 | backend publishes `r2on` | |
| 16:46:39 | `manual_on misting` | firmware runs the app command |
| 16:46:40 | `dwin_manual_off misting` | **~1 s later** the panel turns it off again |

The same pattern appeared on **every** attempt: 16:13:55, 16:46:39, 16:46:46, 16:46:52, 16:47:40, plus `r2on`/`r3on` at 16:52 and 17:02. `dwin_manual_*` is **sent by the firmware** on the `event` topic; the backend only receives it and doesn't create it.

At 17:21:18 and 17:21:20, `dwin_manual_off` also arrived for `exhaust_fan` and `misting` **with no app command** beforehand.

### B. A `guard_trip` storm

At 17:21:18–17:21:20 the firmware sent **≥ 496 `guard_trip misting` events** in about 1 second. Device `ts` values were `21670313, 21670315, 21670317, …`, **one per 2 ms**, i.e. one per main-loop pass. The storm stopped only when `dwin_manual_off misting` arrived.

### Interpretation (consistent with all the data, **not yet verified against the code**)

1. **Panel read is level-triggered.** On every poll, the firmware compares the panel switch value with the relay state. Any difference is treated as a new operator command. A relay command over MQTT doesn't update the switch value on the panel, so the next poll (~1–2 s) reads a stale `OFF` → `dwin_manual_off`.
2. **The guard doesn't latch.** When the ON duration exceeds its limit, the output is forced OFF, but the ON request (manual/panel) is left set. On the next loop pass the guard sees the same condition again → `guard_trip` is published again, every 2 ms. **The physical relay may have been chattering.** Check on site, because it can damage the relay contacts and the misting pump.

## 2. Required firmware behaviour

Find the actual implementation in `HydroController.ino` (DWIN polling, `publishEvent("dwin_manual_…")`, the relay guard). The VP addresses and frame format **are not invented here**; use those already in the code.

### 2.1 Panel read = edge-triggered

```c
// store per relay: the last value read from the panel
static uint8_t lastPanel[4];

void pollDwin() {
  for (int i = 0; i < 4; i++) {
    uint8_t v = readPanelSwitch(i);        // existing function/VP
    if (v != lastPanel[i]) {               // CHANGED since the last read = the panel was touched
      lastPanel[i] = v;
      applyManual(i, v, SRC_PANEL);        // only now is it an operator command
      publishEvent(v ? "dwin_manual_on" : "dwin_manual_off", relayName(i));
    }
  }
}
```

### 2.2 Write-back: the panel always shows the relay state

Every relay change **not** coming from the panel (MQTT `r{n}on/off`, `auto`, guard, automatic control, alarm interlock) must write the new value to the panel switch VP **and** update `lastPanel[i]`, so it isn't read as a panel press:

```c
void setRelay(int i, uint8_t on, Source src) {
  /* … existing relay logic … */
  if (src != SRC_PANEL) {
    writePanelSwitch(i, on);   // existing VP
    lastPanel[i] = on;
  }
}
```

### 2.3 Priority policy (explicit)

**Last writer wins** between app and panel, and both pass through the **same** path (`applyManual`) with the same interlocks and duration limits. The guard, critical alarms and level lock always take precedence over both. `auto` releases manual control from both sources.

### 2.4 Latched guard

```c
if (relayOn(i) && millis() - onSince[i] > MAX_ON_MS[i] && !tripped[i]) {
  tripped[i] = true;
  setRelay(i, 0, SRC_GUARD);   // also clears the ON request and writes back to the panel
  publishEvent("guard_trip", relayName(i));  // ONCE
}
// tripped[i] is cleared only by a new ON command (app/panel) or "reset"
```

The duration limits **must not change**: pump 5 s, misting 30 s, fan 10 min, grow light disabled.

## 3. What the backend/app already do (implemented)

| Problem | Handling |
|---|---|
| Command reversed by the panel/guard ≤ 15 s after confirmation | status `overridden` with evidence ("event manual_on; then event dwin_manual_off 1 s later") |
| Event accepted but output unchanged | second stage: `verifiedAt` from telemetry; mismatch → `overridden` (`output_mismatch`). The pump switching off at its 5 s limit doesn't count as a mismatch |
| Repeated pressing makes the relay chatter | the **same action** is locked for 60 s per relay (`panel_conflict`, `guard_recent`, `output_mismatch`) → HTTP 409; the button is disabled with its reason. **OFF is never locked.** A panel that agrees (`dwin_manual_on` for an ON lock) or `manual_auto` clears the lock |
| An event flood flushes history | identical consecutive events (≤ 5 s apart) are stored as one record with `count`, `deviceTs`, `lastDeviceTs`; ≥ 20 repeats → `B06` noted in alarm history |
| App status | "Diterima firmware" (event) vs "Terverifikasi · output ON" (telemetry) vs "Dibatalkan panel/guard" |

The simulator in `backend/tests/sim/controller.ts` models both the **observed** behaviour (`panel: 'level'`, `guard: 'repeat'`) and the **required** behaviour (`'edge'`, `'latch'`). `tests/e2e.relay-sync.test.ts` runs both through a real MQTT broker into the real backend.

## 4. Hardware test plan after the firmware fix

Do it **with someone at the panel, on a safe load or with the misting pump disconnected from water**.

1. App ON misting → the panel switch changes to ON within ≤ 2 s; there is **no** `dwin_manual_off`; the app shows "Terverifikasi · output ON".
2. Wait > 30 s → exactly **one** `guard_trip misting`; the relay is OFF; the panel shows OFF; there's no flood (Alarm tab: no `×N`).
3. Panel ON → `dwin_manual_on` once; the app shows ON with the note "Dinyalakan dari panel HMI".
4. Panel OFF while the app had turned it ON → panel wins (last writer), with one `dwin_manual_off`.
5. App ON then `auto` → `manual_auto`; automatic control resumes, and misting stays off above 75 %RH.
6. Exhaust fan: repeat steps 1, 3 and 4.
7. Disconnect the ESP32's Wi-Fi for 1 minute → the app shows "Controller offline"; the relays follow the firmware's offline policy; no commands are replayed after reconnecting.

## 5. Not yet verified

- The firmware source code, the DWIN VP addresses and the polling loop. Everything in §1 "Interpretation" is a conclusion from event patterns, not from reading the code.
- Whether the relay physically chattered during the `guard_trip` storm.
- Whether changing the panel switch to AUTO produces an event (`manual_auto`?) the backend can read.
