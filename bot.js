// qris-telegram-bot — Bot Telegram konverter QRIS statis -> dinamis.
// Dua pemakaian:
//   1. Owner: kirim jumlah saja (mis. 25000) -> QRIS dinamis dari QRIS statis
//      owner yang sudah diset (env QRIS_STATIC / file .env-qris).
//   2. Pengunjung: kirim foto/gambar QRIS statis (atau tempel kode payload-nya),
//      lalu kirim jumlah -> dibalas gambar QRIS dinamis dari QRIS mereka sendiri.
// Plus /order: jalur buat yang mau dibuatin bot kayak gini.
// Zero-dep untuk API Telegram (fetch + FormData bawaan Node 22+).
// Depedensi hanya: qrcode (gambar QR), jpeg-js + pngjs + jsqr (baca foto QRIS).
// KEAMANAN: payload QRIS TIDAK PERNAH ditulis ke log/file. Token bot + payload
// statis owner hanya dibaca dari env/file .env-qris saat runtime.
'use strict';

const fs = require('fs');
const path = require('path');
const QRCode = require('qrcode');
const jpeg = require('jpeg-js');
const { PNG } = require('pngjs');
const jsQR = require('jsqr');
const qris = require('./qris');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const OWNER_IDS = (process.env.OWNER_TELEGRAM_ID || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const WA_ORDER = process.env.WA_ORDER_NUMBER || '6285839302179'; // nomor WA utama
const API = 'https://api.telegram.org/bot' + TOKEN;
const FILE_API = 'https://api.telegram.org/file/bot' + TOKEN;

const PENDING_TTL_MS = 10 * 60 * 1000; // sesi pengunjung 10 menit
const MAX_AMOUNT = 100000000; // Rp100 jt
const sessions = new Map(); // chatId -> { payload, at }
const awaitingAmount = new Set(); // chatId owner yang habis tekan /qris, tinggal kirim nominal
const rateLimit = new Map(); // chatId -> { count, hourStart, lastAt }

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

// ---------- util ----------

function formatRp(n) {
  return 'Rp' + n.toLocaleString('id-ID');
}

// Parse jumlah dari teks: "25000", "25.000", "25,000", "25rb", "25 ribu", "2jt".
function parseAmount(text) {
  if (typeof text !== 'string') return null;
  let t = text.toLowerCase().trim().replace(/\s+/g, '');
  let mult = 1;
  if (t.endsWith('ribu')) { mult = 1000; t = t.slice(0, -4); }
  else if (t.endsWith('rb')) { mult = 1000; t = t.slice(0, -2); }
  else if (t.endsWith('juta')) { mult = 1000000; t = t.slice(0, -4); }
  else if (t.endsWith('jt')) { mult = 1000000; t = t.slice(0, -2); }
  t = t.replace(/[.,]/g, '');
  if (!/^[1-9][0-9]*$/.test(t)) return null;
  const n = Number(t) * mult;
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_AMOUNT) return null;
  return n;
}

function isOwner(chatId) {
  return OWNER_IDS.includes(String(chatId));
}

// Baca payload statis owner: env QRIS_STATIC dulu, lalu file .env-qris
// (folder bot, lalu folder waha-order-bot di VPS). Nilai tidak pernah di-log.
function loadOwnerPayload() {
  if (process.env.QRIS_STATIC) return process.env.QRIS_STATIC.trim();
  const candidates = [
    path.join(__dirname, '.env-qris'),
    '/data/workspace/waha-order-bot/.env-qris',
  ];
  for (const f of candidates) {
    try {
      const raw = fs.readFileSync(f, 'utf8');
      const m = raw.match(/^QRIS_STATIC\s*=\s*(.+?)\s*$/m);
      if (m) return m[1].trim();
    } catch (e) { /* file tidak ada -> coba berikutnya */ }
  }
  return null;
}

// ---------- Telegram API (fetch) ----------

