# مركز القيادة الاجتماعي (Social Command Center)

لوحة تحكم عربية (RTL) لإدارة حسابات السوشيال ميديا — صفحات فيسبوك،
حسابات إنستغرام للأعمال، والحسابات الإعلانية — فوق Supabase
(Auth + Postgres + Edge Functions) و Meta Graph API (v26.0).

> **حالة المشروع بصراحة:** الواجهة + OAuth حقيقيان ويعملان. طبقة التنفيذ
> (النشر، الجدولة، المزامنة، Webhooks) موجودة ككود في هذا الريبو لكنها
> **تحتاج نشراً على Supabase حيّ + إعداد تطبيق Meta** قبل أن تعمل.
> انظر «ما يعمل / ما لا يعمل بعد» أدناه.

## ما يعمل

- واجهة كاملة: حسابات، مجموعات، حملات، محتوى، عمليات، تحليلات، إشعارات، إعدادات، بريد وارد.
- Meta OAuth حقيقي (`meta-oauth-start` → `meta-oauth-callback`): state أحادي
  الاستخدام، short → long-lived token (~60 يوماً)، اكتشاف الصفحات +
  إنستغرام الأعمال + الحسابات الإعلانية، اشتراك الصفحات في Webhook.
- الرموز تُشفَّر AES-256-GCM قبل التخزين (`META_TOKEN_ENCRYPTION_KEY`).
- RLS على كل الجداول، وأدوار owner/admin/manager/editor/viewer.
- حدود الخطط تُفرض عند الإنشاء (حسابات/حملات/أعضاء).
- النشر بالذكاء الاصطناعي: أي Gateway متوافق مع OpenAI (رابط + مفتاح +
  موديل من الإعدادات) يولّد المنشورات؛ قواعد دورية تحفظ مسودة أو تنشر
  تلقائياً (`automation_rules` + `meta-ai-generate` + `meta-worker`).
- النشر المتكرر اليدوي: البوست المكتوب يدوياً يُعاد نشره تلقائياً في
  مواعيده (أيام الأسبوع + وقت + نهاية اختيارية) عبر جدول
  `recurring_post_schedules` يمسحه الـWorker كل 5 دقائق؛ وجدولة
  جماعية لعدة بوستات دفعة واحدة مع توزيع تلقائي للأوقات.

## ما لا يعمل بعد (يحتاج خطوات حيّة — انظر «النشر»)

- النشر والجدولة والمزامنة والمقاييس: كود `meta-worker` جاهز، لكنه يحتاج
  نشر الدوال + جدولة pg_cron كل 5 دقائق.
- استقبال Webhooks والبريد الوارد: كود `meta-webhook` جاهز، لكنه يحتاج
  تسجيل Callback URL في لوحة Meta.
- إبطال الرمز عند الفصل: كود `meta-disconnect` جاهز، لكن الواجهة تلجأ
  للفصل المحلي فقط (مع تحذير صريح) حتى تُنشر الدوال.
- الرد على رسائل/تعليقات البريد الوارد: قراءة فقط حالياً.
- واتساب: غير مدعوم — يتطلب WhatsApp Business Account (WABA) منفصلاً
  وصلاحية `whatsapp_business_messaging`؛ لم تُضف لقائمة الطلب.
- TikTok / LinkedIn: غير مدعومين (OAuth غير جاهز).

## التثبيت محلياً

```bash
git clone https://github.com/moudabdelwahab/social-center.git
cd social-center
cp .env.example .env   # ثم املأ القيم — لا تلتزم .env أبداً
npm test               # اختبارات بلا Supabase
npm run lint           # فحص صياغة كل ملفات JS
```

الواجهة ملفات ثابتة (HTML/CSS/JS) — تُقدَّم من أي خادم ثابت أو من
`https://social.md3.in`. لا بناء (build) مطلوب.

## النشر على Supabase الحي (خطوات المالك)

1. **قاعدة البيانات:** طبّق `supabase/schema.sql` مرة واحدة على قاعدة
   جديدة، ثم طبّق الهجرات بالترتيب من `supabase/migrations/`
   (الأحدث: `20260923150000_oauth_tables_inbox_media.sql` — تعرّف
   `oauth_states` و `meta_connections` و `inbox_messages`).
