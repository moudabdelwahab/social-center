-- ============================================================
-- Social Command Center — Supabase Schema كامل + RLS
-- شغّل هذا الملف مرة واحدة في: Supabase Dashboard → SQL Editor
-- ============================================================

CREATE TABLE IF NOT EXISTS plans (
  code text PRIMARY KEY, name text NOT NULL,
  max_accounts int DEFAULT 10, max_campaigns int DEFAULT 5,
  max_users int DEFAULT 2, max_jobs_per_month int DEFAULT 1000,
  max_workspaces int NOT NULL DEFAULT 1
);
INSERT INTO plans VALUES
  ('starter','المبتدئة',10,5,2,1000,1),
  ('professional','الاحترافية',100,50,10,20000,3),
  ('business','الأعمال',1000,300,50,200000,10),
  ('enterprise','المؤسسات',100000,10000,1000,10000000,100)
ON CONFLICT (code) DO NOTHING;

CREATE TABLE IF NOT EXISTS profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name text, email text, avatar_color text DEFAULT '#7d83e0',
  preferences jsonb DEFAULT '{}', created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspaces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL, plan_code text REFERENCES plans(code) DEFAULT 'starter',
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid REFERENCES profiles(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'viewer' CHECK (role IN ('owner','admin','manager','editor','viewer')),
  created_at timestamptz DEFAULT now(), PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE IF NOT EXISTS social_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  platform text NOT NULL, name text NOT NULL, handle text, account_type text DEFAULT 'page',
  status text NOT NULL DEFAULT 'reconnect' CHECK (status IN ('connected','reconnect','error','paused')),
  followers int DEFAULT 0, permissions jsonb DEFAULT '{}',
  external_id text, avatar_url text, access_token_enc text, token_expires_at timestamptz,
  last_sync_at timestamptz, created_at timestamptz DEFAULT now(), deleted_at timestamptz
);

CREATE TABLE IF NOT EXISTS account_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name text NOT NULL, description text, color text DEFAULT '#7d83e0',
  created_at timestamptz DEFAULT now(), deleted_at timestamptz
);
CREATE TABLE IF NOT EXISTS account_group_members (
  group_id uuid REFERENCES account_groups(id) ON DELETE CASCADE,
  account_id uuid REFERENCES social_accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, account_id)
);

CREATE TABLE IF NOT EXISTS campaigns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name text NOT NULL, description text, client text, objective text,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','active','paused','completed','failed')),
  budget numeric, start_date date, end_date date, progress int DEFAULT 0,
  created_by uuid REFERENCES profiles(id), created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(), deleted_at timestamptz
);
CREATE TABLE IF NOT EXISTS campaign_accounts (
  campaign_id uuid REFERENCES campaigns(id) ON DELETE CASCADE,
  account_id uuid REFERENCES social_accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (campaign_id, account_id)
);

CREATE TABLE IF NOT EXISTS posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  campaign_id uuid REFERENCES campaigns(id) ON DELETE SET NULL,
  content text NOT NULL, status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','scheduled','published','failed')),
  scheduled_at timestamptz, published_at timestamptz, recurrence text DEFAULT 'once',
  -- الوسائط: إنستغرام يتطلب صورة/فيديو للنشر (Media Containers).
  image_url text, media_type text CHECK (media_type IS NULL OR media_type IN ('image','video')),
  reach int DEFAULT 0, engagement int DEFAULT 0,
  created_by uuid REFERENCES profiles(id), created_at timestamptz DEFAULT now(), deleted_at timestamptz
);
CREATE TABLE IF NOT EXISTS post_accounts (
  post_id uuid REFERENCES posts(id) ON DELETE CASCADE,
  account_id uuid REFERENCES social_accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (post_id, account_id)
);

