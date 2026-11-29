// اختبارات SaaS Phase 1 (اشتراكات يدوية):
//   - منطق حالة الاشتراك (مرآة subscription_state في SQL)
//   - منطق فحص حدود الخطة (مرآة check_plan_limit / trigger الإنفاذ)
//   - فحوصات ثابتة: الهجرة تحوي الجداول والدوال، والهبوط يحوي
//     الخطط الأربع بحدودها الحقيقية بلا أسعار مخترعة، ولا بريد
//     وهمي في أي صفحة، وفحص الحدود من الخادم (RPC) لا من العميل.
// تُنفَّذ عبر نسخ مطابقة للعقد في Node — كما تفعل باقي اختبارات
// المشروع (ai/cors/recurring).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// ---- مرآة subscription_state: اشتراك واحد + الآن ----
function subscriptionState(sub, now = new Date()) {
  if (!sub) return 'none';
  if (sub.status === 'past_due') return 'past_due';
  if (sub.status === 'cancelled') return 'cancelled';
  if (sub.status === 'trialing' || sub.status === 'active') {
    if (!sub.ends_at || new Date(sub.ends_at) > now) return sub.status;
    return 'expired';
  }
  return 'none';
}

// ---- مرآة فحص الحدود: used >= max يعني المنع ----
const PLANS = {
  starter: { max_accounts: 10, max_campaigns: 5, max_users: 2, max_jobs_per_month: 1000, max_workspaces: 1 },
  professional: { max_accounts: 100, max_campaigns: 50, max_users: 10, max_jobs_per_month: 20000, max_workspaces: 3 },
  business: { max_accounts: 1000, max_campaigns: 300, max_users: 50, max_jobs_per_month: 200000, max_workspaces: 10 },
  enterprise: { max_accounts: 100000, max_campaigns: 10000, max_users: 1000, max_jobs_per_month: 10000000, max_workspaces: 100 },
};
function planLimitCheck(kind, used, planCode) {
  const plan = PLANS[planCode];
  if (!plan) return { allowed: false, reason: 'no_plan' };
  const max = plan[kind];
  if (max === undefined) return { allowed: true, used };
  if (used >= max) return { allowed: false, reason: 'limit', limit: max, used };
  return { allowed: true, used };
}

test('subscriptionState: تجربة سارية ونشطة بلا انتهاء', () => {
  const now = new Date('2026-11-28T12:00:00Z');
  assert.equal(subscriptionState({ status: 'trialing', ends_at: '2026-12-12T00:00:00Z' }, now), 'trialing');
  assert.equal(subscriptionState({ status: 'active', ends_at: null }, now), 'active');
  assert.equal(subscriptionState(null, now), 'none');
});

test('subscriptionState: منتهية بعد ends_at ومتأخرة وملغاة', () => {
  const now = new Date('2026-11-28T12:00:00Z');
  assert.equal(subscriptionState({ status: 'trialing', ends_at: '2026-11-20T00:00:00Z' }, now), 'expired');
  assert.equal(subscriptionState({ status: 'active', ends_at: '2026-11-28T11:59:59Z' }, now), 'expired');
  assert.equal(subscriptionState({ status: 'past_due' }, now), 'past_due');
  assert.equal(subscriptionState({ status: 'cancelled' }, now), 'cancelled');
});

test('planLimitCheck: الحد يُمنع عند المساواة لا بعدها فقط', () => {
  assert.deepEqual(planLimitCheck('max_accounts', 9, 'starter'), { allowed: true, used: 9 });
  assert.equal(planLimitCheck('max_accounts', 10, 'starter').allowed, false);
  assert.equal(planLimitCheck('max_accounts', 11, 'starter').allowed, false);
  assert.equal(planLimitCheck('max_users', 2, 'starter').allowed, false);
  assert.equal(planLimitCheck('max_users', 1, 'starter').allowed, true);
  assert.equal(planLimitCheck('max_jobs_per_month', 999, 'starter').allowed, true);
  assert.equal(planLimitCheck('max_jobs_per_month', 1000, 'starter').allowed, false);
  assert.equal(planLimitCheck('max_workspaces', 1, 'starter').allowed, false);
  assert.equal(planLimitCheck('max_workspaces', 2, 'professional').allowed, true);
  assert.equal(planLimitCheck('max_workspaces', 3, 'professional').allowed, false);
});

test('planLimitCheck: خطة غير معروفة تمنع (فشل مغلق)', () => {
  assert.equal(planLimitCheck('max_accounts', 0, 'nope').allowed, false);
});

test('الهجرة تحوي جداول SaaS ودوال الإنفاذ', () => {
  const mig = read('supabase/migrations/20261128170000_saas_phase1_manual.sql');
  for (const needle of [
    'CREATE TABLE IF NOT EXISTS public.subscriptions',
    'CREATE TABLE IF NOT EXISTS public.workspace_invites',
    'CREATE POLICY p_plans_sel ON public.plans',
    'max_workspaces',
    'CREATE OR REPLACE FUNCTION public.subscription_state',
    'CREATE OR REPLACE FUNCTION public.check_plan_limit',
    'CREATE OR REPLACE FUNCTION public.enforce_plan_limits',
    'trg_plan_limits_jobs',
    'p_wm_ins',
    'workspace_invites',
    'token_refresh_attempted_at',
    'interval \'14 days\'',
    'interval \'60 days\'',
  ]) assert.ok(mig.includes(needle), `migration must contain: ${needle}`);
});

