// اختبارات تشفير الرموز وتوقيع Webhook — نفس الخوارزميات التي
// يستخدمها كود Deno في supabase/functions/_shared/:
//   - AES-256-GCM بصيغة v1:base64(iv 12B || ciphertext || tag)
//   - HMAC-SHA256 لتوقيع X-Hub-Signature-256 و signed_request
// تُنفَّذ هنا عبر WebCrypto المتاح في Node 20+، فتتحقق من العقد
// (الصيغة + الاستدارة) لا من نص Deno حرفياً.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

async function deriveKey(secret) {
  const raw = Buffer.from(secret, 'base64');
  const bytes = raw.length === 32 ? raw : crypto.createHash('sha256').update(secret).digest();
  return crypto.webcrypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function encryptToken(secret, plaintext) {
  const key = await deriveKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, Buffer.from(plaintext));
  const combined = Buffer.concat([Buffer.from(iv), Buffer.from(ct)]);
  return 'v1:' + combined.toString('base64');
}

async function decryptToken(secret, stored) {
  if (!stored.startsWith('v1:')) return stored; // توافق رجعي كما في crypto.ts
  const key = await deriveKey(secret);
  const combined = Buffer.from(stored.slice(3), 'base64');
  const pt = await crypto.webcrypto.subtle.decrypt(
    { name: 'AES-GCM', iv: combined.subarray(0, 12) }, key, combined.subarray(12),
  );
  return Buffer.from(pt).toString('utf8');
}

test('AES-GCM token round-trip with the v1: format', async () => {
  const secret = crypto.randomBytes(32).toString('base64');
  const token = 'EAABwzLixnjYBO-test-token-12345';
  const enc = await encryptToken(secret, token);
  assert.ok(enc.startsWith('v1:'));
  assert.notEqual(enc, token);
  assert.equal(await decryptToken(secret, enc), token);
});

test('wrong key cannot decrypt a token', async () => {
  const secret = crypto.randomBytes(32).toString('base64');
  const enc = await encryptToken(secret, 'secret-token');
  await assert.rejects(() => decryptToken(crypto.randomBytes(32).toString('base64'), enc));
});

test('legacy plaintext values pass through (for re-encryption on refresh)', async () => {
  assert.equal(await decryptToken('any-key', 'EAAB-plain-legacy'), 'EAAB-plain-legacy');
});

test('HMAC-SHA256 webhook signature verifies and rejects tampering', async () => {
  const secret = 'app-secret-test';
  const body = Buffer.from(JSON.stringify({ object: 'page', entry: [] }));
  const hmac = crypto.createHmac('sha256', secret).update(body).digest('hex');
  const header = `sha256=${hmac}`;
  // نفس المقارنة ثابتة الزمن التي يستخدمها meta.ts:
  const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(header.slice(7))), true);
  const tampered = Buffer.from(JSON.stringify({ object: 'page', entry: [{ id: 'x' }] }));
  const expected2 = crypto.createHmac('sha256', secret).update(tampered).digest('hex');
  assert.equal(crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(expected2)), false);
});

test('signed_request payload verifies with app secret', () => {
  const secret = 'app-secret-test';
  const payload = Buffer.from(JSON.stringify({ user_id: '12345', algorithm: 'HMAC-SHA256' })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const signed = `${sig}.${payload}`;
  const [sigPart, payloadPart] = signed.split('.');
  const check = crypto.createHmac('sha256', secret).update(payloadPart).digest('base64url');
  assert.equal(crypto.timingSafeEqual(Buffer.from(sigPart), Buffer.from(check)), true);
  assert.equal(JSON.parse(Buffer.from(payloadPart, 'base64url').toString()).user_id, '12345');
});
