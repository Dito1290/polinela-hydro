# Deploy & operasional

Kondisi per 2026-12-19.

## Ringkasan

```
ESP32-S3 (greenhouse) ──MQTT──> sdp.polinela.ac.id:1883 <──MQTT── backend (Mac, launchd)
                                                                      │ http://127.0.0.1:5060
                                                                      ▼
                                                    ngrok (launchd) → https://<domain>.ngrok-free.dev
                                                                      ▲
                                                          aplikasi Android (APK dari EAS)
```

| Komponen | Lokasi | Catatan |
|---|---|---|
| Firmware | `firmware/HydroController` | upload via OTA (lihat di bawah) |
| Backend | Mac, `backend/` → `node dist/server.js` | layanan launchd `id.polinela.hydro-backend` |
| Tunnel publik | ngrok, domain tetap gratis | layanan launchd `id.polinela.hydro-ngrok` |
| Aplikasi | EAS project `@oraqle10/polinela-hydro` | profil `preview` = APK |

Keterbatasan: backend hanya online selama Mac menyala, terhubung internet, dan **tidak tidur**.
Aktifkan *System Settings → Battery/Energy → Prevent automatic sleeping when the display is off*
(atau jalankan `caffeinate -s` saat Mac tersambung charger).

## Backend di Mac (launchd)

```bash
cd backend && npm ci && npm run build      # setiap kali kode backend berubah
cp .env.example .env                        # isi token, MQTT, Gemini (jangan di-commit)

# pasang layanan (sekali): salin templat lalu ganti /PATH/TO, USERNAME, YOUR-DOMAIN
cp ops/macos/id.polinela.hydro-*.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/id.polinela.hydro-backend.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/id.polinela.hydro-ngrok.plist

# restart setelah build ulang
launchctl kickstart -k gui/$(id -u)/id.polinela.hydro-backend

# log
tail -f ~/Library/Logs/polinela/backend.log ~/Library/Logs/polinela/ngrok.log
```

ngrok: daftar gratis di dashboard.ngrok.com, lalu `ngrok config add-authtoken <token>`.
Domain gratis ada di menu *Domains*. Arahkan ke `http://127.0.0.1:5060` (bukan `5060` saja:
ngrok mencoba IPv6 `::1`, sedangkan backend mendengarkan IPv4).

Cek: `curl https://<domain>.ngrok-free.dev/api/health` → `{"ok":true,...}`.

Aplikasi mengirim header `ngrok-skip-browser-warning` agar tidak mendapat halaman peringatan ngrok.

## Pindah ke cloud (opsional)

`render.yaml` sudah disiapkan (Render Blueprint). Render meminta kartu Visa/Mastercard meskipun
paket Free. Paket free tidur setelah 15 menit → aktifkan jadwal di
`.github/workflows/keep-alive.yml` dan set variabel repo `BACKEND_URL`. Untuk data permanen pakai
`plan: starter` + disk. Setelah pindah, ganti `EXPO_PUBLIC_API_URL` di `mobile/eas.json`, build ulang
APK, dan matikan backend Mac (`launchctl bootout gui/$(id -u)/id.polinela.hydro-backend`).

## Aplikasi Android (EAS)

```bash
cd mobile
npm ci
npx eas login                                # akun pemilik proyek EAS
npx eas build -p android --profile preview   # APK, link unduhan di expo.dev
```

`EXPO_PUBLIC_API_URL` di `eas.json` hanya mengisi awal alamat server; token diisi pengguna di tab
**Atur** (tersimpan di SecureStore, tidak dibundel ke APK). Alamat tetap bisa diganti di tab Atur.

## Firmware (OTA)

```bash
cd firmware/HydroController
arduino-cli compile --fqbn esp32:esp32:esp32s3 --output-dir build .
arduino-cli upload  --fqbn esp32:esp32:esp32s3 --protocol network \
  --port HydroController-ESP32.local --upload-field password=<OTA_PASSWORD> --input-dir build .
```

Mac harus satu jaringan dengan ESP32. Relay mati beberapa detik saat ESP32 restart.
`secrets.h` (OTA/MQTT) tidak ada di repo: minta ke pemilik proyek, contoh di `secrets.h.example`.
