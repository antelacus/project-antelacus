// The connector's side of the UI gate: an OAuth client. It finds where to authorise from the
// connector's own 401, registers itself with the stack's OAuth server, sends a browser to the consent page
// and trades the code for a token — then speaks MCP to the running app with it. Run only by
// scripts/ui-check.sh, against the local stack.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { BASE, browserFor } from './harness.mjs';
import { CONTEXTS } from './manifest.mjs';

const need = (name) => {
  const value = process.env[name];
  assert.ok(value, `${name} is required (scripts/ui-check.sh sets it)`);
  return value;
};
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const STACK = need('UI_SUPABASE_URL');
// The switch is moved with the stack's service key: it must never be a real project's.
if (!LOOPBACK.has(new URL(STACK).hostname)) throw new Error(`refusing a stack off this machine: ${STACK}`);

export const ADMIN_ACCOUNT = { email: need('UI_ADMIN_EMAIL'), password: need('UI_ADMIN_PASSWORD') };
export const CONNECTOR_ACCOUNT = { email: need('UI_CONNECTOR_EMAIL'), password: need('UI_CONNECTOR_PASSWORD') };
export const SECTION = { post: 'posts', note: 'notes', gallery: 'gallery', project: 'projects' };

const CALLBACK = 'http://127.0.0.1/callback';
const b64url = (buffer) => Buffer.from(buffer).toString('base64url');
const rpc = (method, params = {}) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
const post = (bearer, body) =>
  fetch(`${BASE}/api/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body,
  });

// ---------- discovery, as a client does it ----------

let discovered;
/** From the connector's 401 to the authorization server's endpoints. */
function discover() {
  discovered ??= (async () => {
    const refused = await post(null, rpc('tools/list'));
    assert.equal(refused.status, 401, 'the connector did not ask for authorisation');
    const pointer = /resource_metadata="([^"]+)"/.exec(refused.headers.get('www-authenticate') ?? '')?.[1];
    assert.ok(pointer, 'no resource_metadata in WWW-Authenticate');
    const { resource, authorization_servers: [issuer] } = await (await fetch(pointer)).json();
    assert.equal(resource, `${BASE}/api/mcp`);
    const at = new URL(issuer);
    for (const url of [`${at.origin}/.well-known/oauth-authorization-server${at.pathname}`, `${issuer}/.well-known/oauth-authorization-server`]) {
      const res = await fetch(url);
      if (!res.ok) continue;
      const meta = await res.json();
      return { resource, authorize: meta.authorization_endpoint, token: meta.token_endpoint, register: meta.registration_endpoint };
    }
    throw new Error(`no authorization-server metadata under ${issuer}: is the OAuth server enabled in supabase/config.toml?`);
  })();
  return discovered;
}

async function register(redirectUri) {
  const { register: endpoint } = await discover();
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'ui-gate', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
  });
  const { client_id: clientId } = await res.json();
  assert.ok(clientId, `registration answered ${res.status}`);
  return clientId;
}

// ---------- the browser ----------

const newContext = async () => (await browserFor('chromium')).newContext({ ...CONTEXTS.desktop.options, baseURL: BASE });

async function signIn(page, account) {
  await page.fill('input[name=email]', account.email);
  await page.fill('input[name=password]', account.password);
  await Promise.all([
    page.waitForURL((url) => url.pathname !== '/admin/login' || url.searchParams.has('error')),
    page.click('button[type=submit]'),
  ]);
}

/** Opens `path` in a fresh browser and answers the login page it lands on with the account's credentials. */
export async function loginAs(account, path) {
  const context = await newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await page.goto(path);
  await signIn(page, account);
  return { page, close: () => context.close() };
}

// The smallest PNG there is: stored as it is (media.ts re-encodes photos only), and enough for a thumbnail.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

/** Signs in as the admin on the upload page of `type`/`slug`, at `viewport`, and uploads `count` images in one choice. */
export async function uploadImages({ type, slug, count, viewport }) {
  const context = await (await browserFor('chromium')).newContext({ ...CONTEXTS.desktop.options, baseURL: BASE, viewport });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    await page.goto(`/admin/upload/${type}/${slug}`);
    await signIn(page, ADMIN_ACCOUNT);
    assert.equal(new URL(page.url()).pathname, `/admin/upload/${type}/${slug}`, 'signing in did not lead back to the upload page');
    await page.setInputFiles('input[type=file]', Array.from({ length: count }, (_, index) => ({ name: `shot-${index}.png`, mimeType: 'image/png', buffer: PNG })));
    await page.waitForFunction((wanted) => document.querySelectorAll('[data-upload-state="done"], [data-upload-state="failed"]').length === wanted, count);
    assert.deepEqual(await page.locator('[data-upload-state="failed"]').allTextContents(), [], 'an upload failed');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, `the upload page scrolls sideways at ${viewport.width}px`);
  } finally {
    await context.close();
  }
}

// The email of whoever the browser's session cookie belongs to, or null (@supabase/ssr's cookie format).
async function sessionEmail(context) {
  const parts = (await context.cookies(BASE)).filter((cookie) => /-auth-token(\.\d+)?$/.test(cookie.name)).sort((a, b) => a.name.localeCompare(b.name));
  if (!parts.length) return null;
  try {
    const value = decodeURIComponent(parts.map((cookie) => cookie.value).join(''));
    const json = value.startsWith('base64-') ? Buffer.from(value.slice(7), 'base64url').toString('utf8') : value;
    return JSON.parse(json).user?.email ?? null;
  } catch {
    return null;
  }
}

// Inspect the actual HTML and action responses, including redirect headers. Never include their
// contents in assertion errors. A 3xx with Location has no readable body in Playwright.
async function reviewTraffic(responses, page, password, state) {
  const records = await Promise.all(responses.map(async ({ response, read }) => {
    const [headers, body] = await read;
    assert.ok(headers && body !== null, 'could not inspect consent response');
    return { url: response.url(), headers, body };
  }));
  const cookies = await page.context().cookies();
  const html = await page.content();
  const traffic = JSON.stringify([records, cookies, html, page.url()]);
  assert.ok(responses.some(({ response }) => response.request().method() === 'POST'), 'no consent submission inspected');
  assert.ok(!traffic.includes(password) && !traffic.includes(state), 'credentials or OAuth state reached the browser');
  assert.ok(!/(?:[?&]|%3F|%26)(?:code|state)(?:=|%3D)|access_token|refresh_token|eyJ[\w-]+\.[\w-]+\.[\w-]+/i.test(traffic),
    'an OAuth result or session reached the browser before confirmation');
  const cookie = cookies.find((item) => item.name === 'connector-consent');
  assert.ok(cookie?.httpOnly && cookie.sameSite === 'Strict' && cookie.path === '/admin/oauth/consent', 'missing or unprotected consent cookie');
  const lifetime = cookie.expires - Date.now() / 1000;
  assert.ok(lifetime >= 270 && lifetime <= 301, 'unexpected cookie lifetime');
  assert.ok(!html.includes(cookie.value) && !records.some(({ url, headers, body }) =>
    [url, headers.location, headers['x-action-redirect'], body].some((part) => part?.includes(cookie.value))), 'handle outside cookie');
  return { traffic, cookie };
}

// Read on arrival: a later navigation can make the browser drop an earlier document's body. Never rejects,
// because nothing may be waiting for it yet; what could not be read is null and fails in reviewTraffic.
const readResponse = (response) => Promise.all([
  response.allHeaders().catch(() => null),
  response.text().catch((error) => (response.status() >= 300 && response.status() < 400 && /unavailable for redirect/i.test(error.message) ? '' : null)),
]);

async function expectSignIn(url, usedCookie) {
  const other = await newContext();
  try {
    if (usedCookie) await other.addCookies([usedCookie]);
    const copy = await other.newPage();
    await copy.goto(url);
    assert.equal(await copy.locator('button[name=decision]').count(), 0);
    assert.ok(await copy.locator('input[type=password]').isVisible());
  } finally { await other.close(); }
}

/**
 * One authorization, start to answer: registers a client for `redirectUri`, asks to be authorised, and
 * answers the consent page the stack sends the browser to with `approveAs`'s credentials. `signedInAs`
 * signs the browser in to the admin first. Nothing listens at the callback: the browser's request to it is
 * answered here, which is also what shows the site let the browser go there (DESIGN §10 DQ-11).
 */
export async function authorize({ approveAs, decision = 'approve', redirectUri = CALLBACK, signedInAs, clientId, checkIsolation = false } = {}) {
  const { authorize: endpoint, resource } = await discover();
  const returning = Boolean(clientId);
  clientId ??= await register(redirectUri);
  const state = b64url(randomBytes(24));
  const verifier = b64url(randomBytes(32));
  const query = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri, state, resource,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
  });
  const started = await fetch(`${endpoint}?${query}`, { redirect: 'manual', headers: { apikey: need('UI_SUPABASE_PUBLISHABLE_KEY') } });
  const consentUrl = started.headers.get('location');
  assert.ok(consentUrl, `the authorization server did not send the browser anywhere (${started.status})`);
  assert.equal(new URL(consentUrl).origin + new URL(consentUrl).pathname, `${BASE}/admin/oauth/consent`, 'the stack\'s consent address is not this site\'s page');

  const context = await newContext();
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    if (signedInAs) {
      await page.goto('/admin/login');
      await signIn(page, signedInAs);
      assert.equal(new URL(page.url()).pathname, '/admin', 'the browser could not be signed in first');
    }
    const callback = new URL(redirectUri);
    const isCallback = (url) => url.origin === callback.origin && url.pathname === callback.pathname;
    let callbackRequests = 0;
    await context.route(isCallback, (route) => {
      callbackRequests++;
      return route.fulfill({ status: 200, contentType: 'text/plain', body: 'callback' });
    });
    const responses = [];
    const record = (response) => {
      if (new URL(response.url()).pathname === '/admin/oauth/consent') responses.push({ response, read: readResponse(response) });
    };
    page.on('response', record);
    await page.goto(consentUrl);
    assert.equal(await page.locator('button[name=decision]').count(), 0);
    await page.fill('input[name=email]', approveAs.email);
    await page.fill('input[name=password]', approveAs.password);
    await Promise.all([
      page.waitForURL((url) => isCallback(url) || url.searchParams.has('review') || url.searchParams.has('error')),
      page.getByRole('button', { name: 'Review request' }).click(),
    ]);
    assert.equal(callbackRequests, 0, 'the first step delivered a result');
    const reviewed = new URL(page.url());
    if (reviewed.searchParams.has('error')) {
      assert.equal(await page.locator('button[name=decision]').count(), 0);
      return { approved: false, refusal: reviewed.searchParams.get('error') };
    }
    const approve = page.getByRole('button', { name: returning ? 'Continue' : 'Approve', exact: true });
    const deny = page.getByRole('button', { name: returning ? 'Cancel' : 'Deny', exact: true });
    await approve.waitFor();
    await deny.waitFor();
    assert.equal(await page.locator('input[type=password]').count(), 0);
    assert.ok(await page.getByText(callback.host, { exact: true }).isVisible(), 'callback host missing');
    assert.ok(await page.getByText(callback.origin + callback.pathname, { exact: true }).isVisible(), 'callback address missing');
    if (LOOPBACK.has(callback.hostname)) assert.ok(await page.getByText(/program on this device/i).isVisible());
    if (returning) {
      assert.ok(await page.getByText(/this does not disconnect earlier connections/i).isVisible());
      assert.ok(await page.getByText(/name is unavailable/i).isVisible());
    } else {
      assert.ok(await page.getByText(/self-reported, not verified/i).isVisible());
      assert.ok(await page.getByText('ui-gate', { exact: true }).isVisible());
    }
    page.off('response', record);
    // Inspect a fresh context so that the admin's own session cannot mask a leaked token.
    const before = signedInAs ? null : await reviewTraffic(responses, page, approveAs.password, state);
    if (checkIsolation) await expectSignIn(reviewed.href);
    await Promise.all([
      page.waitForURL((url) => isCallback(url) || url.searchParams.has('error')),
      (decision === 'approve' ? approve : deny).click(),
    ]);
    const landed = new URL(page.url());
    assert.equal((await context.cookies()).some((cookie) => cookie.name === 'connector-consent'), false, 'used handle cookie survived');
    assert.equal(callbackRequests, returning && decision === 'deny' ? 0 : 1);
    if (isCallback(landed)) assert.ok(landed.searchParams.get('state') === state, 'callback state mismatch');
    const code = isCallback(landed) ? landed.searchParams.get('code') : null;
    if (code && before) assert.ok(!before.traffic.includes(code), 'authorization code reached the browser before confirmation');
    if (checkIsolation) await expectSignIn(reviewed.href, before.cookie);
    return { approved: Boolean(code), code, verifier, clientId, redirectUri, refusal: landed.searchParams.get('error'), browserUser: await sessionEmail(context) };
  } finally {
    await context.close();
  }
}

// ---------- the switch and the connection ----------

/** Moves the connector's switch, as the dashboard would. */
export async function setSwitch(mode) {
  const key = need('UI_SUPABASE_SECRET_KEY');
  const res = await fetch(`${STACK}/rest/v1/connector_state?id=eq.true`, {
    method: 'PATCH',
    headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json', prefer: 'return=representation' },
    body: JSON.stringify({ mode }),
  });
  assert.deepEqual(await res.json(), [{ id: true, mode }], `the switch did not move to ${mode}`);
}

let granted;
/** A connection approved by the connector account, with the switch at `mode`. One authorization serves the whole run. */
export async function connect({ mode = 'full' } = {}) {
  granted ??= (async () => {
    const grant = await authorize({ approveAs: CONNECTOR_ACCOUNT });
    assert.ok(grant.approved, `the connector account could not approve (${grant.refusal})`);
    const { token } = await discover();
    const res = await fetch(token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: grant.code, redirect_uri: grant.redirectUri, client_id: grant.clientId, code_verifier: grant.verifier }),
    });
    const { access_token: access } = await res.json();
    assert.ok(access, `the token endpoint answered ${res.status}`);
    return { access, clientId: grant.clientId };
  })();
  const { access, clientId } = await granted;
  await setSwitch(mode);

  // A reply is one JSON document, or the same document as the single event of a stream.
  const reply = async (res) => {
    const text = await res.text();
    assert.equal(res.status, 200, text.slice(0, 200));
    return JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text);
  };
  return {
    base: BASE, clientId,
    /** The same token sent past the connector, straight to the stack's data API, as its holder could. */
    direct: (query) => fetch(`${STACK}/rest/v1/${query}`, { headers: { apikey: need('UI_SUPABASE_PUBLISHABLE_KEY'), authorization: `Bearer ${access}` } }),
    /** The raw response to one protocol request, for the refusals that are not tool results. */
    raw: (method, params) => post(access, rpc(method, params)),
    async tools() {
      return (await reply(await post(access, rpc('tools/list')))).result.tools.map((tool) => tool.name);
    },
    /** One tool call, as the protocol carries it: the text block, then any pictures. */
    async content(name, args = {}) {
      const { result, error } = await reply(await post(access, rpc('tools/call', { name, arguments: args })));
      assert.ok(result, `${name}: ${error?.message}`);
      return result.content;
    },
    /** One tool call; the tool's own result, refusals included. */
    async call(name, args = {}) {
      return JSON.parse((await this.content(name, args))[0].text);
    },
  };
}