async function tg(method, body, isForm) {
  const url = API + '/' + method;
  const res = await fetch(url, isForm ? { method: 'POST', body }
    : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
      });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    throw new Error('Telegram ' + method + ' gagal: ' + (data.description || res.status));
  }
  return data.result;
}

async function sendMessage(chatId, text, extra) {
  return tg('sendMessage', Object.assign({ chat_id: chatId, text }, extra || {}));
}

async function sendPhoto(chatId, pngBuffer, caption) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  form.append('caption', caption);
  form.append('photo', new Blob([pngBuffer], { type: 'image/png' }), 'qris.png');
  return tg('sendPhoto', form, true);
}

async function downloadFile(fileId) {
  const f = await tg('getFile', { file_id: fileId });
  const res = await fetch(FILE_API + '/' + f.file_path);
  if (!res.ok) throw new Error('unduh file Telegram gagal: ' + res.status);
  return Buffer.from(await res.arrayBuffer());
}

// Decode QR dari buffer gambar (JPEG dulu, lalu PNG). Kembalikan string payload atau null.
function decodeQrImage(buf) {
  const tries = [];
  try {
    const j = jpeg.decode(buf, { maxMemoryUsageInMB: 512 });
    tries.push(j);
  } catch (e) { /* bukan JPEG */ }
  try {
    const p = PNG.sync.read(buf);
    tries.push({ data: p.data, width: p.width, height: p.height });
  } catch (e) { /* bukan PNG */ }
  for (const img of tries) {
    const code = jsQR(new Uint8ClampedArray(img.data), img.width, img.height);
    if (code && code.data) return code.data;
  }
  return null;
}

// ---------- rate limit ringan ----------

function tooFast(chatId) {
  const now = Date.now();
  const r = rateLimit.get(chatId) || { count: 0, hourStart: now, lastAt: 0 };
  if (now - r.hourStart > 3600000) { r.count = 0; r.hourStart = now; }
  if (now - r.lastAt < 2000) return true; // min jeda 2 detik
  if (r.count >= 30) return true; // maks 30 pesan/jam per chat
  r.count += 1;
  r.lastAt = now;
  rateLimit.set(chatId, r);
  return false;
}

// ---------- teks bot ----------

const ORDER_KEYBOARD = {
  reply_markup: {
    inline_keyboard: [[{ text: 'Mau dibuatin bot kayak gini', callback_data: 'order' }]],
  },
};

function startText(owner) {
  let t = 'Halo! Gue bot konverter QRIS — ubah QRIS statis jadi dinamis sesuai jumlah bayar.\n\n'
    + 'Caranya:\n'
    + '1. Kirim foto/gambar QRIS statis lo, atau tempel kode payload-nya.\n'
    + '2. Kirim jumlahnya (mis. 25000 atau 25rb).\n'
    + '3. Gue balas gambar QRIS dinamis — tinggal scan, nominalnya udah pas.\n\n'
    + 'Perintah: /qris terus masukin nominal (owner), /order (mau dibuatin bot), /id (cek ID Telegram lo).';
  if (owner) {
    t += '\n\nLo owner — kirim jumlah aja (mis. 25000), gue bikinin QRIS dinamis dari QRIS lo.';
  }
  return t;
}

const ORDER_TEXT =
  'Mau punya bot konverter QRIS kayak gini buat usaha lo?\n\n'
  + 'Bot ini bisa: terima foto QRIS statis, ubah jadi dinamis sesuai jumlah, dan balas gambar QRIS-nya — pelanggan tinggal scan.\n\n'
  + 'Chat aja ke WA: https://wa.me/' + WA_ORDER + '\n'
  + 'Bilang "mau dibuatin bot QRIS", nanti dibantu sampai jalan.';

// Menu perintah di samping kiri kotak chat Telegram (tombol "/").
const COMMANDS = [
  { command: 'start', description: 'Mulai bot dan lihat cara pakai' },
  { command: 'qris', description: 'Buat QRIS dinamis — tinggal masukin nominal' },
];

