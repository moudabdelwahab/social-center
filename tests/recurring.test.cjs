// اختبارات منطق النشر المتكرر اليدوي — نفس الخوارزميات التي
// يستخدمها كود Deno في supabase/functions/_shared/recurring.ts:
//   - أول موعد لجدول متكرر (firstRunAt) — مبني على computeNextRun
//   - بلوغ نهاية الجدول (shouldEndSchedule: تاريخ أو عدد مرات)
//   - توزيع أوقات الجدولة الجماعية (distributeTimes)
//   - بناء مهام publish_post لتشغيل واحد (buildRecurringJobs)
// تُنفَّذ هنا عبر نسخ مطابقة للعقد في Node — كما يفعل
// tests/ai.test.cjs و tests/cors.test.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// ---- نسخ مطابقة لـ _shared/ai.ts + _shared/recurring.ts ----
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

function firstRunAt(startAt, days, time) {
  const start = new Date(startAt);
  if (Number.isNaN(start.getTime())) return null;
  const sorted = [...new Set(days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
  if (!sorted.length) return null;
  if (sorted.includes(start.getDay())) return start.toISOString();
  return computeNextRun(time, sorted, start);
}

function shouldEndSchedule(s, now = new Date()) {
  if (s.ends_at && new Date(s.ends_at).getTime() <= now.getTime()) return true;
  if (s.max_occurrences != null && s.occurrences >= s.max_occurrences) return true;
  return false;
}

function distributeTimes(startAt, intervalMinutes, count) {
  const start = new Date(startAt);
  if (Number.isNaN(start.getTime()) || !(intervalMinutes > 0) || !(count > 0)) return [];
  const out = [];
  for (let i = 0; i < count; i++) out.push(new Date(start.getTime() + i * intervalMinutes * 60000).toISOString());
  return out;
}

function buildRecurringJobs(schedule, now = new Date()) {
  const accounts = Array.isArray(schedule.account_ids) ? schedule.account_ids.map(String) : [];
  return accounts.map((a) => ({
    workspace_id: schedule.workspace_id,
    campaign_id: schedule.campaign_id ?? null,
    account_id: a,
    post_id: schedule.post_id,
    action: 'publish_post',
    status: 'pending',
    payload: { recurring_schedule_id: schedule.id },
    run_at: now.toISOString(),
  }));
}

// ---- firstRunAt ----
test('firstRunAt: يوم البداية ضمن الأيام → الموعد نفسه', () => {
  // الاثنين 2026-11-30 18:00، الأيام تشمل الاثنين (1)
  const first = firstRunAt('2026-11-30T18:00:00', [1, 3], '18:00');
  assert.equal(first, new Date('2026-11-30T18:00:00').toISOString());
});

test('firstRunAt: يوم البداية خارج الأيام → أول يوم لاحق مطابق بنفس الوقت', () => {
  // الاثنين 2026-11-30 18:00، الأيام: الثلاثاء (2) فقط
  const first = firstRunAt('2026-11-30T18:00:00', [2], '18:00');
  assert.equal(first, new Date('2026-12-01T18:00:00').toISOString());
});

test('firstRunAt: يلتف للأسبوع التالي عند الحاجة', () => {
  // الاثنين 2026-11-30 18:00، الأيام: الأحد (0) فقط → الأحد التالي
  const first = firstRunAt('2026-11-30T18:00:00', [0], '18:00');
  assert.equal(first, new Date('2026-12-06T18:00:00').toISOString());
});

test('firstRunAt: مدخلات غير صالحة → null', () => {
  assert.equal(firstRunAt('not-a-date', [1], '18:00'), null);
  assert.equal(firstRunAt('2026-11-30T18:00:00', [], '18:00'), null);
  assert.equal(firstRunAt('2026-11-30T18:00:00', [9, -1], '18:00'), null);
});

// ---- shouldEndSchedule ----
test('shouldEndSchedule: تاريخ النهاية حلّ → ينتهي', () => {
  const now = new Date('2026-12-01T10:00:00');
  assert.equal(shouldEndSchedule({ ends_at: '2026-11-30T23:59:59', max_occurrences: null, occurrences: 2 }, now), true);
  assert.equal(shouldEndSchedule({ ends_at: '2026-12-05T23:59:59', max_occurrences: null, occurrences: 2 }, now), false);
});

test('shouldEndSchedule: عدد المرات بلغ الحد → ينتهي', () => {
  const now = new Date('2026-12-01T10:00:00');
  assert.equal(shouldEndSchedule({ ends_at: null, max_occurrences: 10, occurrences: 10 }, now), true);
  assert.equal(shouldEndSchedule({ ends_at: null, max_occurrences: 10, occurrences: 9 }, now), false);
});

test('shouldEndSchedule: بلا نهاية → لا ينتهي أبداً', () => {
  const now = new Date('2026-12-01T10:00:00');
  assert.equal(shouldEndSchedule({ ends_at: null, max_occurrences: null, occurrences: 999 }, now), false);
});

// ---- distributeTimes ----
test('distributeTimes: بداية + فاصل 3 ساعات × 3 بوستات', () => {
  const times = distributeTimes('2026-11-30T10:00:00', 180, 3);
  assert.deepEqual(times, [
    new Date('2026-11-30T10:00:00').toISOString(),
    new Date('2026-11-30T13:00:00').toISOString(),
    new Date('2026-11-30T16:00:00').toISOString(),
  ]);
});

test('distributeTimes: فاصل بالدقائق ومدخلات غير صالحة → []', () => {
  const times = distributeTimes('2026-11-30T10:00:00', 30, 2);
  assert.equal(times.length, 2);
  assert.equal(times[1], new Date('2026-11-30T10:30:00').toISOString());
  assert.deepEqual(distributeTimes('bad', 60, 2), []);
  assert.deepEqual(distributeTimes('2026-11-30T10:00:00', 0, 2), []);
  assert.deepEqual(distributeTimes('2026-11-30T10:00:00', 60, 0), []);
});

// ---- buildRecurringJobs ----
test('buildRecurringJobs: مهمة publish_post لكل حساب مع payload الجدول', () => {
  const now = new Date('2026-11-30T18:00:00');
  const jobs = buildRecurringJobs({
    id: 'sched-1', workspace_id: 'ws-1', post_id: 'post-1', campaign_id: 'camp-1',
    account_ids: ['acc-a', 'acc-b'], schedule_time: '18:00', schedule_days: [1], occurrences: 0, active: true,
  }, now);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0].action, 'publish_post');
  assert.equal(jobs[0].status, 'pending');
  assert.equal(jobs[0].account_id, 'acc-a');
  assert.equal(jobs[1].account_id, 'acc-b');
  assert.equal(jobs[0].payload.recurring_schedule_id, 'sched-1');
  assert.equal(jobs[0].run_at, now.toISOString());
  assert.equal(jobs[0].campaign_id, 'camp-1');
});

test('buildRecurringJobs: بلا حسابات → بلا مهام', () => {
  const jobs = buildRecurringJobs({
    id: 'sched-1', workspace_id: 'ws-1', post_id: 'post-1',
    account_ids: [], schedule_time: '18:00', schedule_days: [1], occurrences: 0, active: true,
  });
  assert.deepEqual(jobs, []);
});

// ---- ربط الـWorker (فحص ثابت) ----
test('worker: يمسح جداول recurring_post_schedules في كل تشغيل', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'supabase', 'functions', 'meta-worker', 'index.ts'), 'utf8',
  );
  assert.ok(src.includes('runDueRecurringSchedules'), 'worker must sweep recurring schedules');
  assert.ok(src.includes("from('recurring_post_schedules')"), 'worker must read recurring_post_schedules');
  assert.ok(src.includes('recurring_schedule_id'), 'recurring jobs must carry their schedule id in payload');
});
