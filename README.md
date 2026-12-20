# GetContact Telegram Bot v2

Bot Telegram untuk melihat **profil** dan **daftar tag** nomor telepon lewat API GetContact, memakai credential milik Anda sendiri. Berjalan dengan long polling: tanpa webhook, domain publik, MySQL, atau dependency eksternal.

Versi 2 ini menghapus seluruh dependency npm (`node-telegram-bot-api` dan rantai `request` yang punya 2 CVE critical), memperbaiki bug kuota/timezone, dan mengotomatiskan alur **search → number-detail** yang sebelumnya harus diklik manual.

## Yang berubah dari v1

| Masalah di v1 | Perbaikan di v2 |
|---|---|
| Cari Tag error kalau tidak lewat Lihat Profil dulu | Bot otomatis memanggil `/search` (pemanasan) lalu `/number-detail` |
| Credential dipilih acak, yang kena CAPTCHA tetap terpilih | Round-robin + sticky ke yang sukses + cooldown otomatis + failover |
| `npm audit`: 2 critical + 7 moderate | 0 dependency, `npm audit` bersih |
| Kuota bisa ditembus request paralel | Kuota dipotong atomik **sebelum** request, dikembalikan kalau gagal |
| "Pencarian hari ini" selalu 0 antara 00:00–06:59 WIB | Semua tanggal pakai epoch ms + zona waktu `config.timezone` |
| Bot bisa mati karena promise rejection | `unhandledRejection`/`uncaughtException` ditangani + retry polling |
| Final Key 16 karakter diterima lalu gagal saat lookup | Validasi wajib 64 hex saat input |
| Tag >4096 karakter gagal kirim | Pagination 20 tag/halaman + pemecahan pesan |
| Pesan credential tersimpan di riwayat chat | Pesan berisi credential otomatis dihapus |
| Dua README berbeda isi | Satu README |

## Persyaratan

