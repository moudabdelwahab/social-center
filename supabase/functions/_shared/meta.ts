// ============================================================
// _shared/meta.ts — أدوات مشتركة لدوال Meta: عميل Supabase الإداري،
// استدعاءات Graph الآمنة (بلا تسجيل رموز)، التحقق من توقيع
// Webhook (X-Hub-Signature-256) وفك signed_request.
// ============================================================
import { createClient } from 'jsr:@supabase/supabase-js@2';

export const GRAPH = 'https://graph.facebook.com/v26.0';

export function adminClient() {
  const url = Deno.env.get('SUPABASE_URL') ?? '';
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (!url || !key) throw new Error('supabase service credentials are not set');
  return createClient(url, key, { auth: { persistSession: false } });
}

export function appCreds(): { appId: string; appSecret: string } {
  const appId = Deno.env.get('META_APP_ID') ?? '';
  const appSecret = Deno.env.get('META_APP_SECRET') ?? '';
  if (!appId || !appSecret) throw new Error('META_APP_ID / META_APP_SECRET are not set');
  return { appId, appSecret };
}

export type MetaErr = Error & { status?: number; code?: number; subcode?: number; mtype?: string; fbtrace?: string };

export function logMeta(fn: string, stage: string, status: number, data: unknown) {
  const e = (data as { error?: Record<string, unknown> } | null)?.error ?? {};
  console.error(`[${fn}] meta_error ` + JSON.stringify({
    stage, http_status: status,
    meta_code: e.code ?? null, meta_subcode: e.error_subcode ?? null,
    meta_type: e.type ?? null, meta_message: e.message ?? null,
    fbtrace_id: e.fbtrace_id ?? null,
  }));
}

export function metaError(fn: string, stage: string, status: number, data: unknown): MetaErr {
  const e = (data as { error?: Record<string, unknown> } | null)?.error ?? {};
  const err = new Error(String(e.message ?? `graph_http_${status}`)) as MetaErr;
  err.status = status;
  err.code = e.code as number | undefined;
  err.subcode = e.error_subcode as number | undefined;
  err.mtype = e.type as string | undefined;
  err.fbtrace = e.fbtrace_id as string | undefined;
  err.name = `MetaError(${stage})`;
  return err;
}

/** GET على Graph — لا يسجّل URL أبداً (قد يحمل الرمز). */
export async function graphGet(fn: string, stage: string, path: string, params: Record<string, string>) {
  const res = await fetch(`${GRAPH}${path}?${new URLSearchParams(params)}`);
  const data = await res.json().catch(() => null);
  if (!res.ok || (data as { error?: unknown } | null)?.error) {
    logMeta(fn, stage, res.status, data);
    throw metaError(fn, stage, res.status, data);
  }
  return data;
}

/** POST form-encoded على Graph. */
export async function graphPost(fn: string, stage: string, path: string, body: Record<string, string>) {
  const res = await fetch(`${GRAPH}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || (data as { error?: unknown } | null)?.error) {
    logMeta(fn, stage, res.status, data);
    throw metaError(fn, stage, res.status, data);
  }
  return data;
}

/** DELETE على Graph (مثال: إبطال صلاحيات /me/permissions). */
export async function graphDelete(fn: string, stage: string, path: string, params: Record<string, string>) {
  const res = await fetch(`${GRAPH}${path}?${new URLSearchParams(params)}`, { method: 'DELETE' });
  const data = await res.json().catch(() => null);
  if (!res.ok || (data as { error?: unknown } | null)?.error) {
    logMeta(fn, stage, res.status, data);
    throw metaError(fn, stage, res.status, data);
  }
  return data;
}

/** مقارنة ثابتة الزمن لتوقيعي HMAC hex. */
export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function hmacSha256Hex(secret: string, payload: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const data = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
  const sig = await crypto.subtle.sign('HMAC', key, data.buffer as ArrayBuffer);
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** التحقق من X-Hub-Signature-256 على جسم Webhook الخام. */
export async function verifyWebhookSignature(appSecret: string, rawBody: Uint8Array, header: string | null): Promise<boolean> {
  if (!header?.startsWith('sha256=')) return false;
  const expected = await hmacSha256Hex(appSecret, rawBody);
  return timingSafeEqualHex(expected, header.slice('sha256='.length).toLowerCase());
}

function base64UrlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/**
 * فك signed_request من Meta والتحقق من توقيعه.
 * يعيد الحمولة أو null عند أي فشل. لا يرمي.
 */
export async function parseSignedRequest(appSecret: string, signedRequest: string): Promise<Record<string, unknown> | null> {
  try {
    const [sigB64, payloadB64] = signedRequest.split('.');
    if (!sigB64 || !payloadB64) return null;
    const expected = await hmacSha256Hex(appSecret, payloadB64);
    const actual = [...base64UrlDecode(sigB64)].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (!timingSafeEqualHex(expected, actual)) return null;
    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadB64))) as Record<string, unknown>;
    if (payload.algorithm !== 'HMAC-SHA256') return null;
    return payload;
  } catch {
    return null;
  }
}

/** مصادقة مستخدم Supabase من JWT — للمحميات بـ verify_jwt=true. */
export async function requireUser(req: Request): Promise<{ id: string } | null> {
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  try {
    const { data, error } = await adminClient().auth.getUser(token);
    if (error || !data?.user) return null;
    return { id: data.user.id };
  } catch {
    return null;
  }
}
