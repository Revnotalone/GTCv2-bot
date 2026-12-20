'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/db');

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtc-test-'));
  const store = new Store(path.join(dir, 'test.sqlite'));
  return { store, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('skema dibuat dan versi tercatat', () => {
  const { store, cleanup } = tempStore();
  assert.equal(store.get("SELECT value FROM meta WHERE key='schema_version'").value, '2');
  const tables = store.all("SELECT name FROM sqlite_master WHERE type='table'").map(t => t.name);
  for (const name of ['users', 'subscriptions', 'usage_daily', 'credentials', 'logs', 'cache', 'states']) {
    assert.ok(tables.includes(name), `tabel ${name} harus ada`);
  }
  cleanup();
});

test('reserveQuota menolak tanpa langganan', () => {
  const { store, cleanup } = tempStore();
  const result = store.reserveQuota(1001, 'Asia/Jakarta');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'no-subscription');
  cleanup();
});

test('reserveQuota memotong kuota dan berhenti di batas', () => {
  const { store, cleanup } = tempStore();
  store.addSubscription(2002, 30, 2);
  assert.equal(store.reserveQuota(2002, 'Asia/Jakarta').ok, true);
  assert.equal(store.reserveQuota(2002, 'Asia/Jakarta').ok, true);
  const third = store.reserveQuota(2002, 'Asia/Jakarta');
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'quota-exhausted');
  assert.equal(store.quotaInfo(2002, 'Asia/Jakarta').left, 0);
  cleanup();
});

test('refundQuota mengembalikan kuota yang terpakai', () => {
  const { store, cleanup } = tempStore();
  store.addSubscription(3003, 30, 5);
  store.reserveQuota(3003, 'Asia/Jakarta');
  store.refundQuota(3003, 'Asia/Jakarta');
  assert.equal(store.quotaInfo(3003, 'Asia/Jakarta').left, 5);
  cleanup();
});

test('langganan kedaluwarsa tidak dihitung aktif', () => {
  const { store, cleanup } = tempStore();
  store.run(`INSERT INTO subscriptions(telegram_id,starts_at,expires_at,quota_daily,active,created_at)
    VALUES(?,?,?,?,1,?)`, 4004, Date.now() - 86400000 * 2, Date.now() - 86400000, 10, Date.now());
  assert.equal(store.quotaInfo(4004, 'Asia/Jakarta').ok, false);
  cleanup();
});

test('cache menyimpan dan kedaluwarsa sesuai TTL', async () => {
  const { store, cleanup } = tempStore();
  store.setCache(5005, '62811', 'tags', { tags: [{ tag: 'x' }] }, 60);
  assert.deepEqual(store.getCache(5005, '62811', 'tags'), { tags: [{ tag: 'x' }] });
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(store.getCache(5005, '62811', 'tags'), null);
  cleanup();
});

test('credential health: sukses mereset, gagal berulang memicu cooldown', () => {
  const { store, cleanup } = tempStore();
  const id = store.addCredential({ name: 'a', finalKey: 'f'.repeat(64), token: 't'.repeat(20), deviceId: '' });
  assert.equal(store.eligibleCredentials().length, 1);
  store.markCredentialFailure(id, 'captcha', 60000);
  assert.equal(store.eligibleCredentials().length, 1, 'gagal pertama masih boleh dicoba');
  store.markCredentialFailure(id, 'captcha', 60000);
  assert.equal(store.eligibleCredentials().length, 0, 'gagal kedua masuk cooldown');
  store.markCredentialSuccess(id);
  assert.equal(store.eligibleCredentials().length, 1);
  cleanup();
});

test('prune membuang log lama dan cache kedaluwarsa', () => {
  const { store, cleanup } = tempStore();
  store.run('INSERT INTO logs(telegram_id,action,created_at) VALUES(1,?,?)', 'search', Date.now() - 86400000 * 60);
  store.run('INSERT INTO logs(telegram_id,action,created_at) VALUES(1,?,?)', 'search', Date.now());
  store.setCache(1, '62811', 'tags', {}, 1);
  const result = store.prune(30);
  assert.equal(result.logs, 1);
  cleanup();
});

test('migrasi v1 (TEXT datetime) ke v2 (epoch ms)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtc-mig-'));
  const file = path.join(dir, 'old.sqlite');
  const { DatabaseSync } = require('node:sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec(`
    CREATE TABLE users (telegram_id INTEGER PRIMARY KEY, username TEXT, first_name TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP, last_seen TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE subscriptions (id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id INTEGER NOT NULL,
      starts_at TEXT NOT NULL, expires_at TEXT NOT NULL, quota_daily INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
      final_key TEXT NOT NULL, token TEXT NOT NULL, device_id TEXT DEFAULT '', active INTEGER NOT NULL DEFAULT 1);
  `);
  legacy.exec(`INSERT INTO users(telegram_id,username) VALUES(777,'lama')`);
  legacy.exec(`INSERT INTO subscriptions(telegram_id,starts_at,expires_at,quota_daily,active)
    VALUES(777, datetime('now','localtime'), datetime('now','localtime','+30 days'), 10, 1)`);
  legacy.close();

  const store = new Store(file);
  const sub = store.activeSubscription(777);
  assert.ok(sub, 'langganan lama harus tetap aktif setelah migrasi');
  assert.equal(typeof sub.expires_at, 'number');
  const user = store.get('SELECT * FROM users WHERE telegram_id=777');
  assert.equal(typeof user.created_at, 'number');
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
