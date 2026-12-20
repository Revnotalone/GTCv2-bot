'use strict';

const { escapeHtml, formatDateTime } = require('./util');

const TAGS_PER_PAGE = 20;

const btn = (text, data) => ({ text, callback_data: data });
const kb = rows => ({ inline_keyboard: rows });

function mainMenu(isAdmin) {
  const rows = [
    [btn('🔎 Cari Tag', 'search'), btn('👤 Lihat Profil', 'profile')],
    [btn('📊 Kuota Saya', 'quota'), btn('📖 Panduan', 'help')],
    [btn('✨ Tentang Bot', 'about')],
  ];
  if (isAdmin) rows.push([btn('🛠 Admin Panel', 'admin')]);
  return {
    text: '<b>📱 GETCONTACT BOT</b>\n<i>Pencarian identitas nomor dan ringkasan profil melalui layanan GetContact.</i>\n\nPilih fitur yang ingin digunakan di bawah ini.\n\n<tg-spoiler>Gunakan layanan secara bijak dan hormati privasi orang lain.</tg-spoiler>',
    options: { parse_mode: 'HTML', reply_markup: kb(rows) },
  };
}

function adminPanel({ users, searches, credentials, activeCredentials }) {
  return {
    text: `<b>🛠 Admin Panel</b>\nPengguna: <b>${users}</b>\nPencarian 24 jam: <b>${searches}</b>\nCredential aktif: <b>${activeCredentials}/${credentials}</b>`,
    options: {
      parse_mode: 'HTML',
      reply_markup: kb([
        [btn('➕ Tambah Credential', 'adm:cred_add')],
        [btn('📋 Daftar Credential', 'adm:cred_list')],
        [btn('➕ Beri Langganan', 'adm:sub_add')],
        [btn('👥 Pengguna', 'adm:users'), btn('📈 Statistik', 'adm:stats')],
        [btn('🧪 Tes Credential', 'adm:cred_test')],
        [btn('🔙 Menu', 'home')],
      ]),
    },
  };
}

function askPhone(kind) {
  const title = kind === 'tags' ? '🔎 Cari Tag' : '👤 Lihat Profil';
  const hint = kind === 'tags'
    ? 'Bot akan membuka data nomor lalu mengambil daftar tag (otomatis, tidak perlu klik menu lagi).'
    : 'Bot akan mengambil ringkasan profil nomor.';
  return {
    text: `<b>${title}</b>\n\nKirim nomor dengan kode negara, contoh <code>+628123456789</code>.\n<i>${hint}</i>`,
    options: {
      parse_mode: 'HTML',
      reply_markup: kb([[btn('❌ Batal', 'home')]]),
    },
  };
}

function searching(kind) {
  return {
    text: kind === 'tags'
      ? '⏳ Mendaftarkan nomor lalu mengambil daftar tag…'
      : '⏳ Mengambil detail profil GetContact…',
    options: { parse_mode: 'HTML' },
  };
}

function quotaScreen(info, tz) {
  if (info?.admin) {
    return {
      text: '<b>📊 Kuota Saya</b>\n\nAnda admin: <b>tanpa batas</b>.',
      options: { parse_mode: 'HTML', reply_markup: kb([[btn('🏠 Menu Utama', 'home')]]) },
    };
  }
  if (!info?.ok) {
    const reason = info?.limit === undefined
      ? 'Langganan tidak aktif. Hubungi admin untuk mengaktifkan.'
      : 'Kuota harian habis. Coba lagi besok atau hubungi admin.';
    return {
      text: `<b>📊 Kuota Saya</b>\n\n${reason}`,
      options: { reply_markup: kb([[btn('🏠 Menu Utama', 'home')]]) },
    };
  }
  return {
    text: `<b>📊 Kuota Saya</b>\n\nSisa kuota hari ini: <b>${escapeHtml(info.left)}</b> / ${escapeHtml(info.limit)}\nBerlaku sampai: ${escapeHtml(formatDateTime(info.expiresAt, tz))}`,
    options: { parse_mode: 'HTML', reply_markup: kb([[btn('🏠 Menu Utama', 'home')]]) },
  };
}

