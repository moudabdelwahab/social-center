// ============================================================
// Supabase Edge Function: meta-ai-generate  (verify_jwt = true)
// توليد نصوص بوستات عبر مزود LLM العام للمستخدم (أي Gateway
// متوافق مع OpenAI)، + حفظ المزودين.
//
// عمليتان (حقل op):
//   - generate (افتراضي): {topic, tone?, platform?, language?,
//     provider_id?} → {text, hashtags, provider, model}.
//     بلا مزود نشط → 400 صريحة، فشل المزود → 502 مع رسالته.
//   - save_provider: {name, base_url, model, api_key,
//     provider_id?} — يشفّر المفتاح هنا على الخادم (مفتاح
//     التشفير META_TOKEN_ENCRYPTION_KEY لا يغادر Edge Functions،
//     فالمتصفح لا يستطيع التشفير بنفسه)، ثم يحفظ الصف. لا يعيد
//     المفتاح أبداً — لا مشفراً ولا غيره.
// ============================================================
import { adminClient, requireUser } from '../_shared/meta.ts';
import { corsHeaders, json } from '../_shared/cors.ts';
import { encryptToken } from '../_shared/crypto.ts';
import { AiProviderError, generatePostText } from '../_shared/ai.ts';

type SaveProviderBody = {
  provider_id?: unknown;
  workspace_id?: unknown;
  name?: unknown;
  base_url?: unknown;
  model?: unknown;
  api_key?: unknown;
};

/** عضوية المتصل في مساحة العمل بدور يسمح بإدارة المزودين. */
async function canManageProvider(
  admin: ReturnType<typeof adminClient>,
  userId: string,
  workspaceId: string,
): Promise<boolean> {
  const { data } = await admin.from('workspace_members').select('role')
    .eq('workspace_id', workspaceId).eq('user_id', userId).maybeSingle();
  return !!data && ['owner', 'admin', 'manager'].includes(String((data as { role: unknown }).role));
}

async function saveProvider(
  admin: ReturnType<typeof adminClient>,
  userId: string,
  body: SaveProviderBody,
  req: Request,
) {
  const name = String(body.name ?? '').trim();
  const baseUrl = String(body.base_url ?? '').trim();
  const model = String(body.model ?? '').trim();
  const apiKey = String(body.api_key ?? '').trim();
  const providerId = body.provider_id ? String(body.provider_id) : '';
  const workspaceId = String(body.workspace_id ?? '').trim();
  if (!workspaceId || !(await canManageProvider(admin, userId, workspaceId))) {
    return json(req, { error: 'forbidden', message: 'مساحة العمل غير صالحة أو بلا صلاحية إدارة' }, 403);
  }
  if (!name || !baseUrl || !model) {
    return json(req, { error: 'provider_fields_required', message: 'الاسم والرابط والموديل مطلوبة' }, 400);
  }
  if (!/^https?:\/\//i.test(baseUrl)) {
    return json(req, { error: 'provider_url_invalid', message: 'رابط المزود يجب أن يبدأ بـ http(s)://' }, 400);
  }
  if (!providerId && !apiKey) {
    return json(req, { error: 'provider_key_required', message: 'مفتاح الـ API مطلوب عند إضافة مزود جديد' }, 400);
  }
  const patch: Record<string, unknown> = {
    name, base_url: baseUrl.replace(/\/+$/, ''), model,
    updated_at: new Date().toISOString(),
  };
  if (apiKey) patch.api_key_enc = await encryptToken(apiKey);
  let row: Record<string, unknown> | null = null;
  if (providerId) {
    const { data, error } = await admin.from('ai_providers').update(patch)
      .eq('id', providerId).eq('workspace_id', workspaceId)
      .select('id,name,base_url,model,is_active,created_at').single();
    if (error || !data) return json(req, { error: 'provider_not_found' }, 404);
    row = data;
  } else {
    const { data, error } = await admin.from('ai_providers').insert({
      user_id: userId, workspace_id: workspaceId, is_active: true, ...patch,
    }).select('id,name,base_url,model,is_active,created_at').single();
    if (error || !data) return json(req, { error: 'provider_save_failed' }, 500);
    row = data;
  }
  return json(req, { ok: true, provider: row });
}

Deno.serve(async (req: Request) => {
  // ---------- preflight: يُرد قبل أي منطق ----------
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== 'POST') return json(req, { error: 'method_not_allowed' }, 405);
  const user = await requireUser(req);
  if (!user) return json(req, { error: 'unauthenticated' }, 401);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json(req, { error: 'bad_request' }, 400);
  }
  const admin = adminClient();

  // حفظ مزود (التشفير يتم هنا على الخادم).
  if (body.op === 'save_provider') {
    try {
      return await saveProvider(admin, user.id, body as SaveProviderBody, req);
    } catch (e) {
      console.error('[meta-ai-generate] save_provider failed', (e as Error).message);
      return json(req, { error: 'provider_save_failed' }, 500);
    }
  }

  // توليد نص منشور — المزود مساحي: تحقق من عضوية المتصل أولاً.
  const topic = String(body.topic ?? '').trim();
  if (!topic) return json(req, { error: 'topic_required', message: 'اكتب موضوع المنشور أولاً' }, 400);
  const workspaceId = String(body.workspace_id ?? '').trim();
  if (!workspaceId) return json(req, { error: 'workspace_required', message: 'مساحة العمل مطلوبة' }, 400);
  const { data: member } = await admin.from('workspace_members').select('role')
    .eq('workspace_id', workspaceId).eq('user_id', user.id).maybeSingle();
  if (!member) return json(req, { error: 'forbidden', message: 'لست عضواً في مساحة العمل' }, 403);
  const language = body.language === 'en' ? 'en' : 'ar';
  const platform = body.platform === 'instagram' ? 'instagram' : 'meta';
  try {
    const out = await generatePostText(admin, workspaceId, {
      topic,
      tone: String(body.tone ?? ''),
      platform,
      language,
      providerId: body.provider_id ? String(body.provider_id) : null,
    });
    return json(req, { ok: true, ...out });
  } catch (e) {
    const msg = (e as Error).message;
    if (msg === 'no_active_ai_provider') {
      return json(req, { error: msg, message: 'لا يوجد مزود ذكاء اصطناعي نشط — أضفه من الإعدادات أولاً' }, 400);
    }
    if (msg === 'ai_provider_not_found') {
      return json(req, { error: msg, message: 'المزود المحدد غير موجود' }, 404);
    }
    if (msg === 'ai_provider_key_missing') {
      return json(req, { error: msg, message: 'المزود بلا مفتاح — أدخل المفتاح من الإعدادات' }, 400);
    }
    if (msg === 'ai_empty_response') {
      return json(req, { error: msg, message: 'المزود أعاد رداً فارغاً — جرّب مرة أخرى' }, 502);
    }
    if (e instanceof AiProviderError) {
      return json(req, { error: 'ai_provider_error', message: msg.replace(/^ai_provider_error: /, '') }, 502);
    }
    console.error('[meta-ai-generate]', msg);
    return json(req, { error: 'generate_failed' }, 500);
  }
});
