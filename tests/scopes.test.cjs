// اختبارات بلا Supabase حي: تمنع انحراف قائمة الصلاحيات بين
// meta-oauth-start و meta-oauth-callback (الخطأ الأصلي)، وتتحقق من
// الإصلاحات البنيوية (config.toml، الهجرة، CORS، نوع scopes).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

function extractScopes(src, varName) {
  // يلتقط مصفوفة SCOPES_LIST = [ 'a', 'b', ... ] من مصدر TS.
  const m = src.match(new RegExp(`${varName}\\s*=\\s*\\[([\\s\\S]*?)\\]`));
  assert.ok(m, `${varName} array not found`);
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

const startSrc = read('supabase/functions/meta-oauth-start/index.ts');
const callbackSrc = read('supabase/functions/meta-oauth-callback/index.ts');
const startScopes = extractScopes(startSrc, 'SCOPES_LIST');
const callbackScopes = extractScopes(callbackSrc, 'SCOPES_LIST');

test('start and callback request the same scopes', () => {
  assert.deepEqual(new Set(startScopes), new Set(callbackScopes));
});

test('scopes cover what the callback checks for page tasks', () => {
  // MODERATE/MESSAGING تُشتق من هذه الصلاحيات — غيابها كان يجعل
  // المهام مستحيلة رغم نجاح الربط.
  for (const s of ['pages_messaging', 'pages_manage_engagement', 'pages_read_user_content']) {
    assert.ok(startScopes.includes(s), `missing scope: ${s}`);
  }
});

test('scopes cover Instagram comments/messages + business management', () => {
  for (const s of ['instagram_manage_comments', 'instagram_manage_messages', 'business_management', 'pages_manage_metadata']) {
    assert.ok(startScopes.includes(s), `missing scope: ${s}`);
  }
});

test('whatsapp scope is intentionally NOT requested yet (needs separate WABA)', () => {
  assert.ok(!startScopes.includes('whatsapp_business_messaging'));
});

test('callback stores scopes as an array, never a string', () => {
  assert.match(callbackSrc, /scopes: grantedScopes\.length \? grantedScopes : SCOPES_LIST/);
  assert.match(callbackSrc, /const SCOPES_LIST = \[/);
});

test('oauth state insert sets expires_at explicitly', () => {
  assert.match(startSrc, /expires_at: expiresAt/);
  assert.match(startSrc, /Date\.now\(\) \+ 10 \* 60 \* 1000/);
});

test('CORS never echoes the fallback origin to non-matching origins', () => {
  assert.doesNotMatch(startSrc, /origin : ALLOWED/);
  assert.match(startSrc, /headers\['Access-Control-Allow-Origin'\] = origin/);
});

test('callback does not translate every Meta error into cancelled', () => {
  assert.match(callbackSrc, /metaError_ === 'access_denied'/);
  assert.match(callbackSrc, /reason: 'meta_error'/);
});

test('callback surfaces denied scopes to the frontend', () => {
  assert.match(callbackSrc, /denied_scopes: deniedScopes/);
});

test('callback refuses a fully-failed page discovery instead of fake-connected', () => {
  assert.match(callbackSrc, /accountsFailed/);
  assert.match(callbackSrc, /reason: 'graph_failed'/);
});

test('callback encrypts tokens before storing (no plaintext user_token column)', () => {
  assert.match(callbackSrc, /user_token_enc: encryptedUserToken/);
  assert.doesNotMatch(callbackSrc, /user_token: userToken/);
  assert.match(callbackSrc, /access_token_enc = await encryptToken/);
});

test('config.toml: Meta-called functions have verify_jwt=false', () => {
  const toml = read('supabase/config.toml');
  for (const fn of ['meta-oauth-callback', 'meta-webhook', 'meta-deauthorize', 'meta-data-deletion']) {
    const m = toml.match(new RegExp(`\\[functions\\.${fn}\\]\\s*\\nverify_jwt = (true|false)`));
    assert.ok(m, `${fn} missing from config.toml`);
    assert.equal(m[1], 'false', `${fn} must have verify_jwt=false`);
  }
  for (const fn of ['meta-oauth-start', 'meta-disconnect', 'meta-sync']) {
    const m = toml.match(new RegExp(`\\[functions\\.${fn}\\]\\s*\\nverify_jwt = (true|false)`));
    assert.ok(m, `${fn} missing from config.toml`);
    assert.equal(m[1], 'true', `${fn} must have verify_jwt=true`);
  }
});

test('migration defines the missing OAuth tables + inbox + media columns', () => {
  const mig = read('supabase/migrations/20260923150000_oauth_tables_inbox_media.sql');
  assert.match(mig, /CREATE TABLE IF NOT EXISTS public\.oauth_states/);
  assert.match(mig, /expires_at timestamptz NOT NULL DEFAULT \(now\(\) \+ interval '10 minutes'\)/);
  assert.match(mig, /CREATE TABLE IF NOT EXISTS public\.meta_connections/);
  assert.match(mig, /user_token_enc text/);
  assert.doesNotMatch(mig, /user_token text/);
  assert.match(mig, /uq_meta_connections_ws_user/);
  assert.match(mig, /CREATE TABLE IF NOT EXISTS public\.inbox_messages/);
  assert.match(mig, /ADD COLUMN IF NOT EXISTS image_url text/);
  assert.match(mig, /WITH CHECK \(auth\.uid\(\) IS NOT NULL\)/);
});

test('schema.sql matches the migration (fresh installs stay consistent)', () => {
  const schema = read('supabase/schema.sql');
  assert.match(schema, /CREATE TABLE IF NOT EXISTS oauth_states/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS meta_connections/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS inbox_messages/);
  assert.match(schema, /image_url text/);
  assert.doesNotMatch(schema, /p_ws_ins ON workspaces FOR INSERT WITH CHECK \(true\)/);
});
