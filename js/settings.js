'use strict';
/* settings.js — إعدادات حقيقية: الملف/مساحة العمل/الفريق تحفظ في Supabase */
(async function () {
  await new Promise(r => document.addEventListener('scc:ready', r, { once: true }));
  const root = document.getElementById('settings-root');
  if (!root) return;
  let panel = location.hash.replace('#', '') || 'profile';
  let team = [], plan = null, accs = [], camps = [], aiProviders = [];
  let subscription = null, monthJobs = 0, invites = [];
  try { [team, plan, accs, camps, aiProviders] = await Promise.all([DB.settings.team(), DB.settings.plan().catch(() => null), DB.accounts.list(), DB.campaigns.list(), DB.ai.providers.list().catch(() => [])]); } catch (e) { toast(e.message, { type: 'err' }); }
  try { [subscription, monthJobs, invites] = await Promise.all([(await DB.settings.subscription().catch(() => []))[0] || null, DB.settings.monthJobs().catch(() => 0), DB.invites.list().catch(() => [])]); } catch {}

  const NAV = [
    ['profile', 'الحساب الشخصي', 'users'], ['workspace', 'مساحة العمل', 'building'],
    ['team', 'الفريق', 'users'], ['roles', 'الأدوار والصلاحيات', 'shield'],
    ['notifications', 'الإشعارات', 'bell'], ['security', 'الأمان', 'key'],
    ['platforms', 'المنصات المتصلة', 'layers'], ['ai', 'الذكاء الاصطناعي', 'zap'], ['billing', 'الفوترة والخطة', 'card']
  ];
  const prefs = S.profile?.preferences || {};
  const toggleRow = (title, sub, key) => `
    <div class="setting-row"><div><div class="sr-t">${title}</div><div class="sr-s">${sub}</div></div>
      <span class="toggle"><input type="checkbox" ${prefs[key] ? 'checked' : ''} onchange="setToggle('${key}',this.checked)"><span class="tk"></span></span></div>`;

  function panels() {
    return {
      profile: `<div class="card"><div class="card-title mb-2">${icon('users', 17)} الملف الشخصي</div>
        <div class="flex mb-2"><div class="avatar" style="width:56px;height:56px;font-size:21px;border-radius:15px;background:${esc(S.profile?.avatar_color || '#7d83e0')}">${esc((S.profile?.full_name || '؟')[0])}</div>
        <div class="muted small">${esc(S.user?.email || '')}</div></div>
        <div class="form-row">
          <div class="field"><label>الاسم الكامل</label><input class="input" id="pf-name" value="${esc(S.profile?.full_name || '')}"></div>
          <div class="field"><label>البريد الإلكتروني</label><input class="input mono" value="${esc(S.user?.email || '')}" disabled><div class="form-hint">تغيير البريد يتم عبر دعم المنصة</div></div>
        </div>
        <button class="btn btn-primary" id="pf-save" onclick="saveProfile(this)">حفظ التغييرات</button></div>`,
      workspace: `<div class="card"><div class="card-title mb-2">${icon('building', 17)} مساحة العمل</div>
        <div class="form-row">
          <div class="field"><label>اسم مساحة العمل</label><input class="input" id="ws-name" value="${esc(S.workspace.name)}" ${can('admin') ? '' : 'disabled'}></div>
          <div class="field"><label>الخطة</label><input class="input" value="${esc(plan?.name || S.workspace.plan_code)}" disabled></div>
        </div>
        ${can('admin') ? `<button class="btn btn-primary" id="ws-save" onclick="saveWorkspace(this)">حفظ</button>` : '<div class="form-hint">تعديل مساحة العمل يتطلب صلاحية مدير أو مالك</div>'}
        <div class="form-hint mt-2">${icon('info', 12)} دورك الحالي: <b>${ROLE_NAMES[S.role]}</b></div></div>`,
      team: `<div class="card"><div class="between mb-2"><div class="card-title">${icon('users', 17)} أعضاء الفريق (${team.length})</div>
        ${can('admin') ? `<button class="btn btn-primary btn-sm" onclick="openInviteForm()">${icon('plus', 14)} دعوة عضو</button>` : ''}</div>
        <div class="mini-list">${team.map(t => `
          <div class="mini-row"><div class="avatar" style="width:36px;height:36px;font-size:13px;background:${esc(t.profiles?.avatar_color || '#7d83e0')}">${esc((t.profiles?.full_name || '؟')[0])}</div>
            <div class="grow"><div class="lr-title">${esc(t.profiles?.full_name || '—')} ${t.profiles?.id === S.user.id ? '<span class="badge bg-blue">أنت</span>' : ''}</div>
            <div class="lr-sub mono">${esc(t.profiles?.email || '')}</div></div>
            <span class="badge bg-purple">${ROLE_NAMES[t.role] || t.role}</span></div>`).join('')}</div>
        ${invites.filter(i => i.status === 'pending').length ? `<div class="form-hint mt-2">${icon('info', 12)} دعوات معلّقة:</div>
        <div class="mini-list">${invites.filter(i => i.status === 'pending').map(i => `
          <div class="mini-row"><div class="grow"><div class="lr-title mono">${esc(i.email)}</div>
            <div class="lr-sub">${ROLE_NAMES[i.role] || i.role} · تنتهي ${fmtDate(i.expires_at)}</div></div>
            <button class="btn btn-ghost btn-xs" onclick="copyInviteLink('${i.token}', this)">نسخ الرابط</button>
            <button class="btn btn-danger btn-xs" onclick="revokeInvite('${i.id}')">إلغاء</button></div>`).join('')}</div>` : ''}
        <div class="form-hint mt-1">${icon('info', 12)} الدعوة تُنشئ رابطاً صالحاً 7 أيام — انسخه وشاركه مع المدعو؛ يقبله من صفحة القبول بعد تسجيل الدخول. حدّ الأعضاء من خطتك يُفرض عند القبول.</div></div>`,
      roles: `<div class="card"><div class="card-title mb-2">${icon('shield', 17)} مصفوفة الصلاحيات (تُفرض عبر RLS في قاعدة البيانات)</div>
        <div class="table-wrap" style="border:none"><table class="tbl"><thead><tr><th>الصلاحية</th><th>المالك</th><th>مدير</th><th>مشرف</th><th>محرر</th><th>مشاهد</th></tr></thead><tbody>
          ${[['إدارة الفريق والفوترة', [1, 1, 0, 0, 0]], ['ربط وفصل الحسابات', [1, 1, 1, 0, 0]], ['إنشاء وإطلاق الحملات', [1, 1, 1, 0, 0]], ['إنشاء وتعديل المحتوى', [1, 1, 1, 1, 0]], ['جدولة المنشورات', [1, 1, 1, 1, 0]], ['عرض التحليلات والتقارير', [1, 1, 1, 1, 1]]].map(([perm, cols]) => `
            <tr><td>${perm}</td>${cols.map(v => `<td>${v ? '<span class="text-green">' + icon('check', 14) + '</span>' : '<span class="muted">' + icon('x', 13) + '</span>'}</td>`).join('')}</tr>`).join('')}
        </tbody></table></div>
        <div class="form-hint mt-1">${icon('info', 12)} حتى لو حاول مستخدم تنفيذ عملية يدويًا، تمنعه سياسات RLS ما لم يملك الدور المناسب.</div></div>`,
      notifications: `<div class="card"><div class="card-title mb-2">${icon('bell', 17)} تفضيلات التنبيه — تحفظ في ملفك</div>
        ${toggleRow('اكتمال الحملات', 'عند انتهاء تنفيذ مهام الحملة', 'campaignDone')}
        ${toggleRow('فشل العمليات', 'تنبيه فوري عند فشل نشر أو مزامنة', 'jobFail')}
        ${toggleRow('انتهاء صلاحية الاتصال', 'قبل انتهاء رموز الوصول', 'tokenExpiring')}
        ${toggleRow('التقرير الأسبوعي', 'ملخص الأداء كل أسبوع', 'weeklyReport')}
        <div class="form-hint mt-1">${icon('info', 12)} القنوات الخارجية (البريد / واتساب / Push) تُضاف لاحقًا.</div></div>`,
      security: `<div class="card"><div class="card-title mb-2">${icon('key', 17)} الأمان</div>
        <div class="setting-row"><div><div class="sr-t">تغيير كلمة المرور</div><div class="sr-s">يُرسل رابط آمن إلى بريدك</div></div>
          <button class="btn btn-ghost btn-sm" id="sec-reset" onclick="sendReset(this)">إرسال رابط التغيير</button></div>
        <div class="setting-row"><div><div class="sr-t">المصادقة الثنائية (2FA)</div><div class="sr-s">طبقة حماية إضافية</div></div>
          <span class="badge bg-gray"><span class="bd"></span>قريبًا</span></div>
        <div class="setting-row"><div><div class="sr-t">إنهاء كل الجلسات</div><div class="sr-s">تسجيل خروج من كل الأجهزة</div></div>
          <button class="btn btn-danger btn-sm" onclick="confirmDialog({title:'إنهاء الجلسات',message:'سيتم تسجيل خروجك الآن.',confirmText:'متابعة',onConfirm:()=>Auth.signOut()})">إنهاء الكل</button></div>
        <div class="setting-row"><div><div class="sr-t">حذف الحساب نهائيًا</div><div class="sr-s">يفصل كل الحسابات المربوطة ويبطل رموزها لدى Meta، ويسجّل طلب حذف نهائي لبياناتك</div></div>
          <button class="btn btn-danger btn-sm" onclick="requestAccountDeletion()">حذف الحساب نهائيًا</button></div></div>
        <div class="card"><div class="card-title mb-2">${icon('shield', 17)} حماية البيانات</div>
          <div class="mini-list small muted">
            <div class="mini-row">${icon('check', 14)} الجلسات عبر Supabase Auth مع تجديد تلقائي للرموز</div>
            <div class="mini-row">${icon('check', 14)} كل الجداول محمية بسياسات Row Level Security</div>
            <div class="mini-row">${icon('check', 14)} لا بيانات أعمال في LocalStorage — تفضيلات الواجهة فقط</div>
          </div></div>`,
      platforms: `<div class="card"><div class="card-title mb-2">${icon('layers', 17)} المنصات والقدرات</div>
        ${Object.entries(PLATFORMS).map(([k, p]) => {
          const n = accs.filter(a => a.platform === k).length;
          const caps = { meta: 'نشر · جدولة · تعليقات · تحليلات · رسائل', instagram: 'نشر · جدولة · تعليقات · تحليلات', tiktok: 'نشر · تحليلات', linkedin: 'نشر · جدولة · تحليلات' }[k];
          return `<div class="setting-row">
            <div class="flex"><span class="platform-ic" style="background:${p.color};width:34px;height:34px;font-size:12px">${p.short}</span>
            <div><div class="sr-t">${p.name}</div><div class="sr-s">${caps}</div></div></div>
            <div class="flex">${n ? `<span class="badge bg-green">${icon('check', 11)} ${n} حسابات</span>` : '<span class="badge bg-gray"><span class="bd"></span>التكامل غير متصل بعد</span>'}</div>
          </div>`;
        }).join('')}
        <div class="form-hint mt-1">${icon('info', 12)} ربط Meta الفعلي يتطلب إعداد OAuth (App ID + Secret) عبر Edge Functions — طبقة Providers جاهزة للاستقبال.</div></div>`,
      ai: `<div class="card"><div class="between mb-2"><div class="card-title">${icon('zap', 17)} مزود الذكاء الاصطناعي</div>
        <button class="btn btn-primary btn-sm" onclick="openProviderForm()">${icon('plus', 14)} إضافة مزود</button></div>
        <div class="form-hint mb-2">${icon('info', 12)} أي Gateway متوافق مع OpenAI — Vercel AI Gateway، Cloudflare، OpenRouter، LiteLLM، أو خادم خاص (مثل Hermes). الرابط يجب أن يكون متاحاً من الإنترنت؛ رابط محلي مثل <span class="mono" dir="ltr">http://127.0.0.1:8642</span> لن يعمل من Edge Functions — استخدم رابطاً عاماً أو نفقاً. المفتاح يُشفَّر على الخادم ولا يُعرض أبداً.</div>
        <div class="mini-list">${aiProviders.map(p => `
          <div class="mini-row"><div class="grow"><div class="lr-title">${esc(p.name)} ${p.is_active ? '<span class="badge bg-green">نشط</span>' : '<span class="badge bg-gray">موقوف</span>'}</div>
            <div class="lr-sub mono" dir="ltr">${esc(p.base_url)} · ${esc(p.model)}</div></div>
            <button class="btn btn-ghost btn-xs" onclick="testProvider('${p.id}', this)">${icon('play', 12)} اختبار</button>
            <button class="btn btn-ghost btn-xs" onclick="toggleProvider('${p.id}', ${p.is_active})">${p.is_active ? 'إيقاف' : 'تفعيل'}</button>
            <button class="btn btn-ghost btn-xs" onclick="openProviderForm('${p.id}')">${icon('edit', 12)} تعديل</button>
            <button class="btn btn-danger btn-xs" onclick="deleteProvider('${p.id}')">حذف</button></div>`).join('') || '<div class="muted small" style="padding:8px">لا مزودين بعد — أضف أول مزود لتفعيل التوليد والأتمتة.</div>'}
        </div></div>`,
      billing: `<div class="card"><div class="card-title mb-2">${icon('card', 17)} خطتك: ${esc(plan?.name || S.workspace.plan_code)}</div>
        ${(() => {
          const sub = subscription;
          const expired = sub && sub.ends_at && ['trialing', 'active'].includes(sub.status) && new Date(sub.ends_at) < new Date();
          const st = !sub ? '—' : expired ? 'منتهية' : { trialing: 'تجربة مجانية', active: 'نشطة', past_due: 'متأخرة', cancelled: 'ملغاة' }[sub.status] || sub.status;
          const stBadge = expired || sub?.status === 'past_due' || sub?.status === 'cancelled' ? 'bg-red' : 'bg-green';
          return `<div class="between mb-2"><span class="badge ${stBadge}">${st}</span>
            <span class="muted small">${sub?.ends_at ? 'تنتهي ' + fmtDate(sub.ends_at) : sub?.status === 'active' ? 'بلا تاريخ انتهاء' : ''}</span></div>`;
        })()}
        <div class="kv-grid" style="grid-template-columns:1fr 1fr">
          <div class="kv"><span class="k">الحسابات</span><span class="v num">${accs.length} / ${plan?.max_accounts ?? '—'}</span></div>
          <div class="kv"><span class="k">الحملات</span><span class="v num">${camps.length} / ${plan?.max_campaigns ?? '—'}</span></div>
          <div class="kv"><span class="k">أعضاء الفريق</span><span class="v num">${team.length} / ${plan?.max_users ?? '—'}</span></div>
          <div class="kv"><span class="k">عمليات الشهر</span><span class="v num">${fmtNum(monthJobs)} / ${plan ? fmtNum(plan.max_jobs_per_month) : '—'}</span></div>
        </div>
        <div class="form-hint mt-2">${icon('info', 12)} التفعيل والترقية يدويان حالياً — راسل الدعم وسيتم تفعيل خطتك خلال يوم عمل. الحدود تُفرض من الخادم وليست ثابتة في الكود.</div>
        <div class="mt-2"><a class="btn btn-primary" href="mailto:support@mad3oom.com?subject=${encodeURIComponent('تفعيل / ترقية خطة — ' + (S.workspace.name || ''))}">تواصل للتفعيل أو الترقية</a></div></div>`
    };
  }

  function render() {
    const P = panels();
    root.innerHTML = `
      <div class="settings-layout">
        <nav class="settings-nav">${NAV.map(([id, t, ic]) => `<button class="${panel === id ? 'active' : ''}" onclick="setPanel('${id}')">${icon(ic, 16)} ${t}</button>`).join('')}</nav>
        <div class="settings-panel active">${P[panel] || P.profile}</div>
      </div>`;
  }
  window.setPanel = (p) => { panel = p; history.replaceState(null, '', '#' + p); render(); };
  /* طلب حذف حساب حقيقي: فصل كل حساب (مع إبطال رمزه لدى Meta عبر
     meta-disconnect) + تسجيل طلب الحذف في سجل التدقيق برقم مرجعي.
     حذف صف المستخدم من Auth يتم من لوحة Supabase (يتطلب Service Role)
     — يُذكر ذلك صراحةً في نافذة التأكيد بدل ادعاء حذف فوري كامل. */
  window.requestAccountDeletion = () => confirmDialog({
    title: 'حذف الحساب نهائيًا',
    message: 'سيتم فصل كل الحسابات المربوطة وإبطال رموزها لدى Meta، وتسجيل طلب حذف نهائي لبياناتك (يُنفَّذ خلال 30 يومًا كحد أقصى). حذف صف المستخدم من نظام المصادقة يتم من لوحة Supabase. هل أنت متأكد؟ لا يمكن التراجع.',
    confirmText: 'تأكيد حذف الحساب',
    onConfirm: async () => {
      const ref = 'DEL-' + Date.now().toString(36).toUpperCase();
      let disconnected = 0, failed = 0;
      for (const a of accs) {
        try { await DB.meta.disconnect(a.id); disconnected++; }
        catch (e) {
          if (e.status === 404) { try { await DB.accounts.remove(a.id); disconnected++; } catch { failed++; } }
          else failed++;
        }
      }
      DB.audit('account_deletion_requested', 'profile', S.user.id);
      try {
        await DB.notifications.create({ type: 'account_disconnected', title: 'طلب حذف حساب', body: `الرقم المرجعي: ${ref} — فُصل ${disconnected} حسابات${failed ? ` · فشل ${failed}` : ''}` });
      } catch {}
      openModal({
        title: 'تم تسجيل طلب الحذف', size: 'sm',
        body: `<p>الرقم المرجعي: <b class="mono" dir="ltr">${ref}</b></p>
          <p class="small muted">فُصل ${disconnected} حسابات${failed ? ` · تعذّر فصل ${failed} (راجع صفحة الحسابات)` : ''}. تُحذف بياناتك نهائياً خلال 30 يوماً كحد أقصى. للاستفسار راسل بريد الخصوصية الموضح في صفحة حذف البيانات.</p>`,
        actions: `<button class="btn btn-primary" id="da-ok">تم</button>`
      }).el.querySelector('#da-ok').onclick = function () { this.closest('.modal-back')?.remove(); document.body.style.overflow = ''; };
    }
  });
  window.saveProfile = async (btn) => {
    const done = btnBusy(btn);
    try {
      await DB.settings.saveProfile({ full_name: document.getElementById('pf-name').value.trim() });
      S.profile.full_name = document.getElementById('pf-name').value.trim();
      DB.audit('profile_updated', 'profile', S.user.id);
      toast('تم حفظ الملف الشخصي', { type: 'ok' });
    } catch (e) { toast(e.message, { type: 'err' }); }
    done();
  };
  window.saveWorkspace = async (btn) => {
    const done = btnBusy(btn);
    try {
      await DB.settings.saveWorkspace({ name: document.getElementById('ws-name').value.trim() });
      S.workspace.name = document.getElementById('ws-name').value.trim();
      DB.audit('workspace_updated', 'workspace', S.workspace.id);
      toast('تم حفظ مساحة العمل', { type: 'ok' });
    } catch (e) { toast(e.message, { type: 'err' }); }
    done();
  };
  window.setToggle = async (key, v) => {
    const np = { ...(S.profile?.preferences || {}), [key]: v };
    try { await DB.settings.saveProfile({ preferences: np }); S.profile.preferences = np; toast('حُفظت التفضيلات', { type: 'ok', duration: 1500 }); }
    catch (e) { toast(e.message, { type: 'err' }); }
  };
  /* مزودو الذكاء الاصطناعي — الحفظ عبر meta-ai-generate لأن
     التشفير يتم على الخادم (المتصفح لا يملك مفتاح التشفير). */
  window.openProviderForm = (id) => {
    const p = id ? aiProviders.find(x => x.id === id) : null;
    const m = openModal({
      title: p ? 'تعديل المزود' : 'إضافة مزود ذكاء اصطناعي', size: 'md',
      body: `
        <div class="field"><label>الاسم <span class="req">*</span></label>
          <input class="input" id="pv-name" placeholder="مثال: Vercel AI Gateway" value="${esc(p?.name || '')}"></div>
        <div class="field"><label>الرابط الأساسي (base_url) <span class="req">*</span></label>
          <input class="input mono" id="pv-url" dir="ltr" placeholder="https://ai-gateway.vercel.sh/v1" value="${esc(p?.base_url || '')}">
          <div class="form-hint">بلا مسار <span class="mono" dir="ltr">/chat/completions</span> — يُضاف تلقائياً. يجب أن يكون رابطاً عاماً، لا localhost.</div></div>
        <div class="form-row">
          <div class="field"><label>الموديل <span class="req">*</span></label>
            <input class="input mono" id="pv-model" dir="ltr" placeholder="gpt-5-mini" value="${esc(p?.model || '')}"></div>
          <div class="field"><label>مفتاح الـ API ${p ? '(اتركه فارغاً للإبقاء على الحالي)' : '<span class="req">*</span>'}</label>
            <input class="input mono" id="pv-key" type="password" dir="ltr" placeholder="sk-…" autocomplete="off"></div>
        </div>`,
      actions: `<button class="btn btn-primary" id="pv-save">حفظ المزود</button><button class="btn btn-ghost" id="pv-cancel">إلغاء</button>`
    });
    m.el.querySelector('#pv-cancel').onclick = m.close;
    m.el.querySelector('#pv-save').onclick = async () => {
      const name = m.el.querySelector('#pv-name').value.trim();
      const baseUrl = m.el.querySelector('#pv-url').value.trim();
      const model = m.el.querySelector('#pv-model').value.trim();
      const apiKey = m.el.querySelector('#pv-key').value.trim();
      if (!name || !baseUrl || !model) return toast('الاسم والرابط والموديل مطلوبة', { type: 'warn' });
      if (!/^https?:\/\//i.test(baseUrl)) return toast('رابط المزود يجب أن يبدأ بـ http(s)://', { type: 'warn' });
      if (!p && !apiKey) return toast('مفتاح الـ API مطلوب', { type: 'warn' });
      const done = btnBusy(m.el.querySelector('#pv-save'));
      try {
        await DB.ai.providers.save({ provider_id: p?.id, name, base_url: baseUrl, model, api_key: apiKey });
        aiProviders = await DB.ai.providers.list().catch(() => aiProviders);
        m.close(); toast('تم حفظ المزود', { type: 'ok' }); render();
      } catch (e) { toast(e.message, { type: 'err' }); }
      done();
    };
  };
  window.testProvider = async (id, btn) => {
    const done = btn ? btnBusy(btn, 'جارٍ الاختبار…') : () => {};
    try {
      const r = await DB.ai.generate({ provider_id: id, topic: 'منشور تجريبي قصير عن منتج جديد', tone: 'ودودة', platform: 'meta' });
      openModal({
        title: 'نتيجة اختبار الاتصال', sub: 'نص مولّد من المزود — لم يُحفظ', size: 'sm',
        body: `<div class="post-preview"><div class="pp-body">${esc(r.text)}</div>
          <div class="tiny muted">المزود: ${esc(r.provider || '')} · الموديل: <span class="mono" dir="ltr">${esc(r.model || '')}</span>${r.hashtags?.length ? `<br>الهاشتاغات: ${esc(r.hashtags.join(' '))}` : ''}</div></div>`,
        actions: `<button class="btn btn-primary" id="tp-ok">تم</button>`
      }).el.querySelector('#tp-ok').onclick = function () { this.closest('.modal-back')?.remove(); document.body.style.overflow = ''; };
    } catch (e) {
      const hint = e.code === 'no_active_ai_provider' ? ' — فعّل المزود أولاً' : '';
      toast('فشل الاختبار: ' + (e.data?.message || e.message) + hint, { type: 'err', duration: 6000 });
    }
    done();
  };
  window.toggleProvider = async (id, active) => {
    try {
      await DB.ai.providers.update(id, { is_active: !active });
      aiProviders = await DB.ai.providers.list().catch(() => aiProviders);
      toast(!active ? 'تم تفعيل المزود' : 'تم إيقاف المزود', { type: 'ok' }); render();
    } catch (e) { toast(e.message, { type: 'err' }); }
  };
  window.deleteProvider = (id) => confirmDialog({
    message: 'حذف هذا المزود؟ القواعد المرتبطة به ستبقى بلا مزود حتى تختار غيره.', confirmText: 'حذف',
    onConfirm: async () => {
      try {
        await DB.ai.providers.remove(id);
        aiProviders = await DB.ai.providers.list().catch(() => aiProviders);
        toast('تم حذف المزود', { type: 'ok' }); render();
      } catch (e) { toast(e.message, { type: 'err' }); }
    }
  });
  /* دعوات الفريق — رابط صالح 7 أيام يُنسخ ويُشارك يدوياً (بلا إرسال
     بريد بعد — لا مزود بريد في المرحلة 1). القبول من صفحة
     accept-invite.html بعد تسجيل الدخول. */
  const inviteLink = (token) => `${location.origin}/pages/accept-invite.html?token=${token}`;
  window.openInviteForm = () => {
    const m = openModal({
      title: 'دعوة عضو للفريق', size: 'sm',
      body: `
        <div class="field"><label>البريد الإلكتروني <span class="req">*</span></label>
          <input class="input mono" id="iv-email" dir="ltr" placeholder="name@example.com"></div>
        <div class="field"><label>الدور</label>
          <select class="input" id="iv-role">
            <option value="viewer">مشاهد</option><option value="editor">محرر</option>
            <option value="manager">مشرف حملات</option><option value="admin">مدير</option>
          </select>
          <div class="form-hint">دور المالك لا يُدعى — نقل الملكية إجراء منفصل.</div></div>`,
      actions: `<button class="btn btn-primary" id="iv-save">إنشاء الدعوة</button><button class="btn btn-ghost" id="iv-cancel">إلغاء</button>`
    });
    m.el.querySelector('#iv-cancel').onclick = m.close;
    m.el.querySelector('#iv-save').onclick = async () => {
      const email = m.el.querySelector('#iv-email').value.trim();
      const role = m.el.querySelector('#iv-role').value;
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return toast('أدخل بريداً إلكترونياً صحيحاً', { type: 'warn' });
      const done = btnBusy(m.el.querySelector('#iv-save'));
      try {
        await DB.checkPlanLimit('users');
        const row = await DB.invites.create({ email, role });
        invites = await DB.invites.list().catch(() => invites);
        DB.audit('member_invited', 'workspace_invite', row.id);
        m.close(); render();
        openModal({
          title: 'تم إنشاء الدعوة', sub: 'انسخ الرابط وشاركه مع المدعو — صالح 7 أيام', size: 'sm',
          body: `<div class="field"><input class="input mono" dir="ltr" readonly value="${esc(inviteLink(row.token))}"></div>`,
          actions: `<button class="btn btn-primary" id="iv-copy">نسخ الرابط</button>`
        }).el.querySelector('#iv-copy').onclick = function () {
          navigator.clipboard?.writeText(inviteLink(row.token)).then(() => toast('تم نسخ رابط الدعوة', { type: 'ok' }));
          this.closest('.modal-back')?.remove(); document.body.style.overflow = '';
        };
      } catch (e) { toast(e.message, { type: 'err' }); }
      done();
    };
  };
  window.copyInviteLink = (token, btn) => {
    navigator.clipboard?.writeText(inviteLink(token)).then(() => toast('تم نسخ رابط الدعوة', { type: 'ok' }));
  };
  window.revokeInvite = (id) => confirmDialog({
    message: 'إلغاء هذه الدعوة؟ لن يستطيع المدعو استخدام رابطها بعد الآن.', confirmText: 'إلغاء الدعوة',
    onConfirm: async () => {
      try { await DB.invites.revoke(id); invites = await DB.invites.list().catch(() => invites); toast('تم إلغاء الدعوة', { type: 'ok' }); render(); }
      catch (e) { toast(e.message, { type: 'err' }); }
    }
  });
  window.sendReset = async (btn) => {
    const done = btnBusy(btn, 'جارٍ الإرسال…');
    try { await Auth.sendReset(S.user.email); toast('أُرسل رابط تغيير كلمة المرور إلى بريدك', { type: 'ok' }); }
    catch (e) { toast(e.message, { type: 'err' }); }
    done();
  };
  render();
})();
