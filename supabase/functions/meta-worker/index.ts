// ============================================================
// Supabase Edge Function: meta-worker  (verify_jwt = false —
// يحميه WORKER_SECRET عبر ترويسة x-worker-secret، أو JWT مستخدم
// للتشغيل اليدوي من الواجهة. يُستدعى دورياً عبر pg_cron كل 5
// دقائق — انظر migration 20260923150000 والـREADME).
// يستهلك jobs بحالة pending أو retrying حلّ وقتها (run_at <= الآن،
// بحد 10 لكل تشغيل):
//   publish_post    → فيسبوك /{page}/feed أو إنستغرام Media Containers
//   sync_account    → متابعون/حالة عبر Graph API
//   refresh_metrics → /insights ثم analytics_daily
// ويسجّل كل محاولة في job_attempts، والفشل النهائي في errors،
// ويعيد المحاولة حتى max_retries ثم failed. كما يجدّد رموز Meta
// التي تنتهي خلال 7 أيام (long-lived ~60 يوماً).
// ============================================================
import { adminClient, graphGet, graphPost, requireUser } from '../_shared/meta.ts';
import { encryptToken } from '../_shared/crypto.ts';
import { instagramToken, listConnections, pageToken, userToken } from '../_shared/connections.ts';

const WORKER_SECRET = Deno.env.get('WORKER_SECRET') ?? '';
const GRAPH_APP_ID = Deno.env.get('META_APP_ID') ?? '';
const GRAPH_APP_SECRET = Deno.env.get('META_APP_SECRET') ?? '';
const BATCH = 10;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

type Job = {
  id: number; workspace_id: string; campaign_id: string | null;
  account_id: string | null; post_id: string | null;
  action: string; retry_count: number; max_retries: number; payload: Record<string, unknown>;
};

async function recordAttempt(admin: ReturnType<typeof adminClient>, job: Job, status: string, err?: string) {
  await admin.from('job_attempts').insert({
    job_id: job.id, attempt_no: job.retry_count + 1, status, error_message: err ?? null,
  });
}

async function recordError(admin: ReturnType<typeof adminClient>, job: Job, category: string, message: string) {
  await admin.from('errors').insert({
    workspace_id: job.workspace_id, category, severity: 'medium',
    message: message.slice(0, 500), job_id: job.id,
    campaign_name: null, account_name: null,
  });
}

async function bumpAnalytics(admin: ReturnType<typeof adminClient>, job: Job, ok: boolean) {
  const today = new Date().toISOString().slice(0, 10);
  const field = ok ? 'jobs_success' : 'jobs_failed';
  // campaign_id قد يكون null — .eq('campaign_id', null) لا يطابق شيئاً
  // في PostgREST، فيتراكم صف جديد كل مرة. نستخدم .is() عند null.
  let q = admin.from('analytics_daily')
    .select('id, jobs_success, jobs_failed').eq('workspace_id', job.workspace_id)
    .eq('date', today);
  q = job.campaign_id ? q.eq('campaign_id', job.campaign_id) : q.is('campaign_id', null);
  const { data } = await q.maybeSingle();
  if (data) {
    await admin.from('analytics_daily').update({ [field]: (data[field] ?? 0) + 1 }).eq('id', data.id);
  } else {
    await admin.from('analytics_daily').insert({
      workspace_id: job.workspace_id, campaign_id: job.campaign_id, date: today,
      jobs_success: ok ? 1 : 0, jobs_failed: ok ? 0 : 1,
    });
  }
}

async function failJob(admin: ReturnType<typeof adminClient>, job: Job, message: string, category = 'api') {
  const retriesLeft = job.retry_count < job.max_retries;
  await recordAttempt(admin, job, retriesLeft ? 'retrying' : 'failed', message);
  if (retriesLeft) {
    await admin.from('jobs').update({
      status: 'retrying', retry_count: job.retry_count + 1,
      error_message: message.slice(0, 500),
      run_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    }).eq('id', job.id);
  } else {
    await admin.from('jobs').update({
      status: 'failed', retry_count: job.retry_count + 1,
      error_message: message.slice(0, 500), completed_at: new Date().toISOString(),
    }).eq('id', job.id);
    await recordError(admin, job, category, message);
    if (job.post_id) {
      await admin.from('posts').update({ status: 'failed' }).eq('id', job.post_id);
    }
  }
  await bumpAnalytics(admin, job, false);
  return { ok: false, error: message };
}

async function succeedJob(admin: ReturnType<typeof adminClient>, job: Job, extra: Record<string, unknown> = {}) {
  await recordAttempt(admin, job, 'success');
  await admin.from('jobs').update({
    status: 'success', completed_at: new Date().toISOString(),
    error_message: null, ...extra,
  }).eq('id', job.id);
  await bumpAnalytics(admin, job, true);
  return { ok: true };
}

