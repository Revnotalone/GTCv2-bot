'use strict';

const { loadConfig } = require('./src/config');
const { Store } = require('./src/db');
const { TelegramClient, TelegramError } = require('./src/telegram');
const { CredentialPool } = require('./src/credentials');
const { LookupService } = require('./src/lookup');
const { isValidFinalKey, requestGetContact } = require('./src/getcontact');
const {
  mainMenu, adminPanel, askPhone, searching, quotaScreen, helpScreen, aboutScreen,
  profileScreen, tagsScreen, errorScreen, invalidPhone, credentialList, kb, btn,
} = require('./src/ui');
const {
  escapeHtml, normalizePhone, isValidPhone, toApiPhone, formatDateTime, splitMessage, sleep,
} = require('./src/util');

// ------------------------------------------------------------------ bootstrap
let config;
try {
  config = loadConfig(process.argv[2]);
} catch (error) {
  console.error(`Gagal memuat konfigurasi: ${error.message}`);
  process.exit(1);
}

const store = new Store(config.dbPath);
const bot = new TelegramClient(config.botToken, { apiRoot: config.telegramApiRoot });
const pool = new CredentialPool(store, { cooldownMs: config.getcontact.credentialCooldownMs });
const lookup = new LookupService({ config, store, pool });

const admins = new Set(config.adminIds.map(Number));
const isAdmin = id => admins.has(Number(id));

const pruneResult = store.prune(config.pruneDays);
if (pruneResult.logs || pruneResult.cache) {
  console.log(`Housekeeping: ${pruneResult.logs} log, ${pruneResult.cache} cache, ${pruneResult.usage} usage dihapus.`);
}

// ------------------------------------------------------------- screen manager
const screenMessages = new Map();
const userLocks = new Map();

function withUserLock(userId, task) {
  const key = Number(userId);
  const previous = userLocks.get(key) || Promise.resolve();
  const next = previous.then(task, task).finally(() => {
    if (userLocks.get(key) === next) userLocks.delete(key);
  });
  userLocks.set(key, next);
  return next;
}

async function showScreen(chatId, userId, screen) {
  const key = Number(userId);
  const { text, options = {} } = screen;
  const payload = {
    ...options,
    reply_markup: options.reply_markup || kb([[btn('🏠 Menu Utama', 'home')]]),
  };
  const previousId = screenMessages.get(key);

  if (previousId) {
    try {
      const message = await bot.editMessageText(chatId, previousId, text, payload);
      screenMessages.set(key, message.message_id);
      return message;
    } catch (error) {
      if (error.isNotModified) return null;
      if (error.isMessageGone) {
        // Pesan lama tidak bisa diedit (mis. foto profil) — hapus agar tidak menumpuk.
        screenMessages.delete(key);
        try { await bot.deleteMessage(chatId, previousId); } catch { /* sudah hilang */ }
      } else {
        console.warn('Edit pesan gagal, kirim pesan baru:', error.message);
      }
    }
  }

  const chunks = splitMessage(text);
  let last = null;
  for (let index = 0; index < chunks.length; index += 1) {
    const isLast = index === chunks.length - 1;
    last = await bot.sendMessage(chatId, chunks[index], isLast ? payload : { parse_mode: options.parse_mode });
  }
  screenMessages.set(key, last.message_id);
  return last;
}

async function resetScreen(chatId, userId) {
  const key = Number(userId);
  const previousId = screenMessages.get(key);
  screenMessages.delete(key);
  if (previousId) {
    try { await bot.deleteMessage(chatId, previousId); } catch { /* sudah hilang */ }
  }
}

// ------------------------------------------------------------------- screens
const quotaFor = id => (isAdmin(id)
  ? { ok: true, left: '∞', limit: '∞', expiresAt: null, admin: true }
  : store.quotaInfo(id, config.timezone));

function homeScreen(id) {
  return mainMenu(isAdmin(id));
}