2. **الأسرار (Edge Secrets — لا توضع في الكود أبداً):**
   `META_APP_ID`، `META_APP_SECRET`، `META_TOKEN_ENCRYPTION_KEY`
   (32 بايت base64 — ولّده بـ `openssl rand -base64 32`)،
   `META_WEBHOOK_VERIFY_TOKEN` (سلسلة عشوائية تختارها)،
   `FRONTEND_URL=https://social.md3.in`، `WORKER_SECRET`
   (سلسلة عشوائية لاستدعاء الـWorker).
   انظر `.env.example` للقائمة الكاملة.
3. **نشر الدوال:** `supabase functions deploy` لكل دالة في
   `supabase/functions/` — ملف `supabase/config.toml` يضبط `verify_jwt`
   (false للـcallbacks والـwebhook، true لدوال المستخدم).
4. **تطبيق Meta** (developers.facebook.com، نوع Business):
   - منتجا Facebook Login (for Business) و Webhooks.
   - Valid OAuth Redirect URI:
     `https://<PROJECT>.supabase.co/functions/v1/meta-oauth-callback`
   - Webhook Callback URL:
     `https://<PROJECT>.supabase.co/functions/v1/meta-webhook`
     مع حقلي `feed` و `messages`، و Verify Token = قيمة
     `META_WEBHOOK_VERIFY_TOKEN`.
   - Deauthorize Callback URL: `.../functions/v1/meta-deauthorize`
   - Data Deletion Request URL: `.../functions/v1/meta-data-deletion`
   - App Domains: `social.md3.in` + روابط سياسة الخصوصية وحذف البيانات.
   - **بريد الخصوصية والدعم (حقيقيان منذ المرحلة 1):** الخصوصية
     `info@mad3oom.com` في `pages/data-deletion.html` و `pages/privacy.html`،
     والدعم `support@mad3oom.com` في `pages/terms.html`.
5. **جدولة الـWorker:** راجع التعليق في نهاية migration
   `20260923150000` (pg_cron كل 5 دقائق عبر `WORKER_SECRET` من Vault)،
   أو شغّل `meta-worker` يدوياً من صفحة العمليات (زر «تشغيل الـWorker الآن»).
6. **اختبار end-to-end:** مستخدم اختبار في Meta + صفحة اختبارية +
   حساب IG Business مرتبط بها، ثم ربط → نشر تجريبي → Webhook.

## الصلاحيات المطلوبة من Meta

```
pages_show_list, pages_manage_posts, pages_read_engagement,
pages_manage_metadata, pages_manage_engagement, pages_messaging,
pages_read_user_content, read_insights, instagram_basic,
instagram_content_publish, instagram_manage_comments,
instagram_manage_messages, business_management, ads_read
```

القائمة مصدر واحد في `supabase/functions/meta-oauth-start/index.ts`
(`SCOPES_LIST`) وتطابق ما يفحصه الـcallback — أي انحراف بينهما
يكشفه اختبار `tests/scopes.test.mjs`. الصلاحيات المتقدمة تحتاج
App Review + Business Verification قبل أن تعمل لغير مطوري التطبيق.

## البنية

```
pages/            صفحات HTML (منها inbox.html — البريد الوارد)
js/               منطق الواجهة؛ js/supabase/ طبقة الخدمة (DB)
css/              الأنماط
supabase/
  schema.sql      المخطط الكامل + RLS (للتنصيب الجديد)
  migrations/     هجرات تراكمية
  config.toml     verify_jwt لكل دالة
  functions/
    _shared/      crypto.ts (AES-GCM) + meta.ts + connections.ts
    meta-oauth-start / meta-oauth-callback
    meta-webhook / meta-deauthorize / meta-data-deletion
    meta-disconnect / meta-sync / meta-worker
tests/            اختبارات node:test بلا Supabase حي
```

## التطوير

```bash
npm test       # كل الاختبارات
npm run lint   # node --check لكل ملفات js/
```

CI (`.github/workflows/ci.yml`) يشغّل الاثنين على كل push/PR.