/** تجديد رمز مستخدم يقترب من الانتهاء (7 أيام) عبر fb_exchange_token. */
async function refreshTokenIfNeeded(admin: ReturnType<typeof adminClient>, workspaceId: string) {
  for (const conn of await listConnections(workspaceId)) {
    if (!conn.token_expires_at) continue;
    const daysLeft = (new Date(conn.token_expires_at).getTime() - Date.now()) / 864e5;
    if (daysLeft > 7) continue;
    try {
      const token = await userToken(conn);
      const data = await graphGet('meta-worker', 'refresh_token', '/oauth/access_token', {
        grant_type: 'fb_exchange_token', client_id: GRAPH_APP_ID,
        client_secret: GRAPH_APP_SECRET, fb_exchange_token: token,
      });
      await admin.from('meta_connections').update({
        user_token_enc: await encryptToken(data.access_token as string),
        token_expires_at: new Date(Date.now() + Number(data.expires_in) * 1000).toISOString(),
        updated_at: new Date().toISOString(),
      }).eq('id', conn.id);
    } catch (e) {
      console.error('[meta-worker] token refresh failed for workspace', workspaceId, (e as Error).message);
      await admin.from('notifications').insert({
        workspace_id: workspaceId, type: 'token_expiring',
        title: 'تعذّر تجديد رمز Meta', body: 'أعد ربط الحساب قبل انتهاء الرمز.',
      });
    }
  }
}

async function runPublish(admin: ReturnType<typeof adminClient>, job: Job) {
  const { data: post } = await admin.from('posts').select('*').eq('id', job.post_id).single();
  const { data: account } = await admin.from('social_accounts').select('*').eq('id', job.account_id).single();
  if (!post || !account) return await failJob(admin, job, 'post_or_account_missing', 'validation');
  const content = String(post.content ?? '');
  const imageUrl = (post.image_url as string | null) ?? null;

  try {
    if (account.platform === 'instagram') {
      const { token } = await instagramToken(job.workspace_id, String(account.external_id));
      if (!imageUrl) {
        return await failJob(admin, job, 'instagram_requires_media: post has no image_url', 'validation');
      }
      // 1) إنشاء Media Container ثم 2) نشره. الحاوية قد تحتاج ثواني
      // للمعالجة — إن لم تكن FINISHED نعيد المحاولة لاحقاً.
      const container = await graphPost('meta-worker', 'ig_container', `/${account.external_id}/media`, {
        image_url: imageUrl, caption: content, access_token: token,
      });
      const statusCheck = await graphGet('meta-worker', 'ig_container_status', `/${container.id}`, {
        fields: 'status_code', access_token: token,
      });
      if (statusCheck.status_code !== 'FINISHED') {
        return await failJob(admin, job, `ig_container_${String(statusCheck.status_code ?? 'pending')}`, 'api');
      }
      const published = await graphPost('meta-worker', 'ig_publish', `/${account.external_id}/media_publish`, {
        creation_id: String(container.id), access_token: token,
      });
      await admin.from('posts').update({ status: 'published', published_at: new Date().toISOString() }).eq('id', post.id);
      return await succeedJob(admin, job, { payload: { ...job.payload, ig_media_id: published.id } });
    }

    // فيسبوك: نص، أو نص + رابط صورة.
    const { token } = await pageToken(job.workspace_id, String(account.external_id));
    const body: Record<string, string> = { message: content, access_token: token };
    if (imageUrl) body.link = imageUrl;
    const published = await graphPost('meta-worker', 'page_feed', `/${account.external_id}/feed`, body);
    await admin.from('posts').update({ status: 'published', published_at: new Date().toISOString() }).eq('id', post.id);
    return await succeedJob(admin, job, { payload: { ...job.payload, fb_post_id: published.id } });
  } catch (e) {
    const code = (e as { code?: number }).code;
    if (code === 190) {
      await admin.from('social_accounts').update({ status: 'reconnect' }).eq('id', account.id);
      return await failJob(admin, job, 'token_invalid: reconnect required', 'authentication');
    }
    return await failJob(admin, job, (e as Error).message);
  }
}

async function runSync(admin: ReturnType<typeof adminClient>, job: Job) {
  const { data: account } = await admin.from('social_accounts').select('*').eq('id', job.account_id).single();
  if (!account) return await failJob(admin, job, 'account_missing', 'validation');
  try {
    let followers = Number(account.followers) || 0;
    if (account.platform === 'instagram') {
      const { token } = await instagramToken(job.workspace_id, String(account.external_id));
      const ig = await graphGet('meta-worker', 'ig_node', `/${account.external_id}`, {
        fields: 'followers_count', access_token: token,
      });
      followers = Number(ig.followers_count) || followers;
    } else if (account.account_type === 'page') {
      const { token } = await pageToken(job.workspace_id, String(account.external_id));
      const pg = await graphGet('meta-worker', 'page_node', `/${account.external_id}`, {
        fields: 'followers_count,fan_count', access_token: token,
      });
      followers = Number(pg.followers_count ?? pg.fan_count) || followers;
    }
    await admin.from('social_accounts').update({
      followers, last_sync_at: new Date().toISOString(), status: 'connected',
    }).eq('id', account.id);
    return await succeedJob(admin, job);
  } catch (e) {
    if ((e as { code?: number }).code === 190) {
      await admin.from('social_accounts').update({ status: 'reconnect' }).eq('id', account.id);
      return await failJob(admin, job, 'token_invalid: reconnect required', 'authentication');
    }
    return await failJob(admin, job, (e as Error).message);
  }
}

