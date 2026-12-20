'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { extractTags, extractProfileSummary } = require('../src/lookup');
const { Store } = require('../src/db');

test('extractTags menormalkan berbagai bentuk respons', () => {
  assert.deepEqual(extractTags({ result: { tags: ['a', { tag: 'b', count: 3 }] } }),
    [{ tag: 'a', count: null }, { tag: 'b', count: '3' }]);
  assert.deepEqual(extractTags({ tags: [{ name: 'x', total: 2 }] }), [{ tag: 'x', count: '2' }]);
  assert.deepEqual(extractTags({ numberDetail: { tags: [{ title: 'y' }] } }), [{ tag: 'y', count: null }]);
  assert.deepEqual(extractTags({}), []);
  assert.deepEqual(extractTags(null), []);
});

test('extractProfileSummary menggabungkan nama dan mendeteksi spam', () => {
  const summary = extractProfileSummary({
    result: {
      profile: { name: 'Budi', surname: 'Santoso', displayNumber: '+62811', country: 'Indonesia', tagCount: 4 },
      badge: 'gold',
      spamInfo: { degree: 'high' },
      premiumType: 'premium',
    },
  });
  assert.equal(summary.displayName, 'Budi Santoso');
  assert.equal(summary.number, '+62811');
  assert.equal(summary.spam, 'high');
  assert.equal(summary.premiumType, 'premium');
  assert.equal(summary.tagCount, 4);
});

test('extractProfileSummary mengabaikan spam degree none', () => {
  const summary = extractProfileSummary({ result: { profile: {}, spamInfo: { degree: 'none' } } });
  assert.equal(summary.spam, null);
  assert.equal(summary.displayName, null);
});

