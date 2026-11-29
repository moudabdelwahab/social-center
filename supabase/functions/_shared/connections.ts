// ============================================================
// _shared/connections.ts — العثور على اتصال Meta وفك تشفير رمزه.
// meta_connections.pages مصفوفة JSONB تحوي كل صفحة مع
// access_token_enc المشفر (بعد إصلاح التشفير) أو access_token
// plaintext القديم (توافق رجعي — يُعاد حفظه مشفراً عند التجديد).
// ============================================================
import { adminClient } from './meta.ts';
import { decryptToken } from './crypto.ts';

export type PageEntry = {
  id: string;
  name?: string;
  // رمز الصفحة مشفر دائماً (access_token_enc). لا يوجد حقل plaintext:
  // جدول meta_connections لم يوجد أصلاً قبل هذا الإصلاح، فلا صفوف
  // قديمة برموز plaintext تستدعي توافقاً رجعياً هنا.
  access_token_enc?: string;
  instagram?: { id: string; username?: string | null } | null;
  [k: string]: unknown;
};

export type MetaConnection = {
  id: string;
  workspace_id: string;
  meta_user_id: string;
  user_token_enc?: string | null;
  pages: PageEntry[];
  ad_accounts?: unknown[];
  scopes?: string[];
  status?: string;
  token_expires_at?: string | null;
  // ختم آخر محاولة تجديد (لمنع إعادة المحاولة كل 5 دقائق عند
  // الفشل) + تواريخ الصف — تُستخدم عند غياب token_expires_at.
  token_refresh_attempted_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
};

/** كل اتصالات مساحة العمل (service-role). */
export async function listConnections(workspaceId: string): Promise<MetaConnection[]> {
  const admin = adminClient();
  const { data, error } = await admin.from('meta_connections')
    .select('*').eq('workspace_id', workspaceId);
  if (error) throw new Error('connections_load_failed: ' + error.code);
  return (data ?? []) as MetaConnection[];
}

/** فك تشفير رمز مستخدم الاتصال. */
export async function userToken(conn: MetaConnection): Promise<string> {
  const stored = conn.user_token_enc ?? '';
  if (!stored) throw new Error('missing_user_token');
  return await decryptToken(stored);
}

/**
 * رمز صفحة بعينها (external_id = معرّف الصفحة). يعيد أيضاً بيانات
 * الصفحة وحساب إنستغرام المرتبط بها إن وجد.
 */
export async function pageToken(
  workspaceId: string,
  externalId: string,
): Promise<{ conn: MetaConnection; page: PageEntry; token: string }> {
  for (const conn of await listConnections(workspaceId)) {
    const page = (conn.pages ?? []).find((p) => String(p.id) === String(externalId));
    if (!page) continue;
    const stored = page.access_token_enc ?? '';
    if (!stored) throw new Error('missing_page_token');
    return { conn, page, token: await decryptToken(stored) };
  }
  throw new Error('page_not_connected');
}

/** رمز حساب إنستغرام: رمزه هو رمز الصفحة المرتبطة به. */
export async function instagramToken(
  workspaceId: string,
  igId: string,
): Promise<{ conn: MetaConnection; page: PageEntry; token: string }> {
  for (const conn of await listConnections(workspaceId)) {
    const page = (conn.pages ?? []).find((p) => p.instagram && String(p.instagram.id) === String(igId));
    if (!page) continue;
    const stored = page.access_token_enc ?? '';
    if (!stored) throw new Error('missing_page_token');
    return { conn, page, token: await decryptToken(stored) };
  }
  throw new Error('instagram_not_connected');
}

/** أعد حفظ مصفوفة pages بعد تعديلها (مثلاً إعادة تشفير رمز plaintext). */
export async function savePages(connId: string, pages: PageEntry[]): Promise<void> {
  const admin = adminClient();
  const { error } = await admin.from('meta_connections')
    .update({ pages, updated_at: new Date().toISOString() }).eq('id', connId);
  if (error) throw new Error('pages_save_failed: ' + error.code);
}
