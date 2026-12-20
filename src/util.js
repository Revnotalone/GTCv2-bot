'use strict';

const crypto = require('node:crypto');

const HTML_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escape teks agar aman dipakai di parse_mode HTML Telegram. */
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => HTML_MAP[c]);
}

/** Buang spasi, strip, titik, dan kurung dari nomor. */
function normalizePhone(input) {
  return String(input ?? '').replace(/[\s\-().]/g, '');
}

/** Validasi nomor: 7-15 digit, boleh diawali '+'. */
function isValidPhone(value) {
  return /^\+?[0-9]{7,15}$/.test(value);
}

/** Nomor untuk body API: tanpa '+'. */
function toApiPhone(value) {
  return String(value).replace(/^\+/, '');
}

/** Tanggal (YYYY-MM-DD) pada zona waktu tertentu, dipakai sebagai kunci kuota harian. */
function dateKey(ms, tz) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ms));
}

/** Format waktu lokal untuk ditampilkan ke pengguna. */
function formatDateTime(ms, tz) {
  if (!ms) return '-';
  try {
    return new Intl.DateTimeFormat('id-ID', {
      timeZone: tz || 'UTC', dateStyle: 'medium', timeStyle: 'short',
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

/** Pecah teks panjang menjadi potongan yang aman untuk batas 4096 karakter Telegram. */
function splitMessage(text, max = 3800) {
  const source = String(text ?? '');
  if (source.length <= max) return [source];
  const chunks = [];
  let current = '';
  for (const line of source.split('\n')) {
    if (line.length > max) {
      if (current) { chunks.push(current); current = ''; }
      for (let i = 0; i < line.length; i += max) chunks.push(line.slice(i, i + max));
      continue;
    }
    if (current && current.length + line.length + 1 > max) {
      chunks.push(current);
      current = line;
    } else {
      current = current ? `${current}\n${line}` : line;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function randomId(length = 8) {
  return crypto.randomBytes(Math.ceil(length / 2)).toString('hex').slice(0, length);
}

/** 'YYYY-MM-DD HH:MM:SS' (UTC) → epoch ms, untuk migrasi data lama. */
function sqliteUtcToMs(value) {
  if (!value) return 0;
  const parsed = Date.parse(`${String(value).replace(' ', 'T')}Z`);
  return Number.isFinite(parsed) ? parsed : 0;
}

module.exports = {
  escapeHtml, normalizePhone, isValidPhone, toApiPhone,
  dateKey, formatDateTime, splitMessage, sleep, randomId, sqliteUtcToMs,
};
