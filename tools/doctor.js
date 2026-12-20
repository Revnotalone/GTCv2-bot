#!/usr/bin/env node
'use strict';

/**
 * Diagnosa kenapa bot tidak merespons.
 *
 * Pemakaian:
 *   node tools/doctor.js
 *   node tools/doctor.js --fix
 *
 * --fix  : hapus webhook yang menggantung & buang update lama yang menumpuk.
 */

const path = require('node:path');
const fs = require('node:fs');
const { loadConfig } = require('../src/config');
const { Store } = require('../src/db');

const args = process.argv.slice(2);
const doFix = args.includes('--fix');
const configArg = args.find(a => !a.startsWith('--'));

const ok = t => console.log(`  ✅ ${t}`);
const bad = t => console.log(`  ❌ ${t}`);
const warn = t => console.log(`  ⚠️  ${t}`);
const info = t => console.log(`     ${t}`);

function section(title) {
  console.log(`\n${title}`);
}

async function tg(token, apiRoot, method, payload = {}) {
  const res = await fetch(`${apiRoot.replace(/\/+$/, '')}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  return body;
}

(async () => {
  let config;
  try {
    config = loadConfig(configArg);
  } catch (error) {
    console.log('\n❌ Config bermasalah:\n');
    console.log(error.message);
    process.exit(1);
  }

  console.log('═'.repeat(58));
  console.log('  DIAGNOSA BOT');
  console.log('═'.repeat(58));

  // ---------------------------------------------------------------- config
  section('1. Config');
  ok(`File     : ${config.__configPath}`);
  ok(`Token    : ${config.botToken.slice(0, 10)}…${config.botToken.slice(-4)}`);
  ok(`Timezone : ${config.timezone}`);
  ok(`Admin ID : ${config.adminIds.length ? config.adminIds.join(', ') : '(kosong!)'}`);
  if (!config.adminIds.length) bad('adminIds kosong — tidak ada yang bisa membuka Admin Panel.');

  // -------------------------------------------------------------- telegram
  section('2. Koneksi ke Telegram');
  const me = await tg(config.botToken, config.telegramApiRoot, 'getMe');
  if (!me.ok) {
    bad(`Token ditolak Telegram: ${me.description || 'unknown'}`);
    info('Perbaiki botToken di config.json. Kalau token pernah dibagikan, revoke di @BotFather.');
    process.exit(1);
  }
  ok(`Bot valid : @${me.result.username} (id ${me.result.id})`);
  if (config.botToken.split(':')[0] !== String(me.result.id)) {
    warn('ID di token berbeda dengan ID bot — token mungkin sudah diganti sebagian.');
  }

  // ------------------------------------------------------------- webhook
  section('3. Webhook (penyebab paling sering bot diam)');
  const wh = await tg(config.botToken, config.telegramApiRoot, 'getWebhookInfo');
  if (!wh.ok) {
    warn(`Tidak bisa membaca getWebhookInfo: ${wh.description || 'unknown'}`);
  } else if (wh.result.url) {
    bad(`Webhook AKTIF: ${wh.result.url}`);
    info('Selama webhook aktif, mode polling TIDAK menerima pesan sama sekali.');
    info('Ini biasanya sisa dari bot lain / percobaan sebelumnya / panel hosting.');
    if (doFix) {
      const del = await tg(config.botToken, config.telegramApiRoot, 'deleteWebhook', { drop_pending_updates: true });
      if (del.ok) ok('Webhook dihapus. Jalankan ulang bot.');
      else bad(`Gagal menghapus webhook: ${del.description}`);
    } else {
      info('Jalankan:  node tools/doctor.js --fix');
    }
  } else {
    ok('Tidak ada webhook aktif (mode polling aman)');
    if (wh.result.pending_update_count) {
      warn(`${wh.result.pending_update_count} update menumpuk dan belum diproses.`);
      if (doFix) {
        await tg(config.botToken, config.telegramApiRoot, 'getUpdates', { offset: -1, timeout: 0 });
        ok('Update lama dibuang.');
      }
    }
  }

  // --------------------------------------------------------- proses ganda
  section('4. Proses ganda (409 Conflict)');
  const poll = await tg(config.botToken, config.telegramApiRoot, 'getUpdates', { offset: -1, timeout: 0 });
  if (poll.ok) {
    ok('Tidak ada proses lain yang memegang koneksi polling');
  } else if (poll.error_code === 409) {
    bad('Bot lain sedang berjalan dengan token yang sama (409 Conflict)');
    info('Cek:  ps aux | grep "node index.js"');
    info('Hentikan semua, sisakan satu saja. Dua instance = keduanya kacau.');
  } else if (poll.error_code === 401) {
    bad('Token tidak valid (401)');
  } else {
    warn(`${poll.error_code}: ${poll.description}`);
  }

  // ---------------------------------------------------------------- database
  section('5. Database');
  if (!fs.existsSync(config.dbPath)) {
    bad(`Database belum dibuat: ${config.dbPath}`);
  } else {
    const store = new Store(config.dbPath);
    const users = store.countUsers();
    const creds = store.activeCredentials();
    const eligible = store.eligibleCredentials();
    const cooling = creds.filter(c => c.cooldown_until > Date.now());

    ok(`File     : ${config.dbPath}`);
    ok(`Pengguna : ${users}`);
    if (!creds.length) {
      bad('Credential aktif: 0 — semua lookup akan gagal');
      info('Buka Admin Panel → Tambah Credential.');
    } else {
      ok(`Credential aktif: ${creds.length} (siap pakai: ${eligible.length})`);
      if (cooling.length) {
        warn(`${cooling.length} credential sedang cooldown (kena CAPTCHA/rate limit)`);
        for (const c of cooling) {
          info(`#${c.id} ${c.name} — ${Math.ceil((c.cooldown_until - Date.now()) / 60000)} menit lagi`);
        }
      }
      for (const c of creds.filter(c => c.last_error)) {
        info(`#${c.id} ${c.name}: ${String(c.last_error).slice(0, 70)}`);
      }
    }

    const subs = store.all('SELECT telegram_id, expires_at, quota_daily FROM subscriptions WHERE active=1 AND expires_at>?', Date.now());
    ok(`Langganan aktif: ${subs.length}`);
    if (!subs.length) {
      warn('Belum ada user berlangganan — user akan melihat "Langganan tidak aktif" saat mencari.');
    }
    for (const s of subs.slice(0, 10)) {
      const used = store.usedToday(s.telegram_id, config.timezone);
      info(`${s.telegram_id}: ${used}/${s.quota_daily} hari ini, s/d ${new Date(s.expires_at).toISOString().slice(0, 10)}`);
    }
    const states = store.all('SELECT telegram_id, state FROM states');
    if (states.length) info(`${states.length} user sedang dalam state input (bisa membuat bot terasa "nyangkut")`);
    store.close();
  }

  // ------------------------------------------------------------- kesimpulan
  section('KESIMPULAN');
  console.log('');
  console.log('  Kalau semua ✅ di atas tapi bot tetap diam, kemungkinan besar');
  console.log('  prosesnya sudah mati (SSH ditutup / terminal ditutup).');
  console.log('');
  console.log('  Cek proses:   ps aux | grep "node index.js"');
  console.log('  Jalankan permanen:');
  console.log('    nohup node index.js > bot.log 2>&1 &');
  console.log('    atau:  pm2 start index.js --name gtc-bot');
  console.log('');
  console.log('  Ingat: bot HANYA membalas di chat pribadi. Pesan di grup/channel');
  console.log('  sengaja diabaikan.');
  console.log('');
})();
