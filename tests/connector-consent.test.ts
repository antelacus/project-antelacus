import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

// The consent page's decision (mcp-publishing DESIGN §4, REQ §5.1 rule 3) against a stand-in Auth server
// that answers as Supabase's does (the shapes measured on the local stack, DESIGN §8.3). The real server, a real
// browser and the admin's untouched session are the UI gate's (§5.1-h).

const CODEX = 'http://127.0.0.1:53471/callback/test-8da2';
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const ACCOUNTS: Record<string, { password: string; role?: string }> = {
  'connector@example.test': { password: 'connector-pw', role: 'connector' },
  'admin@example.test': { password: 'admin-pw', role: 'admin' },
  'member@example.test': { password: 'member-pw' },
};
const AUTHORIZATIONS: Record<string, { redirect_uri: string; approvedBefore?: boolean; answer?: string; /** The whole redirect Auth sends back, as is. */ response?: string; answersFor?: string }> = {
  pending: { redirect_uri: CLAUDE },
  loopback: { redirect_uri: CODEX },
  again: { redirect_uri: 'https://chatgpt.com/connector/oauth/abc123?tenant=private', approvedBefore: true },
  invalid: { redirect_uri: 'custom://client/callback' },
  invalidAgain: { redirect_uri: 'http://remote.example/callback', approvedBefore: true },
  expiredAtApproval: { redirect_uri: CLAUDE },
  extras: { redirect_uri: 'https://example.test/path?tenant=private&mode=hidden' },
  changed: { redirect_uri: CODEX },
  answered: { redirect_uri: CODEX },
  answeredAgain: { redirect_uri: CODEX, approvedBefore: true },
  preset: { redirect_uri: CLAUDE },
  otherId: { redirect_uri: CLAUDE, answersFor: 'pending' },
};

