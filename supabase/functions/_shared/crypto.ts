// ============================================================
// _shared/crypto.ts — تشفير رموز Meta قبل تخزينها (AES-256-GCM).
// المفتاح من متغير البيئة META_TOKEN_ENCRYPTION_KEY فقط:
//   - إما 32 بايت base64، أو أي سلسلة تُشتق منها SHA-256.
// لا يوجد أي مفتاح افتراضي/مضمّن — غياب المتغير = خطأ صريح عند
// أول استخدام، حتى لا تُحفظ رموز plaintext بصمت.
// الصيغة المخزنة: "v1:" + base64(iv 12B || ciphertext || tag 16B)
// ============================================================

async function deriveKey(): Promise<CryptoKey> {
  const raw = Deno.env.get('META_TOKEN_ENCRYPTION_KEY') ?? '';
  if (!raw) throw new Error('META_TOKEN_ENCRYPTION_KEY is not set');
  let bytes: Uint8Array;
  try {
    // محاولة base64 أولاً (32 بايت)
    const decoded = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
    bytes = decoded.length === 32 ? decoded : await sha256(raw);
  } catch {
    bytes = await sha256(raw);
  }
  return await crypto.subtle.importKey('raw', bytes.buffer as ArrayBuffer, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function sha256(text: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return new Uint8Array(digest);
}

export async function encryptToken(plaintext: string): Promise<string> {
  if (!plaintext) return plaintext;
  const key = await deriveKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    key,
    new TextEncoder().encode(plaintext),
  );
  const combined = new Uint8Array(12 + ct.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ct), 12);
  let bin = '';
  for (const b of combined) bin += String.fromCharCode(b);
  return 'v1:' + btoa(bin);
}

export async function decryptToken(stored: string | null | undefined): Promise<string> {
  if (!stored) return '';
  // توافق رجعي: قيم قديمة غير مشفرة (من قبل هذا الإصلاح) تُعاد كما هي
  // ليتمكن الـWorker من تجديدها ثم إعادة حفظها مشفرة. تُسجَّل كتحذير
  // في سجل الدالة المستدعية، ولا تُستخدم كذريعة للاحتفاظ بـplaintext.
  if (!stored.startsWith('v1:')) return stored;
  const key = await deriveKey();
  const bin = atob(stored.slice(3));
  const combined = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const iv = combined.slice(0, 12);
  const ct = combined.slice(12);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: iv.buffer as ArrayBuffer },
    key,
    ct.buffer as ArrayBuffer,
  );
  return new TextDecoder().decode(pt);
}

/** هل القيمة المخزنة مشفرة فعلاً؟ */
export function isEncrypted(stored: string | null | undefined): boolean {
  return !!stored && stored.startsWith('v1:');
}
