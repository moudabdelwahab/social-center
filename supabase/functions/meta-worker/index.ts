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
//   ai_generate_post → توليد منشور عبر مزود LLM (جدول ai_providers)
//                      ثم حفظه مسودة أو جدولته ونشره تلقائياً
//                      حسب قاعدة الأتمتة (automation_rules).
// كما يمسح في كل تشغيل قواعد الأتمتة النشطة المستحقة
// (next_run_at <= الآن) وينشئ لكل منها مهمة ai_generate_post،
// ثم يحدّث next_run_at حسب جدولها.
// ويمسح أيضاً جداول النشر المتكرر اليدوي
// (recurring_post_schedules) وينشئ لكل جدول مستحق مهام
// publish_post للبوست المرتبط (مهمة لكل حساب)، ثم يحدّث
// occurrences و next_run_at، ويعطّل الجدول عند بلوغ النهاية.
// ويسجّل كل محاولة في job_attempts، والفشل النهائي في errors،
// ويعيد المحاولة حتى max_retries ثم failed. كما يجدّد رموز Meta
// التي تنتهي خلال 7 أيام (long-lived ~60 يوماً).
// ============================================================
import { adminClient, graphGet, graphPost, requireUser } from '../_shared/meta.ts';
import { corsHeaders, json } from '../_shared/cors.ts';
import { encryptToken } from '../_shared/crypto.ts';
import { computeNextRun, generatePostText } from '../_shared/ai.ts';
import { buildRecurringJobs, shouldEndSchedule } from '../_shared/recurring.ts';
import { instagramToken, listConnections, pageToken, userToken } from '../_shared/connections.ts';

