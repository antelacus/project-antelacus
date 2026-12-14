import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

// The consent page's decision (mcp-publishing DESIGN §4, REQ §5.1 rule 3) against a stand-in Auth server
// that answers as Supabase's does (the shapes measured on the local stack, DESIGN §8.3). The real server, a real
// browser and the admin's untouched session are the UI gate's (§5.1-h).

const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const ACCOUNTS: Record<string, { password: string; role?: string }> = {
  'connector@example.test': { password: 'connector-pw', role: 'connector' },
  'admin@example.test': { password: 'admin-pw', role: 'admin' },
  'member@example.test': { password: 'member-pw' },
};
// What the authorization server holds for an id: still waiting for an answer, or approved before by this account.
const AUTHORIZATIONS: Record<string, { redirect_uri: string; approvedBefore?: boolean }> = {
  pending: { redirect_uri: CLAUDE },
  loopback: { redirect_uri: 'http://127.0.0.1:53124/callback' },
  elsewhere: { redirect_uri: 'https://elsewhere.example/callback' },
  again: { redirect_uri: CLAUDE, approvedBefore: true },
  'again-elsewhere': { redirect_uri: 'https://elsewhere.example/callback', approvedBefore: true },
};

let calls: string[] = [];
const auth = createServer((req, res) => {
  const url = new URL(req.url ?? '', 'http://auth');
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const answer = (status: number, payload?: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(payload === undefined ? '' : JSON.stringify(payload)); };
    const path = url.pathname.replace('/auth/v1', '');
    const email = (req.headers.authorization ?? '').replace('Bearer session-of-', '');
    if (path === '/token' && url.searchParams.get('grant_type') === 'password') {
      const given = JSON.parse(body) as { email: string; password: string };
      calls.push(`sign-in ${given.email}`);
      const account = ACCOUNTS[given.email];
      if (!account || account.password !== given.password) return answer(400, { error_code: 'invalid_credentials', msg: 'Invalid login credentials' });
      const user = { id: `id-${given.email}`, aud: 'authenticated', email: given.email, app_metadata: account.role ? { role: account.role } : {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' };
      return answer(200, { access_token: `session-of-${given.email}`, token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'r', user });
    }
    const authorization = /^\/oauth\/authorizations\/([^/]+)(\/consent)?$/.exec(path);
    if (authorization) {
      const held = AUTHORIZATIONS[authorization[1]];
      if (!held) { calls.push(`unknown authorization as ${email}`); return answer(404, { error_code: 'not_found', msg: 'not found' }); }
      if (authorization[2]) {
        const { action } = JSON.parse(body) as { action: string };
        calls.push(`${action} ${authorization[1]} as ${email}`);
        return answer(200, { redirect_url: `${held.redirect_uri}?${action === 'approve' ? 'code=the-code' : 'error=access_denied'}&state=s` });
      }
      calls.push(`details ${authorization[1]} as ${email}`);
      if (held.approvedBefore) return answer(200, { redirect_url: `${held.redirect_uri}?code=the-code&state=s` });
      return answer(200, { authorization_id: authorization[1], redirect_uri: held.redirect_uri, client: { id: 'c1', name: 'Claude', uri: '', logo_uri: '' }, user: { id: `id-${email}`, email }, scope: 'email' });
    }
    if (path === '/logout') { calls.push(`sign-out ${url.searchParams.get('scope')} as ${email}`); return answer(204); }
    calls.push(`unexpected ${req.method} ${path}`);
    return answer(404, {});
  });
});

