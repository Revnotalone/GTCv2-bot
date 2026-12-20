'use strict';

/**
 * Uji end-to-end tanpa jaringan nyata: server HTTP tiruan meniru Bot API Telegram
 * dan API GetContact, lalu index.js dijalankan sebagai subprocess.
 *
 * Jalankan: node tools/smoke.js
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');

const FINAL_KEY = crypto.randomBytes(32).toString('hex');
const HMAC_SECRET = crypto.randomBytes(32).toString('hex');
const KNOWN_KEYS = [FINAL_KEY];

const queue = [];
const sent = [];
const edits = [];
const deleted = [];
const callbacks = [];
const getcontactCalls = [];
let messageId = 100;

function pushUpdate(update) { queue.push({ update_id: queue.length + 1, ...update }); }

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  const url = new URL(req.url, 'http://localhost');

  // ---- GetContact API tiruan
  if (url.pathname.startsWith('/v2.8/')) {
    const body = JSON.parse(raw);
    const encrypted = Buffer.from(body.data, 'base64');
    let inner = null;
    for (const hexKey of KNOWN_KEYS) {
      try {
        const decipher = crypto.createDecipheriv('aes-256-ecb', Buffer.from(hexKey, 'hex'), null);
        inner = JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8'));
        break;
      } catch { /* coba key berikutnya */ }
    }
    if (!inner) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ meta: { httpStatusCode: 400, message: 'bad payload' } }));
    }
    getcontactCalls.push({ path: url.pathname, inner });

    // Verifikasi signature agar protokol benar-benar teruji.
    const expected = crypto.createHmac('sha256', Buffer.from(HMAC_SECRET, 'hex'))
      .update(`${req.headers['x-req-timestamp']}-${JSON.stringify(inner)}`).digest('base64');
    if (req.headers['x-req-signature'] !== expected) {
      res.writeHead(403, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ meta: { httpStatusCode: 403, message: 'bad signature' } }));
    }

    if (url.pathname === '/v2.8/search') {
      return rawJson(res, { result: { profile: { displayName: 'Budi Santoso', displayNumber: '+628123456789', country: 'Indonesia', tagCount: 3 }, badge: 'gold' } });
    }
    if (url.pathname === '/v2.8/number-detail') {
      const warmed = getcontactCalls.some(c => c.path === '/v2.8/search' && c.inner.phoneNumber === inner.phoneNumber);
      if (!warmed) {
        res.writeHead(409, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ meta: { httpStatusCode: 409, message: 'number not registered' } }));
      }
      const tags = Array.from({ length: 25 }, (_, i) => ({ tag: i === 0 ? 'penipu' : `tag-${i + 1}`, count: i + 1 }));
      return rawJson(res, { result: { tags } });
    }
  }

  // ---- Bot API tiruan
  const method = url.pathname.split('/').pop();
  const payload = raw ? JSON.parse(raw) : {};

  switch (method) {
    case 'getMe':
      return json(res, { id: 1, is_bot: true, first_name: 'Test', username: 'test_bot' });
    case 'setMyCommands':
      return json(res, true);
    case 'getUpdates': {
      const offset = Number(payload.offset || 0);
      const pending = queue.filter(u => u.update_id >= offset);
      if (!pending.length) {
        await new Promise(resolve => setTimeout(resolve, 120));
        const later = queue.filter(u => u.update_id >= offset);
        return json(res, later);
      }
      return json(res, pending);
    }
    case 'sendMessage': {
      messageId += 1;
      sent.push({ chatId: payload.chat_id, text: payload.text, markup: payload.reply_markup, id: messageId });
      return json(res, { message_id: messageId, chat: { id: payload.chat_id }, text: payload.text });
    }
    case 'editMessageText': {
      const target = sent.find(m => m.id === payload.message_id);
      if (target && target.text === payload.text) {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' }));
      }
      if (target) { target.text = payload.text; target.markup = payload.reply_markup; }
      edits.push({ id: payload.message_id, text: payload.text, markup: payload.reply_markup });
      return json(res, { message_id: payload.message_id, chat: { id: payload.chat_id }, text: payload.text });
    }
    case 'deleteMessage':
      deleted.push(payload.message_id);
      return json(res, true);
    case 'answerCallbackQuery':
      callbacks.push(payload.callback_query_id);
      return json(res, true);
    case 'sendChatAction':
      return json(res, true);
    case 'sendPhoto':
      messageId += 1;
      sent.push({ chatId: payload.chat_id, photo: payload.photo, caption: payload.caption, id: messageId });
      return json(res, { message_id: messageId, chat: { id: payload.chat_id } });
    default:
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error_code: 404, description: `unknown method ${method}` }));
  }
});

