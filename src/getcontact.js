'use strict';

const crypto = require('node:crypto');

const FINAL_KEY_RE = /^[0-9a-fA-F]{64}$/;

class ApiError extends Error {
  constructor(message, { status, internal, kind = 'api' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.internal = internal;
    this.kind = kind; // 'captcha' | 'auth' | 'rate' | 'api' | 'network' | 'payload'
  }
}

function isValidFinalKey(value) {
  return FINAL_KEY_RE.test(String(value || ''));
}

function keyBuffer(finalKey) {
  if (!isValidFinalKey(finalKey)) {
    throw new ApiError('Final Key harus 64 karakter hex (32 byte).', { kind: 'payload' });
  }
  return Buffer.from(finalKey, 'hex');
}

/** AES-256-ECB, sesuai protokol aplikasi GetContact. */
function encryptPayload(value, finalKey) {
  const cipher = crypto.createCipheriv('aes-256-ecb', keyBuffer(finalKey), null);
  return Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]).toString('base64');
}

function decryptPayload(value, finalKey) {
  try {
    const decipher = crypto.createDecipheriv('aes-256-ecb', keyBuffer(finalKey), null);
    return Buffer.concat([decipher.update(Buffer.from(value, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** base64 HMAC-SHA256 atas `<timestamp>-<json>`. */
function signature(timestamp, message, secret) {
  const key = Buffer.from(secret, 'hex');
  if (!key.length) throw new ApiError('HMAC secret belum diisi dengan benar.', { kind: 'payload' });
  return crypto.createHmac('sha256', key).update(`${timestamp}-${message}`).digest('base64');
}

/**
 * Endpoint per jenis lookup.
 * type 'profile' -> /v2.8/search (mendaftarkan nomor + profil)
 * type 'tags'    -> /v2.8/number-detail (membaca daftar tag)
 */
const ENDPOINTS = {
  profile: { path: '/v2.8/search', source: 'search' },
  tags: { path: '/v2.8/number-detail', source: 'profile' },
};

function parseResponse(raw, status, finalKey) {
  let result;
  try {
    result = JSON.parse(raw);
  } catch {
    throw new ApiError(`Respons API bukan JSON (HTTP ${status}).`, { status, kind: 'api' });
  }

  if (result && typeof result.data === 'string') {
    const plain = decryptPayload(result.data, finalKey);
    if (plain) {
      try { result = JSON.parse(plain); } catch { /* biarkan terenkripsi */ }
    }
  }

  const internal = Number(result?.meta?.httpStatusCode ?? status);
  const message = result?.meta?.message || result?.meta?.error || result?.message || '';

  if (status === 403 || internal === 403) {
    throw new ApiError('Credential meminta verifikasi CAPTCHA. Selesaikan lewat aplikasi GetContact resmi lalu perbarui credential.',
      { status, internal, kind: 'captcha' });
  }
  if (status === 401 || internal === 401 || /token|unauthor/i.test(message)) {
    throw new ApiError('Credential ditolak (token tidak valid / kedaluwarsa).', { status, internal, kind: 'auth' });
  }
  if (status === 429 || internal === 429) {
    throw new ApiError('API membatasi permintaan (rate limit). Coba lagi nanti.', { status, internal, kind: 'rate' });
  }
  if (status >= 500) {
    throw new ApiError(`Server GetContact bermasalah (HTTP ${status}).`, { status, internal, kind: 'api' });
  }
  if (status < 200 || status >= 300 || internal < 200 || internal >= 300) {
    throw new ApiError(`API menolak permintaan (HTTP ${status}, status ${internal})${message ? `: ${message}` : '.'}`,
      { status, internal, kind: 'api' });
  }
  return result;
}

/**
 * Satu panggilan API GetContact.
 * @param {{config:object, credential:{finalKey:string,token:string,deviceId?:string}, phone:string, type:'profile'|'tags', signal?:AbortSignal}} params
 */
async function requestGetContact({ config, credential, phone, type, signal }) {
  const target = ENDPOINTS[type];
  if (!target) throw new ApiError(`Tipe lookup tidak dikenal: ${type}`, { kind: 'payload' });

  const body = {
    countryCode: config.countryCode || 'id',
    phoneNumber: phone,
    source: target.source,
    token: credential.token,
  };
  const message = JSON.stringify(body);
  const timestamp = String(Date.now());
  const timeoutMs = Number(config.timeoutMs || 25000);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  let response;
  try {
    response = await fetch(`${config.baseUrl.replace(/\/+$/, '')}${target.path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-os': config.androidOs || 'android 9',
        'x-app-version': config.appVersion || '8.4.0',
        'x-client-device-id': credential.deviceId || config.clientDeviceId || '',
        'x-lang': config.lang || 'en_US',
        'x-token': credential.token,
        'x-req-timestamp': timestamp,
        'x-country-code': config.countryCode || 'id',
        'x-encrypted': '1',
        'x-req-signature': signature(timestamp, message, config.hmacSecretKey),
      },
      body: JSON.stringify({ data: encryptPayload(message, credential.finalKey) }),
      signal: combined,
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new ApiError(`Permintaan ke GetContact melewati batas waktu (${timeoutMs} ms).`, { kind: 'network' });
    }
    throw new ApiError(`Gagal menghubungi GetContact: ${error.message}`, { kind: 'network' });
  }

  const raw = await response.text();
  return parseResponse(raw, response.status, credential.finalKey);
}

module.exports = {
  requestGetContact, encryptPayload, decryptPayload, signature,
  isValidFinalKey, ApiError, ENDPOINTS,
};
