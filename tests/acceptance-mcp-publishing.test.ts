import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { fakeSupabase } from './fakes/supabase';

// REQ docs/features/mcp-publishing/REQ.md — one test per acceptance criterion that a unit test can carry.
// Each is marked `todo` with its batch until that batch lands; the version cannot close with a mark left.
// Elsewhere: what needs a running server is in tests/runtime/acceptance.runtime.mjs (§5.1-a, §5.1-d);
// what needs a browser or a real token from the local stack is in tests/ui/connector.ui.mjs (§5.1-g,
// §5.1-h, §5.3-a, §5.4-a, §5.4-b, §5.5-a, -c, -d, -f, §6-c); what only the database can show is in
// scripts/db-function-check.sh (§5.3-d, §5.3-h, §5.3-i and both commit orders of §5.3-c); §5.1-e, §5.1-f,
// §5.4-f and §5.6-b are production evidence in the TRACK. §6-b is the existing guard and admin suites.

const ROOT = join(import.meta.dirname, '..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

// Modules a later batch creates are imported by a runtime path so the type check stays green until then.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the modules' types do not exist yet
const load = (path: string): Promise<any> => import(path);
const connector = () => load('../src/lib/server/connector/index.js');

type Row = Record<string, unknown>;
// Ids are what the database issues: the publishing core refuses anything else.
const I1 = '00000000-0000-4000-8000-000000000001';
const item = (over: Row = {}): Row => ({
  id: I1, content_type: 'post', locale: 'en', slug: 'hello', title: 'Hello', summary: null,
  body_markdown: 'one two one', status: 'draft', published_at: null, updated_at: '2026-01-01T00:00:00+00:00',
  revision: 3, cover_image_url: null, seo_title: null, seo_description: null, extra_metadata: {},
  content_item_tags: [], gallery_images: [], project_links: [], ...over,
});

// What a tool is handed: the switch position, the database client, its cache invalidation and its log.
function world(rows: Row[], over: Row = {}) {
  const db = fakeSupabase({ content_items: rows });
  const invalidated: string[] = [];
  const lines: string[] = [];
  const deps = {
    mode: 'full',
    db: db.client,
    invalidate: (tag: string) => { invalidated.push(tag); },
    log: (line: string) => { lines.push(line); },
    origin: 'https://www.example.test',
    ...over,
  };
  const saves = () => db.rpcCalls('save_content_item').map((call) => (call.args as { payload: Row }).payload);
  return { db, deps, invalidated, lines, saves };
}

const jwt = (claims: Row) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.');
const OAUTH = { client_id: 'c1', amr: [{ method: 'oauth_provider/authorization_code' }] };
const account = (role: string | null) => async () => ({ id: 'u1', app_metadata: role ? { role } : {} });

// ---------- §5.1 connecting and authorising ----------

test('acceptance §5.1-b a token of any account but the connector account is refused, the admin included', async () => {
  const { verifyConnectorToken } = await load('../src/lib/server/connector/verify.js');
  for (const role of ['admin', null]) {
    const verdict = await verifyConnectorToken(jwt(OAUTH), { getUser: account(role) });
    assert.equal(verdict.ok, false, `role ${role}`);
  }
  assert.equal((await verifyConnectorToken(jwt(OAUTH), { getUser: account('connector') })).ok, true);
  assert.equal((await verifyConnectorToken(jwt(OAUTH), { getUser: async () => null })).ok, false, 'Auth no longer knows the session');
  assert.equal((await verifyConnectorToken(jwt(OAUTH), { getUser: async () => { throw new Error('timeout'); } })).ok, false, 'Auth unreachable');
});

test('acceptance §5.1-c once the role is removed the same token is refused on its next call', async () => {
  const { verifyConnectorToken } = await load('../src/lib/server/connector/verify.js');
  // The token still carries the old role; only the account record Auth returns now counts.
  const token = jwt({ ...OAUTH, app_metadata: { role: 'connector' } });
  assert.equal((await verifyConnectorToken(token, { getUser: account('connector') })).ok, true);
  assert.equal((await verifyConnectorToken(token, { getUser: account(null) })).ok, false);
});

test('acceptance §5.1-d without a configured connector address the route does not exist, and staging may not configure one', async () => {
  const before = process.env.CONNECTOR_URL;
  delete process.env.CONNECTOR_URL;
  try {
    const { POST } = await load('../src/app/api/mcp/route.js');
    const res = await POST(new Request('https://staging.example.test/api/mcp', { method: 'POST', headers: { authorization: `Bearer ${jwt(OAUTH)}` } }));
    assert.equal(res.status, 404);
  } finally {
    if (before !== undefined) process.env.CONNECTOR_URL = before;
  }
  const { stagingEnvProblems } = await load('../scripts/release/decide.mjs');
  assert.deepEqual(stagingEnvProblems('CONNECTOR_URL=https://staging.example.test/api/mcp\n'), ['CONNECTOR_URL']);
});

test('acceptance §5.1-i a token from signing in with the connector account\'s password is refused', async () => {
  const { verifyConnectorToken } = await load('../src/lib/server/connector/verify.js');
  const passwordLogin = jwt({ amr: [{ method: 'password' }], app_metadata: { role: 'connector' } });
  assert.equal((await verifyConnectorToken(passwordLogin, { getUser: account('connector') })).ok, false);
  // A forged token can claim to be an authorization; it is Auth that does not know it.
  let asked = 0;
  assert.equal((await verifyConnectorToken('not-a-token', { getUser: async () => { asked += 1; return null; } })).ok, false);
  assert.equal(asked, 0, 'a token that could never pass was sent to Auth');
});

// ---------- §5.2 reading ----------

test('acceptance §5.2-a the list holds drafts and published items with their status, and filters by type and status', async () => {
  const { callTool } = await connector();
  const { deps } = world([item(), item({ id: 'i2', slug: 'live', status: 'published' }), item({ id: 'i3', slug: 'thought', content_type: 'note' })]);
  const slugs = async (input: Row) => (await callTool('list_items', input, deps)).items.map((entry: Row) => `${entry.type}/${entry.slug}:${entry.status}`).sort();
  assert.deepEqual(await slugs({}), ['note/thought:draft', 'post/hello:draft', 'post/live:published']);
  assert.deepEqual(await slugs({ type: 'post' }), ['post/hello:draft', 'post/live:published']);
  assert.deepEqual(await slugs({ status: 'published' }), ['post/live:published']);
});

test('acceptance §5.2-b one item comes back with every field the editor edits, its version and a preview address', async () => {
  const { callTool, EDITABLE_FIELDS, FIELDS } = await connector();
  const { deps } = world([item({ status: 'published' })]);
  const result = await callTool('get_item', { type: 'post', slug: 'hello' }, deps);
  // What the editor edits is what its action hands the publishing core, less what no writer chooses.
  const action = read('src/app/admin/(protected)/content/actions.ts');
  const handed = action.slice(action.indexOf('await publishContent('), action.indexOf('} catch', action.indexOf('await publishContent(')));
  const formFields = [...handed.matchAll(/^ {6}(\w+)[:,]/gm)].map((m) => m[1]).filter((name) => !['type', 'id', 'status', 'metadata'].includes(name));
  assert.ok(formFields.length >= 10, `found ${formFields.length} form fields — the scan looks broken`);
  assert.deepEqual(Object.values(FIELDS).sort(), formFields.sort());
  for (const field of EDITABLE_FIELDS) assert.ok(field in result.item, `get_item is missing ${field}`);
  assert.equal(result.version, '3');
  assert.match(result.preview_url, /^https:\/\/www\.example\.test\/admin\/content\/post\/hello\?.*preview/);
  assert.match(result.public_url, /\/posts\/hello$/);
  // A relation comes back with what it holds, in the album's order — not merely under its name.
  const image = (name: string, position: number) => ({ storage_path: `gallery/album/${name}.webp`, public_url: `/${name}.webp`, alt_text: name, sort_order: position, captured_at: null, created_at: '2026-01-01T00:00:00Z' });
  const album = await callTool('get_item', { type: 'gallery', slug: 'album' }, world([item({ content_type: 'gallery', slug: 'album', gallery_images: [image('second', 1), image('first', 0)] })]).deps);
  assert.deepEqual(album.item.images, [
    { storage_path: 'gallery/album/first.webp', public_url: '/first.webp', alt_text: 'first', captured_at: null },
    { storage_path: 'gallery/album/second.webp', public_url: '/second.webp', alt_text: 'second', captured_at: null },
  ]);
  const link = { label: 'Repo', url: 'https://example.com/repo', link_type: 'repository' };
  const project = await callTool('get_item', { type: 'project', slug: 'tool' }, world([item({ content_type: 'project', slug: 'tool', project_links: [link] })]).deps);
  assert.deepEqual(project.item.links, [link]);
  assert.equal(project.public_url, undefined, 'a draft was given a public address');
});

test('acceptance §5.2-c reading an item that does not exist says so', async () => {
  const { callTool } = await connector();
  const result = await callTool('get_item', { type: 'post', slug: 'nope' }, world([]).deps);
  assert.deepEqual([result.ok, result.reason], [false, 'not_found']);
});

// ---------- §5.3 saving drafts ----------

test('acceptance §5.3-b the draft tool refuses a published item and leaves it alone', async () => {
  const { callTool } = await connector();
  const w = world([item({ status: 'published' })]);
  const result = await callTool('save_draft', { id: I1, version: '3', title: 'Changed' }, w.deps);
  assert.equal(result.ok, false);
  assert.match(result.next, /publish_change/);
  assert.deepEqual(w.saves(), []);
});

test('acceptance §5.3-c a stale version is refused with the current one, and the caller\'s version is what reaches the database', async () => {
  const { callTool } = await connector();
  const w = world([item()]);
  const stale = await callTool('save_draft', { id: I1, version: '2', title: 'Changed' }, w.deps);
  assert.deepEqual([stale.ok, stale.reason, stale.current_version], [false, 'version_conflict', '3']);
  assert.deepEqual(w.saves(), []);
  await callTool('save_draft', { id: I1, version: '3', title: 'Changed' }, w.deps);
  assert.equal(w.saves()[0].expect_revision, '3');
});

test('acceptance §5.3-d a new draft is insert-only: the save carries the expectation that nothing is there', async () => {
  const { callTool } = await connector();
  const w = world([]);
  await callTool('save_draft', { type: 'post', slug: 'fresh', locale: 'en', title: 'Fresh', body: 'text' }, w.deps);
  assert.equal(w.saves()[0].expect_absent, true);
  assert.equal(w.saves()[0].status, 'draft');
});

test('acceptance §5.3-e submitting only the title keeps the body, tags, images and links', async () => {
  const { callTool } = await connector();
  const link = { label: 'Repo', url: 'https://example.com', link_type: 'repository' };
  const project = world([item({ content_type: 'project', content_item_tags: [{ content_tags: { name: 'Travel', slug: 'travel' } }], project_links: [link] })]);
  await callTool('save_draft', { id: I1, version: '3', title: 'Only this' }, project.deps);
  const saved = project.saves()[0];
  assert.deepEqual([saved.title, saved.body_markdown, saved.tags, saved.links], ['Only this', 'one two one', ['Travel'], [link]]);

  const image = (name: string, position: number) => ({ storage_path: `gallery/hello/${name}.webp`, public_url: `/${name}.webp`, alt_text: name, sort_order: position, captured_at: '2026-01-02T03:04:05+00:00', created_at: '2026-01-01T00:00:00Z' });
  const album = world([item({ content_type: 'gallery', gallery_images: [image('second', 5), image('first', 2)] })]);
  await callTool('save_draft', { id: I1, version: '3', title: 'Only this' }, album.deps);
  assert.deepEqual(album.saves()[0].images, [
    { storage_path: 'gallery/hello/first.webp', public_url: '/first.webp', alt_text: 'first', captured_at: '2026-01-02T03:04:05+00:00', sort_order: 0 },
    { storage_path: 'gallery/hello/second.webp', public_url: '/second.webp', alt_text: 'second', captured_at: '2026-01-02T03:04:05+00:00', sort_order: 1 },
  ]);
});

test('acceptance §5.3-f an exact replacement must match once; zero or two matches change nothing', async () => {
  const { callTool } = await connector();
  const w = world([item()]);
  for (const find of ['absent', 'one']) {
    const result = await callTool('save_draft', { id: I1, version: '3', body_replace: { find, replace: 'x' } }, w.deps);
    assert.equal(result.ok, false, `"${find}"`);
  }
  assert.equal((await callTool('save_draft', { id: I1, version: '3', body: 'all', body_replace: { find: 'two', replace: 'x' } }, w.deps)).ok, false, 'both body forms at once');
  assert.deepEqual(w.saves(), []);
  await callTool('save_draft', { id: I1, version: '3', body_replace: { find: 'two', replace: '2' } }, w.deps);
  assert.equal(w.saves()[0].body_markdown, 'one 2 one');
  // Two occurrences that share a letter are still two.
  for (const [body, find] of [['banana', 'ana'], ['aaa', 'aa']]) {
    const overlapping = world([item({ body_markdown: body })]);
    const result = await callTool('save_draft', { id: I1, version: '3', body_replace: { find, replace: 'X' } }, overlapping.deps);
    assert.deepEqual([result.ok, result.reason], [false, 'passage_not_unique'], `"${find}" in "${body}"`);
    assert.match(result.next, /occurs 2 times/);
    assert.deepEqual(overlapping.saves(), []);
  }
});

test('acceptance §5.3-g one validator for both doors refuses a bad slug, a javascript: link and an image from elsewhere', async () => {
  const { validateContent } = await load('../src/lib/server/publishing.js');
  process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://project.supabase.co';
  const stored = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/media/gallery/album/a.webp`;
  const good = { type: 'gallery', slug: 'album', lang: 'en', title: 'Album', content: `![a](/a.png) ![b][ref]\n\n[ref]: ${stored}`, status: 'draft', tags: [], cover: '/cover.png', images: [{ storage_path: 'gallery/album/a.webp', public_url: stored }], links: [] };
  assert.deepEqual(validateContent(good).errors, undefined);
  const okLink = { label: 'x', url: 'https://example.com', link_type: 'other' };
  const bad: Record<string, [string, Row]> = {
    slug: ['slug', { slug: 'Not A Slug' }],
    link: ['links', { type: 'project', images: [], links: [{ ...okLink, url: 'javascript:alert(1)' }] }],
    cover: ['cover', { cover: 'https://elsewhere.example/c.png' }],
    'cover on the storage host but not in its storage': ['cover', { cover: `${process.env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1/health` }],
    'album image': ['images', { images: [{ storage_path: 'x', public_url: 'https://elsewhere.example/a.png' }] }],
    'body image': ['content', { content: '![a](https://elsewhere.example/a.png)' }],
    'body image by reference': ['content', { content: '![a][r]\n\n[r]: https://elsewhere.example/a.png' }],
    'protocol-relative body image': ['content', { content: '![a](//elsewhere.example/a.png)' }],
    'images on what is not an album': ['images', { type: 'post' }],
    'links on what is not a project': ['links', { links: [okLink] }],
    'a display date that is no date': ['displayDate', { displayDate: 'next spring' }],
    'a tag the form would split in two': ['tags', { tags: ['AI, ML'] }],
    'a capture date that is no date': ['images', { images: [{ storage_path: 'x', public_url: stored, captured_at: '2026-02-30' }] }],
  };
  const { callTool, FIELDS } = await connector();
  const toolName = Object.fromEntries(Object.entries(FIELDS).map(([tool, core]) => [core, tool])) as Record<string, string>;
  // The same item as a tool caller words it; the status is the tool's own to set.
  const asToolInput = (core: Row) => Object.fromEntries(Object.entries(core).filter(([field]) => field !== 'status').map(([field, value]) => [toolName[field] ?? field, value]));
  assert.equal((await callTool('save_draft', asToolInput(good), world([]).deps)).ok, true, 'the connector refused what the validator accepts');
  for (const [name, [field, change]] of Object.entries(bad)) {
    assert.deepEqual(Object.keys(validateContent({ ...good, ...change }).errors ?? {}), [field], name);
    const w = world([]);
    const refused = await callTool('save_draft', asToolInput({ ...good, ...change }), w.deps);
    assert.deepEqual([refused.reason, Object.keys(refused.errors ?? {}), w.saves()], ['invalid', [toolName[field]], []], `through the connector: ${name}`);
  }
  // The admin form has no rules of its own: it decodes its fields and hands the item to the core.
  const action = read('src/app/admin/(protected)/content/actions.ts');
  assert.match(action, /publishContent\(/);
  assert.doesNotMatch(action, /isValidSlug|isAllowedImageUrl|isSafeExternalUrl|from 'zod'/);
});

test('acceptance §5.3-i a connector save asks the database to keep existing tag names', async () => {
  const { callTool } = await connector();
  const w = world([item()]);
  await callTool('save_draft', { id: I1, version: '3', tags: ['travel'] }, w.deps);
  await callTool('save_draft', { type: 'post', slug: 'fresh', locale: 'en', title: 'Fresh', body: 'text', tags: ['travel'] }, w.deps);
  await callTool('publish_change', { id: I1, version: '4', action: 'publish', tags: ['travel'] }, w.deps);
  assert.deepEqual(w.saves().map((payload) => payload.keep_tag_names), [true, true, true], 'a change, a new item, a publication');
});

// ---------- §5.4 publish-level operations ----------

test('acceptance §5.4-c the tool list is the agreed seven and nothing deletes', async () => {
  const { toolsFor } = await connector();
  assert.deepEqual(toolsFor('full').sort(), ['get_item', 'get_upload_link', 'list_items', 'list_tags', 'list_uploads', 'publish_change', 'save_draft']);
  assert.deepEqual(toolsFor('full').filter((name: string) => /delete|remove|destroy/.test(name)), []);
});

test('acceptance §5.4-d a publish-level call with a stale version is refused and saves nothing', async () => {
  const { callTool } = await connector();
  const w = world([item({ status: 'published' })]);
  for (const action of ['update', 'unpublish']) {
    const result = await callTool('publish_change', { id: I1, version: '2', action }, w.deps);
    assert.deepEqual([result.ok, result.reason], [false, 'version_conflict'], action);
  }
  assert.equal((await callTool('publish_change', { id: I1, version: '3', action: 'publish' }, w.deps)).ok, false, 'publishing what is already published');
  assert.deepEqual([w.saves(), w.invalidated], [[], []]);
  const draft = world([item()]);
  const stale = await callTool('publish_change', { id: I1, version: '2', action: 'publish' }, draft.deps);
  assert.deepEqual([stale.ok, stale.reason, stale.current_version], [false, 'version_conflict', '3'], 'publish');
  assert.deepEqual([draft.saves(), draft.invalidated], [[], []]);
});

test('acceptance §5.4-e when the refresh request throws, the result still says saved and names the delay', async () => {
  const { callTool } = await connector();
  const w = world([item()], { invalidate: () => { throw new Error('no store'); } });
  const result = await callTool('publish_change', { id: I1, version: '3', action: 'publish' }, w.deps);
  assert.equal(result.ok, true);
  assert.equal(result.refresh_requested, false);
  assert.match(result.message, /已保存.*一小时|saved.*hour/i);
  assert.equal(w.saves().length, 1);
});

// ---------- §5.5 images ----------

const storageOf = (count: number) => ({
  list: async (_prefix: string, { limit, offset }: { limit: number; offset: number }) =>
    Array.from({ length: count }, (_, i) => ({ name: `img-${String(i).padStart(2, '0')}.webp`, created_at: `2026-01-01T00:00:${String(i).padStart(2, '0')}Z` })).slice(offset, offset + limit),
  thumbnail: async (path: string) => ({ mimeType: 'image/webp', data: Buffer.from(path).toString('base64') }),
  publicUrl: (path: string) => `https://project.supabase.co/storage/v1/object/public/media/${path}`,
});

test('acceptance §5.5-b/-e an uploaded image is read back with its address and a thumbnail, and no item is written', async () => {
  const { callTool } = await connector();
  const w = world([item()], { storage: storageOf(3) });
  const before = JSON.stringify(w.db.rows('content_items'));
  const result = await callTool('list_uploads', { type: 'post', slug: 'hello' }, w.deps);
  assert.match(result.images[0].url, /\/media\/post\/hello\/img-00\.webp$/);
  assert.ok(result.images[0].name && result.images[0].uploaded_at);
  // One picture per image, each the picture of the image at its own place in the list.
  assert.deepEqual(result.thumbnails.map((picture: { data: string }) => Buffer.from(picture.data, 'base64').toString()), result.images.map((image: Row) => image.path));
  assert.deepEqual([w.saves(), JSON.stringify(w.db.rows('content_items'))], [[], before], 'reading uploads back changed an item');

  // One picture that cannot be made: no pictures at all, so none is taken for another's; the list still comes.
  const broken = { ...storageOf(3), thumbnail: async (path: string) => { if (path.endsWith('img-01.webp')) throw new Error('unreadable'); return { mimeType: 'image/jpeg', data: '' }; } };
  const partial = await callTool('list_uploads', { type: 'post', slug: 'hello' }, world([], { storage: broken }).deps);
  assert.deepEqual([partial.ok, partial.reason, partial.failed, partial.thumbnails, partial.images.length], [false, 'thumbnails_failed', ['img-01.webp'], undefined, 3]);
  const down = await callTool('list_uploads', { type: 'post', slug: 'hello' }, world([], { storage: { ...storageOf(1), list: async () => { throw new Error('storage down'); } } }).deps);
  assert.deepEqual([down.ok, down.reason], [false, 'storage_unavailable']);
  assert.match((await callTool('get_upload_link', { type: 'post', slug: 'hello' }, w.deps)).url, /\/admin\/upload\/post\/hello$/);
  assert.equal((await callTool('get_upload_link', { type: 'post', slug: 'Not A Slug' }, w.deps)).ok, false);
});

test('acceptance §5.5-g one image more than a page holds is still reached by following the cursor', async () => {
  const { callTool, UPLOADS_PAGE_SIZE } = await connector();
  const w = world([], { storage: storageOf(UPLOADS_PAGE_SIZE + 1) });
  const first = await callTool('list_uploads', { type: 'post', slug: 'hello' }, w.deps);
  assert.equal(first.images.length, UPLOADS_PAGE_SIZE);
  const second = await callTool('list_uploads', { type: 'post', slug: 'hello', cursor: first.next_cursor }, w.deps);
  assert.deepEqual([second.images.length, second.next_cursor], [1, undefined]);
  // The last one, not an earlier one again.
  const names = [...first.images, ...second.images].map((image: Row) => image.name);
  assert.deepEqual(names, Array.from({ length: UPLOADS_PAGE_SIZE + 1 }, (_, i) => `img-${String(i).padStart(2, '0')}.webp`));
  // Whatever offset the tool can hand out, it takes back.
  assert.equal((await callTool('list_uploads', { type: 'post', slug: 'hello', cursor: '1000000' }, w.deps)).ok, true);
});

// ---------- §5.6 switch and trace ----------

test('acceptance §5.6-a switched off, every call is refused; an unreadable switch counts as off', async () => {
  const { callTool, toolsFor, readMode } = await connector();
  assert.deepEqual(toolsFor('off'), []);
  const result = await callTool('list_items', {}, world([item()], { mode: 'off' }).deps);
  assert.deepEqual([result.ok, result.reason], [false, 'connector_off']);
  const stateOf = (rows: Row[]) => fakeSupabase({ connector_state: rows }).client;
  assert.equal(await readMode(stateOf([{ mode: 'full' }])), 'full');
  for (const rows of [[], [{ mode: 'full' }, { mode: 'off' }], [{ mode: 'everything' }]]) assert.equal(await readMode(stateOf(rows)), 'off', JSON.stringify(rows));
  assert.equal(await readMode({ from: () => { throw new Error('unreachable'); } }), 'off');
});

test('acceptance §5.6-e read-only lists the read tools alone and refuses every write tool by name', async () => {
  const { callTool, toolsFor } = await connector();
  assert.deepEqual(toolsFor('read').sort(), ['get_item', 'list_items', 'list_tags']);
  const w = world([item()], { mode: 'read', storage: storageOf(1) });
  const writes: [string, Row][] = [
    ['save_draft', { id: I1, version: '3', title: 'x' }], ['publish_change', { id: I1, version: '3', action: 'publish' }],
    ['get_upload_link', { type: 'post', slug: 'hello' }], ['list_uploads', { type: 'post', slug: 'hello' }],
  ];
  for (const [name, input] of writes) assert.equal((await callTool(name, input, w.deps)).ok, false, name);
  assert.deepEqual(w.saves(), []);
});

test('acceptance §5.6-c / §6-a an accepted and a refused write each leave one line with the five fields and nothing secret', async () => {
  const { callTool } = await connector();
  const w = world([item()]);
  await callTool('save_draft', { id: I1, version: '3', body: 'SECRET-BODY' }, w.deps);
  await callTool('save_draft', { id: I1, version: '1', body: 'SECRET-BODY' }, w.deps);
  await callTool('list_items', {}, w.deps);
  // What a caller mistakenly puts where a slug or a type goes — a sentence, a pasted token — is not written down.
  await callTool('save_draft', { type: 'post', slug: 'eyJhbGciOi.SECRET-TOKEN', locale: 'en', title: 'T', body: 'SECRET-BODY' }, w.deps);
  await callTool('save_draft', { type: 'SECRET-TYPE', slug: 'a SECRET sentence, not a slug', locale: 'en', title: 'T' }, w.deps);
  assert.equal(w.lines.length, 4, 'one line per write call, none for a read');
  for (const line of w.lines) {
    const entry = JSON.parse(line);
    assert.deepEqual(Object.keys(entry).sort(), ['result', 'slug', 'time', 'tool', 'type']);
    assert.ok(Math.abs(Date.parse(entry.time) - Date.now()) < 60_000, `not the time of the call: ${entry.time}`);
    assert.doesNotMatch(line, /SECRET|Bearer|eyJ/);
  }
  assert.deepEqual(w.lines.map((line) => { const { tool, type, slug, result } = JSON.parse(line); return [tool, type, slug, result]; }), [
    ['save_draft', 'post', 'hello', 'saved'], ['save_draft', 'post', 'hello', 'version_conflict'],
    ['save_draft', 'post', null, 'invalid'], ['save_draft', null, null, 'invalid_input'],
  ]);
});

test('acceptance §5.6-c the write calls of a request are found by name, whatever else the body holds', async () => {
  const { tracedCalls } = await connector();
  const call = (name: unknown, input?: unknown) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input } });
  assert.deepEqual(tracedCalls(JSON.stringify(call('save_draft', { slug: 'a' }))), [{ name: 'save_draft', input: { slug: 'a' } }]);
  assert.deepEqual(tracedCalls(JSON.stringify([call('publish_change', 'not an object'), call('list_items', {}), call('get_upload_link', {}), call('constructor', {}), call(7)])), [{ name: 'publish_change', input: {} }]);
  for (const body of ['', 'not json', 'null', '[null, 3]', JSON.stringify({ method: 'tools/list' }), JSON.stringify({ method: 'tools/call' }), JSON.stringify({ method: 'tools/call', params: null })]) assert.deepEqual(tracedCalls(body), [], body);
});

