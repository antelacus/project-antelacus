// EXPLORATORY — becomes the UI gate's connector harness in Batch 2. Answers mcp-publishing DESIGN §10 DQ-10 against the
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

  // --- dynamic client registration, as a public client
  const regUrl = meta.registration_endpoint ?? `${AUTH}/oauth/clients/register`;
  const register = async () => {
    const res = await fetch(regUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'probe', redirect_uris: [REDIRECT], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }) });
    const reg = await json(res);
    if (!reg.client_id) throw new Error(`registration: ${res.status}`);
    return reg.client_id;
  };
  const AUTHORIZE = meta.authorization_endpoint ?? `${AUTH}/oauth/authorize`;
  const TOKEN = meta.token_endpoint ?? `${AUTH}/oauth/token`;
  note('endpoints from metadata', { authorization_endpoint: meta.authorization_endpoint ?? null, token_endpoint: meta.token_endpoint ?? null });
  const password = randomBytes(16).toString('hex');
  const signIn = async (email, pw = password) => {
    const res = await fetch(`${AUTH}/token?grant_type=password`, { method: 'POST', headers: { apikey: ANON, 'content-type': 'application/json' }, body: JSON.stringify({ email, password: pw }) });
    return { status: res.status, token: (await json(res)).access_token };
  };
  // One synthetic admin, one browser session, one OAuth grant: everything a scenario needs, made fresh.
  let n = 0;
  const fresh = async () => {
    const email = `probe-${Date.now()}-${++n}@example.test`;
    const made = await json(await admin('/admin/users', { method: 'POST', body: JSON.stringify({ email, password, email_confirm: true, app_metadata: { role: 'admin' } }) }));
    const clientId = await register();
    const session = (await signIn(email)).token;
    const verifier = b64url(randomBytes(32));
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', state: 'probe' });
    const res = await fetch(`${AUTHORIZE}?${q}`, { redirect: 'manual', headers: { apikey: ANON } });
    const location = res.headers.get('location');
    if (!location) throw new Error(`authorize gave no redirect: ${res.status} ${JSON.stringify(await json(res))}`);
    const id = new URL(location, API).searchParams.get('authorization_id');
    // Reading the details is what ties the pending authorization to the signed-in user; consent without it is a 404.
    await as(session, `/oauth/authorizations/${id}`);
    const consent = await json(await as(session, `/oauth/authorizations/${id}/consent`, { method: 'POST', body: JSON.stringify({ action: 'approve' }) }));
    if (!consent.redirect_url) throw new Error(`consent: ${JSON.stringify(consent)} (signed in: ${Boolean(session)}, user made: ${Boolean(made.id)})`);
    const code = new URL(consent.redirect_url).searchParams.get('code');
    const token = await json(await fetch(TOKEN, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier }) }));
    if (!token.access_token) throw new Error('no access token');
    return { id: made.id, email, clientId, session, access: token.access_token, refresh: token.refresh_token };
  };
  const who = async (bearer) => { const res = await as(bearer, '/user'); const body = await json(res); return { status: res.status, role: body.app_metadata?.role ?? null, error: body.error_code ?? body.msg ?? null }; };
  const drafts = async (bearer) => { const res = await fetch(`${API}/rest/v1/content_items?select=id&status=eq.draft`, { headers: { apikey: ANON, authorization: `Bearer ${bearer}` } }); const body = await json(res); return { status: res.status, rows: Array.isArray(body) ? body.length : body }; };
  const refreshOf = async (g) => (await fetch(TOKEN, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: g.refresh, client_id: g.clientId }) })).status;
  const alive = async (g) => ({ user: await who(g.access), drafts: await drafts(g.access), refresh: await refreshOf(g) });
  await fetch(`${API}/rest/v1/rpc/save_content_item`, { method: 'POST', headers: { apikey: SECRET, authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' }, body: JSON.stringify({ payload: { content_type: 'note', slug: `probe-draft-${Date.now()}`, title: 'probe', body_markdown: 'probe', locale: 'en', status: 'draft' } }) });

  // --- baseline
  let g = await fresh();
  const claims = JSON.parse(Buffer.from(g.access.split('.')[1], 'base64url').toString());
  note('claims: aal / amr / scope / aud', { aal: claims.aal, amr: claims.amr?.map((m) => m.method), scope: claims.scope, aud: claims.aud });
  note('baseline', await alive(g));

  // --- A: the user revokes the grant from their own session
  g = await fresh();
  const grants = await as(g.session, '/user/oauth/grants');
  note('A list grants', { status: grants.status, body: await json(grants) });
  for (const attempt of [`/user/oauth/grants?client_id=${g.clientId}`, '/user/oauth/grants']) {
    const res = await as(g.session, attempt, { method: 'DELETE', body: JSON.stringify({ client_id: g.clientId }) });
    note(`A DELETE ${attempt.replace(g.clientId, '<id>')}`, { status: res.status, body: await json(res) });
    if (res.ok) break;
  }
  note('A after grant revoked', await alive(g));

  // --- B: the user signs out everywhere from the browser session
  g = await fresh();
  note('B logout?scope=global', (await as(g.session, '/logout?scope=global', { method: 'POST' })).status);
  note('B after global sign-out', await alive(g));

  // --- C: the OAuth client is deleted with the service role
  g = await fresh();
  note('C delete client', (await admin(`/admin/oauth/clients/${g.clientId}`, { method: 'DELETE' })).status);
  note('C after client deleted', await alive(g));

  // --- D: the admin role is taken away
  g = await fresh();
  await admin(`/admin/users/${g.id}`, { method: 'PUT', body: JSON.stringify({ app_metadata: { role: null } }) });
  note('D after role removed', await alive(g));

  // --- E: what the token can do to the account (DQ-3)
  g = await fresh();
  const put = async (payload) => { const res = await as(g.access, '/user', { method: 'PUT', body: JSON.stringify(payload) }); const body = await json(res); return { status: res.status, error: body.error_code ?? body.msg ?? null }; };
  note('E PUT /user email', await put({ email: `probe-moved-${Date.now()}@example.test` }));
  g = await fresh();
  const newPassword = randomBytes(16).toString('hex');
  note('E PUT /user password', await put({ password: newPassword }));
  note('E sign-in with the new password', (await signIn(g.email, newPassword)).status);
  note('E sign-in with the old password', (await signIn(g.email)).status);
  note('E browser session after the password change', await who(g.session));
  note('E reauthenticate endpoint with the token', (await as(g.access, '/reauthenticate')).status);
  note('E settings', await json(await fetch(`${AUTH}/settings`, { headers: { apikey: ANON } })));

  // ---------- DESIGN §10 DQ-10 ----------
  const claimsOf = (token) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  const shape = (c) => ({ has_client_id: 'client_id' in c, amr: c.amr?.map((m) => m.method), session_id: Boolean(c.session_id) });
  // Starts an authorization for a client; whoever holds `bearer` then reads and answers it.
  const start = async (clientId) => {
    const verifier = b64url(randomBytes(32));
    const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', state: 'probe' });
    const res = await fetch(`${AUTHORIZE}?${q}`, { redirect: 'manual', headers: { apikey: ANON } });
    const location = res.headers.get('location');
    return { status: res.status, id: location ? new URL(location, API).searchParams.get('authorization_id') : null, verifier };
  };
  const describe = (body) => ({ keys: Object.keys(body).sort(), redirect_has_code: body.redirect_url ? new URL(body.redirect_url).searchParams.has('code') : null });

  // --- F: is a password sign-in's token distinguishable from an OAuth-issued one?
  g = await fresh();
  note('F password sign-in token', shape(claimsOf(g.session)));
  note('F OAuth-issued token', shape(claimsOf(g.access)));

  // --- G: the account is deleted
  note('G delete user', (await admin(`/admin/users/${g.id}`, { method: 'DELETE' })).status);
  note('G after the account is deleted', await alive(g));

  // --- H: the same account authorizes the same client a second time
  g = await fresh();
  let again = await start(g.clientId);
  const details = await as(g.session, `/oauth/authorizations/${again.id}`);
  note('H second authorization: details', { status: details.status, ...describe(await json(details)) });

  // --- I: can the OAuth-issued token itself approve a new client?
  g = await fresh();
  const other = await register();
  again = await start(other);
  const readAs = await as(g.access, `/oauth/authorizations/${again.id}`);
  note('I details read with the OAuth token', { status: readAs.status, ...describe(await json(readAs)) });
  const approveAs = await as(g.access, `/oauth/authorizations/${again.id}/consent`, { method: 'POST', body: JSON.stringify({ action: 'approve' }) });
  note('I consent with the OAuth token', { status: approveAs.status, ...describe(await json(approveAs)) });

  // --- J: the approving session signs out locally (what the consent page would do after approving)
  g = await fresh();
  note('J logout?scope=local', (await as(g.session, '/logout?scope=local', { method: 'POST' })).status);
  note('J after the approving session signed out locally', await alive(g));
  note('J the approving session itself', await who(g.session));

  // --- K: a denial
  g = await fresh();
  again = await start(await register());
  await as(g.session, `/oauth/authorizations/${again.id}`);
  const deny = await as(g.session, `/oauth/authorizations/${again.id}/consent`, { method: 'POST', body: JSON.stringify({ action: 'deny' }) });
  const denied = await json(deny);
  note('K deny', { status: deny.status, keys: Object.keys(denied).sort(), redirect_error: denied.redirect_url ? new URL(denied.redirect_url).searchParams.get('error') : null });
}

main().then(() => console.log('PROBE done'), (error) => { console.log(`PROBE stopped: ${error.message}`); process.exitCode = 0; });
