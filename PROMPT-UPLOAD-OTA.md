Tolong upload firmware ESP32 greenhouse saya lewat WiFi (OTA). Mac saya sekarang sudah tersambung ke WiFi yang sama dengan ESP32 di greenhouse.

Konteks:
- Project: /Users/user/Polinela-backup/firmware/HydroController (board esp32:esp32:esp32s3, pakai arduino-cli)
- Firmware ini sudah berisi 2 perubahan yang belum ter-upload:
  1. Perbaikan bug panel DWIN di syncDwinMaster(): perintah dari aplikasi (mis. r3on) tidak lagi dibatalkan "dwin_manual_off" 1 detik kemudian.
  2. Exhaust fan otomatis: nyala di atas 32°C, mati di bawah 30°C (FAN_AUTO_ENABLED, CLIMATE_T_ON/OFF di config.h). Perintah manual dari app/panel tetap menang selama 10 menit.
- OTA: hostname HydroController-ESP32, port 3232, password ada di secrets.h (OTA_PASSWORD). Ada juga halaman web OTA di port 80.

Langkah:
1. Cari IP ESP32 di jaringan ini (coba HydroController-ESP32.local, mDNS _arduino._tcp, atau cek perangkat di subnet yang membuka port 80/3232). Kalau tidak ketemu, tanya saya IP-nya.
2. Compile ulang firmware dan pastikan sukses.
3. Sebelum upload, ingatkan saya bahwa ESP32 akan restart dan relay mati beberapa detik, lalu tunggu saya bilang OK.
4. Upload lewat OTA (arduino-cli upload --protocol network dengan password dari secrets.h, atau espota.py).
5. Setelah ESP32 online lagi, cek lewat backend lokal (http://localhost:5060, token di backend/.env) bahwa device online dan heartbeat uptime-nya reset.
6. Jelaskan ke saya cara tes: tekan r3 ON di aplikasi → status harus "Terkonfirmasi", bukan "Dibatalkan panel/guard", dan tombol kipas di layar DWIN ikut ON.