function adminScreen() {
  return adminPanel({
    users: store.countUsers(),
    searches: store.countActions(Date.now() - 86400000),
    credentials: store.countActiveCredentials(),
    activeCredentials: store.activeCredentials().length,
  });
}

// ------------------------------------------------------------------- lookups
const lastAction = new Map();
const lastLookup = new Map();

async function runLookup(chatId, userId, rawPhone, kind) {
  const phone = normalizePhone(rawPhone);
  if (!isValidPhone(phone)) return showScreen(chatId, userId, invalidPhone());

  const apiPhone = toApiPhone(phone);
  const cached = store.getCache(userId, apiPhone, kind);

  if (!cached) {
    const gap = Date.now() - (lastAction.get(Number(userId)) || 0);
    if (gap < config.limits.minIntervalMs) {
      await sleep(config.limits.minIntervalMs - gap);
    }
    lastAction.set(Number(userId), Date.now());

    if (!isAdmin(userId)) {
      const reserved = store.reserveQuota(userId, config.timezone);
      if (!reserved.ok) {
        const reason = reserved.reason === 'no-subscription'
          ? 'Langganan tidak aktif. Hubungi admin.'
          : 'Kuota harian habis. Coba lagi besok atau hubungi admin.';
        return showScreen(chatId, userId, {
          text: `<b>🚫 Akses ditolak</b>\n${escapeHtml(reason)}`,
          options: { parse_mode: 'HTML', reply_markup: kb([[btn('🏠 Menu Utama', 'home')]]) },
        });
      }
    }
  }

  await showScreen(chatId, userId, searching(kind));
  bot.sendChatAction(chatId, 'typing');

  try {
    const outcome = kind === 'tags'
      ? await lookup.tags({ userId, phone: apiPhone })
      : await lookup.profile({ userId, phone: apiPhone });

    store.log(userId, kind, { phone: apiPhone, via: outcome.via, credentialId: outcome.credentialId });
    const quota = quotaFor(userId);
    const left = quota.admin ? '∞' : quota.left;

    if (kind === 'profile') {
      const summary = { ...outcome.summary, phoneKey: apiPhone };
      const screen = profileScreen(summary, { left, cached: Boolean(outcome.cached) });
      await resetScreen(chatId, userId);
      if (outcome.summary.profileImage && /^https:\/\//i.test(outcome.summary.profileImage)) {
        try {
          const sent = await bot.sendPhoto(chatId, outcome.summary.profileImage, {
            caption: screen.text, parse_mode: 'HTML', reply_markup: screen.options.reply_markup,
          });
          screenMessages.set(Number(userId), sent.message_id);
          return sent;
        } catch (error) {
          console.warn('Foto profil tidak dapat dikirim:', error.message);
        }
      }
      return showScreen(chatId, userId, screen);
    }

    const summary = { ...outcome.summary, phoneKey: apiPhone, number: outcome.summary.number || phone };
    return showScreen(chatId, userId, tagsScreen(outcome.tags, summary, { left, cached: Boolean(outcome.cached) }));
  } catch (error) {
    if (!cached && !isAdmin(userId)) store.refundQuota(userId, config.timezone);
    console.error(`Lookup ${kind} gagal:`, error.message);
    store.log(userId, 'lookup_error', { kind, message: error.message });
    lastLookup.set(Number(userId), { phone: apiPhone, kind });
    return showScreen(chatId, userId, errorScreen(error.message, error.kind, apiPhone));
  }
}

// ------------------------------------------------------------------- commands
const COMMANDS = [
  { command: 'start', description: 'Menu utama' },
  { command: 'menu', description: 'Menu utama' },
  { command: 'cancel', description: 'Batalkan input' },
  { command: 'kuota', description: 'Sisa kuota' },
  { command: 'id', description: 'ID Telegram saya' },
  { command: 'admin', description: 'Admin panel' },
];

