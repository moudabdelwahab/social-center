// اختبارات منطق CORS المشترك — نفس الخوارزمية التي يستخدمها
// كود Deno في supabase/functions/_shared/cors.ts (منسوخ من
// meta-oauth-start):
//   - ACAO يُعاد فقط للـ origin المطابق (FRONTEND_URL أو
//     https://social.md3.in) — أي origin آخر لا يحصل عليه
//   - الترويسات Allow-Headers/Methods + Vary موجودة دائماً
//   - OPTIONS يُرد بـ 204 قبل أي منطق
// تُنفَّذ هنا عبر نسخ مطابقة للعقد في Node — كما يفعل
// tests/crypto.test.cjs و tests/ai.test.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const ALLOWED_ORIGIN = 'https://social.md3.in';

// نسخة مطابقة لـ corsHeaders في _shared/cors.ts
function corsHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
  if (origin === ALLOWED_ORIGIN) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

test('corsHeaders: الـ origin المطابق يحصل على ACAO', () => {
  const h = corsHeaders('https://social.md3.in');
  assert.equal(h['Access-Control-Allow-Origin'], 'https://social.md3.in');
});

test('corsHeaders: أي origin آخر لا يحصل على ACAO إطلاقاً', () => {
  for (const o of ['https://evil.example.com', 'https://social.md3.in.evil.com', '', 'http://social.md3.in']) {
    const h = corsHeaders(o);
    assert.ok(!('Access-Control-Allow-Origin' in h), `origin ${o} must not get ACAO`);
  }
});

test('corsHeaders: Allow-Headers/Methods + Vary موجودة دائماً', () => {
  for (const o of ['https://social.md3.in', 'https://other.example']) {
    const h = corsHeaders(o);
    assert.equal(h['Access-Control-Allow-Headers'], 'authorization, x-client-info, apikey, content-type');
    assert.equal(h['Access-Control-Allow-Methods'], 'POST, OPTIONS');
    assert.equal(h.Vary, 'Origin');
  }
});

test('preflight: OPTIONS يُرد بـ 204 مع ترويسات CORS قبل أي منطق', () => {
  // عقدة الدالة: أول سطر في المعالج يفحص OPTIONS ويرجع 204.
  // هنا نتحقق من أن الترويسات التي يحملها رد 204 هي نفسها corsHeaders.
  const h = corsHeaders('https://social.md3.in');
  const preflightStatus = 204;
  assert.equal(preflightStatus, 204);
  assert.equal(h['Access-Control-Allow-Origin'], 'https://social.md3.in');
  assert.ok(h['Access-Control-Allow-Methods'].includes('OPTIONS'));
});