const signOutScopes: (string | null)[] = [];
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
        if (authorization[1] === 'expiredAtApproval') return answer(400, { error_code: 'expired', msg: 'private Auth failure' });
        if (held.response) return answer(200, { redirect_url: held.response });
        const redirect = new URL(held.answer ?? held.redirect_uri);
        redirect.searchParams.set(action === 'approve' ? 'code' : 'error', action === 'approve' ? 'the-code' : 'access_denied');
        redirect.searchParams.set('state', 'the-state');
        return answer(200, { redirect_url: redirect.href });
      }
      calls.push(`details ${authorization[1]} as ${email}`);
      if (held.approvedBefore) {
        if (held.response) return answer(200, { redirect_url: held.response });
        const redirect = new URL(held.redirect_uri);
        redirect.searchParams.set('code', 'the-code');
        redirect.searchParams.set('state', 'the-state');
        return answer(200, { redirect_url: redirect.href });
      }
      return answer(200, { authorization_id: held.answersFor ?? authorization[1], redirect_uri: held.redirect_uri, client: { id: 'c1', name: 'Claude', uri: '', logo_uri: '' }, user: { id: `id-${email}`, email }, scope: 'email' });
    }
    if (path === '/logout') { signOutScopes.push(url.searchParams.get('scope')); calls.push(`sign-out ${url.searchParams.get('scope')} as ${email}`); return answer(204); }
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
  const { beginConsent, consentReview, answerAuthorization } = await import('../src/lib/server/connector/consent');
  const { answeredTarget, callbackTarget } = await import('../src/lib/server/connector/config');
  t.beforeEach(() => { calls = []; });

  const connector = { email: 'connector@example.test', password: 'connector-pw' };
  const SIGNED_OUT = 'sign-out local as connector@example.test';
  const expired = { ok: false, reason: 'expired' };

  async function review(authorizationId: string) {
    const first = await beginConsent({ ...connector, authorizationId });
    assert.ok(first.ok);
    assert.match(first.handle, /^[A-Za-z0-9_-]{43}$/);
    const view = consentReview(first.handle, authorizationId);
    assert.ok(view);
    assert.doesNotMatch(JSON.stringify([first, view]), /the-code|the-state|[?&](code|state)=|private|hidden|session-of-|connector-pw/);
    assert.ok(!JSON.stringify(view).includes(first.handle));
    return { handle: first.handle, view };
  }

  await t.test('only a second step approves or denies a pending request', async () => {
    for (const decision of ['approve', 'deny'] as const) {
      calls = [];
      const { handle, view } = await review('pending');
      assert.deepEqual(view, { target: callbackTarget(CLAUDE), clientName: 'Claude', approvedBefore: false });
      assert.deepEqual(calls, ['sign-in connector@example.test', 'details pending as connector@example.test']);
      const result = await answerAuthorization(handle, 'pending', decision);
      const response = decision === 'approve' ? 'code=the-code' : 'error=access_denied';
      assert.deepEqual(result, { ok: true, redirectUrl: `${CLAUDE}?${response}&state=the-state` });
      assert.deepEqual(calls.slice(2), [`${decision} pending as connector@example.test`, SIGNED_OUT]);
      assert.equal(consentReview(handle, 'pending'), null);
      assert.deepEqual(await answerAuthorization(handle, 'pending', 'approve'), expired);
    }
  });

  await t.test('Codex CLI receives the code only after approval at the displayed dynamic port and path', async () => {
    const target = { host: '127.0.0.1:53471', address: CODEX, loopback: true, parameters: [] };
    assert.deepEqual(callbackTarget(CODEX), target);
    const { handle, view } = await review('loopback');
    assert.deepEqual(view.target, target);
    assert.deepEqual(calls, ['sign-in connector@example.test', 'details loopback as connector@example.test']);
    assert.deepEqual(await answerAuthorization(handle, 'loopback', 'approve'), { ok: true, redirectUrl: `${CODEX}?code=the-code&state=the-state` });
    assert.equal(calls.at(-1), SIGNED_OUT);
  });

  await t.test('a prior grant gives no name or code to the review, and cancel discards the code without revoking', async () => {
    const { handle, view } = await review('again');
    assert.deepEqual(view, { target: { host: 'chatgpt.com', address: 'https://chatgpt.com/connector/oauth/abc123', loopback: false, parameters: ['tenant'] }, clientName: null, approvedBefore: true });
    assert.deepEqual(await answerAuthorization(handle, 'again', 'approve'), {
      ok: true, redirectUrl: 'https://chatgpt.com/connector/oauth/abc123?tenant=private&code=the-code&state=the-state',
    });
    const second = await review('again');
    assert.notEqual(second.handle, handle);
    assert.deepEqual(await answerAuthorization(second.handle, 'again', 'deny'), { ok: false, reason: 'declined' });
    assert.deepEqual(await answerAuthorization(second.handle, 'again', 'approve'), expired);
    const expected = ['sign-in connector@example.test', 'details again as connector@example.test', SIGNED_OUT];
    assert.deepEqual(calls, [...expected, ...expected]);
  });

  await t.test('no changed origin, port, dynamic path segment, fragment or new parameter gets the result', async () => {
    for (const answer of [
      'https://example.test/callback/test-8da2', CODEX.replace('53471', '53472'), CODEX.replace('test-8da2', 'test-8da3'),
      CODEX + '#', CODEX + '?extra=secret', CODEX + '?error_other=secret',
    ]) {
      AUTHORIZATIONS.changed.answer = answer;
      const { handle } = await review('changed');
      assert.deepEqual(await answerAuthorization(handle, 'changed', 'approve'), { ok: false, reason: 'callback' });
      assert.equal(calls.at(-1), SIGNED_OUT);
    }
    AUTHORIZATIONS.extras.answer = 'https://example.test/path?mode=hidden&tenant=private&iss=issuer';
    const { handle, view } = await review('extras');
    assert.deepEqual(view.target.parameters, ['tenant', 'mode']);
    assert.ok((await answerAuthorization(handle, 'extras', 'approve')).ok);
    AUTHORIZATIONS.extras.answer += '&tenant=more';
    assert.deepEqual(await answerAuthorization((await review('extras')).handle, 'extras', 'deny'), { ok: false, reason: 'callback' });
  });

  // What Auth itself adds, and what shows that the client had put a response parameter there before it.
  const ANSWERS = ['?code=the-code', '?code=the-code&state=the-state', '?code=the-code&state=the-state&iss=issuer'];
  const TAMPERED = [
    '?code=preset&code=the-code&state=the-state', '?state=preset&code=the-code&state=the-state', '?iss=a&code=the-code&iss=b',
    '?error=preset&code=the-code&state=the-state', '?code=the-code&state=a;b', ';v=1?code=the-code&state=the-state',
  ];

  await t.test('Auth\'s own answer is delivered; one with a preset or repeated response parameter is not, on either path', async () => {
    for (const query of ANSWERS) {
      for (const id of ['answered', 'answeredAgain']) {
        AUTHORIZATIONS[id].response = CODEX + query;
        const { handle, view } = await review(id);
        assert.deepEqual(view.target.parameters, []);
        assert.deepEqual(await answerAuthorization(handle, id, 'approve'), { ok: true, redirectUrl: CODEX + query });
      }
    }
    for (const query of TAMPERED) {
      AUTHORIZATIONS.answered.response = AUTHORIZATIONS.answeredAgain.response = CODEX + query;
      const { handle } = await review('answered');
      assert.deepEqual(await answerAuthorization(handle, 'answered', 'approve'), { ok: false, reason: 'callback' }, query);
      assert.deepEqual(await beginConsent({ ...connector, authorizationId: 'answeredAgain' }), { ok: false, reason: 'callback' }, query);
      assert.equal(calls.at(-1), SIGNED_OUT);
    }
  });

  await t.test('a registered callback that carries a response parameter or a raw semicolon is refused before review', async () => {
    for (const suffix of ['?code=preset', '?state=preset', '?iss=preset', '?error=preset', '?error_description=preset', '?error_uri=preset', '?ok=1&code', '?co%64e=preset', ';v=1', '?a=1;b=2']) {
      AUTHORIZATIONS.preset.redirect_uri = CLAUDE + suffix;
      calls = [];
      assert.deepEqual(await beginConsent({ ...connector, authorizationId: 'preset' }), { ok: false, reason: 'callback' }, suffix);
      assert.deepEqual(calls, ['sign-in connector@example.test', 'details preset as connector@example.test', SIGNED_OUT]);
    }
    // Encoded, a semicolon does not cut the redirect.
    assert.equal(callbackTarget('https://example.test/a%3Bb')?.address, 'https://example.test/a%3Bb');
  });

  await t.test('details that belong to another authorization are not reviewed', async () => {
    assert.deepEqual(await beginConsent({ ...connector, authorizationId: 'otherId' }), { ok: false, reason: 'authorization' });
    assert.deepEqual(calls, ['sign-in connector@example.test', 'details otherId as connector@example.test', SIGNED_OUT]);
  });

  await t.test('concurrent submissions can answer only once', async () => {
    const { handle } = await review('pending');
    const [first, second] = await Promise.all([answerAuthorization(handle, 'pending', 'approve'), answerAuthorization(handle, 'pending', 'deny')]);
    assert.ok(first.ok);
    assert.deepEqual(second, expired);
    assert.deepEqual(calls.slice(2), ['approve pending as connector@example.test', SIGNED_OUT]);
  });

  await t.test('missing and unknown handles, or a different authorization id, cannot approve', async () => {
    for (const handle of ['', 'unknown']) {
      assert.equal(consentReview(handle, 'pending'), null);
      assert.deepEqual(await answerAuthorization(handle, 'pending', 'approve'), expired);
    }
    const { handle } = await review('pending');
    assert.equal(consentReview(handle, 'again'), null);
    assert.deepEqual(await answerAuthorization(handle, 'again', 'approve'), expired);
    assert.deepEqual(await answerAuthorization(handle, 'pending', 'approve'), expired);
    assert.deepEqual(calls.slice(2), [SIGNED_OUT]);
  });

  await t.test('expiry is enforced even before the cleanup timer runs', async (t) => {
    const { handle } = await review('pending');
    const future = Date.now() + 300_000;
    t.mock.method(Date, 'now', () => future);
    assert.equal(consentReview(handle, 'pending'), null);
    assert.deepEqual(await answerAuthorization(handle, 'pending', 'approve'), expired);
    assert.deepEqual(calls.slice(2), [SIGNED_OUT]);
  });

  await t.test('an abandoned review signs out after five minutes without keeping the process alive', async (t) => {
    const timers = t.mock.method(globalThis, 'setTimeout');
    const { handle } = await review('pending');
    const cleanup = timers.mock.calls.find((call) => call.arguments[1] === 300_000);
    assert.ok(cleanup);
    assert.equal(cleanup.result?.hasRef(), false);
    await cleanup.arguments[0]();
    assert.deepEqual(calls.slice(2), [SIGNED_OUT]);
    assert.deepEqual(await answerAuthorization(handle, 'pending', 'approve'), expired);
  });

  await t.test('admin and member credentials look like a wrong password, before the request is read', async () => {
    for (const [email, password] of [['admin@example.test', 'admin-pw'], ['member@example.test', 'member-pw']]) {
      calls = [];
      assert.deepEqual(await beginConsent({ email, password, authorizationId: 'pending' }), { ok: false, reason: 'credentials' });
      assert.deepEqual(calls, [`sign-in ${email}`, `sign-out local as ${email}`]);
    }
    calls = [];
    assert.deepEqual(await beginConsent({ ...connector, password: 'wrong', authorizationId: 'pending' }), { ok: false, reason: 'credentials' });
    assert.deepEqual(calls, ['sign-in connector@example.test']);
  });

  await t.test('failed lookups and disallowed callbacks sign out immediately', async () => {
    for (const authorizationId of ['invalid', 'invalidAgain', 'expired']) {
      calls = [];
      assert.deepEqual(await beginConsent({ ...connector, authorizationId }), { ok: false, reason: authorizationId === 'expired' ? 'authorization' : 'callback' });
      assert.equal(calls.at(-1), SIGNED_OUT);
    }
  });

  await t.test('a failed approval consumes the handle, signs out and returns no Auth error details', async () => {
    const { handle } = await review('expiredAtApproval');
    assert.deepEqual(await answerAuthorization(handle, 'expiredAtApproval', 'approve'), { ok: false, reason: 'authorization' });
    assert.deepEqual(await answerAuthorization(handle, 'expiredAtApproval', 'approve'), expired);
    assert.deepEqual(calls.slice(2), ['approve expiredAtApproval as connector@example.test', SIGNED_OUT]);
  });

  await t.test('where the connector is not configured nothing is attempted', async () => {
    const address = process.env.CONNECTOR_URL;
    // Switched off between the two steps: the review already open is closed, not answered.
    const { handle } = await review('pending');
    delete process.env.CONNECTOR_URL;
    try {
      assert.deepEqual(await answerAuthorization(handle, 'pending', 'approve'), { ok: false, reason: 'unavailable' });
      assert.deepEqual(calls.slice(2), [SIGNED_OUT]);
      calls = [];
      assert.deepEqual(await beginConsent({ ...connector, authorizationId: 'pending' }), { ok: false, reason: 'unavailable' });
      assert.deepEqual(calls, []);
    } finally {
      process.env.CONNECTOR_URL = address;
    }
  });

  await t.test('the handle\'s cookie is Secure everywhere but on a local http address', async () => {
    const { cookieOptions } = await import('../src/app/admin/oauth/consent/cookie');
    const address = process.env.CONNECTOR_URL;
    const fixed = { httpOnly: true, sameSite: 'strict', path: '/admin/oauth/consent' };
    try {
      for (const [site, secure] of [
        ['https://site.example.test/api/mcp', true], ['http://site.example.test/api/mcp', true], ['https://localhost/api/mcp', true],
        ['not a url', true], ['http://127.0.0.1:3917/api/mcp', false], ['http://localhost:3917/api/mcp', false],
      ] as const) {
        process.env.CONNECTOR_URL = site;
        assert.deepEqual(cookieOptions('handle'), { ...fixed, secure, maxAge: 300 }, site);
        assert.deepEqual(cookieOptions(''), { ...fixed, secure, maxAge: 0 }, site);
      }
    } finally {
      process.env.CONNECTOR_URL = address;
    }
  });

  await t.test('no path signs out other sessions', () => {
    assert.deepEqual([...new Set(signOutScopes)], ['local']);
  });

  await t.test('HTTPS callbacks and loopback HTTP callbacks show only their destination and extra parameter names', () => {
    for (const address of [
      CLAUDE, 'https://claude.com/api/mcp/auth_callback', 'https://chatgpt.com/connector_platform_oauth_redirect',
      'https://chatgpt.com/connector/oauth/abc123', 'https://elsewhere.example:8443/any/path',
      'http://localhost:8123/any/path', 'http://127.0.0.1/callback', 'http://[::1]:51515/cb/id',
    ]) {
      assert.deepEqual(callbackTarget(address), { address, host: new URL(address).host, loopback: address.startsWith('http:'), parameters: [] });
    }
    assert.deepEqual(answeredTarget('https://bücher.example:8443/a?x=hidden&state=b&iss=c&error=d&error_uri=e&error_description=f'), {
      address: 'https://xn--bcher-kva.example:8443/a', host: 'xn--bcher-kva.example:8443', loopback: false, parameters: ['x'],
    });
    for (const refused of [
      'custom://client/callback', 'http://example.test/', 'http://localhost.evil.example/', 'http://127.0.0.2/', 'http://[::2]/',
      'https://user@example.test/', 'https://:pass@example.test/', 'http://user:pass@localhost/', 'https://example.test/#part',
      'https://example.test/#', 'http://localhost/callback?x=y#', 'javascript:alert(1)', 'not a url', '',
    ]) assert.equal(callbackTarget(refused), null, refused);
  });
});
