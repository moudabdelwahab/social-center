// ============================================================
// _shared/ai.ts — توليد نصوص بوستات عبر أي Gateway متوافق مع
// OpenAI (POST {base_url}/chat/completions): Vercel AI Gateway،
// Cloudflare AI Gateway، OpenRouter، LiteLLM، أو خادم خاص
// (مثل Hermes) مكشوف برابط عام. الموديل والمفتاح والرابط
// يقرأها الـWorker/الدوال من جدول ai_providers، والمفتاح
// يُفك تشفيره هنا فقط — لا يُسجَّل المفتاح أبداً في اللوغات،
// ولا يظهر في أي رسالة خطأ.
// الدوال الخالصة (buildPrompt / parseChatResponse /
// computeNextRun / normalizeBaseUrl) بلا اعتماديات Deno،
// وتُختبَر عقدها في tests/ai.test.cjs.
// ============================================================
import { adminClient } from './meta.ts';
import { decryptToken } from './crypto.ts';

export type AiProvider = {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
};

export type GenerateInput = {
  topic: string;
  tone?: string;
  platform?: string;
  language?: string;
};

/** إزالة الشرطات المائلة الزائدة من نهاية الرابط الأساسي. */
export function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

/** بناء رسالتي system/user لكتابة بوست سوشيال. */
export function buildPrompt(input: GenerateInput): { system: string; user: string } {
  const lang = input.language === 'en' ? 'en' : 'ar';
  const tone = (input.tone ?? '').trim() || (lang === 'en' ? 'friendly' : 'ودودة');
  // اسم المنصة بلغة الـ prompt نفسه ليكون متسقاً.
  const platform = (input.platform ?? 'meta') === 'instagram'
    ? (lang === 'en' ? 'Instagram' : 'إنستغرام')
    : (lang === 'en' ? 'Facebook' : 'فيسبوك');
  const system = lang === 'en'
    ? `You write short, engaging social media posts for ${platform} in a ${tone} tone. Reply with the post text only, then a line with 3-5 relevant hashtags. Keep it under 500 characters.`
    : `أنت كاتب محتوى سوشيال ميديا محترف. اكتب منشوراً قصيراً جذاباً لمنصة ${platform} بنبرة ${tone}. أعد نص المنشور فقط، ثم سطراً فيه 3-5 هاشتاغات مناسبة. لا تتجاوز 500 حرف.`;
  return { system, user: input.topic.trim() };
}

/** تحليل رد /chat/completions: نص المنشور + الهاشتاغات المستخرجة. */
export function parseChatResponse(data: unknown): { text: string; hashtags: string[] } {
  const choice = (data as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0];
  let content = choice?.message?.content ?? '';
  if (Array.isArray(content)) {
    content = content.map((p: { text?: unknown }) => String(p?.text ?? '')).join('');
  }
  content = String(content ?? '').trim();
  if (!content) throw new Error('ai_empty_response');
  const hashtags = [...content.matchAll(/#[\p{L}\p{N}_]+/gu)].map((m) => m[0]);
  return { text: content, hashtags };
}

/**
 * الموعد التالي لقاعدة: أول يوم من schedule_days يأتي بعد `from`
 * في وقت schedule_time. الأيام 0=الأحد … 6=السبت (كـ Date.getDay).
 * بلا أيام صالحة → null.
 */
export function computeNextRun(scheduleTime: string, days: number[], from = new Date()): string | null {
  const [hh, mm] = scheduleTime.split(':').map(Number);
  if (!Number.isFinite(hh)) return null;
  const sorted = [...new Set(days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
  if (!sorted.length) return null;
  for (let add = 0; add < 8; add++) {
    const d = new Date(from);
    d.setDate(d.getDate() + add);
    if (!sorted.includes(d.getDay())) continue;
    d.setHours(hh, mm || 0, 0, 0);
    if (d.getTime() > from.getTime()) return d.toISOString();
  }
  return null;
}

/** خطأ من المزود: status هو رمز HTTP الذي يعيده المستدعي. */
export class AiProviderError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.name = 'AiProviderError';
    this.status = status;
  }
}

/**
 * تحميل مزود مساحة العمل (المحدد، أو أول نشط) وفك تشفير مفتاحه.
 * بلا مزود → 'no_active_ai_provider' / 'ai_provider_not_found'،
 * وبلا مفتاح → 'ai_provider_key_missing'.
 */
export async function loadProvider(
  admin: ReturnType<typeof adminClient>,
  workspaceId: string,
  providerId?: string | null,
): Promise<AiProvider> {
  let row: Record<string, unknown> | null = null;
  if (providerId) {
    const { data } = await admin.from('ai_providers').select('*')
      .eq('id', providerId).eq('workspace_id', workspaceId).maybeSingle();
    row = data;
  } else {
    const { data } = await admin.from('ai_providers').select('*')
      .eq('workspace_id', workspaceId).eq('is_active', true)
      .order('created_at', { ascending: true }).limit(1).maybeSingle();
    row = data;
  }
  if (!row) throw new Error(providerId ? 'ai_provider_not_found' : 'no_active_ai_provider');
  const apiKey = await decryptToken(row.api_key_enc as string);
  if (!apiKey) throw new Error('ai_provider_key_missing');
  return {
    id: String(row.id),
    name: String(row.name),
    baseUrl: normalizeBaseUrl(String(row.base_url)),
    model: String(row.model),
    apiKey,
  };
}

/** استدعاء {base_url}/chat/completions — بلا تسجيل للمفتاح أبداً. */
export async function callChatCompletion(
  provider: AiProvider,
  input: GenerateInput,
): Promise<{ text: string; hashtags: string[] }> {
  const { system, user } = buildPrompt(input);
  let res: Response;
  try {
    res = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${provider.apiKey}`,
      },
      body: JSON.stringify({
        model: provider.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: 0.8,
        max_tokens: 600,
      }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new AiProviderError('ai_provider_unreachable', 502);
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = String(
      (data as { error?: { message?: unknown } } | null)?.error?.message ?? `provider_http_${res.status}`,
    ).slice(0, 300);
    throw new AiProviderError(`ai_provider_error: ${msg}`, 502);
  }
  return parseChatResponse(data);
}

/** توليد نص منشور: تحميل مزود مساحة العمل ثم استدعاؤه. */
export async function generatePostText(
  admin: ReturnType<typeof adminClient>,
  workspaceId: string,
  input: GenerateInput & { providerId?: string | null },
): Promise<{ text: string; hashtags: string[]; provider: string; model: string }> {
  const provider = await loadProvider(admin, workspaceId, input.providerId ?? null);
  const out = await callChatCompletion(provider, input);
  return { ...out, provider: provider.name, model: provider.model };
}
