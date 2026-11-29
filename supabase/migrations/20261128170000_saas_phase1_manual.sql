-- ============================================================
-- Migration 20261128170000 — SaaS Phase 1 (اشتراكات يدوية):
--
-- 1) plans: قراءة عامة للموثّقين + عمود max_workspaces.
-- 2) subscriptions: اشتراكات يدوية (trialing 14 يوماً افتراضياً،
--    والتفعيل/الترقية يدويان من لوحة Supabase أو SQL — لا Stripe بعد).
--    الكتابة service-role فقط؛ القراءة لمالك/عضو المساحة.
-- 3) workspace_invites: دعوات فريق برابط (بلا إرسال بريد بعد —
--    المدير ينسخ الرابط ويشاركه). القبول يضيف العضو بالدور المدعو.
-- 4) p_wm_ins: الإضافة فقط عبر دعوة سارية تطابق البريد والدور —
--    لم يعد بإمكان أي موثّق إضافة نفسه لأي مساحة.
-- 5) إنفاذ حدود الخطة من الخادم: دالة check_plan_limit (RPC)
--    + trigger enforce_plan_limits على workspaces/social_accounts/
--    campaigns/jobs/workspace_members — يعمل مع أي عميل (PostgREST
--    أو service-role)، فلا يمكن الالتفاف عليه من الواجهة.
-- 6) إصلاح تجديد الرمز: عمود token_refresh_attempted_at +
--    تعبئة token_expires_at الفارغة (created_at + 60 يوماً).
-- 7) توحيد سياسات AI على نموذج workspace: ai_providers يأخذ
--    workspace_id، وسياسات ai_providers/automation_rules/
--    recurring_post_schedules تصبح مساحية.
--
-- ملاحظة الأمان: دوال الإنفاذ SECURITY DEFINER لتقرأ العدادات
-- والاشتراكات بدقة بغض النظر عن RLS المتصل.
-- ============================================================

-- ---------- 0) plans: حد المساحات + قراءة للموثّقين ----------
ALTER TABLE public.plans ADD COLUMN IF NOT EXISTS max_workspaces int NOT NULL DEFAULT 1;
UPDATE public.plans SET max_workspaces = CASE code
  WHEN 'starter' THEN 1 WHEN 'professional' THEN 3
  WHEN 'business' THEN 10 WHEN 'enterprise' THEN 100 ELSE 1 END;
ALTER TABLE public.plans ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_plans_sel ON public.plans;
-- الخطط كتالوج عام — القراءة لكل موثّق، والكتابة service-role فقط
-- (بلا سياسات كتابة إطلاقاً).
CREATE POLICY p_plans_sel ON public.plans FOR SELECT TO authenticated USING (true);

-- ---------- 1) subscriptions: الاشتراكات اليدوية ----------
CREATE TABLE IF NOT EXISTS public.subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  plan_code text NOT NULL REFERENCES public.plans(code),
  status text NOT NULL DEFAULT 'trialing'
    CHECK (status IN ('trialing', 'active', 'past_due', 'cancelled')),
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz,
  notes text,
  created_by uuid REFERENCES public.profiles(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- اشتراك نشط واحد فقط لكل مساحة (تجربة أو مدفوع).
CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_active ON public.subscriptions (workspace_id)
  WHERE status IN ('trialing', 'active');
CREATE INDEX IF NOT EXISTS idx_sub_ws ON public.subscriptions (workspace_id, created_at DESC);
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_sub_sel ON public.subscriptions;
CREATE POLICY p_sub_sel ON public.subscriptions FOR SELECT
  USING (public.is_member(workspace_id));
-- بلا سياسات كتابة: التفعيل/الترقية/الإلغاء يدويان عبر service-role
-- (لوحة Supabase أو SQL — انظر وصف الـ PR).

-- تعبئة المساحات الموجودة بتجربة 14 يوماً على خطتها الحالية.
INSERT INTO public.subscriptions (workspace_id, plan_code, status, starts_at, ends_at, notes)
SELECT w.id, w.plan_code, 'trialing', now(), now() + interval '14 days',
  'تجربة مجانية أولية — أنشئت مع ترحيل المرحلة 1'
FROM public.workspaces w
WHERE NOT EXISTS (SELECT 1 FROM public.subscriptions s WHERE s.workspace_id = w.id);

-- ---------- 2) workspace_invites: دعوات الفريق ----------
CREATE TABLE IF NOT EXISTS public.workspace_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  workspace_name text NOT NULL DEFAULT '',
  email text NOT NULL,
  -- المالك لا يُدعى أبداً — نقل الملكية إجراء منفصل من المالك الحالي.
  role text NOT NULL CHECK (role IN ('viewer', 'editor', 'manager', 'admin')),
  invited_by uuid REFERENCES public.profiles(id),
  token uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_invites_ws ON public.workspace_invites (workspace_id, status);
