'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  encryptPayload, decryptPayload, signature, isValidFinalKey,
} = require('../src/getcontact');

const FINAL_KEY = crypto.randomBytes(32).toString('hex');
const SECRET = crypto.randomBytes(32).toString('hex');

test('isValidFinalKey mensyaratkan 64 karakter hex', () => {
  assert.ok(isValidFinalKey(FINAL_KEY));
  assert.ok(!isValidFinalKey(FINAL_KEY.slice(0, 62)));
  assert.ok(!isValidFinalKey('z'.repeat(64)));
  assert.ok(!isValidFinalKey(''));
});

test('enkripsi/dekripsi AES-256-ECB bolak-balik', () => {
  const message = JSON.stringify({ countryCode: 'id', phoneNumber: '628123456789', source: 'search' });
  const encrypted = encryptPayload(message, FINAL_KEY);
  assert.equal(typeof encrypted, 'string');
  assert.notEqual(encrypted, message);
  assert.equal(decryptPayload(encrypted, FINAL_KEY), message);
});

test('dekripsi dengan key salah mengembalikan null', () => {
  const encrypted = encryptPayload('rahasia', FINAL_KEY);
  assert.equal(decryptPayload(encrypted, crypto.randomBytes(32).toString('hex')), null);
});

test('signature adalah HMAC-SHA256 base64 atas timestamp-message', () => {
  const timestamp = '1700000000000';
  const message = '{"a":1}';
  const expected = crypto.createHmac('sha256', Buffer.from(SECRET, 'hex'))
    .update(`${timestamp}-${message}`).digest('base64');
  assert.equal(signature(timestamp, message, SECRET), expected);
});

test('encryptPayload menolak final key tidak valid', () => {
  assert.throws(() => encryptPayload('x', 'abc'), /64 karakter hex/);
});
