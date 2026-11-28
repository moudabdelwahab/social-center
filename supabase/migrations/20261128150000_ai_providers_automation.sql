-- ============================================================
-- Migration 20261128150000 — مزودو الذكاء الاصطناعي + قواعد
-- أتمتة النشر (النشر بالذكاء الاصطناعي).
--
-- التصميم عام: أي Gateway متوافق مع OpenAI (/chat/completions)
-- وأي موديل — Vercel AI Gateway، Cloudflare، OpenRouter،
-- LiteLLM، أو خادم خاص برابط عام. المفتاح مشفر AES-256-GCM
-- بنفس مفتاح META_TOKEN_ENCRYPTION_KEY (انظر _shared/crypto.ts)،
-- ولا يُخزن plaintext أبداً — والتشفير يتم على الخادم فقط
-- (meta-ai-generate، op: save_provider)، لأن مفتاح التشفير
-- لا يغادر Edge Functions.
--
-- ملاحظة: automation_rules تحمل workspace_id إضافةً إلى user_id
-- (خلافاً للقائمة الأصلية) لأن الـWorker يحتاج مساحة العمل
-- لإنشاء posts/jobs — وكل جداول التنفيذ في المشروع مبنية
-- على workspace_id. الـRLS تبقى user-scoped كما هو محدد.
-- ============================================================

-- ---------- 1) ai_providers: مزودو LLM لكل مستخدم ----------
CREATE TABLE IF NOT EXISTS public.ai_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name text NOT NULL,
  -- الرابط الأساسي للـGateway (بلا مسار /chat/completions) —
  -- يجب أن يكون متاحاً من الإنترنت؛ localhost لا يعمل من
  -- Edge Functions.
  base_url text NOT NULL CHECK (base_url ~ '^https?://'),
  model text NOT NULL,
  -- المفتاح مشفر AES-GCM (صيغة v1:base64). لا عمود plaintext.
  api_key_enc text NOT NULL DEFAULT '',
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ai_providers_user
  ON public.ai_providers (user_id, created_at DESC);
ALTER TABLE public.ai_providers ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_aip_all ON public.ai_providers FOR ALL
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

-- ---------- 2) automation_rules: قواعد توليد + نشر دورية ----------
CREATE TABLE IF NOT EXISTS public.automation_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  provider_id uuid REFERENCES public.ai_providers(id) ON DELETE SET NULL,
  name text NOT NULL,
  -- قالب موضوع المنشور الذي يُمرَّر للـLLM في كل تشغيل.
  prompt_template text NOT NULL,
  tone text NOT NULL DEFAULT 'ودودة',
  platform text NOT NULL DEFAULT 'meta'
    CHECK (platform IN ('meta', 'instagram')),
  -- حسابات النشر المستهدفة (ids من social_accounts).
  account_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  schedule_time time NOT NULL,
  -- أيام الأسبوع 0=الأحد … 6=السبت (كـ Date.getDay في JS).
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
  ON public.automation_rules (user_id, created_at DESC);
-- فهرس مسح القواعد المستحقة في الـWorker.
CREATE INDEX IF NOT EXISTS idx_rules_due
  ON public.automation_rules (active, next_run_at) WHERE active;
ALTER TABLE public.automation_rules ENABLE ROW LEVEL SECURITY;
CREATE POLICY p_ar_all ON public.automation_rules FOR ALL
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
