'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { dateKey, sqliteUtcToMs } = require('./util');

const SCHEMA_VERSION = 2;

class Store {
  constructor(file) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.cache = new Map();
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA foreign_keys=ON');
    this.db.exec('PRAGMA busy_timeout=5000');
    this.migrate();
  }

  prepare(sql) {
    let statement = this.cache.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.cache.set(sql, statement);
    }
    return statement;
  }

  get(sql, ...params) { return this.prepare(sql).get(...params); }
  all(sql, ...params) { return this.prepare(sql).all(...params); }
  run(sql, ...params) { return this.prepare(sql).run(...params); }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* abaikan */ }
      throw error;
    }
  }

  // ---------------------------------------------------------------- migrasi
  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS users (
        telegram_id INTEGER PRIMARY KEY,
        username TEXT,
        first_name TEXT,
        created_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        telegram_id INTEGER NOT NULL,
        starts_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        quota_daily INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sub_user ON subscriptions(telegram_id, active, expires_at);
      CREATE TABLE IF NOT EXISTS usage_daily (
        telegram_id INTEGER NOT NULL,
        usage_date TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (telegram_id, usage_date)
      );
      CREATE TABLE IF NOT EXISTS credentials (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        final_key TEXT NOT NULL,
        token TEXT NOT NULL,
        device_id TEXT DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1,
        health_state TEXT NOT NULL DEFAULT 'ok',
        fail_count INTEGER NOT NULL DEFAULT 0,
        cooldown_until INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER,
        last_ok_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        telegram_id INTEGER,
        action TEXT,
        meta TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_logs_created ON logs(created_at);
      CREATE TABLE IF NOT EXISTS states (
        telegram_id INTEGER PRIMARY KEY,
        state TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cache (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        telegram_id INTEGER NOT NULL,
        phone TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_cache_key ON cache(telegram_id, phone, kind);
    `);

    const version = Number(this.get('SELECT value FROM meta WHERE key=?', 'schema_version')?.value || 1);
    if (version < 2) this.migrateV1toV2();
    this.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      'schema_version', String(SCHEMA_VERSION));
  }

  /** Skema v1 menyimpan tanggal sebagai TEXT UTC; v2 memakai epoch milidetik + zona waktu eksplisit. */
  migrateV1toV2() {
    const columns = this.all('PRAGMA table_info(subscriptions)').map(c => c.name);
    if (!columns.includes('starts_at') || columns.includes('created_at')) return; // sudah v2 / tabel baru

    const rows = this.all('SELECT * FROM subscriptions');
    this.db.exec('DROP TABLE IF EXISTS subscriptions');
    this.db.exec(`CREATE TABLE subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      telegram_id INTEGER NOT NULL,
      starts_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      quota_daily INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    )`);
    const insert = this.prepare(`INSERT INTO subscriptions(id,telegram_id,starts_at,expires_at,quota_daily,active,created_at)
      VALUES(?,?,?,?,?,?,?)`);
    const now = Date.now();
    for (const row of rows) {
      // Data lama ditulis dengan waktu lokal mesin tetapi dibaca sebagai UTC; jangan biarkan
      // selisih zona waktu membuat langganan yang sedang berjalan terlihat belum mulai.
      const parsedStart = sqliteUtcToMs(row.starts_at) || now;
      const start = Math.min(parsedStart, now);
      const end = sqliteUtcToMs(row.expires_at) || now;
      insert.run(row.id, row.telegram_id, start, end, row.quota_daily, row.active ?? 1, now);
    }

    const userColumns = this.all('PRAGMA table_info(users)').map(c => c.name);
    if (userColumns.includes('created_at') && userColumns.includes('last_seen')) {
      const type = this.get("SELECT type FROM pragma_table_info('users') WHERE name='created_at'")?.type || '';
      if (type.toUpperCase() === 'TEXT') {
        const users = this.all('SELECT * FROM users');
        this.db.exec('DROP TABLE users');
        this.db.exec(`CREATE TABLE users (
          telegram_id INTEGER PRIMARY KEY, username TEXT, first_name TEXT,
          created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL
        )`);
        const ins = this.prepare('INSERT INTO users(telegram_id,username,first_name,created_at,last_seen) VALUES(?,?,?,?,?)');
        for (const u of users) ins.run(u.telegram_id, u.username, u.first_name, sqliteUtcToMs(u.created_at) || now, sqliteUtcToMs(u.last_seen) || now);
      }
    }

    const credColumns = this.all('PRAGMA table_info(credentials)').map(c => c.name);
    if (!credColumns.includes('health_state')) {
      this.db.exec(`ALTER TABLE credentials ADD COLUMN health_state TEXT NOT NULL DEFAULT 'ok'`);
      this.db.exec('ALTER TABLE credentials ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0');
      this.db.exec('ALTER TABLE credentials ADD COLUMN cooldown_until INTEGER NOT NULL DEFAULT 0');
      this.db.exec('ALTER TABLE credentials ADD COLUMN last_used_at INTEGER');
      this.db.exec('ALTER TABLE credentials ADD COLUMN last_ok_at INTEGER');
      this.db.exec('ALTER TABLE credentials ADD COLUMN last_error TEXT');
      this.db.exec('ALTER TABLE credentials ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0');
    }
  }

  close() {
    try { this.db.close(); } catch { /* abaikan */ }
  }

  // ---------------------------------------------------------------- pengguna
  upsertUser(user) {
    const now = Date.now();
    this.run(`INSERT INTO users(telegram_id,username,first_name,created_at,last_seen) VALUES(?,?,?,?,?)
      ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username, first_name=excluded.first_name, last_seen=excluded.last_seen`,
    Number(user.id), user.username || null, user.first_name || null, now, now);
  }

  countUsers() { return this.get('SELECT COUNT(*) n FROM users').n; }

  recentUsers(limit = 30) {
    return this.all('SELECT telegram_id, username, first_name, last_seen FROM users ORDER BY last_seen DESC LIMIT ?', limit);
  }

  userLabel(id) {
    const user = this.get('SELECT username, first_name FROM users WHERE telegram_id=?', Number(id));
    if (!user) return String(id);
    return user.username ? `@${user.username}` : (user.first_name || String(id));
  }

  // ------------------------------------------------------------------ state
  setState(id, state) {
    this.run(`INSERT INTO states(telegram_id,state,updated_at) VALUES(?,?,?)
      ON CONFLICT(telegram_id) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at`,
    Number(id), state, Date.now());
  }

  getState(id) {
    return this.get('SELECT state FROM states WHERE telegram_id=?', Number(id))?.state || null;
  }

  clearState(id) { this.run('DELETE FROM states WHERE telegram_id=?', Number(id)); }

  // ------------------------------------------------------------------- log
  log(telegramId, action, meta) {
    this.run('INSERT INTO logs(telegram_id,action,meta,created_at) VALUES(?,?,?,?)',
      telegramId == null ? null : Number(telegramId), action, meta ? JSON.stringify(meta) : null, Date.now());
  }

  countActions(sinceMs, actions = ['search', 'profile']) {
    const placeholders = actions.map(() => '?').join(',');
    return this.get(`SELECT COUNT(*) n FROM logs WHERE created_at>=? AND action IN (${placeholders})`, sinceMs, ...actions).n;
  }

  // -------------------------------------------------------------- langganan
  addSubscription(telegramId, days, quotaDaily) {
    const now = Date.now();
    this.run(`INSERT INTO subscriptions(telegram_id,starts_at,expires_at,quota_daily,active,created_at)
      VALUES(?,?,?,?,1,?)`, Number(telegramId), now, now + days * 86400000, Number(quotaDaily), now);
  }

  activeSubscription(telegramId) {
    const now = Date.now();
    return this.get(`SELECT * FROM subscriptions WHERE telegram_id=? AND active=1
      AND starts_at<=? AND expires_at>? ORDER BY expires_at DESC LIMIT 1`, Number(telegramId), now, now);
  }

  usedToday(telegramId, tz) {
    return this.get('SELECT used FROM usage_daily WHERE telegram_id=? AND usage_date=?',
      Number(telegramId), dateKey(Date.now(), tz))?.used || 0;
  }

  /**
   * Potong satu kuota secara atomik. Dipanggil SEBELUM request keluar supaya dua
   * request paralel tidak bisa menembus batas harian.
   */
  reserveQuota(telegramId, tz) {
    const id = Number(telegramId);
    const day = dateKey(Date.now(), tz);
    return this.transaction(() => {
      const sub = this.activeSubscription(id);
      if (!sub) return { ok: false, reason: 'no-subscription' };
      const used = this.get('SELECT used FROM usage_daily WHERE telegram_id=? AND usage_date=?', id, day)?.used || 0;
      if (used >= sub.quota_daily) return { ok: false, reason: 'quota-exhausted' };
      this.run(`INSERT INTO usage_daily(telegram_id,usage_date,used) VALUES(?,?,1)
        ON CONFLICT(telegram_id,usage_date) DO UPDATE SET used=used+1`, id, day);
      return { ok: true, left: sub.quota_daily - used - 1, limit: sub.quota_daily, expiresAt: sub.expires_at };
    });
  }

  /** Kembalikan kuota bila lookup gagal total. */
  refundQuota(telegramId, tz) {
    this.run(`UPDATE usage_daily SET used=MAX(used-1,0) WHERE telegram_id=? AND usage_date=?`,
      Number(telegramId), dateKey(Date.now(), tz));
  }

  quotaInfo(telegramId, tz) {
    const sub = this.activeSubscription(telegramId);
    if (!sub) return { ok: false };
    const used = this.usedToday(telegramId, tz);
    return {
      ok: used < sub.quota_daily,
      used,
      left: Math.max(0, sub.quota_daily - used),
      limit: sub.quota_daily,
      expiresAt: sub.expires_at,
    };
  }

  // ------------------------------------------------------------- credential
  addCredential({ name, finalKey, token, deviceId }) {
    const info = this.run(`INSERT INTO credentials(name,final_key,token,device_id,active,created_at)
      VALUES(?,?,?,?,1,?)`, name, finalKey, token, deviceId || '', Date.now());
    return Number(info.lastInsertRowid);
  }

  deactivateCredential(id) {
    return this.run('UPDATE credentials SET active=0 WHERE id=?', Number(id)).changes > 0;
  }

  activeCredentials() {
    return this.all('SELECT * FROM credentials WHERE active=1 ORDER BY id');
  }

  /** Credential yang siap dipakai: aktif dan tidak sedang cooldown. */
  eligibleCredentials(excludeIds = []) {
    const now = Date.now();
    const rows = this.all(`SELECT * FROM credentials WHERE active=1
      AND (health_state!='cooldown' OR cooldown_until<=?) ORDER BY id`, now);
    return excludeIds.length ? rows.filter(row => !excludeIds.includes(row.id)) : rows;
  }

  markCredentialSuccess(id) {
    this.run(`UPDATE credentials SET health_state='ok', fail_count=0, cooldown_until=0,
      last_used_at=?, last_ok_at=?, last_error=NULL WHERE id=?`, Date.now(), Date.now(), Number(id));
  }

  markCredentialFailure(id, reason, cooldownMs) {
    const row = this.get('SELECT fail_count FROM credentials WHERE id=?', Number(id));
    const fails = (row?.fail_count || 0) + 1;
    const cooldown = fails >= 2 ? Date.now() + Number(cooldownMs || 0) : 0;
    this.run(`UPDATE credentials SET fail_count=?, last_used_at=?, last_error=?,
      health_state=?, cooldown_until=? WHERE id=?`,
    fails, Date.now(), String(reason || '').slice(0, 300), cooldown ? 'cooldown' : 'degraded', cooldown, Number(id));
  }

  credentialSummary() {
    const rows = this.all(`SELECT id,name,health_state,cooldown_until,fail_count,last_ok_at,last_error
      FROM credentials WHERE active=1 ORDER BY id`);
    return rows.map(row => ({ ...row, cooling: row.cooldown_until > Date.now() }));
  }

  countActiveCredentials() {
    return this.get('SELECT COUNT(*) n FROM credentials WHERE active=1').n;
  }

  // ------------------------------------------------------------------ cache
  getCache(telegramId, phone, kind) {
    const row = this.get(`SELECT payload,expires_at FROM cache WHERE telegram_id=? AND phone=? AND kind=?`,
      Number(telegramId), phone, kind);
    if (!row) return null;
    if (row.expires_at <= Date.now()) {
      this.run('DELETE FROM cache WHERE telegram_id=? AND phone=? AND kind=?', Number(telegramId), phone, kind);
      return null;
    }
    try { return JSON.parse(row.payload); } catch { return null; }
  }

  setCache(telegramId, phone, kind, payload, ttlMs) {
    if (!ttlMs) return;
    const now = Date.now();
    this.run(`INSERT INTO cache(telegram_id,phone,kind,payload,created_at,expires_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(telegram_id,phone,kind) DO UPDATE SET payload=excluded.payload,
      created_at=excluded.created_at, expires_at=excluded.expires_at`,
    Number(telegramId), phone, kind, JSON.stringify(payload), now, now + ttlMs);
  }

  // ------------------------------------------------------------------ housekeeping
  prune(days = 30) {
    const cutoff = Date.now() - days * 86400000;
    const logs = this.run('DELETE FROM logs WHERE created_at<?', cutoff).changes;
    const cache = this.run('DELETE FROM cache WHERE expires_at<?', Date.now()).changes;
    const usageCutoff = dateKey(cutoff, 'UTC');
    const usage = this.run('DELETE FROM usage_daily WHERE usage_date<?', usageCutoff).changes;
    const states = this.run('DELETE FROM states WHERE updated_at<?', Date.now() - 86400000).changes;
    return { logs, cache, usage, states };
  }
}

module.exports = { Store, SCHEMA_VERSION };
