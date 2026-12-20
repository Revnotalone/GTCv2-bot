#!/usr/bin/env node
'use strict';

/**
 * Probe API GetContact untuk memverifikasi alur yang dipakai bot.
 *
 * Pemakaian:
 *   node tools/probe.js --phone 8123456789
 *   node tools/probe.js --phone 8123456789 --credential 3
 *
 * Yang diperiksa:
 *   1. /search  → apakah sudah mengembalikan `tags`?
 *   2. /number-detail → apakah butuh pemanasan /search lebih dulu?
 *   3. struktur respons yang dipakai extractTags/extractProfileSummary
 */

const path = require('node:path');
const { loadConfig } = require('../src/config');
const { Store } = require('../src/db');
const { requestGetContact } = require('../src/getcontact');
const { extractTags, extractProfileSummary, apiRoot } = require('../src/lookup');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) continue;
    const name = key.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) { args[name] = next; i += 1; } else { args[name] = true; }
  }
  return args;
}

function shape(value, depth = 0) {
  if (depth > 2) return typeof value;
  if (Array.isArray(value)) return `[${value.length}× ${value.length ? shape(value[0], depth + 1) : ''}]`;
  if (value && typeof value === 'object') {
    return `{ ${Object.keys(value).slice(0, 14).join(', ')} }`;
  }
  if (typeof value === 'string') return `string(${value.length})`;
  return typeof value;
}

async function timed(label, task) {
  const started = Date.now();
  try {
    const result = await task();
    return { label, ok: true, ms: Date.now() - started, result };
  } catch (error) {
    return { label, ok: false, ms: Date.now() - started, error };
  }
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  if (!args.phone) {
    console.error('Pemakaian: node tools/probe.js --phone 8123456789 [--credential ID]');
    process.exit(1);
  }

  const config = loadConfig(args.config || path.join(__dirname, '..', 'config.json'));
  const store = new Store(config.dbPath);

  const credentials = store.activeCredentials();
  if (!credentials.length) {
    console.error('Tidak ada credential aktif di database. Tambahkan lewat Admin Panel atau isi manual.');
    process.exit(1);
  }

  const credential = args.credential
    ? credentials.find(row => row.id === Number(args.credential))
    : credentials[0];
  if (!credential) {
    console.error(`Credential id ${args.credential} tidak ditemukan / tidak aktif.`);
    process.exit(1);
  }

  const phone = String(args.phone).replace(/^\+/, '');
  const cred = {
    id: credential.id,
    finalKey: credential.final_key,
    token: credential.token,
    deviceId: credential.device_id,
  };
  const base = { config: config.getcontact, credential: cred, phone };

  console.log(`\nProbe credential #${credential.id} (${credential.name}) untuk ${phone}\n`);

  const detailFirst = await timed('number-detail (tanpa pemanasan)', () => requestGetContact({ ...base, type: 'tags' }));
  report(detailFirst);

  const search = await timed('search (pemanasan)', () => requestGetContact({ ...base, type: 'profile' }));
  report(search);

  if (search.ok) {
    const tagsFromSearch = extractTags(search.result);
    console.log(`  tags dari /search      : ${tagsFromSearch.length}`);
    console.log(`  profil                 : ${JSON.stringify(extractProfileSummary(search.result)).slice(0, 300)}`);
    console.log(`  root keys              : ${shape(apiRoot(search.result))}`);
  }

  const detailAfter = await timed('number-detail (setelah pemanasan)', () => requestGetContact({ ...base, type: 'tags' }));
  report(detailAfter);
  if (detailAfter.ok) {
    const tags = extractTags(detailAfter.result);
    console.log(`  tags dari number-detail: ${tags.length}`);
    if (tags.length) console.log(`  contoh                 : ${tags.slice(0, 5).map(t => t.tag).join(' | ')}`);
    console.log(`  root keys              : ${shape(apiRoot(detailAfter.result))}`);
  }

  console.log('\nKesimpulan:');
  console.log(`  - number-detail tanpa pemanasan : ${detailFirst.ok ? 'BERHASIL (pemanasan opsional)' : `GAGAL (${detailFirst.error.message})`}`);
  console.log(`  - /search sudah berisi tags     : ${search.ok && extractTags(search.result).length ? 'YA (panggilan kedua bisa dilewati)' : 'TIDAK'}`);
  console.log(`  - number-detail setelah search  : ${detailAfter.ok ? 'BERHASIL' : `GAGAL (${detailAfter.error.message})`}`);
  console.log('\nJika "reuseSearchTags" ingin dimatikan, set getcontact.flow.reuseSearchTags = false di config.json.\n');

  store.close();
  process.exit(0);
})();

function report(entry) {
  const status = entry.ok ? 'OK  ' : 'GAGAL';
  console.log(`[${status}] ${entry.label} — ${entry.ms} ms`);
  if (!entry.ok) console.log(`         ${entry.error.kind || 'api'}: ${entry.error.message}`);
}