CREATE TABLE IF NOT EXISTS jobs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  campaign_id uuid REFERENCES campaigns(id) ON DELETE SET NULL,
  account_id uuid REFERENCES social_accounts(id) ON DELETE SET NULL,
  post_id uuid REFERENCES posts(id) ON DELETE SET NULL,
  action text NOT NULL, status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','processing','success','failed','retrying','cancelled')),
  progress int DEFAULT 0, payload jsonb DEFAULT '{}', retry_count int DEFAULT 0, max_retries int DEFAULT 4,
  run_at timestamptz DEFAULT now(), started_at timestamptz, completed_at timestamptz,
  duration_sec numeric, error_message text, created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_jobs_ws ON jobs(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS job_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id bigint REFERENCES jobs(id) ON DELETE CASCADE,
  attempt_no int, status text, error_message text, created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid, type text NOT NULL, title text NOT NULL, body text,
  read_at timestamptz, created_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_notif_ws ON notifications(workspace_id, created_at DESC);
-- فهرس فريد غير جزئي: PostgREST يُصدر ON CONFLICT (cols) بلا WHERE،
-- ولا يستطيع Postgres استدلال فهرس جزئي بها (خطأ 42P10).
CREATE UNIQUE INDEX IF NOT EXISTS uq_social_accounts_external
  ON social_accounts(workspace_id, platform, external_id);

CREATE TABLE IF NOT EXISTS errors (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN ('authentication','permission','rate_limit','network','api','validation','internal')),
  severity text DEFAULT 'medium', message text NOT NULL,
  account_name text, campaign_name text, job_id bigint,
  occurrences int DEFAULT 1, status text DEFAULT 'open' CHECK (status IN ('open','resolved')),
  created_at timestamptz DEFAULT now(), resolved_at timestamptz
);

CREATE TABLE IF NOT EXISTS analytics_daily (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL, campaign_id uuid, date date NOT NULL DEFAULT CURRENT_DATE,
  reach int DEFAULT 0, impressions int DEFAULT 0, engagement int DEFAULT 0,
  jobs_success int DEFAULT 0, jobs_failed int DEFAULT 0,
  UNIQUE (workspace_id, campaign_id, date)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid, user_id uuid, action text NOT NULL,
  entity_type text, entity_id text, result text DEFAULT 'success',
  metadata jsonb,
  created_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS automations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name text DEFAULT 'سير الأتمتة الرئيسي', graph jsonb DEFAULT '{"nodes":[],"edges":[],"seq":0}',
  updated_at timestamptz DEFAULT now()
);

-- ---------- OAuth: حالات أحادية الاستخدام + اتصالات Meta ----------
-- (أُضيفت في migration 20260923150000 — كانت غائبة تماماً رغم
-- اعتماد دالتي OAuth عليها. الرموز مشفرة AES-GCM، بلا عمود plaintext.)
CREATE TABLE IF NOT EXISTS oauth_states (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  state text NOT NULL, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  redirect_to text,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '10 minutes'),
  used_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_oauth_states_state ON oauth_states (state);

CREATE TABLE IF NOT EXISTS meta_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  meta_user_id text NOT NULL, meta_user_name text,
  user_token_enc text, pages jsonb NOT NULL DEFAULT '[]'::jsonb,
  ad_accounts jsonb NOT NULL DEFAULT '[]'::jsonb,
  scopes text[] NOT NULL DEFAULT '{}'::text[],
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','reconnect','revoked','error')),
  token_expires_at timestamptz, last_error_code text, last_sync_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_meta_connections_ws_user
  ON meta_connections (workspace_id, meta_user_id);

-- ---------- Inbox: رسائل/تعليقات واردة من meta-webhook ----------
CREATE TABLE IF NOT EXISTS inbox_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  platform text NOT NULL, external_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('message','comment','post','event')),
  sender_id text, sender_name text, body text,
  raw jsonb NOT NULL DEFAULT '{}'::jsonb, read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inbox_ws ON inbox_messages (workspace_id, created_at DESC);

