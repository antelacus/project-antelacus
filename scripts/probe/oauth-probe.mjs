// EXPLORATORY — deleted before the version PR. Answers mcp-publishing DESIGN §10 DQ-1..DQ-4 against the
// local Supabase stack: it walks the OAuth authorization-code flow as a client would and reports what the
// issued token is and can do. Prints findings only; never a token, code or password.
import { createHash, randomBytes } from 'node:crypto';

const API = process.env.API_URL;
const ANON = process.env.PUBLISHABLE_KEY;
const SECRET = process.env.SECRET_KEY;
const AUTH = `${API}/auth/v1`;
const REDIRECT = 'http://127.0.0.1/callback';
const out = [];
const note = (key, value) => { out.push([key, value]); console.log(`PROBE ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`); };
const json = async (res) => { const text = await res.text(); try { return JSON.parse(text); } catch { return { raw: text.slice(0, 300) }; } };
const b64url = (buf) => Buffer.from(buf).toString('base64url');
const admin = (path, init = {}) => fetch(`${AUTH}${path}`, { ...init, headers: { apikey: SECRET, authorization: `Bearer ${SECRET}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });
const as = (token, path, init = {}) => fetch(`${AUTH}${path}`, { ...init, headers: { apikey: ANON, authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });

async function main() {
  // --- DQ-4: what the authorization server advertises
  for (const url of [`${API}/.well-known/oauth-authorization-server/auth/v1`, `${AUTH}/.well-known/oauth-authorization-server`, `${AUTH}/.well-known/openid-configuration`]) {
    const res = await fetch(url);
    const body = res.ok ? await json(res) : null;
    note(`metadata ${url.replace(API, '')}`, res.status);
    if (body) {
      note('  issuer', body.issuer ?? null);
      note('  registration_endpoint', body.registration_endpoint ?? null);
      note('  client_id_metadata_document_supported', body.client_id_metadata_document_supported ?? null);
      note('  token_endpoint_auth_methods_supported', body.token_endpoint_auth_methods_supported ?? null);
      note('  code_challenge_methods_supported', body.code_challenge_methods_supported ?? null);
      note('  grant_types_supported', body.grant_types_supported ?? null);
      note('  scopes_supported', body.scopes_supported ?? null);
      note('  revocation_endpoint', body.revocation_endpoint ?? null);
      var meta = meta ?? body;
    }
  }
  if (!meta) throw new Error('no authorization-server metadata: is the OAuth server enabled in this stack?');

  // --- a synthetic admin and a synthetic non-admin
  const password = randomBytes(16).toString('hex');
  const mk = async (email, app_metadata) => {
    const res = await admin('/admin/users', { method: 'POST', body: JSON.stringify({ email, password, email_confirm: true, app_metadata }) });
    const body = await json(res);
    if (!res.ok) throw new Error(`create ${email}: ${res.status} ${JSON.stringify(body)}`);
    return body.id;
  };
  const adminId = await mk(`probe-admin-${Date.now()}@example.test`, { role: 'admin' });
  const adminEmail = (await json(await admin(`/admin/users/${adminId}`))).email;
  const signIn = async (email) => {
    const res = await fetch(`${AUTH}/token?grant_type=password`, { method: 'POST', headers: { apikey: ANON, 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
    const body = await json(res);
    if (!res.ok) throw new Error(`sign in: ${res.status} ${JSON.stringify(body)}`);
    return body.access_token;
  };
  const session = await signIn(adminEmail);

  // --- dynamic client registration, as a public client
  const regUrl = meta.registration_endpoint ?? `${AUTH}/oauth/clients/register`;
  const regRes = await fetch(regUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'probe', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
  const reg = await json(regRes);
  note('dynamic registration', { status: regRes.status, token_endpoint_auth_method: reg.token_endpoint_auth_method ?? null, has_secret: Boolean(reg.client_secret), keys: Object.keys(reg) });
  if (!reg.client_id) throw new Error('registration gave no client_id');

  // --- authorize → consent → code → token
  const authorize = async (extra = {}) => {
    const verifier = b64url(randomBytes(32));
    const challenge = b64url(createHash('sha256').update(verifier).digest());
    const q = new URLSearchParams({ response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'probe', ...extra });
    const res = await fetch(`${meta.authorization_endpoint ?? `${AUTH}/oauth/authorize`}?${q}`, { redirect: 'manual', headers: { apikey: ANON } });
    const location = res.headers.get('location') ?? '';
    const id = location ? new URL(location, API).searchParams.get('authorization_id') : null;
    return { status: res.status, location: location.replace(/authorization_id=[^&]+/, 'authorization_id=…'), id, verifier };
  };
  const first = await authorize({ resource: 'https://www.example.test/api/mcp' });
  note('authorize with resource parameter', { status: first.status, location: first.location, has_id: Boolean(first.id) });
  const flow = first.id ? first : await authorize();
  if (!first.id) note('authorize without resource parameter', { status: flow.status, location: flow.location, has_id: Boolean(flow.id) });
  if (!flow.id) throw new Error('no authorization_id from the authorize endpoint');

  const details = await as(session, `/oauth/authorizations/${flow.id}`);
  const detailsBody = await json(details);
  note('authorization details', { status: details.status, keys: Object.keys(detailsBody), redirect_uri: detailsBody.redirect_uri ?? detailsBody.redirect_url ?? null, client: detailsBody.client ? Object.keys(detailsBody.client) : null });
  const consent = await as(session, `/oauth/authorizations/${flow.id}/consent`, { method: 'POST', body: JSON.stringify({ action: 'approve' }) });
  const consentBody = await json(consent);
  const back = consentBody.redirect_url ?? consentBody.redirect_to ?? '';
  const code = back ? new URL(back).searchParams.get('code') : null;
  note('consent approve', { status: consent.status, keys: Object.keys(consentBody), has_code: Boolean(code) });
  if (!code) throw new Error('no code after consent');

  const tokenRes = await fetch(meta.token_endpoint ?? `${AUTH}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: flow.verifier }) });
  const token = await json(tokenRes);
  note('token exchange', { status: tokenRes.status, keys: Object.keys(token), expires_in: token.expires_in ?? null, token_type: token.token_type ?? null });
  if (!token.access_token) throw new Error('no access token');
  const access = token.access_token;

  // --- DQ-1: what the token carries
  const claims = JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString());
  note('DQ-1 claim names', Object.keys(claims));
  note('DQ-1 app_metadata in token', claims.app_metadata ?? null);
  note('DQ-1 role / aud / client_id present', { role: claims.role, aud: claims.aud, client_id: Boolean(claims.client_id), session_id: Boolean(claims.session_id), lifetime_s: claims.exp - claims.iat });

  // --- DQ-1: does row-level security let it read drafts
  const draft = await fetch(`${API}/rest/v1/rpc/save_content_item`, { method: 'POST', headers: { apikey: SECRET, authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' }, body: JSON.stringify({ payload: { content_type: 'note', slug: `probe-draft-${Date.now()}`, title: 'probe', body_markdown: 'probe', locale: 'en', status: 'draft' } }) });
  note('seed a draft (service role)', draft.status);
  const drafts = async (bearer) => { const res = await fetch(`${API}/rest/v1/content_items?select=id&status=eq.draft`, { headers: { apikey: ANON, authorization: `Bearer ${bearer}` } }); const body = await json(res); return { status: res.status, rows: Array.isArray(body) ? body.length : body }; };
  note('DQ-1 drafts visible to the OAuth token', await drafts(access));
  note('DQ-1 drafts visible to the anon key', await drafts(ANON));
  const is_admin = await fetch(`${API}/rest/v1/rpc/is_admin`, { method: 'POST', headers: { apikey: ANON, authorization: `Bearer ${access}`, 'content-type': 'application/json' }, body: '{}' });
  note('DQ-1 is_admin() under the OAuth token', await json(is_admin));

  // --- DQ-2: asking the Auth server who the token's user is
  const who = async (bearer) => { const res = await as(bearer, '/user'); const body = await json(res); return { status: res.status, role: body.app_metadata?.role ?? null, error: body.error_code ?? body.msg ?? null }; };
  note('DQ-2 GET /user with the OAuth token', await who(access));

  // --- DQ-3: can the token change the account
  const put = async (payload) => { const res = await as(access, '/user', { method: 'PUT', body: JSON.stringify(payload) }); const body = await json(res); return { status: res.status, error: body.error_code ?? body.msg ?? null }; };
  note('DQ-3 PUT /user data', await put({ data: { probe: true } }));
  note('DQ-3 PUT /user email', await put({ email: `probe-moved-${Date.now()}@example.test` }));
  const newPassword = randomBytes(16).toString('hex');
  note('DQ-3 PUT /user password', await put({ password: newPassword }));
  const relog = await fetch(`${AUTH}/token?grant_type=password`, { method: 'POST', headers: { apikey: ANON, 'content-type': 'application/json' }, body: JSON.stringify({ email: adminEmail, password: newPassword }) });
  note('DQ-3 sign-in with the password the token set', relog.status);
  const factors = await as(access, '/factors', { method: 'POST', body: JSON.stringify({ factor_type: 'totp', friendly_name: 'probe' }) });
  note('DQ-3 POST /factors (enrol MFA)', factors.status);

  // --- DQ-2: revocation, three ways
  note('DQ-2 after role removed: GET /user', await (async () => { await admin(`/admin/users/${adminId}`, { method: 'PUT', body: JSON.stringify({ app_metadata: { role: null } }) }); return who(access); })());
  note('DQ-2 after role removed: drafts via RLS (token still says admin?)', await drafts(access));
  await admin(`/admin/users/${adminId}`, { method: 'PUT', body: JSON.stringify({ app_metadata: { role: 'admin' } }) });
  const grants = await as(session, '/user/oauth/grants');
  const grantsBody = await json(grants);
  note('list grants (user session)', { status: grants.status, shape: Array.isArray(grantsBody) ? `array(${grantsBody.length})` : Object.keys(grantsBody) });
  const revoke = await as(session, `/user/oauth/grants?client_id=${encodeURIComponent(reg.client_id)}`, { method: 'DELETE' });
  note('revoke grant (user session)', revoke.status);
  note('DQ-2 after grant revoked: GET /user', await who(access));
  note('DQ-2 after grant revoked: drafts via RLS', await drafts(access));
  if (token.refresh_token) {
    const refresh = await fetch(meta.token_endpoint ?? `${AUTH}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: reg.client_id }) });
    note('DQ-2 after grant revoked: refresh', refresh.status);
  }
  const logout = await admin(`/admin/users/${adminId}/logout`, { method: 'POST' }).catch(() => null);
  note('admin logout of user', logout?.status ?? null);
  await admin(`/admin/users/${adminId}`, { method: 'DELETE' });
  note('DQ-2 after user deleted: GET /user', await who(access));
}

main().then(() => console.log('PROBE done'), (error) => { console.log(`PROBE stopped: ${error.message}`); process.exitCode = 0; });