// --- LookupService dengan fetch tiruan -------------------------------------
const FINAL_KEY = 'a'.repeat(64);
const HMAC = 'b'.repeat(64);

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtc-lookup-'));
  const store = new Store(path.join(dir, 'l.sqlite'));
  const credentialId = store.addCredential({ name: 'c', finalKey: FINAL_KEY, token: 'tok-123456', deviceId: 'dev' });
  const config = {
    cacheTtlMs: 60000,
    timezone: 'Asia/Jakarta',
    getcontact: {
      baseUrl: 'https://example.test', countryCode: 'id', hmacSecretKey: HMAC, timeoutMs: 5000,
      credentialCooldownMs: 1000, maxCredentialAttempts: 3,
      flow: { tagsSearchFirst: true, reuseSearchTags: true },
    },
  };
  return { store, config, credentialId, dir, cleanup: () => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function mockFetch(handler) {
  const original = global.fetch;
  const calls = [];
  global.fetch = async (url, init) => {
    const call = { url, init, body: JSON.parse(init.body) };
    calls.push(call);
    const out = await handler(call, calls.length);
    return {
      status: out.status ?? 200,
      ok: (out.status ?? 200) >= 200 && (out.status ?? 200) < 300,
      text: async () => JSON.stringify(out.body),
    };
  };
  return { calls, restore: () => { global.fetch = original; } };
}

test('alur tags: search dulu, lalu number-detail, satu kuota', async () => {
  const { LookupService } = require('../src/lookup');
  const { CredentialPool } = require('../src/credentials');
  const ctx = setup();
  ctx.store.addSubscription(9, 30, 10);
  const pool = new CredentialPool(ctx.store, { cooldownMs: 1000 });
  const service = new LookupService({ config: ctx.config, store: ctx.store, pool, logger: { warn() {} } });

  const mock = mockFetch(call => {
    if (call.url.endsWith('/v2.8/search')) return { body: { result: { profile: { displayName: 'Ani', tagCount: 2 } } } };
    return { body: { result: { tags: ['penipu', { tag: 'sales', count: 2 }] } } };
  });

  try {
    const out = await service.tags({ userId: 9, phone: '628123456789' });
    assert.equal(mock.calls.length, 2, 'harus memanggil search lalu number-detail');
    assert.ok(mock.calls[0].url.endsWith('/v2.8/search'));
    assert.ok(mock.calls[1].url.endsWith('/v2.8/number-detail'));
    assert.equal(out.via, 'number-detail');
    assert.equal(out.tags.length, 2);
    assert.equal(out.summary.displayName, 'Ani');

    // panggilan kedua memakai cache
    const again = await service.tags({ userId: 9, phone: '628123456789' });
    assert.equal(again.cached, true);
    assert.equal(mock.calls.length, 2, 'cache harus mencegah panggilan API baru');
  } finally {
    mock.restore();
    ctx.cleanup();
  }
});

test('alur tags: pakai tag dari /search bila tersedia', async () => {
  const { LookupService } = require('../src/lookup');
  const { CredentialPool } = require('../src/credentials');
  const ctx = setup();
  const pool = new CredentialPool(ctx.store, { cooldownMs: 1000 });
  const service = new LookupService({ config: ctx.config, store: ctx.store, pool, logger: { warn() {} } });

  const mock = mockFetch(() => ({ body: { result: { profile: { displayName: 'Ani' }, tags: ['sudah-ada'] } } }));
  try {
    const out = await service.tags({ userId: 1, phone: '62811' });
    assert.equal(mock.calls.length, 1, 'tidak perlu number-detail');
    assert.equal(out.via, 'search');
    assert.equal(out.tags[0].tag, 'sudah-ada');
  } finally {
    mock.restore();
    ctx.cleanup();
  }
});

test('failover ke credential berikutnya saat 403', async () => {
  const { LookupService } = require('../src/lookup');
  const { CredentialPool } = require('../src/credentials');
  const ctx = setup();
  ctx.store.addCredential({ name: 'd', finalKey: FINAL_KEY, token: 'tok-abcdefg', deviceId: 'dev2' });
  const pool = new CredentialPool(ctx.store, { cooldownMs: 1000 });
  const service = new LookupService({ config: ctx.config, store: ctx.store, pool, logger: { warn() {} } });

  let attempt = 0;
  const mock = mockFetch(() => {
    attempt += 1;
    if (attempt === 1) return { status: 403, body: { meta: { httpStatusCode: 403 } } };
    return { body: { result: { profile: { displayName: 'Ok' } } } };
  });

  try {
    const out = await service.profile({ userId: 2, phone: '62822' });
    assert.equal(out.summary.displayName, 'Ok');
    assert.equal(mock.calls.length, 2, 'harus mencoba credential kedua');
    const failed = ctx.store.get('SELECT * FROM credentials WHERE id=?', ctx.credentialId);
    assert.ok(failed.fail_count >= 1);
  } finally {
    mock.restore();
    ctx.cleanup();
  }
});

test('tanpa credential aktif melempar error yang jelas', async () => {
  const { LookupService } = require('../src/lookup');
  const { CredentialPool } = require('../src/credentials');
  const ctx = setup();
  ctx.store.run('UPDATE credentials SET active=0');
  const pool = new CredentialPool(ctx.store, { cooldownMs: 1000 });
  const service = new LookupService({ config: ctx.config, store: ctx.store, pool, logger: { warn() {} } });
  await assert.rejects(() => service.profile({ userId: 3, phone: '62833' }), /Tidak ada credential aktif/);
  ctx.cleanup();
});

// --- multi-user: 5 pengguna paralel, kuota & data tidak tercampur -------------
test('5 pengguna paralel: kuota terpisah, data tidak tercampur', async () => {
  const { LookupService } = require('../src/lookup');
  const { CredentialPool } = require('../src/credentials');
  const ctx = setup();
  const userIds = [11, 12, 13, 14, 15];
  for (const uid of userIds) ctx.store.addSubscription(uid, 30, 2);

  const pool = new CredentialPool(ctx.store, { cooldownMs: 1000 });
  const service = new LookupService({ config: ctx.config, store: ctx.store, pool, logger: { warn() {} } });

  let callNo = 0;
  const mock = mockFetch(call => {
    callNo += 1;
    if (call.url.endsWith('/v2.8/search')) {
      const { decryptPayload } = require('../src/getcontact');
      const plain = decryptPayload(JSON.parse(call.init.body).data, FINAL_KEY);
      const phone = JSON.parse(plain).phoneNumber;
      return { body: { result: { profile: { displayName: `Nama-${phone}` } } } };
    }
    return { body: { result: { tags: [`tag-${callNo}`] } } };
  });

  try {
    // Tiru alur index.js: potong kuota dulu, baru lookup.
    const results = await Promise.all(userIds.map(async uid => {
      assert.equal(ctx.store.reserveQuota(uid, 'Asia/Jakarta').ok, true, `reserve user ${uid}`);
      return service.tags({ userId: uid, phone: `6280000000${uid}` });
    }));
    assert.equal(results.length, 5);
    // Setiap user mendapat nama sesuai nomornya sendiri (tidak tertukar).
    results.forEach((out, i) => {
      assert.equal(out.summary.displayName, `Nama-6280000000${userIds[i]}`);
    });
    // Cache per user terisi sendiri-sendiri.
    for (const uid of userIds) {
      assert.ok(ctx.store.getCache(uid, `6280000000${uid}`, 'tags'), `cache user ${uid} harus ada`);
    }
    // Kuota masing-masing terpotong 1 (bukan menumpuk di satu user).
    for (const uid of userIds) {
      assert.equal(ctx.store.quotaInfo(uid, 'Asia/Jakarta').used, 1, `kuota user ${uid}`);
      assert.equal(ctx.store.quotaInfo(uid, 'Asia/Jakarta').left, 1, `sisa kuota user ${uid}`);
    }
  } finally {
    mock.restore();
    ctx.cleanup();
  }
});

test('kuota user A habis tidak memblokir user B', async () => {
  const { LookupService } = require('../src/lookup');
  const { CredentialPool } = require('../src/credentials');
  const ctx = setup();
  ctx.store.addSubscription(21, 30, 1);
  ctx.store.addSubscription(22, 30, 1);
  ctx.store.reserveQuota(21, 'Asia/Jakarta'); // A sudah memakai jatahnya

  const pool = new CredentialPool(ctx.store, { cooldownMs: 1000 });
  const service = new LookupService({ config: ctx.config, store: ctx.store, pool, logger: { warn() {} } });
  const mock = mockFetch(() => ({ body: { result: { profile: { displayName: 'X' } } } }));

  try {
    assert.equal(ctx.store.reserveQuota(21, 'Asia/Jakarta').ok, false, 'A harus ditolak');
    const out = await service.profile({ userId: 22, phone: '628111' });
    assert.equal(out.summary.displayName, 'X', 'B tetap bisa');
  } finally {
    mock.restore();
    ctx.cleanup();
  }
});