async function handleCommand(msg) {
  const id = msg.from.id;
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();

  if (/^\/(start|menu)(@\w+)?$/i.test(text)) {
    store.clearState(id);
    return showScreen(chatId, id, homeScreen(id));
  }
  if (/^\/cancel(@\w+)?$/i.test(text)) {
    store.clearState(id);
    return showScreen(chatId, id, homeScreen(id));
  }
  if (/^\/kuota(@\w+)?$/i.test(text)) {
    return showScreen(chatId, id, quotaScreen(quotaFor(id), config.timezone));
  }
  if (/^\/id(@\w+)?$/i.test(text)) {
    return showScreen(chatId, id, {
      text: `ID Telegram Anda: <code>${id}</code>`,
      options: { parse_mode: 'HTML', reply_markup: kb([[btn('🏠 Menu Utama', 'home')]]) },
    });
  }
  if (/^\/admin(@\w+)?$/i.test(text)) {
    if (!isAdmin(id)) return;
    return showScreen(chatId, id, adminScreen());
  }
  if (/^\/delcred/i.test(text)) {
    if (!isAdmin(id)) return;
    const match = text.match(/^\/delcred(@\w+)?\s+(\d+)$/);
    if (!match) {
      return showScreen(chatId, id, {
        text: 'Gunakan <code>/delcred ID</code>.',
        options: { parse_mode: 'HTML', reply_markup: kb([[btn('🔙 Admin', 'admin')]]) },
      });
    }
    const removed = store.deactivateCredential(Number(match[2]));
    store.log(id, 'credential_deleted', { credentialId: Number(match[2]) });
    return showScreen(chatId, id, {
      text: removed ? 'Credential dinonaktifkan.' : 'ID tidak ditemukan.',
      options: { reply_markup: kb([[btn('🔙 Admin', 'admin')]]) },
    });
  }
  return null;
}

