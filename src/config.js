'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  botToken: '',
  adminIds: [],
  timezone: 'Asia/Jakarta',
  dbPath: 'data/bot.sqlite',
  cacheTtlMs: 600000,
  pruneDays: 30,
  telegramApiRoot: 'https://api.telegram.org',
  limits: { minIntervalMs: 3000, maxConcurrentLookups: 4 },
  getcontact: {
    baseUrl: 'https://pbssrv-centralevents.com',
    countryCode: 'id',
    androidOs: 'android 9',
    appVersion: '8.4.0',
    lang: 'en_US',
    clientDeviceId: '',
    hmacSecretKey: '',
    timeoutMs: 25000,
    credentialCooldownMs: 600000,
    maxCredentialAttempts: 3,
    flow: { tagsSearchFirst: true, reuseSearchTags: true },
  },
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function merge(base, override) {
  if (!isPlainObject(base)) return override === undefined ? base : override;
  const out = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    out[key] = isPlainObject(value) && isPlainObject(base[key]) ? merge(base[key], value) : value;
  }
  return out;
}

const PLACEHOLDER = /^(PASTE|ISI_|GANTI|TOKEN_BOTFATHER)/i;

function loadConfig(file) {
  const configPath = file || path.join(__dirname, '..', 'config.json');
  if (!fs.existsSync(configPath)) {
    throw new Error(`config.json tidak ditemukan (${configPath}). Salin config.example.json lalu isi nilainya.`);
  }

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    throw new Error(`config.json bukan JSON valid: ${error.message}`);
  }

  const config = merge(DEFAULTS, raw);

  const dir = path.dirname(configPath);
  config.dbPath = path.isAbsolute(config.dbPath) ? config.dbPath : path.join(dir, config.dbPath);
  config.__configPath = configPath;

  validate(config);
  return config;
}

function validate(config) {
  if (!config.botToken || PLACEHOLDER.test(config.botToken)) {
    throw new Error([
      'botToken belum diisi.',
      '',
      `Buka file: ${config.__configPath}`,
      'Ganti baris:  "botToken": "PASTE_TOKEN_BOTFATHER_DI_SINI"',
      'Menjadi:       "botToken": "123456789:AAH..."',
      '',
      'Token diambil dari @BotFather → /mybots → pilih bot → API Token.',
    ].join('\n'));
  }
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(config.botToken)) {
    throw new Error([
      'Format botToken tidak valid. Harus seperti 123456789:AAHxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      'Ambil ulang dari @BotFather.',
    ].join('\n'));
  }

  if (!Array.isArray(config.adminIds)) throw new Error('adminIds harus berupa array, contoh: "adminIds": [123456789]');
  config.adminIds = config.adminIds.map(Number).filter(Number.isFinite);

  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: config.timezone });
  } catch {
    throw new Error(`timezone tidak valid: ${config.timezone}. Contoh yang benar: Asia/Jakarta`);
  }

  const gc = config.getcontact;
  if (!gc.baseUrl || !/^https?:\/\//.test(gc.baseUrl)) throw new Error('getcontact.baseUrl tidak valid.');
  if (!gc.hmacSecretKey) {
    throw new Error([
      'getcontact.hmacSecretKey belum diisi.',
      '',
      `Buka file: ${config.__configPath}`,
      'Isi dengan HMAC secret (hex) dari aplikasi pembuat credential Anda.',
      'Contoh bentuk:  "hmacSecretKey": "31426764382a642f3a6665..."',
    ].join('\n'));
  }
  if (!/^[0-9a-fA-F]+$/.test(gc.hmacSecretKey)) {
    throw new Error('getcontact.hmacSecretKey harus berupa hex (0-9, a-f), tanpa spasi atau tanda kutip tambahan.');
  }
  if (gc.hmacSecretKey.length % 2 !== 0) throw new Error('getcontact.hmacSecretKey harus hex dengan jumlah karakter genap.');
  if (!Number.isFinite(Number(gc.timeoutMs)) || Number(gc.timeoutMs) < 1000) {
    throw new Error('getcontact.timeoutMs minimal 1000.');
  }
  if (!Number.isFinite(Number(config.cacheTtlMs)) || Number(config.cacheTtlMs) < 0) {
    throw new Error('cacheTtlMs harus angka >= 0.');
  }
  if (!Number.isFinite(Number(config.limits.maxConcurrentLookups)) || Number(config.limits.maxConcurrentLookups) < 1) {
    config.limits.maxConcurrentLookups = 4;
  }
}

module.exports = { loadConfig, DEFAULTS };