async function runMetrics(admin: ReturnType<typeof adminClient>, job: Job) {
  const { data: account } = await admin.from('social_accounts').select('*').eq('id', job.account_id).single();
  if (!account) return await failJob(admin, job, 'account_missing', 'validation');
  try {
    let reach = 0, impressions = 0, engagement = 0;
    if (account.platform === 'instagram') {
      const { token } = await instagramToken(job.workspace_id, String(account.external_id));
      const ins = await graphGet('meta-worker', 'ig_insights', `/${account.external_id}/insights`, {
        metric: 'reach,profile_views', period: 'day', access_token: token,
      });
      for (const row of ins?.data ?? []) {
        const v = Number(row.values?.[0]?.value) || 0;
        if (row.name === 'reach') reach = v;
        if (row.name === 'profile_views') impressions = v;
      }
    } else if (account.account_type === 'page') {
      const { token } = await pageToken(job.workspace_id, String(account.external_id));
      const ins = await graphGet('meta-worker', 'page_insights', `/${account.external_id}/insights`, {
        metric: 'page_impressions,page_engaged_users', period: 'day', access_token: token,
      });
      for (const row of ins?.data ?? []) {
        const v = Number(row.values?.[0]?.value) || 0;
        if (row.name === 'page_impressions') impressions = v;
        if (row.name === 'page_engaged_users') engagement = v;
      }
    }
    const today = new Date().toISOString().slice(0, 10);
    // upsert بـ onConflict لا يطابق campaign_id الـnull (NULLs متمايزة
    // في الفهرس الفريد)، فنستخدم نمط select-then-update/insert.
    let q2 = admin.from('analytics_daily').select('id')
      .eq('workspace_id', job.workspace_id).eq('date', today);
    q2 = job.campaign_id ? q2.eq('campaign_id', job.campaign_id) : q2.is('campaign_id', null);
    const { data: existing } = await q2.maybeSingle();
    if (existing) {
      await admin.from('analytics_daily')
        .update({ reach, impressions, engagement }).eq('id', existing.id);
    } else {
      await admin.from('analytics_daily').insert({
        workspace_id: job.workspace_id, campaign_id: job.campaign_id, date: today,
        reach, impressions, engagement,
      });
    }
    return await succeedJob(admin, job);
  } catch (e) {
    if ((e as { code?: number }).code === 190) {
      await admin.from('social_accounts').update({ status: 'reconnect' }).eq('id', account.id);
      return await failJob(admin, job, 'token_invalid: reconnect required', 'authentication');
    }
    return await failJob(admin, job, (e as Error).message);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  // المصادقة: سرّ الـWorker، أو JWT مستخدم (تشغيل يدوي).
  const secretOk = WORKER_SECRET && req.headers.get('x-worker-secret') === WORKER_SECRET;
  const user = secretOk ? { id: 'worker' } : await requireUser(req);
  if (!user) return json({ error: 'unauthorized' }, 401);

  const admin = adminClient();
  // المهام الفاشلة تدخل حالة retrying مع run_at مستقبلي (انظر failJob)،
  // فيجب التقاطها هنا أيضاً بعد حلول وقت إعادة المحاولة — وإلا علقت للأبد.
  const { data: jobs, error } = await admin.from('jobs')
    .select('*').in('status', ['pending', 'retrying']).lte('run_at', new Date().toISOString())
    .order('run_at', { ascending: true }).limit(BATCH);
  if (error) return json({ error: 'jobs_load_failed' }, 500);

  const results: { job: number; action: string; ok: boolean; error?: string }[] = [];
  const workspaces = new Set<string>();
  for (const job of (jobs ?? []) as Job[]) {
    workspaces.add(job.workspace_id);
    await admin.from('jobs').update({ status: 'processing', started_at: new Date().toISOString() }).eq('id', job.id);
    let r: { ok: boolean; error?: string };
    if (job.action === 'publish_post') r = await runPublish(admin, job);
    else if (job.action === 'sync_account') r = await runSync(admin, job);
    else if (job.action === 'refresh_metrics') r = await runMetrics(admin, job);
    else r = await failJob(admin, job, `unknown_action:${job.action}`, 'validation');
    results.push({ job: job.id, action: job.action, ok: r.ok, error: r.error });
  }
  // تجديد الرموز المقتربة من الانتهاء لكل مساحة عمل عولجت.
  for (const ws of workspaces) await refreshTokenIfNeeded(admin, ws);

  return json({ ok: true, processed: results.length, results });
});