// --------------------------------------------------------------- text routing
async function handleText(msg) {
  const id = msg.from.id;
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();
  const state = store.getState(id);

  if (text.startsWith('/')) {
    const handled = await handleCommand(msg);
    if (handled) return handled;
    store.clearState(id);
    return showScreen(chatId, id, homeScreen(id));
  }

  if (state === 'search' || state === 'profile') {
    store.clearState(id);
    return runLookup(chatId, id, text, state === 'search' ? 'tags' : 'profile');
  }

  if (state === 'adm:cred_add' && isAdmin(id)) {
    const parts = text.split(/\r?\n/).map(part => part.trim()).filter(Boolean);
    if (parts.length < 3) {
      return showScreen(chatId, id, {
        text: 'Format salah. Kirim 3 baris: <b>Nama</b>, <b>Final Key</b>, <b>Token</b>. Baris ke-4 Device ID opsional.',
        options: { parse_mode: 'HTML', reply_markup: kb([[btn('❌ Batal', 'admin')]]) },
      });
    }
    const [name, finalKey, token, deviceId] = parts;
    if (!isValidFinalKey(finalKey)) {
      return showScreen(chatId, id, {
        text: 'Final Key harus <b>64 karakter hex</b> (32 byte). Periksa kembali.',
        options: { parse_mode: 'HTML', reply_markup: kb([[btn('❌ Batal', 'admin')]]) },
      });
    }
    if (token.length < 8) {
      return showScreen(chatId, id, {
        text: 'Token terlalu pendek. Periksa kembali.',
        options: { reply_markup: kb([[btn('❌ Batal', 'admin')]]) },
      });
    }
    const credentialId = store.addCredential({ name: name.slice(0, 60), finalKey, token, deviceId });
    store.clearState(id);
    store.log(id, 'credential_added', { credentialId });
    try { await bot.deleteMessage(chatId, msg.message_id); } catch { /* abaikan */ }
    return showScreen(chatId, id, {
      text: `✅ Credential #${credentialId} disimpan. Pesan berisi credential sudah dihapus dari chat.`,
      options: { reply_markup: kb([[btn('🔙 Admin', 'admin')]]) },
    });
  }

  if (state === 'adm:sub_add' && isAdmin(id)) {
    const match = text.match(/^(\d{5,20})\s+(\d{1,4})\s+(\d{1,6})$/);
    if (!match) {
      return showScreen(chatId, id, {
        text: 'Format: <code>TELEGRAM_ID HARI KUOTA_HARIAN</code>\nContoh: <code>123456789 30 20</code>',
        options: { parse_mode: 'HTML', reply_markup: kb([[btn('❌ Batal', 'admin')]]) },
      });
    }
    const [target, days, limit] = match.slice(1).map(Number);
    if (days < 1 || days > 3650 || limit < 1 || limit > 100000) {
      return showScreen(chatId, id, {
        text: 'Nilai hari (1–3650) atau kuota (1–100000) tidak valid.',
        options: { reply_markup: kb([[btn('❌ Batal', 'admin')]]) },
      });
    }
    store.addSubscription(target, days, limit);
    store.clearState(id);
    store.log(id, 'subscription_added', { target, days, limit });
    return showScreen(chatId, id, {
      text: `✅ Langganan untuk <code>${target}</code>: ${days} hari, ${limit} lookup/hari.`,
      options: { parse_mode: 'HTML', reply_markup: kb([[btn('🔙 Admin', 'admin')]]) },
    });
  }

  if (state === 'adm:cred_test' && isAdmin(id)) {
    const phone = normalizePhone(text);
    if (!isValidPhone(phone)) return showScreen(chatId, id, invalidPhone());
    store.clearState(id);
    await showScreen(chatId, id, { text: '🧪 Menguji semua credential…', options: {} });
    const results = await pool.probeAll(async credential => {
      await requestGetContact({
        config: config.getcontact,
        credential: {
          finalKey: credential.final_key, token: credential.token, deviceId: credential.device_id,
        },
        phone: toApiPhone(phone),
        type: 'profile',
      });
    });
    const lines = ['<b>🧪 Hasil Tes Credential</b>', ''];
    for (const row of results) {
      lines.push(row.ok
        ? `✅ #${row.id} ${escapeHtml(row.name)} — ${row.ms} ms`
        : `❌ #${row.id} ${escapeHtml(row.name)} — ${escapeHtml(row.error)}`);
    }
    if (!results.length) lines.push('Belum ada credential aktif.');
    return showScreen(chatId, id, {
      text: lines.join('\n'),
      options: { parse_mode: 'HTML', reply_markup: kb([[btn('🔙 Admin', 'admin')]]) },
    });
  }

  store.clearState(id);
  return showScreen(chatId, id, homeScreen(id));
}

