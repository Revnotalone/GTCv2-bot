'use strict';

const { requestGetContact, ApiError } = require('./getcontact');

/** Ambil objek root hasil API dengan toleransi beberapa bentuk respons. */
function apiRoot(result) {
  return result?.result || result?.data?.result || result?.data || result || {};
}

function extractProfile(result) {
  const root = apiRoot(result);
  return root?.profile || root?.numberDetail?.profile || root?.data?.profile || {};
}

/** Normalisasi daftar tag dari berbagai kemungkinan bentuk respons. */
function extractTags(result) {
  const root = apiRoot(result);
  const candidates = [
    root?.tags,
    root?.numberDetail?.tags,
    root?.data?.tags,
    root?.result?.tags,
    root?.tagList,
  ];
  const raw = candidates.find(Array.isArray) || [];
  return raw
    .map(item => {
      if (typeof item === 'string') return { tag: item, count: null };
      if (!item || typeof item !== 'object') return null;
      const tag = item.tag ?? item.name ?? item.title ?? item.label ?? '';
      if (!tag) return null;
      const count = item.count ?? item.total ?? null;
      return { tag: String(tag), count: count === null ? null : String(count) };
    })
    .filter(Boolean);
}

/** Ringkasan metadata profil untuk ditampilkan. */
function extractProfileSummary(result) {
  const root = apiRoot(result);
  const profile = extractProfile(result);
  return {
    displayName: profile.displayName || [profile.name, profile.surname].filter(Boolean).join(' ') || null,
    number: profile.displayNumber || profile.phoneNumber || null,
    country: profile.country || profile.countryCode || null,
    tagCount: profile.tagCount ?? null,
    email: profile.email || null,
    badge: root?.badge ?? null,
    spam: root?.spamInfo?.degree && root.spamInfo.degree !== 'none' ? root.spamInfo.degree : null,
    premiumType: root?.premiumType ?? null,
    profileImage: typeof profile.profileImage === 'string' ? profile.profileImage : null,
  };
}

const RETRYABLE = new Set(['captcha', 'auth', 'rate', 'network']);

/**
 * Orkestrator lookup: cache → credential health/failover → alur search→number-detail.
 */
class LookupService {
  constructor({ config, store, pool, logger = console }) {
    this.config = config;
    this.store = store;
    this.pool = pool;
    this.logger = logger;
    this.inflight = new Map();
    this.active = 0;
    this.waiting = [];
    this.maxConcurrent = Math.max(1, Number(config.limits?.maxConcurrentLookups || 4));
  }

