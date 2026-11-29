'use strict';
/* accept-invite.js — قبول دعوة فريق عبر رابط (token).
   يتطلب تسجيل الدخول أولاً (app.js يحرس الجلسة). الدعوة تُقرأ
   بشرط تطابق البريد مع بريد المتصل (سياسة p_inv_sel)، والقبول
   يدرج العضو بالدور المدعو (سياسة p_wm_ins تتحقق من الدعوة). */
(async function () {
  await new Promise(r => document.addEventListener('scc:ready', r, { once: true }));
  const root = document.getElementById('invite-root');
  if (!root) return;
  const token = new URLSearchParams(location.search).get('token') || '';

  const card = (inner) => { root.innerHTML = `<div class="card" style="max-width:560px;margin:32px auto">${inner}</div>`; };

  if (!token) {
    card(`<div class="card-title mb-2">${icon('x', 17)} رابط دعوة غير صالح</div>
      <p class="muted">الرابط لا يحمل رمز دعوة. اطلب رابطاً جديداً من مدير مساحة العمل.</p>
      <a class="btn btn-primary" href="dashboard.html">العودة للوحة</a>`);
    return;
  }

  let invite = null;
  try {
    invite = await DB.invites.getByToken(token);
  } catch (e) {
    card(`<div class="card-title mb-2">${icon('x', 17)} تعذّر تحميل الدعوة</div>
      <p class="muted">${esc(e.message)}</p>
      <a class="btn btn-primary" href="dashboard.html">العودة للوحة</a>`);
    return;
  }
  if (!invite) {
    card(`<div class="card-title mb-2">${icon('x', 17)} الدعوة غير موجودة</div>
      <p class="muted">ربما أُلغيت الدعوة، أو أنها موجَّهة لبريد آخر غير بريدك الحالي (${esc(S.user?.email || '')}). سجّل الدخول بالبريد المدعو وحاول مجدداً.</p>
      <a class="btn btn-primary" href="dashboard.html">العودة للوحة</a>`);
    return;
  }
  const expired = invite.status !== 'pending' || new Date(invite.expires_at) < new Date();
  if (expired) {
    const why = invite.status === 'accepted' ? 'قُبلت هذه الدعوة بالفعل' : invite.status === 'revoked' ? 'أُلغيت هذه الدعوة' : 'انتهت صلاحية هذه الدعوة';
    card(`<div class="card-title mb-2">${icon('info', 17)} ${why}</div>
      <p class="muted">اطلب دعوة جديدة من مدير مساحة العمل إن أردت الانضمام.</p>
      <a class="btn btn-primary" href="dashboard.html">العودة للوحة</a>`);
    return;
  }
  // إن كانت الدعوة لمساحة العمل الحالية للمستخدم فهو عضو فيها أصلاً
  // (تحميل السياق لا ينجح إلا لعضو).
  const already = S.workspace && S.workspace.id === invite.workspace_id;
  if (already) {
    card(`<div class="card-title mb-2">${icon('check', 17)} أنت عضو بالفعل</div>
      <p class="muted">أنت عضو في مساحة «${esc(invite.workspace_name || '')}» — لا حاجة لقبول الدعوة.</p>
      <a class="btn btn-primary" href="dashboard.html">العودة للوحة</a>`);
    return;
  }

  card(`<div class="card-title mb-2">${icon('users', 17)} دعوة للانضمام</div>
    <p>دُعيتَ للانضمام إلى مساحة العمل <b>«${esc(invite.workspace_name || '')}»</b> بدور <b>${ROLE_NAMES[invite.role] || invite.role}</b>.</p>
    <p class="muted small">الدعوة موجَّهة إلى ${esc(invite.email)} — وأنت مسجَّل بهذا البريد. تنتهي في ${fmtDate(invite.expires_at)}.</p>
    <button class="btn btn-primary" id="iv-accept">قبول الدعوة والانضمام</button>
    <a class="btn btn-ghost" href="dashboard.html">تجاهل</a>`);
  document.getElementById('iv-accept').onclick = async (ev) => {
    const done = btnBusy(ev.currentTarget);
    try {
      await DB.invites.accept(invite);
      DB.audit('member_invite_accepted', 'workspace', invite.workspace_id);
      card(`<div class="card-title mb-2">${icon('check', 17)} تم انضمامك بنجاح</div>
        <p class="muted">أصبحت عضواً في «${esc(invite.workspace_name || '')}» بدور ${ROLE_NAMES[invite.role] || invite.role}.</p>
        <a class="btn btn-primary" href="dashboard.html">فتح اللوحة</a>`);
    } catch (e) { toast(e.message, { type: 'err' }); }
    done();
  };
})();