ALTER TABLE public.workspace_invites ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS p_inv_sel ON public.workspace_invites;
CREATE POLICY p_inv_sel ON public.workspace_invites FOR SELECT USING (
  public.can_admin(workspace_id)
  OR lower(email) = lower(auth.jwt() ->> 'email')
);
DROP POLICY IF EXISTS p_inv_ins ON public.workspace_invites;
CREATE POLICY p_inv_ins ON public.workspace_invites FOR INSERT
  WITH CHECK (public.can_admin(workspace_id));
DROP POLICY IF EXISTS p_inv_upd ON public.workspace_invites;
CREATE POLICY p_inv_upd ON public.workspace_invites FOR UPDATE USING (
  public.can_admin(workspace_id)
  OR (lower(email) = lower(auth.jwt() ->> 'email') AND status = 'pending')
) WITH CHECK (status IN ('accepted', 'revoked', 'expired'));
DROP POLICY IF EXISTS p_inv_del ON public.workspace_invites;
CREATE POLICY p_inv_del ON public.workspace_invites FOR DELETE
  USING (public.can_admin(workspace_id));

-- ---------- 3) p_wm_ins: الإضافة فقط عبر دعوة سارية ----------
DROP POLICY IF EXISTS p_wm_ins ON public.workspace_members;
CREATE POLICY p_wm_ins ON public.workspace_members FOR INSERT WITH CHECK (
  workspace_members.user_id = auth.uid()
  AND EXISTS (
    SELECT 1 FROM public.workspace_invites i
    WHERE i.workspace_id = workspace_members.workspace_id
      AND lower(i.email) = lower(auth.jwt() ->> 'email')
      AND i.status = 'pending'
      AND i.expires_at > now()
      AND i.role = workspace_members.role
  )
);
-- تشديد رفع الدور: المدير لا يستطيع منح دور المالك — المالك فقط.
DROP POLICY IF EXISTS p_wm_upd ON public.workspace_members;
CREATE POLICY p_wm_upd ON public.workspace_members FOR UPDATE
  USING (public.can_admin(workspace_id))
  WITH CHECK (role <> 'owner' OR public.my_role(workspace_id) = 'owner');

-- ---------- 4) حالة الاشتراك + حدود الخطة (خادم) ----------
CREATE OR REPLACE FUNCTION public.subscription_state(ws uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public AS $$
DECLARE r record;
BEGIN
  SELECT status, ends_at INTO r FROM subscriptions
    WHERE workspace_id = ws AND status IN ('trialing', 'active')
    ORDER BY created_at DESC LIMIT 1;
  IF r IS NULL THEN
    IF EXISTS (SELECT 1 FROM subscriptions WHERE workspace_id = ws AND status = 'past_due') THEN
      RETURN 'past_due';
    END IF;
    IF EXISTS (SELECT 1 FROM subscriptions WHERE workspace_id = ws AND status = 'cancelled') THEN
      RETURN 'cancelled';
    END IF;
    RETURN 'none';
  END IF;
  IF r.ends_at IS NULL OR r.ends_at > now() THEN RETURN r.status; END IF;
  RETURN 'expired';
END $$;

CREATE OR REPLACE FUNCTION public.workspace_plan(ws uuid) RETURNS plans
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT p.* FROM plans p JOIN workspaces w ON w.plan_code = p.code WHERE w.id = ws
$$;

-- ---------- 5) trigger إنفاذ الحدود ----------
CREATE OR REPLACE FUNCTION public.enforce_plan_limits() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  st text;
  lim plans;
  n int;
  maxws int;
