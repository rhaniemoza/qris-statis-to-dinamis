// qris.js — QRIS statis -> dinamis (EMVCo TLV + CRC16-CCITT).
// Dipakai Jalur 1 (semi-otomatis) pembayaran QRIS bot WA.
// Zero-dependency. Payload QRIS statis dibaca dari env QRIS_STATIC saat
// runtime — JANGAN PERNAH tulis payload mentah ke file atau log.
// Referensi: verssache/qris-dinamis (557★), @nurafandito/qris-static-dynamic-core.
// Algoritma terverifikasi 26 Nov 2026 terhadap dua library + payload asli
// pengguna (acquirer Nobu Bank, CRC valid, konversi Rp30.000 valid).
'use strict';

// CRC16-CCITT (poly 0x1021, init 0xFFFF). Uji standar: crc16ccitt('123456789') === '29B1'.
function crc16ccitt(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
      crc &= 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

// Parse string TLV "IDLLVV..." -> [{id, len, value}]. Berhenti rapi kalau rusak.
function parseTLV(s) {
  const out = [];
  let i = 0;
  while (i + 4 <= s.length) {
    const id = s.slice(i, i + 2);
    const len = parseInt(s.slice(i + 2, i + 4), 10);
    if (isNaN(len) || i + 4 + len > s.length) break;
    out.push({ id, len, value: s.slice(i + 4, i + 4 + len) });
    i += 4 + len;
  }
  return out;
}

function fieldsToString(fields) {
  return fields.map(f => f.id + String(f.value.length).padStart(2, '0') + f.value).join('');
}

// Validasi dasar payload QRIS: struktur TLV utuh + CRC (tag 63) cocok.
// Mengembalikan { valid: true } atau { valid: false, reason }.
function validateQRIS(payload) {
  if (typeof payload !== 'string' || payload.length < 20) {
    return { valid: false, reason: 'payload terlalu pendek / bukan string' };
  }
  const fields = parseTLV(payload);
  if (fields.length < 5) return { valid: false, reason: 'struktur TLV tidak lengkap' };
  const crcField = fields.find(f => f.id === '63');
  if (!crcField) return { valid: false, reason: 'tag 63 (CRC) tidak ada' };
  const body = payload.slice(0, payload.length - 8);
  if (crc16ccitt(body + '6304') !== crcField.value) {
    return { valid: false, reason: 'CRC tidak cocok' };
  }
  return { valid: true };
}

// Ubah QRIS statis -> dinamis dengan jumlah tertentu (rupiah, integer).
// Tag 01: '11' (statis) -> '12' (dinamis). Sisipkan tag 54 (jumlah).
// Hitung ulang CRC16 (tag 63). Mengembalikan string payload dinamis.
// Melempar Error kalau payload statis tidak valid atau jumlah tidak sah.
function toDynamic(staticPayload, amount) {
  const amountStr = String(Math.trunc(amount));
  if (!/^[1-9][0-9]*$/.test(amountStr)) {
    throw new Error('jumlah harus bilangan bulat positif');
  }
  const check = validateQRIS(staticPayload);
  if (!check.valid) throw new Error('payload statis tidak valid: ' + check.reason);
  const fields = parseTLV(staticPayload)
    .filter(f => f.id !== '54' && f.id !== '63')
    .map(f => (f.id === '01' ? { id: '01', value: '12' } : f));
  // Sisipkan tag 54 sebelum tag 58 (negara) bila ada, kalau tidak di akhir.
  const amountField = { id: '54', value: amountStr };
  const idx58 = fields.findIndex(f => f.id === '58');
  if (idx58 >= 0) fields.splice(idx58, 0, amountField);
  else fields.push(amountField);
  const body = fieldsToString(fields);
  return body + '6304' + crc16ccitt(body + '6304');
}

// Ambil identifier acquirer saja (tag 26 sub 00, mis. "COM.NOBUBANK.WWW").
// Dipakai untuk memutuskan jalur (GoPay/ShopeePay vs lainnya).
// TIDAK PERNAH mengembalikan nomor merchant / subfield lain.
function getAcquirer(payload) {
  const t26 = (parseTLV(payload).find(f => f.id === '26') || {}).value;
  if (!t26) return null;
  return (parseTLV(t26).find(s => s.id === '00') || {}).value || null;
}

// Nama merchant (tag 59) — untuk ditampilkan ke pembeli, mis. "MBL416311 Syifa Cell".
function getMerchantName(payload) {
  return (parseTLV(payload).find(f => f.id === '59') || {}).value || null;
}

module.exports = { crc16ccitt, parseTLV, fieldsToString, validateQRIS, toDynamic, getAcquirer, getMerchantName };
