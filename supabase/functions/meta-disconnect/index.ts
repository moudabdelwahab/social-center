// ============================================================
// Supabase Edge Function: meta-disconnect  (verify_jwt = true)
// فصل حساب: يبطل الرمز لدى Meta أولاً (DELETE /me/permissions
// برمز المستخدم) ثم يحذف الاتصال محلياً ويحوّل الأصول لـ paused
// مع soft-delete. إن كان الرمز منتهياً أصلاً (190) نكمل الحذف
// المحلي — الهدف فصل فعلي لا رسالة نجاح كاذبة.
// الواجهة تستدعيها قبل DB.accounts.remove (انظر js/accounts.js).
// ============================================================
import { adminClient, graphDelete, requireUser } from '../_shared/meta.ts';
import { corsHeaders, json } from '../_shared/cors.ts';
import { listConnections, userToken } from '../_shared/connections.ts';

Deno.serve(async (req: Request) => {
  // ---------- preflight: يُرد قبل أي منطق ----------
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== 'POST') return json(req, { error: 'method_not_allowed' }, 405);
  const user = await requireUser(req);
  if (!user) return json(req, { error: 'unauthenticated' }, 401);

  let workspaceId = '';
  let metaUserId = '';
  let accountId = '';
  try {
    const b = await req.json();
    workspaceId = b.workspace_id ?? '';
    metaUserId = b.meta_user_id ?? '';
    accountId = b.account_id ?? '';
  } catch {
    return json(req, { error: 'bad_request' }, 400);
  }
  // الواجهة ترسل account_id فقط: الخادم يستنتج مساحة العمل والاتصال
  // من الصف (external_id داخل pages) — بلا كشف meta_user_id للواجهة.
  const admin = adminClient();
  if (accountId && !workspaceId) {
    const { data: account } = await admin.from('social_accounts')
      .select('workspace_id, external_id, platform').eq('id', accountId).single();
    if (!account) return json(req, { error: 'not_found' }, 404);
    workspaceId = account.workspace_id as string;
    const conns = await listConnections(workspaceId);
    const hit = conns.find((c) =>
      (c.pages ?? []).some((p) =>
        String(p.id) === String(account.external_id) ||
        (p.instagram && String(p.instagram.id) === String(account.external_id))));
    if (!hit) return json(req, { error: 'not_connected' }, 404);
    metaUserId = hit.meta_user_id;
  }
  if (!workspaceId || !metaUserId) return json(req, { error: 'workspace_required' }, 400);

  // عضوية + دور: الفصل لمدير فأعلى (مطابق لـ p_acc_upd).
  const { data: membership } = await admin.from('workspace_members')
    .select('role').eq('workspace_id', workspaceId).eq('user_id', user.id).maybeSingle();
  if (!membership || !['owner', 'admin', 'manager'].includes(membership.role)) {
    return json(req, { error: 'forbidden' }, 403);
  }

  const conn = (await listConnections(workspaceId)).find((c) => c.meta_user_id === metaUserId);
  if (!conn) return json(req, { error: 'not_connected' }, 404);

  // 1) إبطال الرمز لدى Meta — فشله لا يمنع الفصل المحلي، لكنه يُبلَّغ.
  let revokedAtMeta = false;
  let revokeError: string | null = null;
  try {
    const token = await userToken(conn);
    await graphDelete('meta-disconnect', 'revoke_permissions', '/me/permissions', { access_token: token });
    revokedAtMeta = true;
  } catch (e) {
    const code = (e as { code?: number }).code;
    if (code === 190) revokedAtMeta = true; // الرمز منتهٍ أصلاً = مبطل فعلياً
    else revokeError = (e as Error).message;
  }

  // 2) حذف الاتصال + فصل الأصول المرتبطة.
  const pageIds = (conn.pages ?? []).map((p) => String(p.id));
  const igIds = (conn.pages ?? []).flatMap((p) => (p.instagram ? [String(p.instagram.id)] : []));
  await admin.from('meta_connections').delete().eq('id', conn.id);
  const externalIds = [...pageIds, ...igIds];
  if (externalIds.length) {
    await admin.from('social_accounts')
      .update({ deleted_at: new Date().toISOString(), status: 'paused' })
      .eq('workspace_id', workspaceId).in('external_id', externalIds);
  }
  await admin.from('audit_logs').insert({
    workspace_id: workspaceId, user_id: user.id, action: 'meta_disconnected',
    entity_type: 'meta_connection', entity_id: metaUserId,
    metadata: { revoked_at_meta: revokedAtMeta, revoke_error: revokeError },
  });

  return json(req, { ok: true, revoked_at_meta: revokedAtMeta, revoke_error: revokeError });
});
