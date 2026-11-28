// test-bot.js — tes bot QRIS Telegram TANPA payload asli.
// Payload tes dibuat sintetis (merchant fiktif) + CRC dihitung modul sendiri,
// jadi tidak ada data asli pengguna di sini.
'use strict';

const assert = require('assert');
const QRCode = require('qrcode');
const jpeg = require('jpeg-js');
const { PNG } = require('pngjs');
const qris = require('./qris');
const bot = require('./bot');

let pass = 0;
function ok(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.then(() => { pass++; console.log('PASS', name); });
    pass++;
    console.log('PASS', name);
  } catch (e) {
    console.error('FAIL', name, '-', e.message);
    process.exitCode = 1;
  }
}

// --- payload sintetis yang valid ---
function tlv(id, v) { return id + String(v.length).padStart(2, '0') + v; }
function makeTestPayload() {
  const f26 = tlv('00', 'COM.TEST.WWW') + tlv('01', '123456789') + tlv('02', 'TEST');
  const body = tlv('00', '01') + tlv('01', '11') + tlv('26', f26)
    + tlv('52', '4812') + tlv('53', '360') + tlv('58', 'ID')
    + tlv('59', 'TOKO TEST') + tlv('60', 'Jambi');
  return body + '6304' + qris.crc16ccitt(body + '6304');
}
const TEST_PAYLOAD = makeTestPayload();

async function main() {
  ok('payload tes valid', () => {
    assert.strictEqual(qris.validateQRIS(TEST_PAYLOAD).valid, true);
    assert.strictEqual(qris.getMerchantName(TEST_PAYLOAD), 'TOKO TEST');
    assert.strictEqual(qris.getAcquirer(TEST_PAYLOAD), 'COM.TEST.WWW');
  });

  ok('toDynamic: statis->dinamis + CRC valid', () => {
    const dyn = qris.toDynamic(TEST_PAYLOAD, 25000);
    assert.strictEqual(qris.validateQRIS(dyn).valid, true);
    assert.ok(dyn.includes('540525000'), 'tag 54 harus ada = 25000');
    const f01 = qris.parseTLV(dyn).find(f => f.id === '01');
    assert.strictEqual(f01.value, '12');
  });

  ok('parseAmount', () => {
    const p = bot.parseAmount;
    assert.strictEqual(p('25000'), 25000);
    assert.strictEqual(p('25.000'), 25000);
    assert.strictEqual(p('25,000'), 25000);
    assert.strictEqual(p('25rb'), 25000);
    assert.strictEqual(p('25 ribu'), 25000);
    assert.strictEqual(p('2jt'), 2000000);
    assert.strictEqual(p('1juta'), 1000000);
    assert.strictEqual(p('  10000  '), 10000);
    assert.strictEqual(p('0'), null);
    assert.strictEqual(p('abc'), null);
    assert.strictEqual(p(''), null);
    assert.strictEqual(p('-5000'), null);
    assert.strictEqual(p('100000001'), null); // di atas batas
  });

  ok('formatRp', () => {
    assert.strictEqual(bot.formatRp(25000), 'Rp25.000');
    assert.strictEqual(bot.formatRp(1000000), 'Rp1.000.000');
  });

  ok('startText + order text ada', () => {
    assert.ok(bot.startText(false).includes('/order'));
    assert.ok(bot.startText(true).includes('owner'));
    assert.ok(bot.ORDER_TEXT.includes('wa.me/6285839302179'));
  });

  // Round-trip foto: QR PNG -> decode -> payload sama
  await ok('decode foto QRIS (PNG)', async () => {
    const png = await QRCode.toBuffer(TEST_PAYLOAD, { width: 512, margin: 2 });
    const out = bot.decodeQrImage(png);
    assert.strictEqual(out, TEST_PAYLOAD);
  });

  await ok('decode foto QRIS (JPEG, jalur Telegram)', async () => {
    const png = await QRCode.toBuffer(TEST_PAYLOAD, { width: 512, margin: 2 });
    const raw = PNG.sync.read(png);
    const jpg = jpeg.encode({ data: raw.data, width: raw.width, height: raw.height }, 90);
    const out = bot.decodeQrImage(jpg.data);
    assert.strictEqual(out, TEST_PAYLOAD);
  });

  await ok('decode gambar acak -> null', async () => {
    const png = await QRCode.toBuffer('hello world', { width: 256, margin: 2 });
    const raw = PNG.sync.read(png);
    const jpg = jpeg.encode({ data: raw.data, width: raw.width, height: raw.height }, 90);
    // 'hello world' BUKAN payload QRIS valid, tapi QR-nya tetap kebaca sebagai teks
    assert.strictEqual(bot.decodeQrImage(jpg.data), 'hello world');
    assert.strictEqual(qris.validateQRIS('hello world').valid, false);
  });

  console.log('\n' + pass + ' tes lolos' + (process.exitCode ? ' (ADA YANG GAGAL)' : ' — semua OK'));
}

main();
