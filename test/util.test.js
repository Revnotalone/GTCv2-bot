'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  escapeHtml, normalizePhone, isValidPhone, toApiPhone, dateKey, splitMessage, formatDateTime,
} = require('../src/util');

test('escapeHtml menetralkan karakter HTML', () => {
  assert.equal(escapeHtml('<b>&"\'</b>'), '&lt;b&gt;&amp;&quot;&#39;&lt;/b&gt;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(123), '123');
});

test('normalizePhone membuang pemisah umum', () => {
  assert.equal(normalizePhone('+62 812-3456.789'), '+628123456789');
  assert.equal(normalizePhone('(0812) 3456 789'), '08123456789');
});

test('isValidPhone menerima 7-15 digit dengan + opsional', () => {
  assert.ok(isValidPhone('+628123456789'));
  assert.ok(isValidPhone('8123456'));
  assert.ok(isValidPhone('123456789012345'));
  assert.ok(!isValidPhone('123456'));
  assert.ok(!isValidPhone('1234567890123456'));
  assert.ok(!isValidPhone('+62abc'));
});

test('toApiPhone membuang tanda plus', () => {
  assert.equal(toApiPhone('+628123456789'), '628123456789');
});

test('dateKey memakai zona waktu yang diminta', () => {
  const instant = Date.parse('2026-12-20T20:30:00Z');
  assert.equal(dateKey(instant, 'Asia/Jakarta'), '2026-12-21');
  assert.equal(dateKey(instant, 'UTC'), '2026-12-20');
});

test('splitMessage memotong tanpa melewati batas', () => {
  const text = Array.from({ length: 500 }, (_, i) => `baris ${i} ${'x'.repeat(20)}`).join('\n');
  const chunks = splitMessage(text, 1000);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 1000);
  assert.equal(chunks.join('\n'), text);
});

test('formatDateTime menghasilkan string terbaca', () => {
  const formatted = formatDateTime(Date.parse('2026-12-20T03:00:00Z'), 'Asia/Jakarta');
  assert.match(formatted, /2026/);
  assert.equal(formatDateTime(null), '-');
});
