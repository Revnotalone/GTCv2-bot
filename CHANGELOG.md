# Changelog

## 2.0.0

### Ditambahkan
- Alur otomatis `search → number-detail` untuk Cari Tag (tidak perlu klik menu lagi).
- Cache hasil lookup per pengguna (default 10 menit) — hasil sama tidak memotong kuota.
- Health credential: round-robin, sticky, cooldown otomatis, failover, dan tes credential dari Admin Panel.
- Pagination tag (20 per halaman) dan pemecahan pesan panjang.
- Perintah `/id`, `/kuota`, tombol "Coba Lagi" yang menyimpan nomor terakhir.
- Migrasi otomatis skema v1 → v2.
- `tools/probe.js` untuk diagnostik API nyata dan `tools/smoke.js` untuk uji end-to-end.
- 28 unit test.

### Diperbaiki
- Cari Tag gagal bila dipanggil tanpa Lihat Profil lebih dulu.
- Race condition kuota: kuota kini dipotong atomik sebelum request dan dikembalikan bila gagal.
- Perbandingan tanggal UTC vs lokal pada statistik harian.
- Ketidakcocokan zona waktu langganan dan reset kuota.
- Validasi Final Key (wajib 64 hex) yang sebelumnya hanya mengecek panjang >= 16.
- Proses bisa mati karena promise rejection pada `answerCallbackQuery`.
- Tag panjang melebihi batas 4096 karakter Telegram.
- Pesan credential tertinggal di riwayat chat.

### Keamanan
- Menghapus dependency `node-telegram-bot-api@0.66` beserta rantai `request`/`form-data`/`qs`
  yang memiliki 2 CVE critical dan 7 moderate. Kini tanpa dependency runtime.
- Pesan berisi credential dihapus otomatis setelah disimpan.
- `config.example.json` ditambahkan; `config.json` tidak lagi ikut ter-track.

### Perubahan tak kompatibel
- Skema database baru (migrasi otomatis, backup `data/bot.sqlite` tetap disarankan).
- `dailyQuota` dan `getcontact.credentials` di config tidak dipakai lagi.
- Minimal Node.js 22.13.