test('الهبوط: الخطط الأربع بحدودها الحقيقية وبلا أسعار مخترعة', () => {
  const html = read('index.html');
  for (const name of ['المبتدئة', 'الاحترافية', 'الأعمال', 'المؤسسات']) {
    assert.ok(html.includes(name), `landing must name plan ${name}`);
  }
  // الحدود الحقيقية من جدول plans (حسابات/حملات/أعضاء/عمليات).
  for (const n of ['10', '100', '1,000', '100,000', '20,000', '200,000', '10,000,000']) {
    assert.ok(html.includes(n), `landing must show limit ${n}`);
  }
  assert.ok(html.includes('السعر يُحدَّد عند التواصل'), 'landing must state price-on-contact');
  assert.ok(html.includes('14 يوماً مجاناً'), 'landing must mention the 14-day trial');
  // لا أسعار مخترعة: لا عملة ولا مبلغ.
  assert.ok(!/جنيه|دولار|EGP|USD|\$\s*\d/.test(html), 'landing must not invent prices');
  // لوجو فيسبوك وإنستجرام + روابط الدخول والتسجيل + تحويل المسجَّل.
  assert.ok(html.includes('فيسبوك') && html.includes('إنستجرام'), 'landing must show FB + IG');
  assert.ok(html.includes('<svg'), 'landing must include logo SVGs');
  assert.ok(html.includes('pages/login.html') && html.includes('pages/signup.html'), 'landing must link login/signup');
  assert.ok(html.includes('pages/dashboard.html'), 'landing must redirect logged-in users to the dashboard');
  // البريدان الحقيقيان.
  assert.ok(html.includes('support@mad3oom.com'), 'landing must use the real support email');
  assert.ok(html.includes('info@mad3oom.com'), 'landing must use the real privacy email');
});

test('لا بريد وهمي في أي صفحة أو مستند', () => {
  const files = [
    'index.html', 'pages/privacy.html', 'pages/terms.html', 'pages/data-deletion.html', 'README.md',
  ];
  for (const f of files) {
    const s = read(f);
    assert.ok(!s.includes('PRIVACY_CONTACT_EMAIL'), `${f} must not contain the privacy placeholder`);
    assert.ok(!s.includes('support@example.com'), `${f} must not contain the support placeholder`);
  }
});

test('فحص الحدود من الخادم (RPC) لا من قراءة plans في العميل', () => {
  const db = read('js/supabase/db.js');
  assert.ok(db.includes("sb.rpc('check_plan_limit'"), 'checkPlanLimit must call the server RPC');
  // دالة checkPlanLimit نفسها يجب ألا تقرأ plans — العرض في الإعدادات
  // يقرأها عبر DB.settings.plan() (مسموح بسياسة SELECT الجديدة).
  const fn = db.slice(db.indexOf('async checkPlanLimit'));
  const fnBody = fn.slice(0, fn.indexOf('  },'));
  assert.ok(!fnBody.includes("from('plans')"), 'checkPlanLimit must not read plans directly');
  assert.ok(db.includes('DB.invites') || db.includes('invites:'), 'db.js must expose invites helpers');
  assert.ok(db.includes('subscription:'), 'db.js must expose subscription read');
  assert.ok(db.includes('monthJobs'), 'db.js must expose monthly jobs usage');
});

test('إصلاح تجديد الرمز: fallback ستون يوماً + ختم المحاولة', () => {
  const cb = read('supabase/functions/meta-oauth-callback/index.ts');
  assert.ok(cb.includes('5184000'), 'callback must fall back to 60 days when expires_in is missing');
  const worker = read('supabase/functions/meta-worker/index.ts');
  assert.ok(worker.includes('token_refresh_attempted_at'), 'worker must throttle refresh attempts');
  assert.ok(worker.includes('subscription_expired') || worker.includes('blockedWs'), 'worker must block jobs of expired subscriptions');
  const conn = read('supabase/functions/_shared/connections.ts');
  assert.ok(conn.includes('token_refresh_attempted_at'), 'MetaConnection type must carry the attempt stamp');
});

test('توحيد AI على نموذج workspace', () => {
  const mig = read('supabase/migrations/20261128170000_saas_phase1_manual.sql');
  assert.ok(mig.includes('ADD COLUMN IF NOT EXISTS workspace_id'), 'ai_providers must gain workspace_id');
  assert.ok(mig.includes('public.is_member(workspace_id)') && mig.includes('public.can_manage(workspace_id)'),
    'AI/recurring policies must be workspace-based');
  const ai = read('supabase/functions/_shared/ai.ts');
  assert.ok(ai.includes("eq('workspace_id', workspaceId)"), 'loadProvider must scope by workspace');
  const gen = read('supabase/functions/meta-ai-generate/index.ts');
  assert.ok(gen.includes('workspace_id'), 'meta-ai-generate must accept and store workspace_id');
  const db = read('js/supabase/db.js');
  assert.ok(!/ai_providers'\)\.select\([^)]*eq\('user_id'/.test(db), 'client AI lists must not filter by user_id');
});
