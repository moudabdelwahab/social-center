// ============================================================
// Supabase Edge Function: meta-deauthorize  (verify_jwt = false)
// يستقبل إشعار Meta عند إزالة المستخدم للتطبيق من فيسبوك
// (Deauthorize Callback): signed_request يحمل user_id.
// الإجراء: إبطال الرموز محلياً + تحويل الأصول لـ reconnect، حتى لا
// تبقى حسابات "متصلة" بعد إزالتها من جانب Meta.
// ============================================================
import { adminClient, appCreds, parseSignedRequest } from '../_shared/meta.ts';
import { corsHeaders } from '../_shared/cors.ts';

Deno.serve(async (req: Request) => {
  // ---------- preflight: يُرد قبل أي منطق ----------
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: corsHeaders(req) });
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

  const admin = adminClient();
  const { data: conns } = await admin.from('meta_connections')
    .select('id, workspace_id, pages').eq('meta_user_id', metaUserId);
  for (const conn of conns ?? []) {
    await admin.from('meta_connections').update({
      user_token_enc: null, pages: [], status: 'revoked', updated_at: new Date().toISOString(),
    }).eq('id', conn.id);
    const pageIds = ((conn.pages ?? []) as { id: string }[]).map((p) => String(p.id));
    if (pageIds.length) {
      await admin.from('social_accounts').update({ status: 'reconnect' })
        .eq('workspace_id', conn.workspace_id).in('external_id', pageIds);
    }
    await admin.from('audit_logs').insert({
      workspace_id: conn.workspace_id, action: 'meta_deauthorized',
      entity_type: 'meta_connection', entity_id: metaUserId,
      metadata: { source: 'meta_deauthorize_callback' },
    });
  }
  return new Response(JSON.stringify({ ok: true }), {
    status: 200, headers: { ...corsHeaders(req), 'Content-Type': 'application/json' },
  });
});