test('acceptance §5.6-d the runbook covers adding the connector, stopping one client, the switch, a leak and the ask-every-time setting', () => {
  const runbook = read('docs/DEPLOYMENT.md');
  const section = runbook.slice(runbook.search(/^#+ .*connector/im));
  for (const topic of [/add(ing)? the connector/i, /stop(ping)? one client/i, /off[\s\S]*read-only[\s\S]*full/i, /leak/i, /ask every time|always ask/i, /only[\s\S]*password[\s\S]*just started/i]) {
    assert.match(section, topic, `the connector section does not cover ${topic}`);
  }
});

// ---------- DESIGN §7 invariants ----------

test('DESIGN §7 the save function is called by the content repo alone, and the repo\'s save by the publishing core alone', async () => {
  const { readdirSync, statSync } = await import('node:fs');
  const walk = (dir: string): string[] => readdirSync(join(ROOT, dir)).flatMap((name) => (statSync(join(ROOT, dir, name)).isDirectory() ? walk(join(dir, name)) : /\.tsx?$/.test(name) ? [join(dir, name)] : []));
  const files = walk('src');
  assert.deepEqual(files.filter((path) => read(path).includes("'save_content_item'")), ['src/lib/server/content-repo.ts']);
  assert.deepEqual(files.filter((path) => /\bsaveContent\(/.test(read(path)) && path !== 'src/lib/server/content-repo.ts'), ['src/lib/server/publishing.ts']);
});