// ---------- alur ----------

async function replyDynamic(chatId, staticPayload, amount) {
  const dynamic = qris.toDynamic(staticPayload, amount);
  const merchant = qris.getMerchantName(staticPayload) || 'QRIS';
  const png = await QRCode.toBuffer(dynamic, { width: 512, margin: 2, errorCorrectionLevel: 'M' });
  const caption = 'QRIS dinamis ' + formatRp(amount) + '\n'
    + 'Merchant: ' + merchant + '\n'
    + 'Scan pakai aplikasi pembayaran apa aja. Nominal udah pas — jangan diubah.\n'
    + 'Bayar dalam 10 menit ya.';
  await sendPhoto(chatId, png, caption);
  log('convert ok chat=' + chatId + ' amount=' + amount + ' merchant=' + merchant);
}

function getSession(chatId) {
  const s = sessions.get(chatId);
  if (!s) return null;
  if (Date.now() - s.at > PENDING_TTL_MS) { sessions.delete(chatId); return null; }
  return s;
}

async function handleUpdate(upd) {
  if (upd.callback_query) {
    const cq = upd.callback_query;
    if (cq.data === 'order') {
      await sendMessage(cq.message.chat.id, ORDER_TEXT);
      await tg('answerCallbackQuery', { callback_query_id: cq.id });
    }
    return;
  }
  const msg = upd.message;
  if (!msg || !msg.chat) return;
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();

  if (tooFast(chatId)) return; // diam saat spam

  try {
    // /start
    if (text === '/start' || text.startsWith('/start ')) {
      await sendMessage(chatId, startText(isOwner(chatId)), ORDER_KEYBOARD);
      return;
    }
    // /id — buat setup owner
    if (text === '/id') {
      await sendMessage(chatId, 'ID Telegram lo: ' + chatId);
      return;
    }
    // /order
    if (text === '/order') {
      await sendMessage(chatId, ORDER_TEXT);
      return;
    }
    // /qris — tekan dari menu, terus kirim nominal. /qris 25000 juga tetap jalan.
    if (text.startsWith('/qris')) {
      if (!isOwner(chatId)) {
        await sendMessage(chatId, 'Perintah /qris cuma buat owner. Kalau mau convert QRIS lo sendiri, kirim foto QRIS-nya dulu ya.');
        return;
      }
      const amount = parseAmount(text.slice(5).trim());
      if (amount) {
        const payload = loadOwnerPayload();
        if (!payload) {
          await sendMessage(chatId, 'QRIS statis owner belum diset di server. Kabari admin ya.');
          return;
        }
        await replyDynamic(chatId, payload, amount);
        return;
      }
      sessions.delete(chatId);
      awaitingAmount.add(chatId);
      await sendMessage(chatId, 'Masukin nominalnya, misal 25000 atau 25rb.');
      return;
    }

    // Foto / dokumen gambar QRIS (pengunjung maupun owner)
    const photo = msg.photo ? msg.photo[msg.photo.length - 1] : null;
    const doc = msg.document && msg.document.mime_type && msg.document.mime_type.startsWith('image/')
      ? msg.document : null;
    const fileId = photo ? photo.file_id : (doc ? doc.file_id : null);
    if (fileId) {
      const captionAmount = msg.caption ? parseAmount(msg.caption) : null;
      let buf;
      try {
        buf = await downloadFile(fileId);
      } catch (e) {
        await sendMessage(chatId, 'Gagal unduh gambarnya. Coba kirim ulang ya.');
        return;
      }
      const payload = decodeQrImage(buf);
      if (!payload) {
        await sendMessage(chatId, 'Kode QR di gambar nggak kebaca. Coba foto yang lebih jelas, atau tempel kode payload QRIS-nya sebagai teks.');
        return;
      }
      const check = qris.validateQRIS(payload);
      if (!check.valid) {
        await sendMessage(chatId, 'QRIS di gambar nggak valid (' + check.reason + '). Pastikan itu kode QRIS statis ya.');
        return;
      }
      if (captionAmount) {
        await replyDynamic(chatId, payload, captionAmount);
      } else {
        sessions.set(chatId, { payload, at: Date.now() });
        await sendMessage(chatId, 'QRIS kebaca (' + (qris.getMerchantName(payload) || 'QRIS') + '). Sekarang kirim jumlahnya, mis. 25000 atau 25rb.');
      }
      return;
    }

    // Tempel payload QRIS sebagai teks
    if (text.startsWith('000201')) {
      const check = qris.validateQRIS(text);
      if (!check.valid) {
        await sendMessage(chatId, 'Payload QRIS nggak valid (' + check.reason + '). Coba cek lagi kodenya.');
        return;
      }
      sessions.set(chatId, { payload: text, at: Date.now() });
      await sendMessage(chatId, 'QRIS kebaca (' + (qris.getMerchantName(text) || 'QRIS') + '). Sekarang kirim jumlahnya, mis. 25000 atau 25rb.');
      return;
    }

    // Jumlah polos
    const amount = parseAmount(text);
    if (amount) {
      if (isOwner(chatId)) {
        awaitingAmount.delete(chatId);
        const payload = loadOwnerPayload();
        if (!payload) {
          await sendMessage(chatId, 'QRIS statis owner belum diset di server. Kabari admin ya.');
          return;
        }
        await replyDynamic(chatId, payload, amount);
        return;
      }
      const s = getSession(chatId);
      if (s) {
        sessions.delete(chatId);
        await replyDynamic(chatId, s.payload, amount);
        return;
      }
      await sendMessage(chatId, 'Kirim foto QRIS statis lo dulu (atau tempel kode payload-nya), baru kirim jumlahnya.');
      return;
    }

    // Selain itu: bantuan singkat
    await sendMessage(chatId, 'Kirim foto QRIS statis lo (atau tempel kode payload-nya), lalu kirim jumlahnya. Ketik /start buat panduan lengkap.', ORDER_KEYBOARD);
  } catch (e) {
    log('error chat=' + chatId + ':', e.message);
    try {
      await sendMessage(chatId, 'Ada yang error, coba lagi sebentar ya.');
    } catch (e2) { /* abaikan */ }
  }
}