// -------------------------------------------------------------- callbacks
async function handleCallback(query) {
  const id = query.from.id;
  const chatId = query.message?.chat?.id;
  const data = query.data || '';

  if (!chatId) return;
  store.upsertUser(query.from);

  try {
    await bot.answerCallbackQuery(query.id);
  } catch (error) {
    console.warn('answerCallbackQuery gagal:', error.message);
  }

  if (query.message?.message_id) screenMessages.set(Number(id), query.message.message_id);

  if (data === 'home') {
    store.clearState(id);
    return showScreen(chatId, id, homeScreen(id));
  }
  if (data === 'search' || data === 'profile') {
    store.setState(id, data);
    return showScreen(chatId, id, askPhone(data));
  }
  if (data === 'retry' || data.startsWith('retry:')) {
    const phone = data.startsWith('retry:') ? data.slice(6) : lastLookup.get(Number(id))?.phone;
    const kind = lastLookup.get(Number(id))?.kind
      || (store.getState(id) === 'search' ? 'tags' : store.getState(id) === 'profile' ? 'profile' : null);
    if (!phone || !kind) return showScreen(chatId, id, homeScreen(id));
    store.clearState(id);
    return runLookup(chatId, id, phone, kind);
  }
  if (data === 'quota') {
    return showScreen(chatId, id, quotaScreen(quotaFor(id), config.timezone));
  }
  if (data === 'help') return showScreen(chatId, id, helpScreen());
  if (data === 'about') return showScreen(chatId, id, aboutScreen());

  // Tombol "🛠 Admin Panel" dan "🔙 Admin"/"❌ Batal" memakai callback 'admin'.
  if (data === 'admin') {
    if (!isAdmin(id)) return;
    store.clearState(id);
    return showScreen(chatId, id, adminScreen());
  }

  if (data.startsWith('do:')) {
    const [, kindName, phone] = data.split(':');
    const kind = kindName === 'tags' ? 'tags' : 'profile';
    if (!phone) return showScreen(chatId, id, homeScreen(id));
    store.clearState(id);
    return runLookup(chatId, id, phone, kind);
  }

  if (data.startsWith('tags:')) {
    const [, phone, page] = data.split(':');
    const cached = store.getCache(id, phone, 'tags');
    if (!cached) {
      return showScreen(chatId, id, {
        text: 'Cache untuk nomor ini sudah kedaluwarsa. Silakan cari ulang.',
        options: { reply_markup: kb([[btn('🔎 Cari Tag', 'search')], [btn('🏠 Menu Utama', 'home')]]) },
      });
    }
    const quota = quotaFor(id);
    return showScreen(chatId, id, tagsScreen(cached.tags, { ...cached.summary, phoneKey: phone }, {
      left: quota.admin ? '∞' : quota.left, page: Number(page) || 0, cached: true,
    }));
  }

  if (!data.startsWith('adm:')) {
    // Callback tidak dikenal (mis. tombol dari pesan lama) — kembalikan ke menu agar tidak "diam".
    console.warn(`Callback tidak dikenal: ${data.slice(0, 40)}`);
    return showScreen(chatId, id, homeScreen(id));
  }
  if (!isAdmin(id)) {
    return showScreen(chatId, id, homeScreen(id));
  }

  const action = data.slice(4);
  if (action === 'cred_add') {
    store.setState(id, 'adm:cred_add');
    return showScreen(chatId, id, {
      text: 'Kirim 3 baris:\n<b>Nama akun</b>\n<b>Final Key</b> (64 hex)\n<b>Token</b>\nBaris ke-4: Device ID (opsional).\n\nPesan akan dihapus otomatis setelah disimpan.',
      options: { parse_mode: 'HTML', reply_markup: kb([[btn('❌ Batal', 'admin')]]) },
    });
  }
  if (action === 'cred_list') return showScreen(chatId, id, credentialList(store.credentialSummary()));
  if (action === 'sub_add') {
    store.setState(id, 'adm:sub_add');
    return showScreen(chatId, id, {
      text: 'Format: <code>TELEGRAM_ID HARI KUOTA_HARIAN</code>\nContoh: <code>123456789 30 20</code>',
      options: { parse_mode: 'HTML', reply_markup: kb([[btn('❌ Batal', 'admin')]]) },
    });
  }
  if (action === 'cred_test') {
    store.setState(id, 'adm:cred_test');
    return showScreen(chatId, id, {
      text: 'Kirim satu nomor uji untuk mengetes semua credential aktif.',
      options: { reply_markup: kb([[btn('❌ Batal', 'admin')]]) },
    });
  }
  if (action === 'users') {
    const rows = store.recentUsers(30);
    const lines = ['<b>Pengguna terbaru</b>', ''];
    for (const row of rows) {
      lines.push(`<code>${row.telegram_id}</code> ${escapeHtml(row.username ? `@${row.username}` : (row.first_name || '-'))} · ${formatDateTime(row.last_seen, config.timezone)}`);
    }
    if (!rows.length) lines.push('Belum ada pengguna.');
    return showScreen(chatId, id, {
      text: lines.join('\n'),
      options: { parse_mode: 'HTML', reply_markup: kb([[btn('🔙 Admin', 'admin')]]) },
    });
  }
  if (action === 'stats') {
    const dayAgo = Date.now() - 86400000;
    const total = store.countActions(0);
    const today = store.countActions(dayAgo);
    return showScreen(chatId, id, {
      text: [
        '<b>📈 Statistik</b>',
        `Pengguna: <b>${store.countUsers()}</b>`,
        `Pencarian total: <b>${total}</b>`,
        `Pencarian 24 jam: <b>${today}</b>`,
        `Credential aktif: <b>${store.countActiveCredentials()}</b>`,
        `Cache tersimpan: <b>${store.get('SELECT COUNT(*) n FROM cache').n}</b>`,
      ].join('\n'),
      options: { parse_mode: 'HTML', reply_markup: kb([[btn('🔙 Admin', 'admin')]]) },
    });
  }
  if (action === 'admin') return showScreen(chatId, id, adminScreen());
  return showScreen(chatId, id, adminScreen());
}

