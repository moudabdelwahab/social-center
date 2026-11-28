// اختبارات منطق النشر بالذكاء الاصطناعي — نفس الخوارزميات التي
// يستخدمها كود Deno في supabase/functions/_shared/ai.ts:
//   - بناء الـ prompt (عربي/إنجليزي، المنصة، النبرة)
//   - تحليل رد /chat/completions واستخراج الهاشتاغات
//   - حساب الموعد التالي لقاعدة أتمتة (computeNextRun)
//   - شكل طلب chat-completions (URL + الترويسات + الجسم)
// تُنفَّذ هنا عبر نسخ مطابقة للعقد في Node، فتتحقق من السلوك
// لا من نص Deno حرفياً — كما يفعل tests/crypto.test.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');

// ---- نسخ مطابقة لـ _shared/ai.ts (العقد نفسه) ----
function normalizeBaseUrl(baseUrl) {
  return baseUrl.replace(/\/+$/, '');
}

function buildPrompt(input) {
  const lang = input.language === 'en' ? 'en' : 'ar';
  const tone = (input.tone ?? '').trim() || (lang === 'en' ? 'friendly' : 'ودودة');
  const platform = (input.platform ?? 'meta') === 'instagram'
    ? (lang === 'en' ? 'Instagram' : 'إنستغرام')
    : (lang === 'en' ? 'Facebook' : 'فيسبوك');
  const system = lang === 'en'
    ? `You write short, engaging social media posts for ${platform} in a ${tone} tone. Reply with the post text only, then a line with 3-5 relevant hashtags. Keep it under 500 characters.`
    : `أنت كاتب محتوى سوشيال ميديا محترف. اكتب منشوراً قصيراً جذاباً لمنصة ${platform} بنبرة ${tone}. أعد نص المنشور فقط، ثم سطراً فيه 3-5 هاشتاغات مناسبة. لا تتجاوز 500 حرف.`;
  return { system, user: input.topic.trim() };
}