// ---------- polling ----------

async function pollOnce(offset) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 35000);
  try {
    const res = await fetch(API + '/getUpdates?offset=' + offset + '&timeout=30', { signal: ctrl.signal });
    const data = await res.json();
    if (!data.ok) throw new Error('getUpdates: ' + (data.description || 'gagal'));
    let next = offset;
    for (const upd of data.result || []) {
      next = Math.max(next, upd.update_id + 1);
      await handleUpdate(upd);
    }
    return next;
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  if (!TOKEN) {
    console.error('TELEGRAM_BOT_TOKEN belum diset. Isi env dulu, mis.:\n'
      + '  TELEGRAM_BOT_TOKEN=123456:ABC... node bot.js');
    process.exit(1);
  }
  const me = await tg('getMe', {});
  log('bot jalan sebagai @' + me.username + ' (id ' + me.id + ')'
    + (OWNER_IDS.length ? ', owner: ' + OWNER_IDS.join(',') : ', owner belum diset (kirim /id ke bot lalu isi OWNER_TELEGRAM_ID)'));
  try {
    await tg('setMyCommands', { commands: COMMANDS });
    log('menu perintah diset: /start, /qris');
  } catch (e) {
    log('setMyCommands gagal:', e.message);
  }
  let offset = 0;
  for (;;) {
    try {
      offset = await pollOnce(offset);
    } catch (e) {
      log('poll error:', e.message, '— coba lagi 5 detik');
      await new Promise(r => setTimeout(r, 5000));
    }
  }
}

if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}

module.exports = { parseAmount, formatRp, decodeQrImage, startText, ORDER_TEXT };
