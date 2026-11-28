// ============================================================
// _shared/recurring.ts — منطق النشر المتكرر اليدوي (بوست مكتوب
// بيد المستخدم يُعاد نشره كما هو في مواعيده).
// الدوال الخالصة (firstRunAt / shouldEndSchedule /
// distributeTimes / buildRecurringJobs) بلا اعتماديات Deno،
// وتُختبَر عقدها في tests/recurring.test.cjs — كما يفعل
// _shared/ai.ts مع tests/ai.test.cjs. الواجهة تعيد تنفيذ
// firstRunAt و distributeTimes في js/content.js بنفس العقد.
// ============================================================
import { computeNextRun } from './ai.ts';

export type RecurringScheduleRow = {
  id: string;
  workspace_id: string;
  post_id: string;
  campaign_id?: string | null;
  account_ids: unknown;
  schedule_time: string;
  schedule_days: unknown;
  next_run_at?: string | null;
  last_run_at?: string | null;
  ends_at?: string | null;
  max_occurrences?: number | null;
  occurrences: number;
  active: boolean;
};

/**
 * أول تشغيل لجدول متكرر: موعد البداية نفسه إن كان يومه ضمن
 * الأيام المختارة، وإلا أول يوم لاحق مطابق في نفس الوقت.
 * الأيام 0=الأحد … 6=السبت (كـ Date.getDay).
 */
export function firstRunAt(startAt: string, days: number[], time: string): string | null {
  const start = new Date(startAt);
  if (Number.isNaN(start.getTime())) return null;
  const sorted = [...new Set(days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
  if (!sorted.length) return null;
  if (sorted.includes(start.getDay())) return start.toISOString();
  return computeNextRun(time, sorted, start);
}

/** هل بلغ الجدول نهايته: حلّ تاريخ النهاية أو عدد المرات؟ */
export function shouldEndSchedule(
  s: { ends_at?: string | null; max_occurrences?: number | null; occurrences: number },
  now = new Date(),
): boolean {
  if (s.ends_at && new Date(s.ends_at).getTime() <= now.getTime()) return true;
  if (s.max_occurrences != null && s.occurrences >= s.max_occurrences) return true;
  return false;
}

/**
 * توزيع أوقات الجدولة الجماعية: بداية + فاصل بالدقائق × العدد.
 * تُستخدم من الواجهة (js/content.js) لملء أوقات البوستات بالتسلسل.
 */
export function distributeTimes(startAt: string, intervalMinutes: number, count: number): string[] {
  const start = new Date(startAt);
  if (Number.isNaN(start.getTime()) || !(intervalMinutes > 0) || !(count > 0)) return [];
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    out.push(new Date(start.getTime() + i * intervalMinutes * 60000).toISOString());
  }
  return out;
}

/** صفوف مهام publish_post لتشغيل واحد من جدول متكرر. */
export function buildRecurringJobs(
  schedule: RecurringScheduleRow,
  now = new Date(),
): Record<string, unknown>[] {
  const accounts = Array.isArray(schedule.account_ids)
    ? (schedule.account_ids as unknown[]).map(String)
    : [];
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
