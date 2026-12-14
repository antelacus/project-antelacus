import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

// The connector's address, end to end through the SDK (mcp-publishing DESIGN §2, §6): Supabase is a
// stand-in server that answers the two things the route asks it — who a token belongs to, and what the
// tables hold — so what is under test is the order of the checks, what each refusal looks like, and which
// credential reaches the database: the server's own, never the caller's token.

const jwt = (claims: Record<string, unknown>) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');
const authorized = (sub: string) => jwt({ sub, client_id: 'c1', exp: Math.floor(Date.now() / 1000) + 3600, amr: [{ method: 'oauth_provider/authorization_code' }] });
const CONNECTOR = authorized('connector');
const ADMIN = authorized('admin');
const UNKNOWN = authorized('gone');
const SERVICE_KEY = 'service-role-key';

let mode: unknown[] = [{ mode: 'read' }];
let authUp = true;
let dataRequests: { path: string; authorization: string }[] = [];

const supabase = createServer((req, res) => {
  const answer = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const token = (req.headers.authorization ?? '').replace('Bearer ', '');
  const path = (req.url ?? '').split('?')[0];
  if (path === '/auth/v1/user') {
    if (!authUp) return answer(500, {});
    if (token === CONNECTOR) return answer(200, { id: 'u-connector', app_metadata: { role: 'connector' } });
    if (token === ADMIN) return answer(200, { id: 'u-admin', app_metadata: { role: 'admin' } });
    return answer(403, { error_code: 'session_not_found' });
  }
  dataRequests.push({ path, authorization: token });
  if (path === '/rest/v1/connector_state') return answer(200, mode);
  if (path === '/rest/v1/content_tags') return answer(200, [{ slug: 'lakes', name: 'Lakes' }]);
  return answer(404, {});
});

const ADDRESS = 'https://site.example.test/api/mcp';
const rpc = (method: string, params: unknown = {}) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
const request = (token: string | null, body = rpc('tools/list'), method = 'POST') =>
  new Request(ADDRESS, {
    method,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(method === 'POST' ? { body } : {}),
  });
// A reply is one JSON document, or the same document as the single event of a stream.
const reply = async (res: Response) => {
  const text = await res.text();
  const data = /^data: (.*)$/m.exec(text)?.[1] ?? text;
  return JSON.parse(data) as { result?: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean }; error?: { message: string } };
};