function parseChatResponse(data) {
  const choice = data?.choices?.[0];
  let content = choice?.message?.content ?? '';
  if (Array.isArray(content)) {
    content = content.map((p) => String(p?.text ?? '')).join('');
  }
  content = String(content ?? '').trim();
  if (!content) throw new Error('ai_empty_response');
  const hashtags = [...content.matchAll(/#[\p{L}\p{N}_]+/gu)].map((m) => m[0]);
  return { text: content, hashtags };
}

function computeNextRun(scheduleTime, days, from = new Date()) {
  const [hh, mm] = scheduleTime.split(':').map(Number);
  if (!Number.isFinite(hh)) return null;
  const sorted = [...new Set(days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
  if (!sorted.length) return null;
  for (let add = 0; add < 8; add++) {
    const d = new Date(from);
    d.setDate(d.getDate() + add);
    if (!sorted.includes(d.getDay())) continue;
    d.setHours(hh, mm || 0, 0, 0);
    if (d.getTime() > from.getTime()) return d.toISOString();
  }
  return null;
}

// ---- buildPrompt ----
test('buildPrompt: عربي افتراضياً مع النبرة والمنصة والموضوع', () => {
  const p = buildPrompt({ topic: 'إطلاق منتج جديد', tone: 'تسويقية', platform: 'meta' });
  assert.ok(p.system.includes('فيسبوك'));
  assert.ok(p.system.includes('تسويقية'));
  assert.equal(p.user, 'إطلاق منتج جديد');
});

test('buildPrompt: إنستغرام وإنجليزي ونبرة افتراضية', () => {
  const p = buildPrompt({ topic: 'New product', platform: 'instagram', language: 'en' });
  assert.ok(p.system.includes('Instagram'));
  assert.ok(p.system.includes('friendly'));
  assert.ok(!p.system.includes('فيسبوك'));
});

test('buildPrompt: نبرة افتراضية عربية عند غيابها', () => {
  const p = buildPrompt({ topic: 'موضوع' });
  assert.ok(p.system.includes('ودودة'));
});

// ---- parseChatResponse ----
test('parseChatResponse: نص + هاشتاغات عربية وإنجليزية', () => {
  const out = parseChatResponse({
    choices: [{ message: { content: 'جرّب منتجنا الجديد اليوم!\n#تسويق #NewProduct #مدعوم' } }],
  });
  assert.equal(out.text, 'جرّب منتجنا الجديد اليوم!\n#تسويق #NewProduct #مدعوم');
  assert.deepEqual(out.hashtags, ['#تسويق', '#NewProduct', '#مدعوم']);
});

test('parseChatResponse: محتوى كمصفوفة أجزاء (parts)', () => {
  const out = parseChatResponse({
    choices: [{ message: { content: [{ type: 'text', text: 'أهلاً ' }, { type: 'text', text: 'بالعالم #hello' }] } }],
  });
  assert.equal(out.text, 'أهلاً بالعالم #hello');
  assert.deepEqual(out.hashtags, ['#hello']);
});

test('parseChatResponse: رد فارغ أو بلا choices يرمي ai_empty_response', () => {
  assert.throws(() => parseChatResponse({ choices: [{ message: { content: '   ' } }] }), /ai_empty_response/);
  assert.throws(() => parseChatResponse({}), /ai_empty_response/);
  assert.throws(() => parseChatResponse(null), /ai_empty_response/);
});

// ---- computeNextRun ----
test('computeNextRun: اليوم قبل الوقت → اليوم نفسه', () => {
  // الاثنين 2026-11-30 10:00، القاعدة 18:00 كل يوم
  const from = new Date('2026-11-30T10:00:00');
  const next = computeNextRun('18:00', [0, 1, 2, 3, 4, 5, 6], from);
  assert.equal(next, new Date('2026-11-30T18:00:00').toISOString());
});

test('computeNextRun: اليوم بعد الوقت → اليوم التالي المجدول', () => {
  const from = new Date('2026-11-30T19:00:00'); // الاثنين بعد 18:00
  const next = computeNextRun('18:00', [2], from); // الثلاثاء فقط
  assert.equal(next, new Date('2026-12-01T18:00:00').toISOString());
});

test('computeNextRun: يلتف للأسبوع التالي عند الحاجة', () => {
  const from = new Date('2026-11-30T10:00:00'); // الاثنين
  const next = computeNextRun('09:00', [1], from); // الاثنين 09:00 مضى → الاثنين التالي
  assert.equal(next, new Date('2026-12-07T09:00:00').toISOString());
});

test('computeNextRun: بلا أيام أو وقت غير صالح → null', () => {
  const from = new Date('2026-11-30T10:00:00');
  assert.equal(computeNextRun('18:00', [], from), null);
  assert.equal(computeNextRun('18:00', [9, -1], from), null);
  assert.equal(computeNextRun('xx:00', [1], from), null);
});

// ---- شكل طلب chat-completions ----
test('chat-completions: URL بلا شرطة مزدوجة + Bearer + جسم صحيح', () => {
  const provider = { baseUrl: normalizeBaseUrl('https://ai-gateway.example.com/v1/'), model: 'test-model', apiKey: 'sk-test' };
  const { system, user } = buildPrompt({ topic: 'موضوع تجريبي', tone: 'ودودة', platform: 'meta' });
  const url = `${provider.baseUrl}/chat/completions`;
  assert.equal(url, 'https://ai-gateway.example.com/v1/chat/completions');
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${provider.apiKey}` };
  assert.equal(headers.Authorization, 'Bearer sk-test');
  const body = JSON.stringify({
    model: provider.model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    temperature: 0.8, max_tokens: 600,
  });
  const parsed = JSON.parse(body);
  assert.equal(parsed.model, 'test-model');
  assert.equal(parsed.messages.length, 2);
  assert.equal(parsed.messages[1].content, 'موضوع تجريبي');
});