  /** Batasi jumlah lookup paralel agar tidak membanjiri API / kena rate limit. */
  async _acquire() {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return;
    }
    await new Promise(resolve => this.waiting.push(resolve));
    this.active += 1;
  }

  _release() {
    this.active = Math.max(0, this.active - 1);
    const next = this.waiting.shift();
    if (next) next();
  }

  async _withSlot(task) {
    await this._acquire();
    try {
      return await task();
    } finally {
      this._release();
    }
  }

  _cacheGet(userId, phone, kind) {
    return this.store.getCache(userId, phone, kind);
  }

  _cacheSet(userId, phone, kind, payload) {
    this.store.setCache(userId, phone, kind, payload, this.config.cacheTtlMs);
  }

  /** Gabungkan request paralel untuk nomor+jenis yang sama menjadi satu panggilan API. */
  _dedupe(key, task) {
    if (this.inflight.has(key)) return this.inflight.get(key);
    const promise = task().finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }

  /**
   * Jalankan satu lookup memakai credential terbaik.
   * @returns {Promise<{result:object, credentialId:number, attempts:number, via:string}>}
   */
  async _callWithFailover({ phone, kind, signal }) {
    const maxAttempts = Math.max(1, Number(this.config.getcontact.maxCredentialAttempts || 3));
    const tried = [];
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const credential = this.pool.next(tried);
      if (!credential) break;
      tried.push(credential.id);

      const cred = {
        id: credential.id,
        finalKey: credential.final_key,
        token: credential.token,
        deviceId: credential.device_id,
      };

      try {
        const result = await requestGetContact({
          config: this.config.getcontact, credential: cred, phone, type: kind, signal,
        });
        this.pool.markSuccess(credential.id);
        return { result, credentialId: credential.id, attempts: attempt };
      } catch (error) {
        lastError = error;
        const kindName = error.kind || 'api';
        if (RETRYABLE.has(kindName)) {
          this.pool.markFailure(credential.id, `${kindName}: ${error.message}`);
          this.logger.warn?.(`credential #${credential.id} gagal (${kindName}); lanjut ke credential berikutnya.`);
          continue;
        }
        throw error;
      }
    }

    if (!tried.length) {
      throw new ApiError('Tidak ada credential aktif yang siap dipakai. Admin perlu menambah atau menunggu cooldown selesai.',
        { kind: 'no-credential' });
    }
    throw new ApiError(lastError?.message || 'Semua credential gagal dipakai.', {
      kind: lastError?.kind || 'api', status: lastError?.status, internal: lastError?.internal,
    });
  }

  /**
   * Cari tag. Alur default: /search dulu (mendaftarkan nomor), lalu /number-detail.
   * Jika /search sudah mengembalikan tag, panggilan kedua dilewati.
   */
  async tags({ userId, phone, signal }) {
    const cached = this._cacheGet(userId, phone, 'tags');
    if (cached) return { ...cached, via: 'cache', cached: true };

    const outcome = await this._dedupe(`tags:${phone}`, () => this._withSlot(async () => {
      const flow = this.config.getcontact.flow || {};
      let credentialId = null;
      let attempts = 0;
      let result = null;
      let via = 'number-detail';
      let searchSummary = null;

      if (flow.tagsSearchFirst !== false) {
        const seeded = await this._callWithFailover({ phone, kind: 'profile', signal });
        credentialId = seeded.credentialId;
        attempts += seeded.attempts;
        searchSummary = extractProfileSummary(seeded.result);
        this._cacheSet(userId, phone, 'profile', {
          summary: searchSummary, tags: extractTags(seeded.result), phone, fetchedAt: Date.now(),
        });

        const seededTags = extractTags(seeded.result);
        if (flow.reuseSearchTags !== false && seededTags.length) {
          result = seeded.result;
          via = 'search';
        }
      }

      if (!result) {
        // Pakai credential yang sama agar pemanasan tidak sia-sia.
        const pinned = credentialId ? this.store.get('SELECT * FROM credentials WHERE id=?', credentialId) : null;
        let detail;
        if (pinned && pinned.active) {
          try {
            detail = {
              result: await requestGetContact({
                config: this.config.getcontact,
                credential: { id: pinned.id, finalKey: pinned.final_key, token: pinned.token, deviceId: pinned.device_id },
                phone, type: 'tags', signal,
              }),
              credentialId: pinned.id,
              attempts: 1,
            };
            this.pool.markSuccess(pinned.id);
          } catch (error) {
            if (!RETRYABLE.has(error.kind)) throw error;
            this.pool.markFailure(pinned.id, `${error.kind}: ${error.message}`);
            detail = await this._callWithFailover({ phone, kind: 'tags', signal });
          }
        } else {
          detail = await this._callWithFailover({ phone, kind: 'tags', signal });
        }
        result = detail.result;
        credentialId = detail.credentialId;
        attempts += detail.attempts;
      }

      // /number-detail biasanya tidak membawa profil; lengkapi dengan ringkasan dari /search.
      const detailSummary = extractProfileSummary(result);
      const summary = { ...(searchSummary || {}), ...detailSummary };
      for (const [key, value] of Object.entries(searchSummary || {})) {
        if (summary[key] === null || summary[key] === undefined) summary[key] = value;
      }

      return {
        tags: extractTags(result), summary, phone, fetchedAt: Date.now(), via, credentialId, attempts,
      };
    }));

    // Cache per pengguna: request paralel untuk nomor sama tetap dilayani dari satu panggilan API.
    const { via, credentialId, attempts, ...payload } = outcome;
    this._cacheSet(userId, phone, 'tags', payload);
    return { ...payload, via, credentialId, attempts };
  }

  async profile({ userId, phone, signal }) {
    const cached = this._cacheGet(userId, phone, 'profile');
    if (cached) return { ...cached, via: 'cache', cached: true };

    const outcome = await this._dedupe(`profile:${phone}`, () => this._withSlot(async () => {
      const { result, credentialId, attempts } = await this._callWithFailover({ phone, kind: 'profile', signal });
      return {
        summary: extractProfileSummary(result),
        tags: extractTags(result),
        phone,
        fetchedAt: Date.now(),
        via: 'search',
        credentialId,
        attempts,
      };
    }));

    const { via, credentialId, attempts, ...payload } = outcome;
    this._cacheSet(userId, phone, 'profile', payload);
    return { ...payload, via, credentialId, attempts };
  }
}

module.exports = { LookupService, extractTags, extractProfileSummary, apiRoot };