test('the connector\'s address', async (t) => {
  await new Promise<void>((resolve) => supabase.listen(0, '127.0.0.1', resolve));
  t.after(() => supabase.close());
  const before = { ...process.env };
  t.after(() => { process.env = before; });
  process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${(supabase.address() as AddressInfo).port}`;
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'publishable';
  process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_KEY;
  process.env.CONNECTOR_URL = ADDRESS;
  const { POST, GET } = await import('../src/app/api/mcp/route');
  const metadata = await import('../src/app/.well-known/oauth-protected-resource/api/mcp/route');
  // Everything the route writes to the container's log, for the whole run and for the subtest at hand.
  const everything: string[] = [];
  let logged: string[] = [];
  for (const stream of ['log', 'error', 'warn', 'info'] as const) t.mock.method(console, stream, (...words: unknown[]) => { const line = words.map(String).join(' '); everything.push(line); logged.push(line); });
  const traces = () => logged.filter((line) => line.startsWith('[connector] {')).map((line) => { const { tool, type, slug, result } = JSON.parse(line.slice('[connector] '.length)); return [tool, type, slug, result]; });
  t.beforeEach(() => { mode = [{ mode: 'read' }]; authUp = true; dataRequests = []; logged = []; });

  await t.test('without a token, or with one Auth does not know: 401, where to authorise, and nothing else', async () => {
    for (const token of [null, 'not-a-token', UNKNOWN]) {
      const res = await POST(request(token));
      assert.equal(res.status, 401);
      assert.match(res.headers.get('www-authenticate') ?? '', /resource_metadata="https:\/\/site\.example\.test\/\.well-known\/oauth-protected-resource\/api\/mcp"/);
      assert.doesNotMatch(await res.text(), /list_items/);
    }
    assert.deepEqual(dataRequests, [], 'the database was read before the token was accepted');
  });

  await t.test('the metadata names this address and Supabase Auth', async () => {
    const res = metadata.GET();
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { resource: ADDRESS, authorization_servers: [`${process.env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1`], bearer_methods_supported: ['header'] });
  });

  await t.test('the admin\'s token is refused outright, not sent to authorise again', async () => {
    for (const body of [rpc('tools/list'), rpc('tools/call', { name: 'list_tags', arguments: {} })]) {
      const res = await POST(request(ADMIN, body));
      assert.equal(res.status, 403);
      assert.equal(res.headers.get('www-authenticate'), null);
      assert.deepEqual(await res.json(), { error: 'This account may not use the connector.' });
    }
    assert.deepEqual(dataRequests, []);
  });

  await t.test('with Auth unreachable a good token is refused without being called invalid', async () => {
    authUp = false;
    const res = await POST(request(CONNECTOR));
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('www-authenticate'), null);
    assert.deepEqual(dataRequests, []);
  });

  await t.test('switched off, or with a switch that cannot be read, nothing is listed and nothing is called', async () => {
    for (const rows of [[{ mode: 'off' }], [], [{ mode: 'read' }, { mode: 'full' }], [{ mode: 'everything' }]]) {
      mode = rows;
      for (const body of [rpc('tools/list'), rpc('tools/call', { name: 'list_tags', arguments: {} })]) {
        const res = await POST(request(CONNECTOR, body));
        assert.equal(res.status, 503, JSON.stringify(rows));
        assert.deepEqual(await res.json(), { error: 'The connector is switched off.' });
      }
    }
    assert.deepEqual([...new Set(dataRequests.map((entry) => entry.path))], ['/rest/v1/connector_state']);
  });

  await t.test('switched to read: the read tools are listed, and a call reads with the server\'s credential, not the caller\'s token', async () => {
    const listed = await reply(await POST(request(CONNECTOR)));
    assert.deepEqual(listed.result?.tools?.map((tool) => tool.name).sort(), ['get_item', 'list_items', 'list_tags']);

    const called = await reply(await POST(request(CONNECTOR, rpc('tools/call', { name: 'list_tags', arguments: {} }))));
    assert.equal(called.result?.isError, false);
    assert.deepEqual(JSON.parse(called.result?.content?.[0].text ?? ''), { ok: true, tags: [{ slug: 'lakes', name: 'Lakes' }] });
    // The token is shown to Auth and goes no further (the MCP specification: no token passthrough).
    assert.ok(dataRequests.length > 0 && dataRequests.every((entry) => entry.authorization === SERVICE_KEY), 'the database was asked with something other than the server\'s own key');
  });

  await t.test('where the server has no credential of its own there is no connector to call: nothing is read with the token instead', async () => {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    try {
      for (const body of [rpc('tools/list'), rpc('tools/call', { name: 'list_tags', arguments: {} })]) {
        const res = await POST(request(CONNECTOR, body));
        assert.equal(res.status, 503);
        assert.deepEqual(await res.json(), { error: 'The connector cannot run in this environment.' });
      }
      assert.deepEqual(dataRequests, []);
    } finally {
      process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_KEY;
    }
  });

  // Next gathers the cache invalidations a handler asked for at the moment it returns; one asked for
  // while a streamed body is being read is dropped without a word, and the public pages stay stale.
  await t.test('the tool has run to its end by the time the handler returns', async () => {
    mode = [{ mode: 'read' }];
    dataRequests = [];
    const answered = await POST(request(CONNECTOR, rpc('tools/call', { name: 'list_tags', arguments: {} })));
    assert.ok(dataRequests.some((r) => r.path === '/rest/v1/content_tags'), 'the handler returned before the tool had run');
    assert.match((await reply(answered)).result?.content?.[0]?.text ?? '', /lakes/);
  });

  const ITEM = '00000000-0000-4000-8000-000000000001';
  const WRITES: [string, Record<string, unknown>][] = [
    ['save_draft', { id: ITEM, version: '3', title: 'x' }], ['publish_change', { id: ITEM, version: '3', action: 'publish' }],
    ['get_upload_link', { type: 'post', slug: 'hello' }], ['list_uploads', { type: 'post', slug: 'hello' }],
  ];

  await t.test('no write tool is there to call while the switch stands at read, however well-formed the call', async () => {
    for (const [name, input] of WRITES) {
      const res = await reply(await POST(request(CONNECTOR, rpc('tools/call', { name, arguments: input }))));
      assert.ok(res.error || res.result?.isError, `${name} was callable`);
    }
    assert.deepEqual([...new Set(dataRequests.map((entry) => entry.path))], ['/rest/v1/connector_state'], 'a refused write reached the database');
    // The two that change content leave their line though no tool ran (REQ §5.6 rule 3).
    assert.deepEqual(traces(), [['save_draft', null, null, 'not_available'], ['publish_change', null, null, 'not_available']]);
  });

  await t.test('a write call the protocol layer refuses for its shape leaves its line too, with nothing of what was sent but a type and a slug', async () => {
    mode = [{ mode: 'full' }];
    const refused = await reply(await POST(request(CONNECTOR, rpc('tools/call', { name: 'save_draft', arguments: { type: 'post', slug: 'hello', titel: 'SECRET-BODY' } }))));
    assert.ok(refused.error || refused.result?.isError, 'a misspelt field was accepted');
    await POST(request(CONNECTOR, rpc('tools/call', { name: 'publish_change', arguments: { id: 'SECRET-ID', version: '1', action: 'publish', slug: 'a SECRET sentence' } })));
    assert.deepEqual(traces(), [['save_draft', 'post', 'hello', 'invalid_input'], ['publish_change', null, null, 'invalid_input']]);
    assert.doesNotMatch(logged.join('\n'), /SECRET/);
  });

  await t.test('a write call that reaches its tool leaves one line, not two; a read leaves none', async () => {
    mode = [{ mode: 'full' }];
    const answered = await reply(await POST(request(CONNECTOR, rpc('tools/call', { name: 'save_draft', arguments: { title: 'neither a new item nor a change' } }))));
    assert.equal(JSON.parse(answered.result?.content?.[0].text ?? '{}').reason, 'invalid_input');
    await POST(request(CONNECTOR, rpc('tools/call', { name: 'list_tags', arguments: {} })));
    await POST(request(CONNECTOR, rpc('tools/list')));
    assert.deepEqual(traces(), [['save_draft', null, null, 'invalid_input']]);
  });

  await t.test('a write call that arrives while the connector is switched off leaves its line', async () => {
    mode = [{ mode: 'off' }];
    assert.equal((await POST(request(CONNECTOR, rpc('tools/call', { name: 'publish_change', arguments: { id: ITEM, version: '3', action: 'unpublish' } })))).status, 503);
    assert.deepEqual(traces(), [['publish_change', null, null, 'connector_off']]);
  });

  await t.test('a caller that is not the connector account leaves no line: nothing it sends is read', async () => {
    for (const token of [null, UNKNOWN, ADMIN]) await POST(request(token, rpc('tools/call', { name: 'save_draft', arguments: { type: 'post', slug: 'hello' } })));
    assert.deepEqual(traces(), []);
  });

  await t.test('the session operations of the protocol are not offered, and still ask for the token first', async () => {
    assert.equal((await GET(request(null, '', 'GET'))).status, 401);
    assert.equal((await GET(request(CONNECTOR, '', 'GET'))).status, 405);
  });

  await t.test('no token and no authorization header was written to the log by anything above', () => {
    assert.ok(everything.length > 0, 'nothing was captured — the check below would prove nothing');
    assert.doesNotMatch(everything.join('\n'), new RegExp([CONNECTOR, ADMIN, UNKNOWN, SERVICE_KEY, 'Bearer', 'not-a-token'].join('|')));
  });

  await t.test('where no address is configured there is no connector', async () => {
    delete process.env.CONNECTOR_URL;
    try {
      assert.equal((await POST(request(CONNECTOR))).status, 404);
      assert.equal(metadata.GET().status, 404);
    } finally {
      process.env.CONNECTOR_URL = ADDRESS;
    }
  });
});