- **Node.js 22.13 atau lebih baru** (`node:sqlite` tanpa flag baru tersedia sejak 22.13).
- Token bot dari [@BotFather](https://t.me/BotFather).
- Telegram numeric ID Anda (kirim `/id` ke bot setelah jalan, atau pakai [@userinfobot](https://t.me/userinfobot)).
- HMAC secret (hex), serta Final Key (64 hex) dan Token GetContact dari aplikasi pembuat credential Anda.

## Instalasi

```bash
npm install          # tidak ada dependency, hanya menyiapkan lockfile
npm start
```

`config.json` sudah ada di dalam paket. Isi nilainya dulu (lihat bagian Konfigurasi). Hentikan bot dengan `Ctrl+C`.

Jika `config.json` hilang, buat ulang dari template:

```bash
cp config.example.json config.json
```

Config bisa diletakkan di lokasi lain dengan argumen:

```bash
node index.js D:\path\config.json
```

## Konfigurasi (`config.json`)

| Kunci | Keterangan | Default |
|---|---|---|
| `botToken` | Token BotFather (wajib) | – |
| `adminIds` | Array ID Telegram admin | `[]` |
| `timezone` | Zona waktu reset kuota & tampilan | `Asia/Jakarta` |
| `dbPath` | Lokasi SQLite (relatif ke config) | `data/bot.sqlite` |
| `cacheTtlMs` | Umur cache hasil lookup | `600000` (10 menit) |
| `pruneDays` | Retensi log sebelum dibersihkan saat start | `30` |
| `limits.minIntervalMs` | Jeda minimum antar-lookup per user | `3000` |
| `limits.maxConcurrentLookups` | Batas lookup paralel | `4` |
| `getcontact.baseUrl` | Alamat API | `https://pbssrv-centralevents.com` |
| `getcontact.hmacSecretKey` | Secret penanda tangan request (wajib, hex) | – |
| `getcontact.timeoutMs` | Timeout per request | `25000` |
| `getcontact.credentialCooldownMs` | Lama cooldown setelah 2× gagal | `600000` |
| `getcontact.maxCredentialAttempts` | Jumlah credential dicoba sebelum menyerah | `3` |
| `getcontact.flow.tagsSearchFirst` | Pemanasan `/search` sebelum `/number-detail` | `true` |
| `getcontact.flow.reuseSearchTags` | Pakai tag dari `/search` bila ada | `true` |

Semua pengaturan — termasuk token bot — hanya dibaca dari `config.json`. Tidak ada environment variable.

### Nilai yang wajib diisi

Minimal tiga hal ini harus diganti sebelum bot bisa jalan:

```json
{
  "botToken": "123456789:AAH...token-dari-BotFather",
  "adminIds": [123456789],
  "getcontact": { "hmacSecretKey": "hex-secret-anda" }
}
```

Kalau belum diisi, bot berhenti dan menampilkan path file yang harus diedit beserta nilai apa yang kurang.

> `dailyQuota` dan `getcontact.credentials` dari config v1 tidak dipakai lagi. Credential hanya dibaca dari database.

## Pemakaian pertama

1. Edit `config.json`: `botToken`, `adminIds` (ID Telegram Anda), `getcontact.hmacSecretKey`.
2. Jalankan `npm start`. Jika ada nilai yang belum diisi, bot berhenti dan menyebutkan file serta baris yang harus diperbaiki.
3. Kirim `/id` ke bot → salin ID ke `adminIds` bila belum sesuai, lalu restart.
4. Kirim `/start`, buka **🛠 Admin Panel**.
5. **➕ Tambah Credential**, kirim dalam satu pesan:
   ```
   Nama akun
   FINAL_KEY_64_HEX
   TOKEN
   DEVICE_ID (opsional)
   ```
   Pesan berisi credential otomatis dihapus setelah tersimpan.
6. **🧪 Tes Credential** untuk memastikan credential hidup sebelum dipakai user.
7. **➕ Beri Langganan** dengan format `TELEGRAM_ID HARI KUOTA_HARIAN`, contoh `123456789 30 20`.

## Perintah

| Perintah | Fungsi |
|---|---|
| `/start`, `/menu` | Menu utama |
| `/cancel` | Batalkan input |
| `/kuota` | Sisa kuota |
| `/id` | Tampilkan ID Telegram Anda |
| `/admin` | Admin Panel (admin) |
| `/delcred ID` | Nonaktifkan credential (admin) |

Nomor: 7–15 digit, boleh diawali `+`; spasi, strip, titik, dan kurung diabaikan. Bot hanya merespons chat pribadi.

## Cara kerja lookup

```
Cari Tag
  ├─ cache?  ── ya ──▶ tampilkan (kuota tidak dipotong)
  └─ tidak
       ├─ potong kuota (atomik)
       ├─ POST /v2.8/search        ← mendaftarkan nomor + profil
       │    └─ tag sudah ada? ── ya ──▶ pakai, selesai
       ├─ POST /v2.8/number-detail ← daftar tag (credential sama)
       └─ simpan cache 10 menit
```

- Body JSON `{countryCode, phoneNumber, source, token}` dienkripsi **AES-256-ECB** dengan Final Key → base64 → `{"data": "..."}`.
- Header `x-req-signature` = base64 HMAC-SHA256 atas `<timestamp>-<json asli>`.
- Respons berisi `data` string didekripsi dengan Final Key yang sama.
- Status 403 → pesan CAPTCHA (bot tidak mencoba melewatinya). 401 → credential ditolak. 429 → rate limit.
- Credential bermasalah masuk cooldown otomatis dan lookup failover ke credential lain.

## Database

SQLite dibuat otomatis di `dbPath`. Skema v1 (tanggal TEXT) **dimigrasi otomatis** ke v2 (epoch ms) saat pertama dijalankan; langganan yang sedang aktif tetap aktif.

| Tabel | Isi |
|---|---|
| `users` | Pengguna bot |
| `subscriptions` | Masa aktif + kuota harian |
| `usage_daily` | Pemakaian per hari (kunci: user + tanggal lokal) |
| `credentials` | Final Key, Token, Device ID (**teks polos**) + status kesehatan |
| `logs` | Riwayat aksi + metadata lookup (nomor disimpan di metadata) |
| `states` | Status input pengguna |
| `cache` | Hasil lookup sementara |

Kuota hanya berkurang untuk lookup yang benar-benar memanggil API; gagal total → kuota dikembalikan.

## Alat bantu

```bash
npm test              # 28 unit test (crypto, DB, kuota, migrasi, alur lookup)
node tools/smoke.js   # uji end-to-end dengan Telegram & GetContact tiruan
npm run probe -- --phone 8123456789
```

`tools/probe.js` memverifikasi ke API nyata: apakah `/number-detail` butuh pemanasan, apakah `/search` sudah membawa `tags`, dan struktur respons yang dipakai parser. Jalankan ini kalau perilaku API berubah.

## Struktur proyek

```
index.js               Bot: routing, command, callback, polling
src/config.js          Load + validasi config
src/db.js              Skema SQLite, kuota atomik, cache, health credential
src/telegram.js        Klien Bot API (fetch, retry, 429/409 handling)
src/getcontact.js      Enkripsi AES, HMAC, request API
src/credentials.js     Round-robin, sticky, failover, probe
src/lookup.js          Orkestrator search → number-detail, cache, dedupe
src/ui.js              Semua teks & keyboard
src/util.js            Escape HTML, validasi nomor, tanggal, split pesan
tools/probe.js         Diagnostik API GetContact
tools/smoke.js         Uji end-to-end dengan server tiruan
test/                  Unit test
```

## Keterbatasan yang diketahui

- Credential disimpan **teks polos** di SQLite. Amankan file DB; jangan bagikan.
- Setiap HTTP 403 dianggap CAPTCHA; penyebab lain (IP block) akan tampil sebagai pesan CAPTCHA.
- Pemilihan credential bergilir, bukan berbasis kuota akun GetContact.
- Cache per pengguna: user berbeda memanggil API untuk nomor yang sama.
- Belum ada generator credential/registrasi akun/VerifyKit — credential tetap dibuat lewat aplikasi terpisah.

## Keamanan & privasi

- **Jangan commit `config.json` atau `data/*.sqlite*`.** Jika pernah ikut ter-commit/terbagi, revoke token lewat BotFather dan ganti HMAC secret.
- Hasil pencarian adalah data pribadi orang lain. Patuhi UU PDP dan ketentuan layanan GetContact. Akses API di luar aplikasi resmi dapat membuat akun diblokir.
