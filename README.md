# Bot Telegram Konverter QRIS Statis → Dinamis

Bot Telegram: kirim foto QRIS statis (atau tempel payload-nya) + jumlah → dibalas
gambar QRIS dinamis. Dua pemakaian: owner (QRIS sendiri, kirim jumlah aja)
dan pengunjung (pakai QRIS mereka sendiri, buat demo) + tombol `/order`
buat yang mau dibuatin bot serupa — jalur cari pelanggan.

## Cara kerja

- Konversi pakai `qris.js` yang sama dengan bot WA (TLV + CRC16-CCITT,
  terverifikasi 26 Nov 2026). Zero-dep untuk API Telegram (fetch + FormData
  bawaan Node 22+, long polling — tanpa webhook / tanpa port publik).
- Depedensi: `qrcode` (gambar QR), `jpeg-js` + `pngjs` + `jsqr`
  (baca foto QRIS yang dikirim pengunjung).
- Payload QRIS TIDAK PERNAH di-log atau ditulis ke file. Token bot +
  payload statis owner hanya dari env / file `.env-qris` saat runtime.

## Perintah

- `/start` — panduan + tombol order
- `/qris 25000` — owner saja (preset QRIS owner)
- kirim jumlah polos (`25000`, `25rb`, `2jt`) — owner langsung convert;
  pengunjung convert payload yang sudah dikirim sebelumnya
- kirim foto QRIS statis (caption boleh jumlah, mis. foto + caption `25000`)
- `/order` — info pemesanan bot (WA utama)
- `/id` — lihat ID Telegram sendiri (buat setup owner)

## Setup (sekali)

1. Buat bot di Telegram: cari `@BotFather` → `/newbot` → ikuti (nama +
   username) → salin tokennya. JANGAN kirim token di chat.
2. Di VPS, isi token (satu baris, token tidak tampil di layar):
   `read -s -p "Tempel token Telegram lalu Enter: " T && printf 'TELEGRAM_BOT_TOKEN=%s\n' "$T" > ~/qris-telegram-bot/.env && chmod 600 ~/qris-telegram-bot/.env && echo OK`
   (atau: `TELEGRAM_BOT_TOKEN=...` di env saat menjalankan.)
3. Deploy: salin folder ini ke `/data/workspace/qris-telegram-bot/` di VPS,
   `npm install --omit=dev`, lalu jalankan:
   `TELEGRAM_BOT_TOKEN=$(grep TELEGRAM_BOT_TOKEN .env | cut -d= -f2-) OWNER_TELEGRAM_ID=<id> nohup node bot.js > bot.log 2>&1 &`
4. Owner: kirim `/id` ke bot, catat ID-nya, isi `OWNER_TELEGRAM_ID` lalu
   restart bot. Tanpa owner, perintah preset (`/qris`, jumlah polos)
   tidak jalan — pengunjung tetap bisa convert QRIS sendiri.
5. Payload statis owner: bot membaca env `QRIS_STATIC`, lalu file
   `.env-qris` di folder bot, lalu `/data/workspace/waha-order-bot/.env-qris`
   (file yang sama dengan bot WA — tidak ada salinan payload baru).

## Tes lokal

`npm install && npm test` — 8 tes, payload sintetis (merchant fiktif),
tanpa data asli. Semua harus PASS sebelum deploy.

## Batas

- Rate limit ringan: jeda min 2 detik/pesan, maks 30 pesan/jam per chat.
- Sesi pengunjung (payload menunggu jumlah) kedaluwarsa 10 menit.
- Jumlah maks Rp100.000.000 per konversi.
- Bot jalan di VPS Instabox (free): ikut siklus 480 menit + cooldown,
  bukan 24/7 — sama seperti bot WA.
