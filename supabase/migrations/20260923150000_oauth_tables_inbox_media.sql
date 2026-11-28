-- ============================================================
-- Migration 20260923150000 — الجداول التي يعتمد عليها OAuth
-- والتنفيذ لكنها لم تُعرَّف أبداً (الربط يفشل على قاعدة جديدة
-- بـ PGRST205)، + أعمدة الوسائط + جدول Inbox + إصلاح سياسة
-- إنشاء مساحات العمل.
--
-- تُطبَّق على Supabase الحي لاحقاً (SQL Editor أو supabase db push)
-- — هذه الهجرة كود فقط، ولم تُنفَّذ على أي قاعدة حقيقية هنا.
-- ============================================================

-- ---------- 1) oauth_states: حالات OAuth أحادية الاستخدام ----------
CREATE TABLE IF NOT EXISTS public.oauth_states (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  state text NOT NULL,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  redirect_to text,
  -- الإصلاح: default صريح 10 دقائق. الكود السابق كان يعتمد على
  -- default غير موجود، فإن كان العمود nullable بلا default رُفض
  -- كل state كمنتهٍ (new Date(null) = epoch 1970).
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '10 minutes'),
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_oauth_states_state ON public.oauth_states (state);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expiry ON public.oauth_states (expires_at);
ALTER TABLE public.oauth_states ENABLE ROW LEVEL SECURITY;
-- بلا أي سياسة: service-role فقط (الدوال تتجاوز RLS)، ولا يصل
-- إليه أي مستخدم موثّق مباشرةً. هذا مقصود — التعليق القديم في
-- الـcallback "المقفل (service-role فقط)" أصبح محققاً فعلاً.
-- تنظيف الحالات المنتهية (اختياري، يُشغَّل دورياً):
-- DELETE FROM public.oauth_states WHERE expires_at < now() - interval '1 day';

-- ---------- 2) meta_connections: اتصالات Meta + الرموز المشفرة ----------
CREATE TABLE IF NOT EXISTS public.meta_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  user_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  meta_user_id text NOT NULL,
  meta_user_name text,
  -- الرموز مشفرة بـ AES-GCM (انظر _shared/crypto.ts). لا يوجد عمود
  -- user_token plaintext إطلاقاً — أي قيمة قديمة بهذا الاسم تُهمل.
  user_token_enc text,
  pages jsonb NOT NULL DEFAULT '[]'::jsonb,
  ad_accounts jsonb NOT NULL DEFAULT '[]'::jsonb,
  scopes text[] NOT NULL DEFAULT '{}'::text[],
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'reconnect', 'revoked', 'error')),
  token_expires_at timestamptz,
  last_error_code text,
  last_sync_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_meta_connections_ws_user
  ON public.meta_connections (workspace_id, meta_user_id);
CREATE INDEX IF NOT EXISTS idx_meta_connections_expiry
  ON public.meta_connections (token_expires_at) WHERE status = 'active';
ALTER TABLE public.meta_connections ENABLE ROW LEVEL SECURITY;
-- بلا أي سياسة: service-role فقط (نفس منطق oauth_states أعلاه).

-- ---------- 3) inbox_messages: رسائل/تعليقات واردة من Webhook ----------
CREATE TABLE IF NOT EXISTS public.inbox_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  platform text NOT NULL,
  external_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('message', 'comment', 'post', 'event')),
  sender_id text,
  sender_name text,
  body text,
  raw jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inbox_ws ON public.inbox_messages (workspace_id, created_at DESC);
ALTER TABLE public.inbox_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_inbox_sel ON public.inbox_messages FOR SELECT
  USING (public.is_member(workspace_id));
CREATE POLICY p_inbox_upd ON public.inbox_messages FOR UPDATE
  USING (public.is_member(workspace_id));
-- الإدخال service-role فقط (meta-webhook) — بلا سياسة INSERT للمستخدمين.

-- ---------- 4) أعمدة الوسائط في posts (النشر على إنستغرام) ----------
ALTER TABLE public.posts
  ADD COLUMN IF NOT EXISTS image_url text,
  ADD COLUMN IF NOT EXISTS media_type text CHECK (media_type IS NULL OR media_type IN ('image', 'video'));

-- ---------- 5) إصلاح سياسة إنشاء مساحات العمل ----------
-- القديمة: WITH CHECK (true) — أي مستخدم موثّق (بل حتى anon عبر
-- الـAPI) يستطيع إنشاء مساحات عمل بلا قيد.
-- الجديدة: الإنشاء المباشر يتطلب جلسة مسجلة. مساحة العمل الأولى
-- ينشئها trigger handle_new_user (SECURITY DEFINER فيتجاوز RLS)
-- فلا تتأثر بهذا التقييد.
DROP POLICY IF EXISTS p_ws_ins ON public.workspaces;
CREATE POLICY p_ws_ins ON public.workspaces FOR INSERT
  WITH CHECK (auth.uid() IS NOT NULL);

-- ---------- 6) Realtime لصفحة Inbox ----------
ALTER PUBLICATION supabase_realtime ADD TABLE public.inbox_messages;

-- ============================================================
-- جدولة الـWorker (تُنفَّذ يدوياً على Supabase الحي بعد ضبط الأسرار
-- — لا تُشغَّل هنا لأنها تحتاج WORKER_SECRET من Vault):
--
--   select cron.schedule(
--     'meta-worker-5min', '*/5 * * * *',
--     $$ select net.http_post(
--          url := (select decrypted_secret from vault.decrypted_secrets where name = 'supabase_url')
--                 || '/functions/v1/meta-worker',
--          headers := jsonb_build_object(
--            'Content-Type', 'application/json',
--            'x-worker-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'worker_secret')),
--          body := '{}'::jsonb) $$);
--
-- البديل اليدوي: استدعاء meta-worker من الواجهة بـ JWT (تشغيل يدوي).
-- ============================================================