BEGIN
  -- إنشاء مساحة جديدة: الأولى لكل مستخدم مسموحة دائماً (يُنشئها
  -- trigger التسجيل)؛ ما بعدها يتطلب اشتراكاً يسمح بمساحات إضافية.
  IF TG_TABLE_NAME = 'workspaces' THEN
    SELECT count(*) INTO n FROM workspace_members
      WHERE user_id = auth.uid() AND role = 'owner';
    IF n = 0 THEN RETURN NEW; END IF;
    SELECT COALESCE(MAX(p.max_workspaces), 1) INTO maxws
      FROM subscriptions s JOIN plans p ON p.code = s.plan_code
      WHERE s.status IN ('trialing', 'active')
        AND (s.ends_at IS NULL OR s.ends_at > now())
        AND s.workspace_id IN (
          SELECT workspace_id FROM workspace_members
          WHERE user_id = auth.uid() AND role = 'owner');
    IF n >= maxws THEN
      RAISE EXCEPTION 'وصلتَ لحد المساحات في خطتك (% مساحات) — راسل الدعم لترقية خطتك', maxws;
    END IF;
    RETURN NEW;
  END IF;

  -- باقي الجداول: اشتراك سارٍ شرط للكتابة، ثم حدّ الجدول.
  st := public.subscription_state(NEW.workspace_id);
  IF st = 'expired' OR st = 'past_due' THEN
    RAISE EXCEPTION 'اشتراك مساحة العمل منتهٍ — تواصل مع الدعم على support@mad3oom.com لتفعيل خطتك';
  END IF;
  IF st = 'none' THEN
    RAISE EXCEPTION 'لا يوجد اشتراك فعّال لمساحة العمل — تواصل مع الدعم على support@mad3oom.com';
  END IF;
  lim := public.workspace_plan(NEW.workspace_id);

  IF TG_TABLE_NAME = 'social_accounts' THEN
    SELECT count(*) INTO n FROM social_accounts
      WHERE workspace_id = NEW.workspace_id AND deleted_at IS NULL;
    IF n >= lim.max_accounts THEN
      RAISE EXCEPTION 'وصلتَ لحد الحسابات في خطتك (% حسابات) — رقِّ خطتك لإضافة المزيد', lim.max_accounts;
    END IF;
  ELSIF TG_TABLE_NAME = 'campaigns' THEN
    SELECT count(*) INTO n FROM campaigns
      WHERE workspace_id = NEW.workspace_id AND deleted_at IS NULL;
    IF n >= lim.max_campaigns THEN
      RAISE EXCEPTION 'وصلتَ لحد الحملات في خطتك (% حملات) — رقِّ خطتك لإضافة المزيد', lim.max_campaigns;
    END IF;
  ELSIF TG_TABLE_NAME = 'jobs' THEN
    SELECT count(*) INTO n FROM jobs
      WHERE workspace_id = NEW.workspace_id
        AND created_at >= date_trunc('month', now());
    IF n >= lim.max_jobs_per_month THEN
      RAISE EXCEPTION 'وصلتَ لحد عمليات هذا الشهر في خطتك (% عملية) — رقِّ خطتك أو انتظر الشهر القادم', lim.max_jobs_per_month;
    END IF;
  ELSIF TG_TABLE_NAME = 'workspace_members' THEN
    SELECT count(*) INTO n FROM workspace_members
      WHERE workspace_id = NEW.workspace_id;
    IF n >= lim.max_users THEN
      RAISE EXCEPTION 'وصلتَ لحد أعضاء الفريق في خطتك (% أعضاء) — رقِّ خطتك لدعوة المزيد', lim.max_users;
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_plan_limits_ws ON public.workspaces;
CREATE TRIGGER trg_plan_limits_ws BEFORE INSERT ON public.workspaces
  FOR EACH ROW EXECUTE FUNCTION public.enforce_plan_limits();
