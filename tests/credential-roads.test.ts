import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

// DESIGN mcp-publishing §7: the hand-out's two roads never cross. The token road is exercised whole, against
// an Auth server that answers as Supabase's does (measured on the local stack, DESIGN §8.3); the session road with
// a real session is the UI gate's (an admin save works, the connector account gets nowhere).

const jwt = (claims: Record<string, unknown>) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');
const oauth = (name: string) => jwt({ sub: name, client_id: 'c1', amr: [{ method: 'oauth_provider/authorization_code' }], app_metadata: { role: 'connector' } });

const TOKENS = {
  connector: oauth('connector'),
  admin: oauth('admin'),
  roleRemoved: oauth('role-removed'),
  revoked: oauth('revoked'),
  authDown: oauth('auth-down'),
  passwordLogin: jwt({ sub: 'connector', amr: [{ method: 'password' }], app_metadata: { role: 'connector' } }),
};

let asked: string[] = [];
const auth = createServer((req, res) => {
  const token = (req.headers.authorization ?? '').replace('Bearer ', '');
  asked.push(token);
  const answer = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (req.url !== '/auth/v1/user') return answer(404, {});
  if (token === TOKENS.connector) return answer(200, { id: 'u-connector', app_metadata: { role: 'connector' } });
  if (token === TOKENS.admin) return answer(200, { id: 'u-admin', app_metadata: { role: 'admin' } });
  if (token === TOKENS.roleRemoved) return answer(200, { id: 'u-connector', app_metadata: {} });
  if (token === TOKENS.authDown) return answer(500, { msg: 'down' });
  return answer(403, { error_code: 'session_not_found' });
});

const withEnv = async (env: Record<string, string | undefined>, run: () => Promise<void>) => {
  const before = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  try { await run(); } finally {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
};

test('the two roads of the service-role hand-out', async (t) => {
  await new Promise<void>((resolve) => auth.listen(0, '127.0.0.1', resolve));
  t.after(() => auth.close());
  const url = `http://127.0.0.1:${(auth.address() as AddressInfo).port}`;
  const env = { NEXT_PUBLIC_SUPABASE_URL: url, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'publishable', SUPABASE_SERVICE_ROLE_KEY: 'service-role' };
  const { getAdminServiceRoleClient, NotTheConnector, ReadOnlyEnvironment } = await import('../src/lib/server/admin-auth');
  const byToken = (token: string) => getAdminServiceRoleClient({ kind: 'token', token });
  const refusal = async (token: string) => byToken(token).then(() => 'handed out', (error: unknown) => (error instanceof NotTheConnector ? error.reason : `threw ${String(error)}`));

  await t.test('the connector account\'s authorized token gets the client', () => withEnv(env, async () => {
    const client = await byToken(TOKENS.connector);
    assert.equal(typeof client.rpc, 'function');
  }));

  await t.test('every other token is refused, each for its own reason', () => withEnv(env, async () => {
    assert.equal(await refusal(TOKENS.admin), 'not_the_connector_account', 'the admin\'s token crossed over');
    assert.equal(await refusal(TOKENS.roleRemoved), 'not_the_connector_account', 'a role removed since the token was issued still counted');
    assert.equal(await refusal(TOKENS.revoked), 'session_unknown');
    assert.equal(await refusal(TOKENS.authDown), 'auth_unreachable');
    asked = [];
    assert.equal(await refusal(TOKENS.passwordLogin), 'not_an_authorization');
    assert.deepEqual(asked, [], 'a password sign-in\'s token was sent on to Auth');
  }));

  await t.test('with Auth unreachable nothing is handed out', () => withEnv({ ...env, NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:9' }, async () => {
    assert.equal(await refusal(TOKENS.connector), 'auth_unreachable');
  }));

  await t.test('without the service-role key a valid token is told the environment is read-only', () => withEnv({ ...env, SUPABASE_SERVICE_ROLE_KEY: undefined }, async () => {
    await assert.rejects(byToken(TOKENS.connector), ReadOnlyEnvironment);
  }));

  await t.test('the session road takes no token: outside a browser request it is refused, whatever else is on hand', () => withEnv(env, async () => {
    // No cookies exist here, as none exist on a connector call. A valid connector token lying around changes nothing.
    asked = [];
    await assert.rejects(getAdminServiceRoleClient({ kind: 'session', nextPath: '/admin' }));
    assert.deepEqual(asked, [], 'the session road consulted a token');
  }));

  await t.test('the token road takes no session: an invalid token is refused by the token check alone', () => withEnv(env, async () => {
    // Were cookies consulted, this would fail with Next's "outside a request scope" error instead.
    assert.equal(await refusal('not-a-token'), 'not_an_authorization');
  }));
});
