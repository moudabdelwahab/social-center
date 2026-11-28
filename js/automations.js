'use strict';
/* automations.js — قواعد أتمتة النشر بالذكاء الاصطناعي:
   توليد دوري لمنشور عبر مزود LLM ثم حفظه مسودة أو نشره
   تلقائياً حسب وضع القاعدة. التنفيذ الفعلي يتم في الـWorker
   (meta-worker) كل 5 دقائق. */
(async function () {
  await new Promise(r => document.addEventListener('scc:ready', r, { once: true }));
  const root = document.getElementById('automations-root');
  if (!root) return;
  let rules = [], providers = [], accs = [], scheds = [];
  const DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

  /* نفس خوارزمية computeNextRun في supabase/functions/_shared/ai.ts:
     الموعد التالي لقاعدة من جدولها (الأيام 0=الأحد … 6=السبت). */
  function computeNextRun(time, days, from = new Date()) {
    const [hh, mm] = String(time).split(':').map(Number);
    if (!Number.isFinite(hh) || !days.length) return null;
    const sorted = [...new Set(days.filter(d => d >= 0 && d <= 6))].sort((a, b) => a - b);
    for (let add = 0; add < 8; add++) {
      const d = new Date(from); d.setDate(d.getDate() + add);
      if (!sorted.includes(d.getDay())) continue;
      d.setHours(hh, mm || 0, 0, 0);
      if (d.getTime() > from.getTime()) return d.toISOString();
    }
    return null;
  }

  async function render() {
    root.innerHTML = '<div class="skeleton" style="min-height:280px"></div>';
    try {
      [rules, providers, accs, scheds] = await Promise.all([DB.ai.rules.list(), DB.ai.providers.list().catch(() => []), DB.accounts.list(), DB.recurring.list().catch(() => [])]);
    } catch (e) { toast(e.message, { type: 'err' }); return; }
    root.innerHTML = `
      <div class="between mb-2 wrap">
        <div class="muted small">قواعد دورية تولّد منشوراً بالذكاء الاصطناعي وتنشره (أو تحفظه مسودة) — ينفذها الـWorker كل 5 دقائق.</div>
        ${can('editor') ? `<button class="btn btn-primary" onclick="openRuleForm()">${icon('plus', 15)} قاعدة جديدة</button>` : ''}
      </div>
      <div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(340px,1fr))">
        ${rules.map(r => `
          <div class="card hoverable">
            <div class="between"><span class="badge ${r.active ? 'bg-green' : 'bg-gray'}">${r.active ? 'نشطة' : 'موقوفة'}</span>
              <span class="tiny muted">${timeAgo(r.created_at)}</span></div>
            <div style="font-weight:700;margin:6px 0">${esc(r.name)}</div>
            <div class="small muted">${esc(r.prompt_template.length > 120 ? r.prompt_template.slice(0, 120) + '…' : r.prompt_template)}</div>
            <div class="pc-meta">
              <span>${icon('zap', 12)} ${esc(r.ai_providers?.name || 'بلا مزود')}</span>
              <span>${icon('clock', 12)} ${esc(String(r.schedule_time).slice(0, 5))} · ${(r.schedule_days || []).map(d => DAYS[d]).join('، ')}</span>
              <span>${r.mode === 'auto_publish' ? 'نشر تلقائي' : 'مسودة للمراجعة'}</span>
            </div>
            <div class="pc-meta">
              <span>${icon('calendar', 12)} التشغيل التالي: ${r.next_run_at ? fmtDateTime(r.next_run_at) : '—'}</span>
              ${r.last_run_at ? `<span>آخر تشغيل: ${fmtDateTime(r.last_run_at)}</span>` : ''}
            </div>
            <div class="pc-foot">
              ${can('editor') ? `
                <button class="btn btn-ghost btn-xs" onclick="runRuleNow('${r.id}', this)">${icon('play', 12)} تشغيل الآن</button>
                <button class="btn btn-ghost btn-xs" onclick="toggleRule('${r.id}', ${r.active})">${r.active ? 'إيقاف' : 'تفعيل'}</button>
                <button class="btn btn-ghost btn-xs" onclick="openRuleForm('${r.id}')">${icon('edit', 12)} تعديل</button>
                <div class="grow"></div>
                <button class="btn btn-danger btn-xs" onclick="deleteRule('${r.id}')">${icon('trash', 12)}</button>` : ''}
            </div>
          </div>`).join('') || emptyState('zap', 'لا قواعد أتمتة بعد', 'أنشئ قاعدة ليولّد الذكاء الاصطناعي منشوراتك وينشرها تلقائياً', can('editor') ? `<button class="btn btn-primary" onclick="openRuleForm()">${icon('plus', 15)} قاعدة جديدة</button>` : '')}
      </div>
      <h3 class="mt-3 mb-2">البوستات المتكررة</h3>
      <div class="muted small mb-2">بوستات كتبتها بنفسك وتُنشر تلقائياً في مواعيدها — تُدار أيضاً من نافذة جدولة البوست في صفحة المحتوى.</div>
      <div class="grid" style="grid-template-columns:repeat(auto-fill,minmax(340px,1fr))">
        ${scheds.map(s => {
          const post = s.posts || {};
          const names = (s.account_ids || []).map(a => accs.find(x => x.id === a)?.name || '—').join('، ');
          const endTxt = s.max_occurrences ? ` · حتى ${s.max_occurrences} مرات` : (s.ends_at ? ` · حتى ${fmtDateTime(s.ends_at)}` : '');
          return `
          <div class="card hoverable">
            <div class="between"><span class="badge ${s.active ? 'bg-green' : 'bg-gray'}">${s.active ? 'نشط' : 'موقوف'}</span>
              <span class="tiny muted">${timeAgo(s.created_at)}</span></div>
            <div class="pc-content" style="margin:6px 0">${esc((post.content || '').length > 120 ? post.content.slice(0, 120) + '…' : (post.content || '—'))}</div>
            <div class="pc-meta">
              <span>${icon('users', 12)} ${esc(names || 'بلا حسابات')}</span>
              <span>${icon('clock', 12)} ${esc(String(s.schedule_time).slice(0, 5))} · ${(s.schedule_days || []).map(d => DAYS[d]).join('، ')}</span>
            </div>
            <div class="pc-meta">
              <span>${icon('calendar', 12)} التشغيل التالي: ${s.next_run_at ? fmtDateTime(s.next_run_at) : '—'}</span>
              <span>نُشر ${s.occurrences || 0} مرة${endTxt}</span>
            </div>
            <div class="pc-foot">
              ${can('editor') ? `
                <button class="btn btn-ghost btn-xs" onclick="runRecurringNow('${s.id}', this)">${icon('play', 12)} تشغيل الآن</button>
                <button class="btn btn-ghost btn-xs" onclick="toggleRecurring('${s.id}', ${s.active})">${s.active ? 'إيقاف' : 'تفعيل'}</button>
                <div class="grow"></div>
                <button class="btn btn-danger btn-xs" onclick="cancelRecurring('${s.id}')">إلغاء</button>` : ''}
            </div>
          </div>`;
        }).join('') || emptyState('sync', 'لا بوستات متكررة بعد', 'من صفحة المحتوى: جدولة بوست وفعّل «النشر المتكرر»', `<a class="btn btn-primary" href="content.html">إلى المحتوى</a>`)}
      </div>
      <div class="form-hint mt-2">${icon('info', 12)} التشغيل التلقائي يتم عبر الـWorker كل 5 دقائق. النشر الفعلي يتطلب حسابات Meta مربوطة برموز صالحة.</div>`;
  }

  window.openRuleForm = (id) => {
    const r = id ? rules.find(x => x.id === id) : null;
    const days = new Set(r?.schedule_days ?? [0, 1, 2, 3, 4, 5, 6]);
    const selAccs = new Set(r?.account_ids || []);
    const m = openModal({
      title: r ? 'تعديل قاعدة الأتمتة' : 'قاعدة أتمتة جديدة', size: 'lg',
      body: `
        <div class="form-row">
          <div class="field"><label>اسم القاعدة <span class="req">*</span></label>
            <input class="input" id="rf-name" value="${esc(r?.name || '')}" placeholder="مثال: منشور يومي"></div>
          <div class="field"><label>المزود <span class="req">*</span></label>
            <select class="select" id="rf-provider">
              <option value="">اختر مزوداً…</option>
              ${providers.map(p => `<option value="${p.id}" ${r?.provider_id === p.id ? 'selected' : ''}>${esc(p.name)} · ${esc(p.model)}</option>`).join('')}
            </select>
            ${providers.length ? '' : '<div class="form-hint">لا مزودين — أضف واحداً من الإعدادات أولاً.</div>'}
          </div>
        </div>
        <div class="field"><label>قالب موضوع المنشور <span class="req">*</span></label>
          <textarea class="textarea" id="rf-prompt" rows="3" placeholder="مثال: منشور عن فوائد منتجنا الجديد للعملاء">${esc(r?.prompt_template || '')}</textarea></div>
        <div class="form-row">
          <div class="field"><label>النبرة</label><select class="select" id="rf-tone">
            ${['ودودة', 'رسمية', 'تسويقية', 'مرحة'].map(t => `<option ${r?.tone === t ? 'selected' : ''}>${t}</option>`).join('')}</select></div>
          <div class="field"><label>المنصة</label><select class="select" id="rf-platform">
            <option value="meta" ${r?.platform !== 'instagram' ? 'selected' : ''}>فيسبوك</option>
            <option value="instagram" ${r?.platform === 'instagram' ? 'selected' : ''}>إنستغرام</option></select></div>
          <div class="field"><label>الوضع</label><select class="select" id="rf-mode">
            <option value="draft" ${r?.mode !== 'auto_publish' ? 'selected' : ''}>مسودة للمراجعة</option>
            <option value="auto_publish" ${r?.mode === 'auto_publish' ? 'selected' : ''}>نشر تلقائي</option></select></div>
        </div>
        <div class="form-row">
          <div class="field"><label>وقت التشغيل <span class="req">*</span></label>
            <input class="input" id="rf-time" type="time" value="${esc(String(r?.schedule_time || '18:00').slice(0, 5))}"></div>
          <div class="field"><label>أيام الأسبوع</label>
            <div class="check-list" style="display:flex;flex-wrap:wrap;gap:4px">${DAYS.map((d, i) => `
              <label class="check-item" style="flex:1 1 auto"><input type="checkbox" data-day="${i}" ${days.has(i) ? 'checked' : ''}>${d}</label>`).join('')}
            </div></div>
        </div>
        <div class="field"><label>الحسابات المستهدفة (للنشر التلقائي)</label>
          <div class="check-list" style="max-height:150px">${accs.map(a => `
            <label class="check-item"><input type="checkbox" data-aid="${a.id}" ${selAccs.has(a.id) ? 'checked' : ''}>${accAvatar(a, 26)}<span class="grow truncate">${esc(a.name)}</span><span class="tiny muted">${PLATFORMS[a.platform]?.name}</span></label>`).join('') || '<div class="muted small" style="padding:8px">لا حسابات — اربط حسابًا أولًا</div>'}
          </div></div>`,
      actions: `<button class="btn btn-primary" id="rf-save">${r ? 'حفظ التعديلات' : 'إنشاء القاعدة'}</button><button class="btn btn-ghost" id="rf-cancel">إلغاء</button>`
    });
    m.el.querySelector('#rf-cancel').onclick = m.close;
    m.el.querySelector('#rf-save').onclick = async () => {
      const name = m.el.querySelector('#rf-name').value.trim();
      const providerId = m.el.querySelector('#rf-provider').value || null;
      const prompt = m.el.querySelector('#rf-prompt').value.trim();
      const time = m.el.querySelector('#rf-time').value;
      const daysArr = [...m.el.querySelectorAll('[data-day]:checked')].map(x => Number(x.dataset.day));
      const accountIds = [...m.el.querySelectorAll('[data-aid]:checked')].map(x => x.dataset.aid);
      if (!name || !providerId || !prompt) return toast('الاسم والمزود وقالب الموضوع مطلوبة', { type: 'warn' });
      if (!time) return toast('حدّد وقت التشغيل', { type: 'warn' });
      if (!daysArr.length) return toast('اختر يوماً واحداً على الأقل', { type: 'warn' });
      const mode = m.el.querySelector('#rf-mode').value;
      if (mode === 'auto_publish' && !accountIds.length) return toast('النشر التلقائي يتطلب حساباً واحداً على الأقل', { type: 'warn' });
      const done = btnBusy(m.el.querySelector('#rf-save'));
      try {
        const patch = {
          name, provider_id: providerId, prompt_template: prompt,
          tone: m.el.querySelector('#rf-tone').value,
          platform: m.el.querySelector('#rf-platform').value,
          account_ids: accountIds, schedule_time: time, schedule_days: daysArr, mode,
          next_run_at: computeNextRun(time, daysArr),
        };
        if (r) await DB.ai.rules.update(id, patch);
        else await DB.ai.rules.create(patch);
        m.close(); toast(r ? 'تم حفظ القاعدة' : 'تم إنشاء القاعدة', { type: 'ok' }); render();
      } catch (e) { toast(e.message, { type: 'err' }); }
      done();
    };
  };

  window.runRuleNow = async (id, btn) => {
    const done = btn ? btnBusy(btn, 'جارٍ الإنشاء…') : () => {};
    try {
      await DB.ai.runRuleNow(id);
      toast('أُنشئت مهمة التوليد', { body: 'ينفذها الـWorker خلال دقائق — أو شغّله الآن من صفحة العمليات.', type: 'ok', duration: 5000 });
    } catch (e) { toast(e.message, { type: 'err' }); }
    done();
  };
  window.toggleRule = async (id, active) => {
    try {
      await DB.ai.rules.update(id, { active: !active });
      toast(!active ? 'تم تفعيل القاعدة' : 'تم إيقاف القاعدة', { type: 'ok' }); render();
    } catch (e) { toast(e.message, { type: 'err' }); }
  };
  window.deleteRule = (id) => confirmDialog({
    message: 'حذف هذه القاعدة نهائيًا؟', confirmText: 'حذف',
    onConfirm: async () => {
      try { await DB.ai.rules.remove(id); toast('تم حذف القاعدة', { type: 'ok' }); render(); }
      catch (e) { toast(e.message, { type: 'err' }); }
    }
  });

  /* ---------- البوستات المتكررة اليدوية ---------- */
  window.runRecurringNow = async (id, btn) => {
    const s = scheds.find(x => x.id === id);
    if (!s) return;
    const done = btn ? btnBusy(btn, 'جارٍ الإنشاء…') : () => {};
    try {
      const targets = (s.account_ids || []).filter(a => accs.some(x => x.id === a));
      if (!targets.length) { done(); return toast('لا حسابات صالحة لهذا الجدول', { type: 'warn' }); }
      await DB.jobs.bulkCreate(targets.map(a => ({
        post_id: s.post_id, campaign_id: null, account_id: a,
        action: 'publish_post', payload: { recurring_schedule_id: id }, run_at: new Date().toISOString(),
      })));
      toast('أُنشئت مهام النشر الآن', { body: 'ينفذها الـWorker خلال دقائق — أو شغّله الآن من صفحة العمليات.', type: 'ok', duration: 5000 });
    } catch (e) { toast(e.message, { type: 'err' }); }
    done();
  };
  window.toggleRecurring = async (id, active) => {
    try {
      await DB.recurring.update(id, { active: !active });
      toast(!active ? 'تم تفعيل الجدول' : 'تم إيقاف الجدول', { type: 'ok' }); render();
    } catch (e) { toast(e.message, { type: 'err' }); }
  };
  window.cancelRecurring = (id) => confirmDialog({
    message: 'إلغاء هذا الجدول المتكرر نهائيًا؟ ستُلغى مهام النشر المعلقة له.', confirmText: 'إلغاء الجدول',
    onConfirm: async () => {
      try {
        await DB.jobs.cancelForSchedule(id);
        await DB.recurring.remove(id);
        toast('تم إلغاء الجدول', { type: 'ok' }); render();
      } catch (e) { toast(e.message, { type: 'err' }); }
    }
  });
  render();
})();