DROP TRIGGER IF EXISTS trg_plan_limits_acc ON public.social_accounts;
CREATE TRIGGER trg_plan_limits_acc BEFORE INSERT ON public.social_accounts
  FOR EACH ROW EXECUTE FUNCTION public.enforce_plan_limits();
DROP TRIGGER IF EXISTS trg_plan_limits_camp ON public.campaigns;
CREATE TRIGGER trg_plan_limits_camp BEFORE INSERT ON public.campaigns
  FOR EACH ROW EXECUTE FUNCTION public.enforce_plan_limits();
DROP TRIGGER IF EXISTS trg_plan_limits_jobs ON public.jobs;
CREATE TRIGGER trg_plan_limits_jobs BEFORE INSERT ON public.jobs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_plan_limits();
DROP TRIGGER IF EXISTS trg_plan_limits_wm ON public.workspace_members;
CREATE TRIGGER trg_plan_limits_wm BEFORE INSERT ON public.workspace_members
  FOR EACH ROW EXECUTE FUNCTION public.enforce_plan_limits();

-- ---------- 6) RPC: فحص الحدود للواجهة (مصدر الحقيقة: الخادم) ----------
CREATE OR REPLACE FUNCTION public.check_plan_limit(p_workspace_id uuid, p_kind text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public AS $$
DECLARE
  st text; lim plans; n int;
BEGIN
  IF NOT public.is_member(p_workspace_id) THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'forbidden');
  END IF;
  st := public.subscription_state(p_workspace_id);
  IF st IN ('expired', 'past_due', 'none') THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'subscription_expired');
  END IF;
  lim := public.workspace_plan(p_workspace_id);
  IF p_kind = 'accounts' THEN
    SELECT count(*) INTO n FROM social_accounts
      WHERE workspace_id = p_workspace_id AND deleted_at IS NULL;
    IF n >= lim.max_accounts THEN
      RETURN jsonb_build_object('allowed', false, 'reason', 'limit', 'limit', lim.max_accounts, 'used', n);
    END IF;
  ELSIF p_kind = 'campaigns' THEN
    SELECT count(*) INTO n FROM campaigns
      WHERE workspace_id = p_workspace_id AND deleted_at IS NULL;
    IF n >= lim.max_campaigns THEN
      RETURN jsonb_build_object('allowed', false, 'reason', 'limit', 'limit', lim.max_campaigns, 'used', n);
    END IF;
  ELSIF p_kind = 'users' THEN
    SELECT count(*) INTO n FROM workspace_members WHERE workspace_id = p_workspace_id;
    IF n >= lim.max_users THEN
      RETURN jsonb_build_object('allowed', false, 'reason', 'limit', 'limit', lim.max_users, 'used', n);
    END IF;
  ELSIF p_kind = 'jobs' THEN
    SELECT count(*) INTO n FROM jobs
      WHERE workspace_id = p_workspace_id AND created_at >= date_trunc('month', now());
    IF n >= lim.max_jobs_per_month THEN
      RETURN jsonb_build_object('allowed', false, 'reason', 'limit', 'limit', lim.max_jobs_per_month, 'used', n);
    END IF;
  END IF;
  RETURN jsonb_build_object('allowed', true, 'used', COALESCE(n, 0));