function json(res, result) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, result }));
}

function rawJson(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const apiRoot = `http://127.0.0.1:${port}`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtc-smoke-'));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    botToken: '123456789:AAHtest-token_abc',
    adminIds: [555],
    timezone: 'Asia/Jakarta',
    dbPath: 'bot.sqlite',
    cacheTtlMs: 600000,
    pruneDays: 30,
    limits: { minIntervalMs: 0, maxConcurrentLookups: 4 },
    telegramApiRoot: apiRoot,
    getcontact: {
      baseUrl: apiRoot, countryCode: 'id', androidOs: 'android 9', appVersion: '8.4.0',
      lang: 'en_US', clientDeviceId: 'dev', hmacSecretKey: HMAC_SECRET, timeoutMs: 5000,
      credentialCooldownMs: 1000, maxCredentialAttempts: 3,
      flow: { tagsSearchFirst: true, reuseSearchTags: true },
    },
  }, null, 2));

  // Isi credential & langganan langsung ke DB sebelum bot jalan.
  const { Store } = require('../src/db');
  const seed = new Store(path.join(dir, 'bot.sqlite'));
  seed.addCredential({ name: 'utama', finalKey: FINAL_KEY, token: 'token-abcdef123', deviceId: 'dev' });
  seed.addSubscription(777, 30, 5);
  seed.close();

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'), configPath], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });

  const checks = [];
  const check = (name, ok, extra = '') => {
    checks.push({ name, ok, extra });
    console.log(`${ok ? '✅' : '❌'} ${name}${extra ? ` — ${extra}` : ''}`);
  };

  try {
    await sleep(700);

    // 1) /start dari admin
    pushUpdate({ message: { message_id: 1, from: { id: 555, is_bot: false, first_name: 'Admin' }, chat: { id: 555, type: 'private' }, text: '/start' } });
    await sleep(400);
    check('admin melihat tombol Admin Panel', sent.some(m => JSON.stringify(m.markup || '').includes('admin')));

    // 2) user non-admin: cari tag
    pushUpdate({ message: { message_id: 2, from: { id: 777, is_bot: false, first_name: 'User' }, chat: { id: 777, type: 'private' }, text: '/start' } });
    await sleep(300);
    check('user biasa tidak melihat Admin Panel',
      !sent.some(m => m.chatId === 777 && JSON.stringify(m.markup || '').includes('"admin"')));

    pushUpdate({ callback_query: { id: 'cb1', from: { id: 777, is_bot: false, first_name: 'User' }, message: { message_id: sent.find(m => m.chatId === 777).id, chat: { id: 777, type: 'private' } }, data: 'search' } });
    await sleep(300);
    check('callback dijawab', callbacks.includes('cb1'));

    pushUpdate({ message: { message_id: 3, from: { id: 777, is_bot: false, first_name: 'User' }, chat: { id: 777, type: 'private' }, text: '+628123456789' } });
    await sleep(1500);

    const tagMsg = [...sent, ...edits].map(m => m.text || '').find(t => t.includes('Hasil Pencarian Tag'));
    check('hasil tag tampil', Boolean(tagMsg));
    check('alur memanggil /search lalu /number-detail',
      getcontactCalls.length >= 2 && getcontactCalls[0].path === '/v2.8/search' && getcontactCalls[1].path === '/v2.8/number-detail',
      getcontactCalls.map(c => c.path).join(' → '));
    check('tag terisi dari API', Boolean(tagMsg && tagMsg.includes('penipu')));
    check('nama profil ikut tampil (dari /search)', Boolean(tagMsg && tagMsg.includes('Budi Santoso')));
    check('kuota berkurang 1', /Sisa kuota hari ini[^\n]*4/.test(tagMsg || ''), (tagMsg || '').match(/Sisa kuota hari ini[^\n]*/)?.[0]);

    // 3) cache: lookup kedua tidak menambah panggilan API
    const before = getcontactCalls.length;
    pushUpdate({ callback_query: { id: 'cb2', from: { id: 777, is_bot: false, first_name: 'User' }, message: { message_id: sent.find(m => m.chatId === 777).id, chat: { id: 777, type: 'private' } }, data: 'profile' } });
    await sleep(200);
    pushUpdate({ message: { message_id: 4, from: { id: 777, is_bot: false, first_name: 'User' }, chat: { id: 777, type: 'private' }, text: '628123456789' } });
    await sleep(900);
    check('lookup kedua memakai cache', getcontactCalls.length === before,
      `panggilan API: ${getcontactCalls.length - before} baru`);
    const cachedMsg = [...sent, ...edits].map(m => m.text || '').find(t => t.includes('Profil GetContact'));
    check('pesan cache ditandai', Boolean(cachedMsg && cachedMsg.includes('cache')));

    // 4) nomor tidak valid
    pushUpdate({ callback_query: { id: 'cb3', from: { id: 777, is_bot: false, first_name: 'User' }, message: { message_id: sent.find(m => m.chatId === 777).id, chat: { id: 777, type: 'private' } }, data: 'search' } });
    await sleep(200);
    pushUpdate({ message: { message_id: 5, from: { id: 777, is_bot: false, first_name: 'User' }, chat: { id: 777, type: 'private' }, text: 'abc' } });
    await sleep(400);
    check('nomor invalid ditolak', [...sent, ...edits].some(m => (m.text || '').includes('Nomor tidak valid')));

    // 5) admin tambah credential lewat chat (pesan harus dihapus)
    pushUpdate({ callback_query: { id: 'cb4', from: { id: 555, is_bot: false, first_name: 'Admin' }, message: { message_id: sent.find(m => m.chatId === 555).id, chat: { id: 555, type: 'private' } }, data: 'adm:cred_add' } });
    await sleep(200);
    const newKey = crypto.randomBytes(32).toString('hex');
    KNOWN_KEYS.push(newKey);
    pushUpdate({ message: { message_id: 6, from: { id: 555, is_bot: false, first_name: 'Admin' }, chat: { id: 555, type: 'private' }, text: `akun2\n${newKey}\ntoken-baru-12345\ndev-2` } });
    await sleep(500);
    check('pesan credential dihapus dari chat', deleted.includes(6));
    const verify = new Store(path.join(dir, 'bot.sqlite'));
    check('credential baru tersimpan', verify.activeCredentials().length === 2);
    verify.close();

    // 6) final key pendek ditolak
    pushUpdate({ callback_query: { id: 'cb5', from: { id: 555, is_bot: false, first_name: 'Admin' }, message: { message_id: sent.find(m => m.chatId === 555).id, chat: { id: 555, type: 'private' } }, data: 'adm:cred_add' } });
    await sleep(200);
    pushUpdate({ message: { message_id: 7, from: { id: 555, is_bot: false, first_name: 'Admin' }, chat: { id: 555, type: 'private' }, text: 'akun3\nabc123\ntoken-baru-12345' } });
    await sleep(400);
    check('final key tidak valid ditolak', [...sent, ...edits].some(m => (m.text || '').includes('64 karakter hex')));
    pushUpdate({ message: { message_id: 8, from: { id: 555, is_bot: false, first_name: 'Admin' }, chat: { id: 555, type: 'private' }, text: '/cancel' } });
    await sleep(300);

    // 7) langganan habis
    const db2 = new Store(path.join(dir, 'bot.sqlite'));
    db2.run('UPDATE usage_daily SET used=5 WHERE telegram_id=777');
    db2.close();
    pushUpdate({ callback_query: { id: 'cb6', from: { id: 777, is_bot: false, first_name: 'User' }, message: { message_id: sent.find(m => m.chatId === 777).id, chat: { id: 777, type: 'private' } }, data: 'search' } });
    await sleep(200);
    pushUpdate({ message: { message_id: 9, from: { id: 777, is_bot: false, first_name: 'User' }, chat: { id: 777, type: 'private' }, text: '628999999999' } });
    await sleep(500);
    check('kuota habis ditolak', [...sent, ...edits].some(m => (m.text || '').includes('Kuota harian habis')));


    // 9) menu non-lookup: kuota, panduan, tentang
    for (const [data, needle] of [['quota', 'Kuota Saya'], ['help', 'PANDUAN'], ['about', 'TENTANG']]) {
      pushUpdate({ callback_query: { id: `cbm-${data}`, from: { id: 777, is_bot: false, first_name: 'User' }, message: { message_id: sent.find(m => m.chatId === 777).id, chat: { id: 777, type: 'private' } }, data } });
      await sleep(250);
      check(`menu ${data} tampil`, [...sent, ...edits].some(m => (m.text || '').includes(needle)));
    }

    // 10) pagination tag
    const pagMsg = [...sent, ...edits].map(m => m.text || '').find(t => t.includes('Halaman 1 dari'));
    check('pagination muncul untuk 25 tag', Boolean(pagMsg));
    const navBtn = [...sent, ...edits].map(m => m.markup).find(mk => JSON.stringify(mk || '').includes('tags:628123456789:1'));
    check('tombol halaman berikutnya ada', Boolean(navBtn));
    pushUpdate({ callback_query: { id: 'cbpage', from: { id: 777, is_bot: false, first_name: 'User' }, message: { message_id: sent.find(m => m.chatId === 777).id, chat: { id: 777, type: 'private' } }, data: 'tags:628123456789:1' } });
    await sleep(300);
    check('halaman 2 tampil', [...sent, ...edits].some(m => (m.text || '').includes('Halaman 2 dari')));

    // 11) admin: stats, users, cred_list, delcred, cred_test
    pushUpdate({ callback_query: { id: 'cba1', from: { id: 555, is_bot: false, first_name: 'Admin' }, message: { message_id: sent.find(m => m.chatId === 555).id, chat: { id: 555, type: 'private' } }, data: 'adm:stats' } });
    await sleep(250);
    check('statistik tampil', [...sent, ...edits].some(m => (m.text || '').includes('Statistik')));

    pushUpdate({ callback_query: { id: 'cba2', from: { id: 555, is_bot: false, first_name: 'Admin' }, message: { message_id: sent.find(m => m.chatId === 555).id, chat: { id: 555, type: 'private' } }, data: 'adm:users' } });
    await sleep(250);
    check('daftar pengguna tampil', [...sent, ...edits].some(m => (m.text || '').includes('Pengguna terbaru')));

    pushUpdate({ callback_query: { id: 'cba3', from: { id: 555, is_bot: false, first_name: 'Admin' }, message: { message_id: sent.find(m => m.chatId === 555).id, chat: { id: 555, type: 'private' } }, data: 'adm:cred_list' } });
    await sleep(250);
    check('daftar credential tampil', [...sent, ...edits].some(m => (m.text || '').includes('Credential aktif')));

    pushUpdate({ callback_query: { id: 'cba4', from: { id: 555, is_bot: false, first_name: 'Admin' }, message: { message_id: sent.find(m => m.chatId === 555).id, chat: { id: 555, type: 'private' } }, data: 'adm:cred_test' } });
    await sleep(200);
    pushUpdate({ message: { message_id: 20, from: { id: 555, is_bot: false, first_name: 'Admin' }, chat: { id: 555, type: 'private' }, text: '+628123456789' } });
    await sleep(900);
    check('tes credential menampilkan hasil', [...sent, ...edits].some(m => (m.text || '').includes('Hasil Tes Credential')));

    pushUpdate({ message: { message_id: 21, from: { id: 555, is_bot: false, first_name: 'Admin' }, chat: { id: 555, type: 'private' }, text: '/delcred 2' } });
    await sleep(300);
    check('/delcred menonaktifkan credential', [...sent, ...edits].some(m => (m.text || '').includes('dinonaktifkan')));

    // 12) non-admin tidak bisa akses admin lewat callback
    const adminBefore = [...sent, ...edits].length;
    pushUpdate({ callback_query: { id: 'cbx', from: { id: 777, is_bot: false, first_name: 'User' }, message: { message_id: sent.find(m => m.chatId === 777).id, chat: { id: 777, type: 'private' } }, data: 'adm:stats' } });
    await sleep(300);
    const leaked = [...sent, ...edits].slice(adminBefore).some(m => (m.text || '').includes('Pencarian total'));
    check('non-admin ditolak dari admin callback', !leaked);


    // 13) tombol Admin Panel (callback 'admin') harus membuka panel
    pushUpdate({ callback_query: { id: 'cbadmin', from: { id: 555, is_bot: false, first_name: 'Admin' }, message: { message_id: sent.find(m => m.chatId === 555).id, chat: { id: 555, type: 'private' } }, data: 'admin' } });
    await sleep(350);
    check('tombol Admin Panel membuka panel', [...sent, ...edits].some(m => (m.text || '').includes('Admin Panel')));

    // 14) tombol "Batal"/"Kembali" (callback 'admin') dari state harus menutup state
    pushUpdate({ callback_query: { id: 'cbbatal', from: { id: 555, is_bot: false, first_name: 'Admin' }, message: { message_id: sent.find(m => m.chatId === 555).id, chat: { id: 555, type: 'private' } }, data: 'adm:cred_add' } });
    await sleep(250);
    pushUpdate({ callback_query: { id: 'cbbatal2', from: { id: 555, is_bot: false, first_name: 'Admin' }, message: { message_id: sent.find(m => m.chatId === 555).id, chat: { id: 555, type: 'private' } }, data: 'admin' } });
    await sleep(250);
    const st = new Store(path.join(dir, 'bot.sqlite'));
    check('tombol Batal menghapus state', st.getState(555) === null);
    st.close();

    // 15) callback tak dikenal tidak membuat bot diam
    pushUpdate({ callback_query: { id: 'cbunknown', from: { id: 777, is_bot: false, first_name: 'User' }, message: { message_id: sent.find(m => m.chatId === 777).id, chat: { id: 777, type: 'private' } }, data: 'sampah:tidak:valid' } });
    await sleep(300);
    check('callback tak dikenal kembali ke menu', [...sent, ...edits].some(m => (m.text || '').includes('GETCONTACT BOT')));

    // 8) bot tetap hidup & tidak ada error tak tertangani
    check('proses masih berjalan', child.exitCode === null);
    check('tidak ada uncaught/unhandled', !/Uncaught|Unhandled rejection/.test(log), log.split('\n').filter(l => /Uncaught|Unhandled/.test(l)).join(' '));
  } catch (error) {
    console.error('Smoke test error:', error);
    checks.push({ name: 'exception', ok: false, extra: error.message });
  } finally {
    child.kill('SIGTERM');
    await sleep(300);
    server.close();
    const failed = checks.filter(c => !c.ok);
    console.log(`\n${checks.length - failed.length}/${checks.length} pemeriksaan lolos.`);
    if (failed.length) {
      console.log('\n--- log bot ---\n' + log.slice(-3000));
      process.exit(1);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }
})();
