// ============================================================
// Supabase Edge Function: meta-sync  (verify_jwt = true)
// مزامنة حقيقية لحساب واحد عبر Graph API (بدل تحديث last_sync_at
// فقط كما كان يفعل زر المزامنة). تقرأ المتابعين/الوسائط والحالة
// وتحدّث social_accounts. رمز منتهٍ (190) يحوّل الحساب لـ
// reconnect وينشئ تنبيه token_expiring بدل فشل صامت.
// ============================================================
import { adminClient, graphGet, requireUser } from '../_shared/meta.ts';
import { corsHeaders, json } from '../_shared/cors.ts';
import { instagramToken, pageToken } from '../_shared/connections.ts';

async function markReconnect(admin: ReturnType<typeof adminClient>, accountId: string, workspaceId: string) {
  await admin.from('social_accounts').update({ status: 'reconnect' }).eq('id', accountId);
  await admin.from('notifications').insert({
    workspace_id: workspaceId, type: 'token_expiring',
    title: 'الاتصال يحتاج إعادة تفويض', body: 'انتهت صلاحية رمز Meta — أعد ربط الحساب.',
  });
}

Deno.serve(async (req: Request) => {
  // ---------- preflight: يُرد قبل أي منطق ----------
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== 'POST') return json(req, { error: 'method_not_allowed' }, 405);
  const user = await requireUser(req);
  if (!user) return json(req, { error: 'unauthenticated' }, 401);

  let accountId = '';
  try {
    accountId = (await req.json()).account_id ?? '';
  } catch {
    return json(req, { error: 'bad_request' }, 400);
  }
  if (!accountId) return json(req, { error: 'account_required' }, 400);

  const admin = adminClient();
  const { data: account, error } = await admin.from('social_accounts')
    .select('*').eq('id', accountId).single();
  if (error || !account) return json(req, { error: 'not_found' }, 404);
  const workspaceId = account.workspace_id as string;
  const { data: membership } = await admin.from('workspace_members')
    .select('role').eq('workspace_id', workspaceId).eq('user_id', user.id).maybeSingle();
  if (!membership || !['owner', 'admin', 'manager', 'editor'].includes(membership.role)) {
    return json(req, { error: 'forbidden' }, 403);
  }

  const now = new Date().toISOString();
  try {
    if (account.platform === 'instagram') {
      const { token } = await instagramToken(workspaceId, String(account.external_id));
      const ig = await graphGet('meta-sync', 'ig_node', `/${account.external_id}`, {
        fields: 'followers_count,media_count,username', access_token: token,
      });
      await admin.from('social_accounts').update({
        followers: Number(ig.followers_count) || account.followers || 0,
        last_sync_at: now, status: 'connected',
      }).eq('id', accountId);
      return json(req, { ok: true, followers: Number(ig.followers_count) || 0, media_count: Number(ig.media_count) || 0 });
    }

    if (account.platform === 'meta' && account.account_type === 'page') {
      const { token } = await pageToken(workspaceId, String(account.external_id));
      const pg = await graphGet('meta-sync', 'page_node', `/${account.external_id}`, {
        fields: 'followers_count,fan_count,name', access_token: token,
      });
      await admin.from('social_accounts').update({
        followers: Number(pg.followers_count ?? pg.fan_count) || account.followers || 0,
        last_sync_at: now, status: 'connected',
      }).eq('id', accountId);
      return json(req, { ok: true, followers: Number(pg.followers_count ?? pg.fan_count) || 0 });
    }

    // حسابات إعلانية/أخرى: لا مقاييس متابعين — حدّث وقت المزامنة فقط
    // وصرح بذلك في الاستجابة بدل ادعاء مزامنة كاملة.
    await admin.from('social_accounts').update({ last_sync_at: now }).eq('id', accountId);
    return json(req, { ok: true, partial: true, note: 'no follower metrics for this account type' });
  } catch (e) {
    const code = (e as { code?: number }).code;
    if (code === 190) {
      await markReconnect(admin, accountId, workspaceId);
      return json(req, { error: 'token_invalid', reconnect: true }, 401);
    }
    console.error('[meta-sync]', (e as Error).message);
    await admin.from('social_accounts').update({ status: 'error' }).eq('id', accountId);
    return json(req, { error: 'sync_failed', message: (e as Error).message }, 502);
  }
});
