'use strict';

/**
 * Pemilih credential: bergilir (round-robin) + sticky ke credential terakhir yang sukses,
 * melewati credential yang sedang cooldown, dan failover saat satu credential gagal.
 */
class CredentialPool {
  constructor(store, { cooldownMs = 600000 } = {}) {
    this.store = store;
    this.cooldownMs = cooldownMs;
    this.cursor = 0;
    this.stickyId = null;
  }

  _rotate(rows) {
    if (!rows.length) return [];
    const start = this.cursor % rows.length;
    const ordered = [...rows.slice(start), ...rows.slice(0, start)];
    this.cursor = (start + 1) % rows.length;
    return ordered;
  }

  /** Urutan percobaan: sticky dulu (jika masih layak), lalu round-robin. */
  order(excludeIds = []) {
    const eligible = this.store.eligibleCredentials(excludeIds);
    if (!eligible.length) return [];
    const sticky = this.stickyId && eligible.find(row => row.id === this.stickyId);
    const rest = this._rotate(eligible.filter(row => !sticky || row.id !== sticky.id));
    return sticky ? [sticky, ...rest] : rest;
  }

  next(excludeIds = []) {
    return this.order(excludeIds)[0] || null;
  }

  markSuccess(id) {
    this.stickyId = id;
    this.store.markCredentialSuccess(id);
  }

  markFailure(id, reason) {
    if (this.stickyId === id) this.stickyId = null;
    this.store.markCredentialFailure(id, reason, this.cooldownMs);
  }

  /** Untuk admin: coba semua credential aktif dan laporkan mana yang hidup. */
  async probeAll(probe) {
    const results = [];
    for (const credential of this.store.activeCredentials()) {
      try {
        const started = Date.now();
        await probe(credential);
        results.push({ id: credential.id, name: credential.name, ok: true, ms: Date.now() - started });
      } catch (error) {
        results.push({ id: credential.id, name: credential.name, ok: false, error: error.message, kind: error.kind });
      }
    }
    return results;
  }
}

module.exports = { CredentialPool };
