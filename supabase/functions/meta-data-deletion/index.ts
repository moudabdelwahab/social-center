// ============================================================
// Supabase Edge Function: meta-data-deletion  (verify_jwt = false)
// Data Deletion Callback الذي تطلبه Meta: تستقبل signed_request
// يحمل user_id، تحذف بيانات ذلك المستخدم (اتصالات + أصول
// مرتبطة)، وتعيد JSON فيه confirmation_code كما تطلب Meta.
// هذا الـendpoint هو ما يُسجَّل كـ "Data Deletion Request URL"
// في لوحة تطبيق Meta. بلا نشر له يفشل App Review.
// ============================================================
import { adminClient, appCreds, parseSignedRequest } from '../_shared/meta.ts';
import { corsHeaders } from '../_shared/cors.ts';

Deno.serve(async (req: Request) => {
  // ---------- preflight: يُرد قبل أي منطق ----------
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'POST with signed_request required' }), {
      status: 405, headers: { ...corsHeaders(req), 'Content-Type': 'application/json' },
    });
  }
  let signedRequest = '';
  const ct = req.headers.get('Content-Type') ?? '';
  try {
    if (ct.includes('application/json')) {
      signedRequest = (await req.json()).signed_request ?? '';
    } else {
      signedRequest = (await req.formData()).get('signed_request')?.toString() ?? '';
    }
  } catch {
    return new Response('Bad Request', { status: 400, headers: corsHeaders(req) });
  }
  if (!signedRequest) return new Response('Bad Request', { status: 400, headers: corsHeaders(req) });

  let payload: Record<string, unknown> | null = null;
  try {
    payload = await parseSignedRequest(appCreds().appSecret, signedRequest);
  } catch {
    return new Response('Unauthorized', { status: 401, headers: corsHeaders(req) });
  }
  if (!payload?.user_id) return new Response('Unauthorized', { status: 401, headers: corsHeaders(req) });
  const metaUserId = String(payload.user_id);
  const confirmationCode = crypto.randomUUID();

  const admin = adminClient();
  const { data: conns } = await admin.from('meta_connections')
    .select('id, workspace_id, pages').eq('meta_user_id', metaUserId);
  for (const conn of conns ?? []) {
    const pageIds = ((conn.pages ?? []) as { id: string }[]).map((p) => String(p.id));
    await admin.from('meta_connections').delete().eq('id', conn.id);
    if (pageIds.length) {
      await admin.from('social_accounts')
        .update({ deleted_at: new Date().toISOString(), status: 'paused' })
        .eq('workspace_id', conn.workspace_id).in('external_id', pageIds);
    }
    await admin.from('audit_logs').insert({
      workspace_id: conn.workspace_id, action: 'meta_data_deleted',
      entity_type: 'meta_connection', entity_id: metaUserId,
      metadata: { confirmation_code: confirmationCode, source: 'meta_data_deletion_callback' },
    });
  }

  const frontend = Deno.env.get('FRONTEND_URL') ?? 'https://social.md3.in';
  return new Response(JSON.stringify({
    url: `${frontend}/pages/data-deletion.html`,
    confirmation_code: confirmationCode,
  }), { status: 200, headers: { ...corsHeaders(req), 'Content-Type': 'application/json' } });
});
