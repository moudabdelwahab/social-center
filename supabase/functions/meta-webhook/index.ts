// ============================================================
// Supabase Edge Function: meta-webhook  (verify_jwt = false)
// مستقبل أحداث Meta: تحقق GET بـ hub.verify_token، وتحقق POST
// بتوقيع X-Hub-Signature-256 (HMAC-SHA256 بـ META_APP_SECRET).
// الأحداث الصالحة تُحفظ في inbox_messages (صفحة Inbox) —
// التعليقات والرسائل الواردة تصل أخيراً بدل ضياعها.
// متغيرات البيئة: META_APP_SECRET, META_WEBHOOK_VERIFY_TOKEN,
// SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
// ============================================================
import { adminClient, verifyWebhookSignature } from '../_shared/meta.ts';
import { corsHeaders } from '../_shared/cors.ts';

const VERIFY_TOKEN = Deno.env.get('META_WEBHOOK_VERIFY_TOKEN') ?? '';
const APP_SECRET = Deno.env.get('META_APP_SECRET') ?? '';

type Entry = {
  id?: string;
  time?: number;
  changes?: { field: string; value: Record<string, unknown> }[];
  messaging?: { sender?: { id: string }; message?: { text?: string; mid?: string }; timestamp?: number }[];
};

/** ابحث عن مساحة العمل المالكة للصفحة (معرّف الصفحة في pages). */
async function workspaceForPage(pageId: string): Promise<string | null> {
  const admin = adminClient();
  const { data } = await admin.from('meta_connections').select('workspace_id, pages');
  for (const row of data ?? []) {
    const pages = (row.pages ?? []) as { id: string }[];
    if (pages.some((p) => String(p.id) === String(pageId))) return row.workspace_id as string;
  }
  return null;
}

Deno.serve(async (req: Request) => {
  // ---------- preflight: يُرد قبل أي منطق ----------
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  const url = new URL(req.url);

  // ---------- تحقق Meta عند تسجيل Callback URL ----------
  if (req.method === 'GET') {
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');
    if (mode === 'subscribe' && token && VERIFY_TOKEN && token === VERIFY_TOKEN && challenge) {
      return new Response(challenge, { status: 200, headers: { ...corsHeaders(req), 'Content-Type': 'text/plain' } });
    }
    return new Response('Forbidden', { status: 403, headers: corsHeaders(req) });
  }

  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: corsHeaders(req) });

  // ---------- تحقق التوقيع على الجسم الخام قبل أي parse ----------
  const raw = new Uint8Array(await req.arrayBuffer());
  const signature = req.headers.get('X-Hub-Signature-256');
  if (!APP_SECRET || !(await verifyWebhookSignature(APP_SECRET, raw, signature))) {
    console.error('[meta-webhook] bad signature');
    return new Response('Unauthorized', { status: 401, headers: corsHeaders(req) });
  }

  let body: { object?: string; entry?: Entry[] };
  try {
    body = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return new Response('Bad Request', { status: 400, headers: corsHeaders(req) });
  }
  // نستقبل page + instagram فقط؛ غيرها يُقبل ويُتجاهل.
  if (body.object !== 'page' && body.object !== 'instagram') {
    return new Response('EVENT_RECEIVED', { status: 200, headers: corsHeaders(req) });
  }

  const admin = adminClient();
  const rows: Record<string, unknown>[] = [];
  for (const entry of body.entry ?? []) {
    const pageId = String(entry.id ?? '');
    const workspaceId = pageId ? await workspaceForPage(pageId) : null;
    if (!workspaceId) continue; // صفحة غير مربوطة لدينا — لا نحفظ بيانات غرباء
    for (const ch of entry.changes ?? []) {
      const v = ch.value ?? {};
      const kind = ch.field === 'comments' ? 'comment' : ch.field === 'feed' ? 'post' : 'event';
      rows.push({
        workspace_id: workspaceId,
        platform: body.object === 'instagram' ? 'instagram' : 'meta',
        external_id: pageId,
        kind,
        sender_id: String((v.from as { id?: string } | undefined)?.id ?? v.sender_id ?? ''),
        sender_name: String((v.from as { name?: string } | undefined)?.name ?? ''),
        body: String(v.message ?? v.text ?? v.comment_text ?? v.post_id ?? ''),
        raw: { field: ch.field, value: v, time: entry.time ?? null },
      });
    }
    for (const m of entry.messaging ?? []) {
      rows.push({
        workspace_id: workspaceId,
        platform: 'meta',
        external_id: pageId,
        kind: 'message',
        sender_id: String(m.sender?.id ?? ''),
        sender_name: '',
        body: String(m.message?.text ?? ''),
        raw: { messaging: m, time: entry.time ?? null },
      });
    }
  }

  if (rows.length) {
    const { error } = await admin.from('inbox_messages').insert(rows);
    if (error) console.error('[meta-webhook] inbox insert failed:', error.code, error.message);
  }
  // الرد فوراً — Meta تعيد إرسال الحدث عند التأخر.
  return new Response('EVENT_RECEIVED', { status: 200, headers: corsHeaders(req) });
});