const WORKER_SECRET = Deno.env.get('WORKER_SECRET') ?? '';
const GRAPH_APP_ID = Deno.env.get('META_APP_ID') ?? '';
const GRAPH_APP_SECRET = Deno.env.get('META_APP_SECRET') ?? '';
const BATCH = 10;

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
    // مهمة متكررة (payload.recurring_schedule_id): فشل موعد واحد لا
    // يحوّل البوست إلى failed — الجدول يستمر في مواعيده التالية.
    if (job.post_id && !(job.payload as Record<string, unknown>)?.recurring_schedule_id) {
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

/** تجديد رمز مستخدم يقترب من الانتهاء (7 أيام) عبر fb_exchange_token.
    اتصالات بلا token_expires_at (حصلت فعلياً قبل إصلاح الـ callback)
    تُجدَّد إن كان عمر الرمز فوق 50 يوماً — مع ختم محاولة واحدة كل
    24 ساعة حتى لا يضرب Meta كل 5 دقائق عند الفشل المتكرر. */
async function refreshTokenIfNeeded(admin: ReturnType<typeof adminClient>, workspaceId: string) {
  for (const conn of await listConnections(workspaceId)) {
    const attemptedAt = conn.token_refresh_attempted_at
      ? new Date(conn.token_refresh_attempted_at).getTime()
      : 0;
    if (Date.now() - attemptedAt < 864e5) continue;
    let needRefresh = false;
    if (!conn.token_expires_at) {
      // تاريخ انتهاء مجهول: قدّر عمر الرمز من آخر لمسة للصف.
      const touchedAt = new Date(conn.updated_at ?? conn.created_at ?? Date.now()).getTime();
      needRefresh = (Date.now() - touchedAt) / 864e5 > 50;
    } else {
      const daysLeft = (new Date(conn.token_expires_at).getTime() - Date.now()) / 864e5;
      needRefresh = daysLeft <= 7;
    }
    if (!needRefresh) continue;
    try {
      const token = await userToken(conn);
      const data = await graphGet('meta-worker', 'refresh_token', '/oauth/access_token', {
        grant_type: 'fb_exchange_token', client_id: GRAPH_APP_ID,
        client_secret: GRAPH_APP_SECRET, fb_exchange_token: token,
      });
      await admin.from('meta_connections').update({
        user_token_enc: await encryptToken(data.access_token as string),
        token_expires_at: new Date(Date.now() + Number(data.expires_in ?? 5184000) * 1000).toISOString(),
        token_refresh_attempted_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }).eq('id', conn.id);
    } catch (e) {
      console.error('[meta-worker] token refresh failed for workspace', workspaceId, (e as Error).message);
      await admin.from('meta_connections').update({
        token_refresh_attempted_at: new Date().toISOString(),
      }).eq('id', conn.id);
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
  // مهمة من جدول متكرر: البوست يبقى 'scheduled' بعد النشر ليعمل
  // في مواعيده التالية — لا يتحول إلى 'published'.
  const keepScheduled = Boolean((job.payload as Record<string, unknown>)?.recurring_schedule_id);
  const markPublished = () => admin.from('posts').update({
    status: keepScheduled ? 'scheduled' : 'published',
    published_at: new Date().toISOString(),
  }).eq('id', post.id);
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
      await markPublished();
      return await succeedJob(admin, job, { payload: { ...job.payload, ig_media_id: published.id } });
    }

    // فيسبوك: نص، أو نص + رابط صورة.
    const { token } = await pageToken(job.workspace_id, String(account.external_id));
    const body: Record<string, string> = { message: content, access_token: token };
    if (imageUrl) body.link = imageUrl;
    const published = await graphPost('meta-worker', 'page_feed', `/${account.external_id}/feed`, body);
    await markPublished();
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

/** مسح قواعد أتمتة النشر المستحقة: لكل قاعدة نشطة حلّ وقتها
    (أو بلا next_run_at) أنشئ مهمة ai_generate_post فورية، ثم
    حدّث next_run_at حسب جدولها. القواعد قليلة عادةً، فالفلترة
    الزمنية تتم هنا لا في الاستعلام. */
async function runDueRules(admin: ReturnType<typeof adminClient>) {
  const now = new Date();
  const { data: rules, error } = await admin.from('automation_rules')
    .select('*').eq('active', true);
  if (error || !rules?.length) return;
  for (const rule of rules) {
    const due = !rule.next_run_at || new Date(rule.next_run_at as string).getTime() <= now.getTime();
    if (!due) continue;
    const { error: insErr } = await admin.from('jobs').insert({
      workspace_id: rule.workspace_id, campaign_id: null, account_id: null, post_id: null,
      action: 'ai_generate_post', status: 'pending',
      payload: { rule_id: rule.id }, run_at: now.toISOString(),
    });
    if (insErr) {
      console.error('[meta-worker] rule job insert failed', String(rule.id), insErr.message);
      continue;
    }
    const next = computeNextRun(String(rule.schedule_time), (rule.schedule_days ?? []) as number[], now);
    await admin.from('automation_rules').update({
      last_run_at: now.toISOString(), next_run_at: next,
    }).eq('id', rule.id);
  }
}

/** مسح جداول النشر المتكرر اليدوي المستحقة: لكل جدول نشط حلّ
    موعده، أنشئ مهام publish_post (مهمة لكل حساب) للبوست
    المرتبط، ثم حدّث occurrences و next_run_at، وعطّل الجدول
    عند بلوغ النهاية (تاريخ أو عدد مرات). فشل جدول واحد لا
    يوقف بقية الجداول — كل جدول في try مستقل. */
async function runDueRecurringSchedules(admin: ReturnType<typeof adminClient>) {
  const now = new Date();
  const { data: schedules, error } = await admin.from('recurring_post_schedules')
    .select('*').eq('active', true);
  if (error || !schedules?.length) return;
  for (const raw of schedules) {
    const s = raw as unknown as {
      id: string; workspace_id: string; post_id: string;
      account_ids: unknown; schedule_time: string; schedule_days: unknown;
      next_run_at: string | null; ends_at: string | null;
      max_occurrences: number | null; occurrences: number;
    };
    try {
      const due = !s.next_run_at || new Date(s.next_run_at).getTime() <= now.getTime();
      if (!due) continue;
      // بلغ النهاية قبل هذا الموعد — عطّل بلا مهام جديدة.
      if (shouldEndSchedule(s, now)) {
        await admin.from('recurring_post_schedules').update({ active: false }).eq('id', s.id);
        continue;
      }
      // البوست ما زال موجوداً ومجدولاً؟ إن حُذف أو أُلغيت جدولته
      // يدوياً، عطّل الجدول (لا معنى له بدونه).
      const { data: post } = await admin.from('posts').select('id, campaign_id, status')
        .eq('id', s.post_id).is('deleted_at', null).maybeSingle();
      if (!post || post.status !== 'scheduled') {
        await admin.from('recurring_post_schedules').update({ active: false }).eq('id', s.id);
        continue;
      }
      // الحسابات الموجودة فعلاً في مساحة العمل فقط.
      const wanted = Array.isArray(s.account_ids) ? (s.account_ids as unknown[]).map(String) : [];
      let targets: string[] = [];
      if (wanted.length) {
        const { data: accs } = await admin.from('social_accounts').select('id')
          .eq('workspace_id', s.workspace_id).in('id', wanted);
        targets = (accs ?? []).map((a) => String((a as { id: unknown }).id));
      }
      if (!targets.length) {
        // بلا حسابات صالحة: أجّل الموعد التالي دون احتساب مرة.
        const next = computeNextRun(s.schedule_time, (s.schedule_days ?? []) as number[], now);
        await admin.from('recurring_post_schedules').update({ next_run_at: next }).eq('id', s.id);
        console.error('[meta-worker] recurring schedule has no accounts', s.id);
        continue;
      }
      const jobs = buildRecurringJobs({
        id: s.id, workspace_id: s.workspace_id, post_id: s.post_id,
        campaign_id: (post as { campaign_id: string | null }).campaign_id,
        account_ids: targets, schedule_time: s.schedule_time,
        schedule_days: s.schedule_days, occurrences: s.occurrences, active: true,
      }, now);
      const { error: insErr } = await admin.from('jobs').insert(jobs);
      if (insErr) {
        console.error('[meta-worker] recurring jobs insert failed', s.id, insErr.message);
        continue;
      }
      const occurrences = (s.occurrences ?? 0) + 1;
      const ended = shouldEndSchedule({
        ends_at: s.ends_at, max_occurrences: s.max_occurrences, occurrences,
      }, now);
      const next = ended
        ? null
        : computeNextRun(s.schedule_time, (s.schedule_days ?? []) as number[], now);
      await admin.from('recurring_post_schedules').update({
        occurrences, last_run_at: now.toISOString(), next_run_at: next, active: !ended,
      }).eq('id', s.id);
      // أظهر الموعد التالي على بطاقة البوست في صفحة المحتوى.
      if (next) await admin.from('posts').update({ scheduled_at: next }).eq('id', s.post_id);
    } catch (e) {
      console.error('[meta-worker] recurring schedule failed', s.id, (e as Error).message);
    }
  }
}

/** توليد منشور من قاعدة أتمتة: نص عبر مزود LLM، ثم حفظه مسودة،
    أو جدولته وإنشاء مهام publish_post عند وضع auto_publish. */
async function runAiGenerate(admin: ReturnType<typeof adminClient>, job: Job) {
  const ruleId = String((job.payload as Record<string, unknown>)?.rule_id ?? '');
  if (!ruleId) return await failJob(admin, job, 'rule_id_missing', 'validation');
  const { data: rule } = await admin.from('automation_rules').select('*').eq('id', ruleId).single();
  if (!rule) return await failJob(admin, job, 'rule_not_found', 'validation');
  // أُوقفت القاعدة بعد إنشاء المهمة — لا عمل، وتُغلق المهمة بنجاح
  // بدل إعادة المحاولة إلى ما لا نهاية.
  if (!rule.active) {
    return await succeedJob(admin, job, { payload: { ...job.payload, skipped: 'rule_inactive' } });
  }
  try {
    const out = await generatePostText(admin, String(rule.workspace_id), {
      topic: String(rule.prompt_template),
      tone: String(rule.tone ?? ''),
      platform: String(rule.platform ?? 'meta'),
      language: 'ar',
      providerId: rule.provider_id ? String(rule.provider_id) : null,
    });
    const isAuto = rule.mode === 'auto_publish';
    const accountIds = Array.isArray(rule.account_ids)
      ? (rule.account_ids as unknown[]).map(String)
      : [];
    // الحسابات الموجودة فعلاً في مساحة العمل فقط.
    let targets: string[] = [];
    if (accountIds.length) {
      const { data: accs } = await admin.from('social_accounts').select('id')
        .eq('workspace_id', rule.workspace_id).in('id', accountIds);
      targets = (accs ?? []).map((a) => String((a as { id: unknown }).id));
    }
    if (isAuto && !targets.length) {
      return await failJob(admin, job, 'no_accounts_for_auto_publish', 'validation');
    }
    const { data: post, error: postErr } = await admin.from('posts').insert({
      workspace_id: rule.workspace_id, campaign_id: null, content: out.text,
      status: isAuto ? 'scheduled' : 'draft',
      scheduled_at: isAuto ? new Date().toISOString() : null,
      created_by: rule.user_id,
    }).select().single();
    if (postErr || !post) return await failJob(admin, job, 'post_create_failed', 'internal');
    if (targets.length) {
      await admin.from('post_accounts').insert(
        targets.map((a) => ({ post_id: post.id, account_id: a })),
      );
    }
    if (isAuto) {
      await admin.from('jobs').insert(targets.map((a) => ({
        workspace_id: rule.workspace_id, campaign_id: null, account_id: a, post_id: post.id,
        action: 'publish_post', status: 'pending', payload: {}, run_at: new Date().toISOString(),
      })));
    }
    return await succeedJob(admin, job, {
      payload: { ...job.payload, post_id: post.id, provider: out.provider, model: out.model },
    });
  } catch (e) {
    return await failJob(admin, job, (e as Error).message.slice(0, 300));
  }
}

Deno.serve(async (req: Request) => {
  // ---------- preflight: يُرد قبل أي منطق ----------
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders(req) });
  }
  if (req.method !== 'POST') return json(req, { error: 'method_not_allowed' }, 405);
  // المصادقة: سرّ الـWorker، أو JWT مستخدم (تشغيل يدوي).
  const secretOk = WORKER_SECRET && req.headers.get('x-worker-secret') === WORKER_SECRET;
  const user = secretOk ? { id: 'worker' } : await requireUser(req);
  if (!user) return json(req, { error: 'unauthorized' }, 401);

  const admin = adminClient();
  // مسح قواعد الأتمتة المستحقة أولاً — فالمهام الجديدة التي ينشئها
  // تُستهلك في هذا التشغيل نفسه إن اتسع لها الحد. أي فشل هنا لا
  // يوقف استهلاك المهام المعلقة.
  try {
    await runDueRules(admin);
  } catch (e) {
    console.error('[meta-worker] rule sweep failed', (e as Error).message);
  }
  // ومسح جداول النشر المتكرر اليدوي المستحقة (نفس الضمان).
  try {
    await runDueRecurringSchedules(admin);
  } catch (e) {
    console.error('[meta-worker] recurring sweep failed', (e as Error).message);
  }
  // المهام الفاشلة تدخل حالة retrying مع run_at مستقبلي (انظر failJob)،
  // فيجب التقاطها هنا أيضاً بعد حلول وقت إعادة المحاولة — وإلا علقت للأبد.
  const { data: jobs, error } = await admin.from('jobs')
    .select('*').in('status', ['pending', 'retrying']).lte('run_at', new Date().toISOString())
    .order('run_at', { ascending: true }).limit(BATCH);
  if (error) return json(req, { error: 'jobs_load_failed' }, 500);

  const results: { job: number; action: string; ok: boolean; error?: string }[] = [];
  const workspaces = new Set<string>();
  // حارس الاشتراك: مهام مساحة منتهية الاشتراك لا تُنفَّذ — تُفشل
  // برسالة فوترة واضحة بدل استهلاك خدمة لم تُدفع.
  const wsIds = [...new Set((jobs ?? []).map((j) => String((j as Job).workspace_id)))];
  const blockedWs = new Set<string>();
  if (wsIds.length) {
    const { data: subs } = await admin.from('subscriptions')
      .select('workspace_id, status, ends_at').in('workspace_id', wsIds);
    const live = new Set((subs ?? [])
      .filter((s) => (s.status === 'trialing' || s.status === 'active')
        && (!s.ends_at || new Date(s.ends_at as string).getTime() > Date.now()))
      .map((s) => String(s.workspace_id)));
    for (const id of wsIds) if (!live.has(id)) blockedWs.add(id);
  }
  for (const job of (jobs ?? []) as Job[]) {
    workspaces.add(job.workspace_id);
    if (blockedWs.has(job.workspace_id)) {
      const r = await failJob(admin, job, 'اشتراك مساحة العمل منتهٍ — فعّل خطتك للمتابعة', 'billing');
      results.push({ job: job.id, action: job.action, ok: r.ok, error: r.error });
      continue;
    }
    await admin.from('jobs').update({ status: 'processing', started_at: new Date().toISOString() }).eq('id', job.id);
    let r: { ok: boolean; error?: string };
    if (job.action === 'publish_post') r = await runPublish(admin, job);
    else if (job.action === 'sync_account') r = await runSync(admin, job);
    else if (job.action === 'refresh_metrics') r = await runMetrics(admin, job);
    else if (job.action === 'ai_generate_post') r = await runAiGenerate(admin, job);
    else r = await failJob(admin, job, `unknown_action:${job.action}`, 'validation');
    results.push({ job: job.id, action: job.action, ok: r.ok, error: r.error });
  }
  // تجديد الرموز المقتربة من الانتهاء لكل مساحة عمل عولجت.
  for (const ws of workspaces) await refreshTokenIfNeeded(admin, ws);

  return json(req, { ok: true, processed: results.length, results });
});
