-- ============================================================
-- Migration 20261128160000 — جداول النشر المتكرر اليدوي:
-- المستخدم يكتب البوست بنفسه، يحدد التكرار (أيام الأسبوع
-- والوقت) والنهاية، فينشره الـWorker تلقائياً في موعده.
--
-- يختلف عن automation_rules (PR #6): تلك تولّد النص بالـLLM،
-- أما هذه فتعيد نشر بوست مكتوب يدوياً كما هو في كل موعد.
-- الاتفاق نفسه: الأيام 0=الأحد … 6=السبت (كـ Date.getDay)،
-- والموعد التالي يُحسب بـ computeNextRun في _shared/ai.ts.
-- الـRLS user-scoped كـ automation_rules.
-- ============================================================

-- ---------- recurring_post_schedules: جداول تكرار بوست يدوي ----------
CREATE TABLE IF NOT EXISTS public.recurring_post_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  post_id uuid NOT NULL REFERENCES public.posts(id) ON DELETE CASCADE,
  -- حسابات النشر المستهدفة (ids من social_accounts).
  account_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  schedule_time time NOT NULL,
  -- أيام الأسبوع 0=الأحد … 6=السبت (كـ Date.getDay في JS).
  schedule_days int[] NOT NULL DEFAULT '{0,1,2,3,4,5,6}'::int[],
  next_run_at timestamptz,
  last_run_at timestamptz,
  -- نهاية اختيارية: تاريخ (شامل) أو عدد مرات كحد أقصى.
  ends_at timestamptz,
  max_occurrences int CHECK (max_occurrences IS NULL OR max_occurrences > 0),
  occurrences int NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_rps_user
  ON public.recurring_post_schedules (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rps_post
  ON public.recurring_post_schedules (post_id);
-- فهرس مسح الجداول المستحقة في الـWorker.
CREATE INDEX IF NOT EXISTS idx_rps_due
  ON public.recurring_post_schedules (active, next_run_at) WHERE active;
ALTER TABLE public.recurring_post_schedules ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_rps_all ON public.recurring_post_schedules FOR ALL
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