test('the consent decision', async (t) => {
  await new Promise<void>((resolve) => auth.listen(0, '127.0.0.1', resolve));
  t.after(() => auth.close());
  const before = { ...process.env };
  t.after(() => { process.env = before; });
  process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${(auth.address() as AddressInfo).port}`;
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'publishable';
  process.env.CONNECTOR_URL = 'https://site.example.test/api/mcp';
  const { answerAuthorization } = await import('../src/lib/server/connector/consent');
  const { isAllowedCallback } = await import('../src/lib/server/connector/config');
  t.beforeEach(() => { calls = []; });

  const connector = { email: 'connector@example.test', password: 'connector-pw' };
  const SIGNED_OUT = 'sign-out local as connector@example.test';

  await t.test('the connector account approves a waiting request and is signed out of that one session', async () => {
    const outcome = await answerAuthorization({ ...connector, authorizationId: 'pending', decision: 'approve' });
    assert.deepEqual(outcome, { ok: true, redirectUrl: `${CLAUDE}?code=the-code&state=s` });
    assert.deepEqual(calls, ['sign-in connector@example.test', 'details pending as connector@example.test', 'approve pending as connector@example.test', SIGNED_OUT]);
  });

  await t.test('Claude Code\'s loopback callback is approved on any port', async () => {
    const outcome = await answerAuthorization({ ...connector, authorizationId: 'loopback', decision: 'approve' });
    assert.equal(outcome.ok && outcome.redirectUrl, 'http://127.0.0.1:53124/callback?code=the-code&state=s');
  });

  await t.test('a denial is passed on to the client', async () => {
    const outcome = await answerAuthorization({ ...connector, authorizationId: 'pending', decision: 'deny' });
    assert.deepEqual(outcome, { ok: true, redirectUrl: `${CLAUDE}?error=access_denied&state=s` });
    assert.equal(calls.at(-1), SIGNED_OUT);
  });

  await t.test('no other account approves: the admin and a member are answered like a wrong password, before the request is even read', async () => {
    for (const [email, password] of [['admin@example.test', 'admin-pw'], ['member@example.test', 'member-pw']]) {
      calls = [];
      assert.deepEqual(await answerAuthorization({ email, password, authorizationId: 'pending', decision: 'approve' }), { ok: false, reason: 'credentials' });
      assert.deepEqual(calls, [`sign-in ${email}`, `sign-out local as ${email}`]);
    }
    calls = [];
    assert.deepEqual(await answerAuthorization({ ...connector, password: 'wrong', authorizationId: 'pending', decision: 'approve' }), { ok: false, reason: 'credentials' });
    assert.deepEqual(calls, ['sign-in connector@example.test']);
  });

  await t.test('a request whose code would go anywhere but Claude is not answered at all', async () => {
    assert.deepEqual(await answerAuthorization({ ...connector, authorizationId: 'elsewhere', decision: 'approve' }), { ok: false, reason: 'callback' });
    assert.deepEqual(calls, ['sign-in connector@example.test', 'details elsewhere as connector@example.test', SIGNED_OUT]);
  });

  await t.test('a client approved before comes back already approved: its redirect is followed only to Claude, and not at all on a denial', async () => {
    assert.deepEqual(await answerAuthorization({ ...connector, authorizationId: 'again', decision: 'approve' }), { ok: true, redirectUrl: `${CLAUDE}?code=the-code&state=s` });
    assert.deepEqual(await answerAuthorization({ ...connector, authorizationId: 'again-elsewhere', decision: 'approve' }), { ok: false, reason: 'callback' });
    assert.deepEqual(await answerAuthorization({ ...connector, authorizationId: 'again', decision: 'deny' }), { ok: false, reason: 'declined' });
    assert.equal(calls.filter((call) => call.startsWith('approve') || call.startsWith('deny')).length, 0);
    assert.equal(calls.filter((call) => call === SIGNED_OUT).length, 3);
  });

  await t.test('a request the server no longer holds says so', async () => {
    assert.deepEqual(await answerAuthorization({ ...connector, authorizationId: 'expired', decision: 'approve' }), { ok: false, reason: 'authorization' });
    assert.equal(calls.at(-1), SIGNED_OUT);
  });

  await t.test('no path signs the account out everywhere', () => {
    // Over every call the tests above made: a global sign-out revokes every authorization the account approved.
    assert.equal(calls.some((call) => call.startsWith('sign-out global')), false);
  });

  await t.test('where the connector is not configured nothing is attempted', async () => {
    delete process.env.CONNECTOR_URL;
    try {
      assert.deepEqual(await answerAuthorization({ ...connector, authorizationId: 'pending', decision: 'approve' }), { ok: false, reason: 'unavailable' });
      assert.deepEqual(calls, []);
    } finally {
      process.env.CONNECTOR_URL = 'https://site.example.test/api/mcp';
    }
  });

  await t.test('the callbacks an approval may be sent to', () => {
    for (const allowed of [CLAUDE, 'https://claude.com/api/mcp/auth_callback?code=x&state=y', 'http://localhost:8080/callback', 'http://127.0.0.1/callback?code=x']) {
      assert.equal(isAllowedCallback(allowed), true, allowed);
    }
    for (const refused of [
      'https://claude.ai.evil.example/api/mcp/auth_callback', 'https://evil.example/api/mcp/auth_callback', 'http://claude.ai/api/mcp/auth_callback',
      'https://claude.ai:8443/api/mcp/auth_callback', 'https://claude.ai/api/mcp/auth_callback/extra', 'https://user@claude.ai/api/mcp/auth_callback',
      'https://localhost/callback', 'http://localhost.evil.example/callback', 'http://127.0.0.1/other', 'http://192.168.1.5/callback', 'javascript:alert(1)', 'not a url', '',
    ]) {
      assert.equal(isAllowedCallback(refused), false, refused);
    }
  });
});