function helpScreen() {
  return {
    text: [
      '<b>📖 PANDUAN PENGGUNAAN</b>',
      '',
      '<b>1.</b> Pilih <b>Cari Tag</b>, kirim nomor. Bot otomatis membuka data nomor lalu mengambil daftar tag.',
      '<b>2.</b> Pilih <b>Lihat Profil</b>, kirim nomor.',
      '<b>3.</b> Hasil yang sama dalam 10 menit diambil dari cache (tidak memotong kuota).',
      '<b>4.</b> Nomor: 7–15 digit dengan kode negara, contoh <code>+628123456789</code>.',
      '',
      '<b>Perintah:</b>',
      '/start atau /menu — menu utama',
      '/cancel — batalkan proses input',
      '/kuota — cek sisa kuota',
      '',
      '<i>Daftar tag ditampilkan sesuai respons API GetContact. Bot tidak membuat data sendiri.</i>',
    ].join('\n'),
    options: { parse_mode: 'HTML', reply_markup: kb([[btn('🏠 Menu Utama', 'home')]]) },
  };
}

function aboutScreen() {
  return {
    text: [
      '<b>✨ TENTANG GETCONTACT BOT</b>',
      '',
      'Bot ini menyediakan antarmuka Telegram untuk mengakses endpoint GetContact menggunakan credential yang dikonfigurasi admin.',
      '',
      '<b>Fitur</b>',
      '• Cari Tag — pemanasan <code>/search</code> lalu <code>/number-detail</code> secara otomatis',
      '• Lihat Profil — ringkasan profil dan foto',
      '• Kuota — batas penggunaan harian',
      '• Cache — hasil sama tidak memanggil API dua kali',
      '• Admin Panel — credential, langganan, pengguna, statistik',
      '',
      '<b>Teknologi</b>',
      '• Node.js + Bot API long polling (tanpa dependency eksternal)',
      '• SQLite bawaan <code>node:sqlite</code>',
      '',
      '<i>Gunakan secara bertanggung jawab dan hormati privasi orang lain.</i>',
    ].join('\n'),
    options: { parse_mode: 'HTML', reply_markup: kb([[btn('🏠 Menu Utama', 'home')]]) },
  };
}

function profileScreen(summary, { left, cached }) {
  const value = v => (v === null || v === undefined || v === '' ? null : String(v));
  const fields = [
    ['Nama', summary.displayName],
    ['Nomor', summary.number],
    ['Negara', summary.country],
    ['Jumlah tag', summary.tagCount],
    ['Email', summary.email],
    ['Badge', summary.badge],
    ['Kategori spam', summary.spam],
    ['Tipe akun', summary.premiumType],
  ];
  const lines = fields.filter(([, v]) => value(v) !== null)
    .map(([label, v]) => `<b>${label}:</b> ${escapeHtml(value(v))}`);
  if (!lines.length) lines.push('<i>API merespons, tetapi detail profil tidak tersedia.</i>');
  lines.push('', `<b>Sisa kuota hari ini:</b> <b>${escapeHtml(left)}</b>`);
  if (cached) lines.push('<i>Diambil dari cache — kuota tidak dipotong.</i>');

  const buttons = [];
  if (summary.tagCount) buttons.push([btn('🔎 Cari Tag Nomor Ini', `do:tags:${summary.phoneKey || ''}`)]);
  buttons.push([btn('👤 Cek Profil Lain', 'profile')]);
  buttons.push([btn('🏠 Menu Utama', 'home')]);

  return {
    text: `<b>👤 Profil GetContact</b>\n<i>Informasi profil nomor</i>\n\n${lines.join('\n')}\n\n<i>Data mengikuti ketersediaan API GetContact.</i>`,
    options: { parse_mode: 'HTML', reply_markup: kb(buttons) },
  };
}

