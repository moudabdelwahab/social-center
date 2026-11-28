'use strict';
/* ============================================================
   inbox.js — البريد الوارد: رسائل وتعليقات واردة من Meta.
   تُملأ من جدول inbox_messages الذي يكتب فيه meta-webhook
   (تحقق التوقيع أولاً). القراءة فقط في هذه النسخة: الرد على
   الرسائل من هنا يتطلب صلاحيات pages_messaging و endpoint رد
   — مؤجل وموثق في README. تحديد كمقروء يعمل.
   ============================================================ */
(async function () {
  await new Promise(r => document.addEventListener('scc:ready', r, { once: true }));
  const root = document.getElementById('inbox-root');
  if (!root) return;
  let kind = '', cache = [];

  const KIND_LABEL = { message: 'رسالة', comment: 'تعليق', post: 'منشور', event: 'حدث' };

  async function render() {
    root.innerHTML = '<div class="skeleton" style="min-height:280px"></div>';
    try { cache = await DB.inbox.list(); }
    catch (e) { toast(e.message, { type: 'err' }); return; }
    const rows = cache.filter(m => !kind || m.kind === kind);
    const unread = cache.filter(m => !m.read_at).length;
    root.innerHTML = `
      <div class="between mb-2 wrap">
        <div class="chips">
          <span class="chip ${!kind ? 'active' : ''}" onclick="inboxFilter('')">الكل <span class="n num">${cache.length}</span></span>
          ${Object.entries(KIND_LABEL).map(([k, t]) => `<span class="chip ${kind === k ? 'active' : ''}" onclick="inboxFilter('${k}')">${t} <span class="n num">${cache.filter(m => m.kind === k).length}</span></span>`).join('')}
        </div>
        <span class="small muted">${unread ? `غير مقروء: ${unread}` : 'كل الرسائل مقروءة'}</span>
      </div>
      ${rows.length ? `<div class="mini-list">${rows.map(m => `
        <div class="mini-row ${m.read_at ? '' : 'is-unread'}" onclick="inboxOpen(${m.id})" style="cursor:pointer;align-items:flex-start">
          <span class="lr-ico sc-brand">${icon(m.kind === 'message' || m.kind === 'comment' ? 'message' : 'file', 15)}</span>
          <div class="grow">
            <div class="lr-title">${esc(m.sender_name || m.sender_id || 'مستخدم Meta')} <span class="badge bg-gray">${KIND_LABEL[m.kind] || m.kind}</span> <span class="tiny muted">${esc(PLATFORMS[m.platform]?.name || m.platform)}</span></div>
            <div class="lr-sub">${esc(m.body || '—')}</div>
            <div class="tiny muted">${timeAgo(m.created_at)} · الصفحة <span class="mono">${esc(m.external_id)}</span></div>
          </div>
          ${m.read_at ? '' : '<span class="unread-dot"></span>'}
        </div>`).join('')}</div>`
      : emptyState('inbox', 'لا رسائل واردة بعد', 'عند وصول تعليقات أو رسائل لصفحاتك المربوطة ستظهر هنا — يتطلب ذلك نشر دالة meta-webhook وتسجيلها كـ Callback URL في لوحة Meta.')}
      <div class="form-hint mt-2">${icon('info', 12)} الرد من هنا غير متاح بعد — يتطلب endpoint رد بصلاحية pages_messaging (موثق في README كنطاق مؤجل).</div>`;
  }

  window.inboxFilter = (v) => { kind = v; render(); };
  window.inboxOpen = async (id) => {
    const m = cache.find(x => x.id === id);
    if (!m) return;
    if (!m.read_at) { try { await DB.inbox.markRead(id); } catch {} m.read_at = new Date().toISOString(); render(); }
    openModal({
      title: KIND_LABEL[m.kind] || 'رسالة',
      sub: `${esc(m.sender_name || m.sender_id || '')} · ${timeAgo(m.created_at)}`,
      size: 'sm',
      body: `<p style="line-height:2">${esc(m.body || '—')}</p>
        <div class="form-hint mt-2">المنصة: ${esc(PLATFORMS[m.platform]?.name || m.platform)} · الصفحة: <span class="mono">${esc(m.external_id)}</span></div>`,
      actions: `<button class="btn btn-primary" id="ib-ok">تم</button>`
    }).el.querySelector('#ib-ok').onclick = function () { this.closest('.modal-back')?.remove(); document.body.style.overflow = ''; };
  };

  DB.subscribe('inbox_messages', () => render());
  render();
})();