END $$;

-- ---------- 7) التسجيل: اشتراك تجريبي 14 يوماً مع المساحة ----------
CREATE OR REPLACE FUNCTION public.handle_new_user() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE ws_id uuid; ws_name text;
BEGIN
  INSERT INTO profiles (id, full_name, email)
  VALUES (NEW.id, COALESCE(NEW.raw_user_meta_data->>'full_name', split_part(NEW.email,'@',1)), NEW.email);
  ws_name := COALESCE(NULLIF(NEW.raw_user_meta_data->>'workspace_name',''),
             COALESCE(NEW.raw_user_meta_data->>'full_name', split_part(NEW.email,'@',1)) || '''s Workspace');
  INSERT INTO workspaces (name) VALUES (ws_name) RETURNING id INTO ws_id;
  -- الاشتراك قبل عضوية المالك: trigger الإنفاذ يتطلب اشتراكاً سارياً.
  INSERT INTO subscriptions (workspace_id, plan_code, status, starts_at, ends_at)
  VALUES (ws_id, 'starter', 'trialing', now(), now() + interval '14 days');
  INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (ws_id, NEW.id, 'owner');
  RETURN NEW;
END $$;

-- ---------- 8) إصلاح تجديد الرمز: ختم المحاولة + تعبئة الفارغ ----------
ALTER TABLE public.meta_connections
  ADD COLUMN IF NOT EXISTS token_refresh_attempted_at timestamptz;
-- الاتصالات النشطة بلا تاريخ انتهاء: الرمز الطويل يعيش ~60 يوماً
-- من تاريخ الربط — عبّئها حتى يعمل التجديد التلقائي.
UPDATE public.meta_connections
  SET token_expires_at = created_at + interval '60 days'
  WHERE token_expires_at IS NULL AND status = 'active';

-- ---------- 9) توحيد سياسات AI على نموذج workspace ----------
ALTER TABLE public.ai_providers
  ADD COLUMN IF NOT EXISTS workspace_id uuid REFERENCES public.workspaces(id) ON DELETE CASCADE;
UPDATE public.ai_providers SET workspace_id = (
  SELECT workspace_id FROM public.workspace_members
  WHERE user_id = ai_providers.user_id AND role = 'owner'
  ORDER BY created_at ASC LIMIT 1
) WHERE workspace_id IS NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.ai_providers WHERE workspace_id IS NULL) THEN
    ALTER TABLE public.ai_providers ALTER COLUMN workspace_id SET NOT NULL;
  END IF;
END $$;
DROP INDEX IF EXISTS idx_ai_providers_user;
CREATE INDEX IF NOT EXISTS idx_ai_providers_ws
  ON public.ai_providers (workspace_id, created_at DESC);
DROP POLICY IF EXISTS p_aip_all ON public.ai_providers;
CREATE POLICY p_aip_all ON public.ai_providers FOR ALL
  USING (public.is_member(workspace_id)) WITH CHECK (public.can_manage(workspace_id));
DROP POLICY IF EXISTS p_ar_all ON public.automation_rules;
CREATE POLICY p_ar_all ON public.automation_rules FOR ALL
  USING (public.is_member(workspace_id)) WITH CHECK (public.can_manage(workspace_id));
DROP POLICY IF EXISTS p_rps_all ON public.recurring_post_schedules;
CREATE POLICY p_rps_all ON public.recurring_post_schedules FOR ALL
  USING (public.is_member(workspace_id)) WITH CHECK (public.can_manage(workspace_id));
CREATE INDEX IF NOT EXISTS idx_rules_ws
  ON public.automation_rules (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rps_ws
  ON public.recurring_post_schedules (workspace_id, created_at DESC);
-- user_id يبقى في الجداول الثلاثة للتوافق والتتبع (من أنشأ السطر)،
-- لكن الصلاحية (قراءة/كتابة) أصبحت مساحية بالكامل.