-- ---------- دوال RLS آمنة (تمنع recursion) ----------
CREATE OR REPLACE FUNCTION public.is_member(ws uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM workspace_members WHERE workspace_id = ws AND user_id = auth.uid()) $$;
CREATE OR REPLACE FUNCTION public.my_role(ws uuid) RETURNS text
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT role FROM workspace_members WHERE workspace_id = ws AND user_id = auth.uid() $$;
CREATE OR REPLACE FUNCTION public.can_write(ws uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT public.my_role(ws) IN ('owner','admin','manager','editor') $$;
CREATE OR REPLACE FUNCTION public.can_manage(ws uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT public.my_role(ws) IN ('owner','admin','manager') $$;
CREATE OR REPLACE FUNCTION public.can_admin(ws uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT public.my_role(ws) IN ('owner','admin') $$;

-- ---------- Trigger: Profile + Workspace + Owner تلقائيًا عند التسجيل ----------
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
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- ---------- تفعيل RLS ----------
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE campaign_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE posts ENABLE ROW LEVEL SECURITY;
ALTER TABLE post_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE errors ENABLE ROW LEVEL SECURITY;
ALTER TABLE analytics_daily ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE automations ENABLE ROW LEVEL SECURITY;
ALTER TABLE oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE meta_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbox_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE workspace_invites ENABLE ROW LEVEL SECURITY;
-- oauth_states و meta_connections بلا سياسات إطلاقاً: service-role
-- فقط (الدوال تتجاوز RLS). أي مستخدم موثّق يُمنع منهما افتراضياً.

CREATE POLICY p_profiles_self ON profiles FOR ALL USING (id = auth.uid()) WITH CHECK (id = auth.uid());
CREATE POLICY p_profiles_team ON profiles FOR SELECT USING (
  EXISTS (SELECT 1 FROM workspace_members a JOIN workspace_members b ON a.workspace_id=b.workspace_id
          WHERE a.user_id = auth.uid() AND b.user_id = profiles.id));
CREATE POLICY p_ws_read ON workspaces FOR SELECT USING (public.is_member(id));
-- الإصلاح: القديمة كانت WITH CHECK (true) — أي موثّق (وحتى anon)
-- ينشئ مساحات بلا قيد. مساحة المستخدم الأولى ينشئها الـtrigger
-- (SECURITY DEFINER فيتجاوز RLS) فلا تتأثر.
CREATE POLICY p_ws_ins ON workspaces FOR INSERT WITH CHECK (auth.uid() IS NOT NULL);
CREATE POLICY p_ws_upd ON workspaces FOR UPDATE USING (public.can_admin(id));
CREATE POLICY p_wm_read ON workspace_members FOR SELECT USING (public.is_member(workspace_id));
CREATE POLICY p_wm_ins ON workspace_members FOR INSERT WITH CHECK (
  workspace_members.user_id = auth.uid()
  AND EXISTS (
    SELECT 1 FROM workspace_invites i
    WHERE i.workspace_id = workspace_members.workspace_id
      AND lower(i.email) = lower(auth.jwt() ->> 'email')
      AND i.status = 'pending' AND i.expires_at > now()
      AND i.role = workspace_members.role
  )
);
CREATE POLICY p_wm_upd ON workspace_members FOR UPDATE
  USING (public.can_admin(workspace_id))
  WITH CHECK (role <> 'owner' OR public.my_role(workspace_id) = 'owner');
CREATE POLICY p_wm_del ON workspace_members FOR DELETE USING (public.can_admin(workspace_id) AND role <> 'owner');
-- المشرفون فأعلى يرون الصفوف المحذوفة ناعمًا أيضًا: الحذف الناعم
-- UPDATE، وPostgres يطبّق سياسات SELECT على الصف بعد التحديث.
CREATE POLICY p_acc_sel ON social_accounts FOR SELECT USING (
  public.is_member(workspace_id) AND (deleted_at IS NULL OR public.can_manage(workspace_id)));
CREATE POLICY p_acc_ins ON social_accounts FOR INSERT WITH CHECK (public.can_manage(workspace_id));
-- التحديث للمشرفين فأعلى، لكن لا يصير الصف محذوفًا ناعمًا (فصل حساب)
-- إلا بيد admin فأعلى — الإنفاذ في القاعدة لا في الواجهة.
CREATE POLICY p_acc_upd ON social_accounts FOR UPDATE
  USING (public.can_manage(workspace_id))
  WITH CHECK (public.can_manage(workspace_id)
              AND (deleted_at IS NULL OR public.can_admin(workspace_id)));
CREATE POLICY p_acc_del ON social_accounts FOR DELETE USING (public.can_admin(workspace_id));
CREATE POLICY p_grp_all ON account_groups FOR ALL USING (public.is_member(workspace_id)) WITH CHECK (public.can_manage(workspace_id));
CREATE POLICY p_agm_sel ON account_group_members FOR SELECT USING (
  EXISTS (SELECT 1 FROM account_groups g WHERE g.id=group_id AND public.is_member(g.workspace_id)));
CREATE POLICY p_agm_w ON account_group_members FOR ALL USING (
  EXISTS (SELECT 1 FROM account_groups g WHERE g.id=group_id AND public.can_manage(g.workspace_id)));
CREATE POLICY p_camp_sel ON campaigns FOR SELECT USING (public.is_member(workspace_id) AND deleted_at IS NULL);
CREATE POLICY p_camp_ins ON campaigns FOR INSERT WITH CHECK (public.can_manage(workspace_id));
CREATE POLICY p_camp_upd ON campaigns FOR UPDATE USING (public.can_manage(workspace_id));
CREATE POLICY p_camp_del ON campaigns FOR DELETE USING (public.can_admin(workspace_id));
CREATE POLICY p_ca_sel ON campaign_accounts FOR SELECT USING (
  EXISTS (SELECT 1 FROM campaigns c WHERE c.id=campaign_id AND public.is_member(c.workspace_id)));
CREATE POLICY p_ca_w ON campaign_accounts FOR ALL USING (
  EXISTS (SELECT 1 FROM campaigns c WHERE c.id=campaign_id AND public.can_manage(c.workspace_id)));
CREATE POLICY p_posts_sel ON posts FOR SELECT USING (public.is_member(workspace_id) AND deleted_at IS NULL);
CREATE POLICY p_posts_ins ON posts FOR INSERT WITH CHECK (public.can_write(workspace_id));
CREATE POLICY p_posts_upd ON posts FOR UPDATE USING (public.can_write(workspace_id));
CREATE POLICY p_posts_del ON posts FOR DELETE USING (public.can_write(workspace_id));
CREATE POLICY p_pa_sel ON post_accounts FOR SELECT USING (
  EXISTS (SELECT 1 FROM posts p WHERE p.id=post_id AND public.is_member(p.workspace_id)));
CREATE POLICY p_pa_w ON post_accounts FOR ALL USING (
  EXISTS (SELECT 1 FROM posts p WHERE p.id=post_id AND public.can_write(p.workspace_id)));
CREATE POLICY p_jobs_sel ON jobs FOR SELECT USING (public.is_member(workspace_id));
CREATE POLICY p_jobs_ins ON jobs FOR INSERT WITH CHECK (public.can_write(workspace_id));
CREATE POLICY p_jobs_upd ON jobs FOR UPDATE USING (public.can_write(workspace_id));
CREATE POLICY p_ja_sel ON job_attempts FOR SELECT USING (
  EXISTS (SELECT 1 FROM jobs j WHERE j.id=job_id AND public.is_member(j.workspace_id)));
CREATE POLICY p_ja_ins ON job_attempts FOR INSERT WITH CHECK (
  EXISTS (SELECT 1 FROM jobs j WHERE j.id=job_id AND public.can_write(j.workspace_id)));
CREATE POLICY p_notif_sel ON notifications FOR SELECT USING (public.is_member(workspace_id));
CREATE POLICY p_notif_ins ON notifications FOR INSERT WITH CHECK (public.is_member(workspace_id));
CREATE POLICY p_notif_upd ON notifications FOR UPDATE USING (public.is_member(workspace_id));
CREATE POLICY p_err_sel ON errors FOR SELECT USING (public.is_member(workspace_id));
CREATE POLICY p_err_ins ON errors FOR INSERT WITH CHECK (public.is_member(workspace_id));
CREATE POLICY p_err_upd ON errors FOR UPDATE USING (public.can_write(workspace_id));
CREATE POLICY p_an_sel ON analytics_daily FOR SELECT USING (public.is_member(workspace_id));
CREATE POLICY p_an_w ON analytics_daily FOR ALL USING (public.can_write(workspace_id));
CREATE POLICY p_audit_sel ON audit_logs FOR SELECT USING (public.is_member(workspace_id));
CREATE POLICY p_audit_ins ON audit_logs FOR INSERT WITH CHECK (public.is_member(workspace_id));
CREATE POLICY p_auto_all ON automations FOR ALL USING (public.is_member(workspace_id)) WITH CHECK (public.can_manage(workspace_id));
CREATE POLICY p_inbox_sel ON inbox_messages FOR SELECT USING (public.is_member(workspace_id));
CREATE POLICY p_inbox_upd ON inbox_messages FOR UPDATE USING (public.is_member(workspace_id));
-- الإدخال في inbox_messages service-role فقط (meta-webhook).

-- ---------- Realtime ----------
ALTER PUBLICATION supabase_realtime ADD TABLE jobs;
ALTER PUBLICATION supabase_realtime ADD TABLE notifications;
ALTER PUBLICATION supabase_realtime ADD TABLE campaigns;
ALTER PUBLICATION supabase_realtime ADD TABLE inbox_messages;

-- ---------- النشر بالذكاء الاصطناعي (migration 20261128150000) ----------
-- مزودو LLM عامون (أي Gateway متوافق مع OpenAI) + قواعد أتمتة
-- النشر الدورية. المفتاح مشفر AES-GCM، والتشفير يتم على الخادم.
CREATE TABLE IF NOT EXISTS ai_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- مساحة العمل المالكة للمزود (توحيد SaaS Phase 1 — الصلاحية مساحية).
  workspace_id uuid REFERENCES workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  base_url text NOT NULL CHECK (base_url ~ '^https?://'),
  model text NOT NULL,
  api_key_enc text NOT NULL DEFAULT '',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ai_providers_ws
  ON ai_providers (workspace_id, created_at DESC);
CREATE TABLE IF NOT EXISTS automation_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  provider_id uuid REFERENCES ai_providers(id) ON DELETE SET NULL,
  name text NOT NULL,
  prompt_template text NOT NULL,
  tone text NOT NULL DEFAULT 'ودودة',
  platform text NOT NULL DEFAULT 'meta'
    CHECK (platform IN ('meta', 'instagram')),
  account_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  schedule_time time NOT NULL,
  schedule_days int[] NOT NULL DEFAULT '{0,1,2,3,4,5,6}'::int[],
  mode text NOT NULL DEFAULT 'draft'
    CHECK (mode IN ('draft', 'auto_publish')),
  active boolean NOT NULL DEFAULT true,
  last_run_at timestamptz,
  next_run_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_rules_user
  ON automation_rules (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rules_due
  ON automation_rules (active, next_run_at) WHERE active;
ALTER TABLE ai_providers ENABLE ROW LEVEL SECURITY;
ALTER TABLE automation_rules ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_aip_all ON ai_providers FOR ALL
  USING (public.is_member(workspace_id)) WITH CHECK (public.can_manage(workspace_id));
CREATE POLICY p_ar_all ON automation_rules FOR ALL
  USING (public.is_member(workspace_id)) WITH CHECK (public.can_manage(workspace_id));

-- ---------- النشر المتكرر اليدوي (migration 20261128160000) ----------
CREATE TABLE IF NOT EXISTS recurring_post_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  post_id uuid NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  account_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  schedule_time time NOT NULL,
  schedule_days int[] NOT NULL DEFAULT '{0,1,2,3,4,5,6}'::int[],
  next_run_at timestamptz,
  last_run_at timestamptz,
  ends_at timestamptz,
  max_occurrences int CHECK (max_occurrences IS NULL OR max_occurrences > 0),
  occurrences int NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_rps_ws
  ON recurring_post_schedules (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rps_due
  ON recurring_post_schedules (active, next_run_at) WHERE active;
ALTER TABLE recurring_post_schedules ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_rps_all ON recurring_post_schedules FOR ALL
  USING (public.is_member(workspace_id)) WITH CHECK (public.can_manage(workspace_id));

-- ---------- SaaS Phase 1: اشتراكات يدوية + دعوات (migration 20261128170000) ----------
-- الخطط: قراءة عامة للموثّقين (كتالوج) — الكتابة service-role فقط.
CREATE POLICY p_plans_sel ON plans FOR SELECT TO authenticated USING (true);

CREATE TABLE IF NOT EXISTS subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  plan_code text NOT NULL REFERENCES plans(code),
  status text NOT NULL DEFAULT 'trialing'
    CHECK (status IN ('trialing', 'active', 'past_due', 'cancelled')),
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz,
  notes text,
  created_by uuid REFERENCES profiles(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sub_active ON subscriptions (workspace_id)
  WHERE status IN ('trialing', 'active');
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_sub_sel ON subscriptions FOR SELECT
  USING (public.is_member(workspace_id));
-- بلا سياسات كتابة: التفعيل يدوي عبر service-role.

CREATE TABLE IF NOT EXISTS workspace_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  workspace_name text NOT NULL DEFAULT '',
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('viewer', 'editor', 'manager', 'admin')),
  invited_by uuid REFERENCES profiles(id),
  token uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE workspace_invites ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_inv_sel ON workspace_invites FOR SELECT USING (
  public.can_admin(workspace_id)
  OR lower(email) = lower(auth.jwt() ->> 'email')
);
CREATE POLICY p_inv_ins ON workspace_invites FOR INSERT
  WITH CHECK (public.can_admin(workspace_id));
CREATE POLICY p_inv_upd ON workspace_invites FOR UPDATE USING (
  public.can_admin(workspace_id)
  OR (lower(email) = lower(auth.jwt() ->> 'email') AND status = 'pending')
) WITH CHECK (status IN ('accepted', 'revoked', 'expired'));
CREATE POLICY p_inv_del ON workspace_invites FOR DELETE
  USING (public.can_admin(workspace_id));

-- حالة الاشتراك + خطة المساحة + إنفاذ الحدود (انظر الهجرة للتفاصيل
-- الكاملة — الدوال هنا مطابقة لها حرفياً).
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

-- ---------- إنفاذ حدود الخطة من الخادم (SaaS Phase 1) ----------
CREATE OR REPLACE FUNCTION public.enforce_plan_limits() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  st text;
  lim plans;
  n int;
  maxws int;
BEGIN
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

DROP TRIGGER IF EXISTS trg_plan_limits_ws ON workspaces;
CREATE TRIGGER trg_plan_limits_ws BEFORE INSERT ON workspaces
  FOR EACH ROW EXECUTE FUNCTION public.enforce_plan_limits();
DROP TRIGGER IF EXISTS trg_plan_limits_acc ON social_accounts;
CREATE TRIGGER trg_plan_limits_acc BEFORE INSERT ON social_accounts
  FOR EACH ROW EXECUTE FUNCTION public.enforce_plan_limits();
DROP TRIGGER IF EXISTS trg_plan_limits_camp ON campaigns;
CREATE TRIGGER trg_plan_limits_camp BEFORE INSERT ON campaigns
  FOR EACH ROW EXECUTE FUNCTION public.enforce_plan_limits();
DROP TRIGGER IF EXISTS trg_plan_limits_jobs ON jobs;
CREATE TRIGGER trg_plan_limits_jobs BEFORE INSERT ON jobs
  FOR EACH ROW EXECUTE FUNCTION public.enforce_plan_limits();
DROP TRIGGER IF EXISTS trg_plan_limits_wm ON workspace_members;
CREATE TRIGGER trg_plan_limits_wm BEFORE INSERT ON workspace_members
  FOR EACH ROW EXECUTE FUNCTION public.enforce_plan_limits();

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