// ------------------------------------------------------------------ dispatch
async function handleUpdate(update) {
  const message = update.message || update.edited_message;
  if (message) {
    if (message.chat?.type !== 'private') return;
    const from = message.from;
    if (!from || from.is_bot) return;
    if (!message.text) return;
    store.upsertUser(from);
    return withUserLock(from.id, () => handleText(message));
  }
  if (update.callback_query) {
    const query = update.callback_query;
    if (query.message?.chat?.type !== 'private') return;
    if (query.from?.is_bot) return;
    return withUserLock(query.from.id, () => handleCallback(query));
  }
}

async function pollLoop() {
  let offset = 0;
  let backoff = 1000;

  for (;;) {
    try {
      const updates = await bot.getUpdates({ offset, timeout: 30 });
      backoff = 1000;
      for (const update of updates) {
        offset = Math.max(offset, update.update_id + 1);
        handleUpdate(update).catch(error => console.error('Handler error:', error.message));
      }
    } catch (error) {
      if (error.isConflict) {
        console.error('409 Conflict: bot yang sama berjalan di proses lain. Hentikan proses tersebut.');
        await sleep(10000);
        continue;
      }
      if (error.isUnauthorized) {
        console.error('401 Unauthorized: botToken tidak valid. Perbaiki config.json lalu jalankan ulang.');
        process.exit(1);
      }
      console.error('Polling error:', error.message);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30000);
    }
  }
}

// ---------------------------------------------------------------------- start
process.on('unhandledRejection', reason => {
  console.error('Unhandled rejection:', reason?.message || reason);
});
process.on('uncaughtException', error => {
  console.error('Uncaught exception:', error?.stack || error);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal} diterima, menutup bot…`);
  store.close();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

(async () => {
  // Tahan gangguan jaringan saat start: getMe diulang dengan backoff; token salah tetap berhenti.
  let attempt = 0;
  for (;;) {
    try {
      bot.me = await bot.getMe();
      break;
    } catch (error) {
      attempt += 1;
      if (error instanceof TelegramError && (error.isUnauthorized || error.code === 404)) {
        console.error('Token bot ditolak Telegram. Periksa config.json.');
        store.close();
        process.exit(1);
      }
      const wait = Math.min(2000 * attempt, 30000);
      console.error(`getMe gagal (${error.message}); mencoba lagi dalam ${Math.round(wait / 1000)}s…`);
      await sleep(wait);
    }
  }

  try {
    await bot.setMyCommands(COMMANDS).catch(error => console.warn('setMyCommands gagal:', error.message));
    console.log(`Bot @${bot.me.username} aktif (polling). Timezone: ${config.timezone}.`);
    console.log(`Config: ${config.__configPath}`);
    console.log(`Credential aktif: ${store.countActiveCredentials()} · Cache TTL: ${Math.round(config.cacheTtlMs / 1000)}s`);
    if (config.adminIds.includes(123456789)) {
      console.warn('⚠️  adminIds masih berisi 123456789 (contoh). Ganti dengan ID Telegram Anda, atau kirim /id ke bot.');
    }
    if (!store.countActiveCredentials()) {
      console.warn('⚠️  Belum ada credential. Buka Admin Panel → Tambah Credential.');
    }
    console.log('Tekan Ctrl+C untuk berhenti.');
    await pollLoop();
  } catch (error) {
    console.error('Gagal memulai bot:', error.message);
    store.close();
    process.exit(1);
  }
})();