function tagsScreen(tags, summary, { left, page = 0, cached }) {
  const totalPages = Math.max(1, Math.ceil(tags.length / TAGS_PER_PAGE));
  const current = Math.min(Math.max(0, page), totalPages - 1);
  const slice = tags.slice(current * TAGS_PER_PAGE, (current + 1) * TAGS_PER_PAGE);

  const lines = ['<b>🔎 Hasil Pencarian Tag</b>', '<i>Daftar tag yang dikembalikan server</i>', ''];
  lines.push(`<b>Nomor:</b> ${escapeHtml(summary.number || '-')}`);
  if (summary.displayName) lines.push(`<b>Nama:</b> ${escapeHtml(summary.displayName)}`);

  if (tags.length) {
    lines.push('', `<b>Total tag ditemukan: ${tags.length}</b>`, '');
    slice.forEach((item, index) => {
      const n = current * TAGS_PER_PAGE + index + 1;
      lines.push(`${n}. ${escapeHtml(item.tag)}${item.count !== null ? ` — <b>${escapeHtml(item.count)}</b>` : ''}`);
    });
    if (totalPages > 1) lines.push('', `<i>Halaman ${current + 1} dari ${totalPages}</i>`);
  } else {
    lines.push('', '<i>Server tidak mengembalikan daftar tag untuk nomor ini.</i>');
    if (summary.tagCount !== undefined && summary.tagCount !== null) {
      lines.push(`<b>Jumlah tag pada profil:</b> ${escapeHtml(summary.tagCount)}`);
    }
  }
  lines.push('', `<b>Sisa kuota hari ini:</b> <b>${escapeHtml(left)}</b>`);
  if (cached) lines.push('<i>Diambil dari cache — kuota tidak dipotong.</i>');

  const buttons = [];
  if (totalPages > 1) {
    const nav = [];
    if (current > 0) nav.push(btn('⬅️ Sebelumnya', `tags:${summary.phoneKey}:${current - 1}`));
    if (current < totalPages - 1) nav.push(btn('Berikutnya ➡️', `tags:${summary.phoneKey}:${current + 1}`));
    buttons.push(nav);
  }
  buttons.push([btn('🔎 Cari Nomor Lain', 'search')]);
  buttons.push([btn('🏠 Menu Utama', 'home')]);

  return {
    text: lines.join('\n'),
    options: { parse_mode: 'HTML', reply_markup: kb(buttons) },
  };
}

function errorScreen(message, kind, phone) {
  const title = kind === 'captcha'
    ? '⚠️ Credential meminta verifikasi CAPTCHA'
    : kind === 'no-credential'
      ? '⚠️ Credential belum siap'
      : 'Permintaan GetContact gagal';
  const retry = phone ? `retry:${phone}` : 'retry';
  return {
    text: `<b>${title}</b>\n${escapeHtml(message)}`,
    options: {
      parse_mode: 'HTML',
      reply_markup: kb([[btn('🔁 Coba Lagi', retry)], [btn('🏠 Menu Utama', 'home')]]),
    },
  };
}

function invalidPhone() {
  return {
    text: 'Nomor tidak valid. Contoh: <code>+628123456789</code> (7–15 digit, boleh diawali +).',
    options: { parse_mode: 'HTML', reply_markup: kb([[btn('⬅️ Menu', 'home')]]) },
  };
}

function credentialList(rows) {
  if (!rows.length) {
    return { text: '<b>Credential aktif</b>\n\nBelum ada credential.', options: { parse_mode: 'HTML', reply_markup: kb([[btn('🔙 Admin', 'admin')]]) } };
  }
  const lines = ['<b>Credential aktif</b>', ''];
  for (const row of rows) {
    const status = row.cooling
      ? `cooldown s/d ${formatDateTime(row.cooldown_until, 'UTC')} UTC`
      : row.health_state;
    lines.push(`#${row.id} — ${escapeHtml(row.name)} · <i>${escapeHtml(status)}</i>${row.fail_count ? ` (gagal ${row.fail_count}×)` : ''}`);
  }
  lines.push('', 'Hapus: <code>/delcred ID</code>');
  return {
    text: lines.join('\n'),
    options: { parse_mode: 'HTML', reply_markup: kb([[btn('🔙 Admin', 'admin')]]) },
  };
}

module.exports = {
  TAGS_PER_PAGE, mainMenu, adminPanel, askPhone, searching, quotaScreen, helpScreen,
  aboutScreen, profileScreen, tagsScreen, errorScreen, invalidPhone, credentialList, kb, btn,
};
