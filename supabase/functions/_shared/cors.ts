// ============================================================
// _shared/cors.ts — ترويسات CORS المشتركة لكل الدوال.
// النمط منسوخ حرفياً من meta-oauth-start (المرجع الشغال):
//   - ALLOWED_ORIGIN من FRONTEND_URL أو 'https://social.md3.in'
//   - corsHeaders(req) تعيد ACAO فقط للـ origin المطابق
//     + Allow-Headers/Methods + Vary
//   - json(req, body, status) — كل الردود JSON تحمل الترويسات
//   - كل دالة ترد على OPTIONS بـ 204 قبل أي منطق.
// لماذا: الواجهة تستدعي الدوال بـ fetch مع Authorization،
// فيرسل المتصفح preflight OPTIONS؛ بلا رد 204 بترويسات CORS
// يمنع المتصفح الطلب أصلاً — خلل الفصل الجماعي 2026-11-28
// (كل الحسابات التسعة فشلت بـ "Failed to fetch" رغم أن الدوال
// نفسها شغالة: OPTIONS كان يرد 405 بلا أي ترويسة CORS).
// لا wildcard إطلاقاً — origin واحد مسموح.
// ============================================================

const ALLOWED_ORIGIN = Deno.env.get('FRONTEND_URL') ?? 'https://social.md3.in';

export function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('Origin') ?? '';
  // نعيد الـorigin المطابق فقط. أي origin آخر لا يحصل على
  // Access-Control-Allow-Origin إطلاقاً — المتصفح يرفض الاستجابة.
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
  if (origin === ALLOWED_ORIGIN) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

export const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), 'Content-Type': 'application/json; charset=utf-8' },
  });
