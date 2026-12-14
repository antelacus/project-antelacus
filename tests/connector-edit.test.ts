import test from 'node:test';
import assert from 'node:assert/strict';

import { callTool, type ToolDeps } from '../src/lib/server/connector';
import { ReadOnlyEnvironment } from '../src/lib/server/supabase-env';
import { fakeSupabase } from './fakes/supabase';

// The connector's editing rules beyond the acceptance criteria (mcp-publishing DESIGN §4): what an omitted,
// a null and a list value each mean, what each action requires, and how a refusal is worded for a model.

type Row = Record<string, unknown>;
const ID = '00000000-0000-4000-8000-000000000001';
const row = (over: Row = {}): Row => ({
  id: ID, content_type: 'project', locale: 'en', slug: 'tool', title: 'Tool', summary: 'What it is', body_markdown: 'Body with $1 and $& in it',
  status: 'draft', published_at: null, updated_at: '2026-01-01T00:00:00+00:00', revision: 7, cover_image_url: '/images/cover.png',
  seo_title: 'SEO', seo_description: null, extra_metadata: { displayDate: '2026', featured: true },
  content_item_tags: [{ content_tags: { name: 'Tools' } }], gallery_images: [],
  project_links: [{ label: 'Repo', url: 'https://example.com/repo', link_type: 'repository' }], ...over,
});

function world(rows: Row[], over: Partial<ToolDeps> = {}) {
  const db = fakeSupabase({ content_items: rows });
  const invalidated: string[] = [];
  const lines: Row[] = [];
  const deps = {
    mode: 'full', readClient: db.client, writeClient: async () => db.client, origin: 'https://www.example.test',
    invalidate: (tag: string) => { invalidated.push(tag); },
    log: (line: string) => { lines.push(JSON.parse(line)); },
    ...over,
  } as unknown as ToolDeps;
  const saved = () => db.rpcCalls('save_content_item').map((call) => (call.args as { payload: Row }).payload);
  return { deps, invalidated, lines, saved };
}

test('null clears a field, a list replaces the list, and what the editor does not show rides along', async () => {
  const w = world([row()]);
  const result = await callTool('save_draft', { id: ID, version: '7', summary: null, cover: null, display_date: null, tags: [], links: [] }, w.deps);
  assert.equal(result.ok, true);
  const [payload] = w.saved();
  assert.deepEqual([payload.summary, payload.cover_image_url, payload.tags, payload.links], [null, null, [], []]);
  assert.deepEqual(payload.extra_metadata, { featured: true }, 'the display date was not cleared, or the other metadata was lost');
  assert.deepEqual([payload.title, payload.seo_title, payload.body_markdown], ['Tool', 'SEO', 'Body with $1 and $& in it']);
});

test('an exact replacement is literal on both sides', async () => {
  const w = world([row()]);
  await callTool('save_draft', { id: ID, version: '7', body_replace: { find: '$1 and $&', replace: '$& twice $1' } }, w.deps);
  assert.equal(w.saved()[0].body_markdown, 'Body with $& twice $1 in it');
});

test('a new draft names what it is; a change names which item and which version', async () => {
  const w = world([]);
  for (const input of [{ slug: 'a', locale: 'en', title: 'A' }, { type: 'post', locale: 'en', title: 'A' }, { type: 'post', slug: 'a', title: 'A' }, { id: ID, title: 'A' }]) {
    const result = await callTool('save_draft', input, w.deps);
    assert.deepEqual([result.ok, result.reason], [false, 'invalid_input'], JSON.stringify(input));
  }
  assert.equal((await callTool('save_draft', { id: 'not-an-id', version: '1' }, w.deps)).reason, 'invalid_input');
  assert.deepEqual(w.saved(), []);
});

test('the publishing core\'s refusals come back under the names the caller used', async () => {
  const w = world([]);
  const result = await callTool('save_draft', { type: 'post', slug: 'Not A Slug', locale: 'xx', title: 'T', body: '![x](https://elsewhere.example/a.png)' }, w.deps);
  assert.equal(result.reason, 'invalid');
  assert.deepEqual(Object.keys(result.errors as Row).sort(), ['body', 'locale', 'slug']);
  assert.deepEqual(w.saved(), []);
});

test('a slug already taken is answered, not overwritten', async () => {
  const w = world([row({ content_type: 'post', slug: 'taken' })]);
  const result = await callTool('save_draft', { type: 'post', slug: 'taken', locale: 'en', title: 'Mine', body: 'text' }, w.deps);
  assert.deepEqual([result.ok, result.reason], [false, 'already_exists']);
});

test('each action needs the status it starts from, and unpublish takes no fields', async () => {
  const draft = world([row()]);
  for (const action of ['update', 'unpublish']) assert.equal((await callTool('publish_change', { id: ID, version: '7', action }, draft.deps)).reason, 'wrong_status', action);
  const published = world([row({ status: 'published', published_at: '2026-01-01T00:00:00+00:00' })]);
  assert.equal((await callTool('publish_change', { id: ID, version: '7', action: 'unpublish', title: 'x' }, published.deps)).reason, 'invalid_input');
  assert.deepEqual([draft.saved(), published.saved(), published.invalidated], [[], [], []]);
});

test('publish, update and unpublish save the status they name and ask for the type\'s pages to be rebuilt', async () => {
  const w = world([row()]);
  const published = await callTool('publish_change', { id: ID, version: '7', action: 'publish' }, w.deps);
  assert.deepEqual([published.result, published.status, published.public_url, published.refresh_requested], ['published', 'published', 'https://www.example.test/projects/tool', true]);
  const updated = await callTool('publish_change', { id: ID, version: published.version, action: 'update', slug: 'tool-2' }, w.deps);
  assert.deepEqual([updated.result, updated.slug, updated.public_url], ['updated', 'tool-2', 'https://www.example.test/projects/tool-2']);
  const unpublished = await callTool('publish_change', { id: ID, version: updated.version, action: 'unpublish' }, w.deps);
  // The address is in every publish-level result (REQ §5.4 rule 7); after an unpublish it is the one that now answers not found.
  assert.deepEqual([unpublished.result, unpublished.status, unpublished.public_url], ['unpublished', 'draft', 'https://www.example.test/projects/tool-2']);
  assert.deepEqual(w.saved().map((payload) => payload.status), ['published', 'published', 'draft']);
  assert.deepEqual(w.invalidated, ['projects', 'projects', 'projects']);
  assert.deepEqual(w.lines.map((line) => [line.tool, line.type, line.slug, line.result]), [
    ['publish_change', 'project', 'tool', 'published'], ['publish_change', 'project', 'tool-2', 'updated'], ['publish_change', 'project', 'tool-2', 'unpublished'],
  ]);
});

test('a field name the tool does not know is refused, never dropped: the item is not saved without it', async () => {
  const w = world([row({ status: 'published', published_at: '2026-01-01T00:00:00+00:00' })]);
  const misspelt = await callTool('publish_change', { id: ID, version: '7', action: 'update', titel: 'New title' }, w.deps);
  assert.deepEqual([misspelt.ok, misspelt.reason], [false, 'invalid_input']);
  assert.match(JSON.stringify(misspelt.errors), /titel/);
  // "unpublish takes no fields" cannot be passed by a field that is merely misspelt.
  assert.equal((await callTool('publish_change', { id: ID, version: '7', action: 'unpublish', titel: 'x' }, w.deps)).reason, 'invalid_input');
  const nested = await callTool('save_draft', { type: 'gallery', slug: 'album', locale: 'en', title: 'A', images: [{ storage_path: 'gallery/album/a.webp', public_url: '/a.webp', alt_txt: 'A' }] }, w.deps);
  assert.deepEqual([nested.ok, nested.reason], [false, 'invalid_input']);
  assert.deepEqual([w.saved(), w.invalidated], [[], []]);
});

test('two images at one position keep the order the public album shows them in', async () => {
  const image = (name: string, uploaded: string) => ({ storage_path: `gallery/a/${name}.webp`, public_url: `/${name}.webp`, alt_text: null, sort_order: 0, captured_at: null, created_at: uploaded });
  const w = world([row({ content_type: 'gallery', project_links: [], gallery_images: [image('later', '2026-01-02T00:00:00Z'), image('earlier', '2026-01-01T00:00:00Z')] })]);
  await callTool('save_draft', { id: ID, version: '7', title: 'Renamed' }, w.deps);
  assert.deepEqual((w.saved()[0].images as Row[]).map((entry) => [entry.public_url, entry.sort_order]), [['/earlier.webp', 0], ['/later.webp', 1]]);
});

test('changing a slug to one another item holds is answered, not thrown', async () => {
  const w = world([row()], { writeClient: async () => ({ rpc: async () => ({ data: null, error: { code: '23505', details: null, message: 'duplicate key value violates unique constraint' } }) }) as never });
  const result = await callTool('save_draft', { id: ID, version: '7', slug: 'taken' }, w.deps);
  assert.deepEqual([result.ok, result.reason], [false, 'already_exists']);
  assert.deepEqual(w.lines.map((line) => line.result), ['already_exists']);
});

test('a draft save asks for nothing to be rebuilt: nothing public changed', async () => {
  const w = world([row()]);
  await callTool('save_draft', { id: ID, version: '7', title: 'Renamed' }, w.deps);
  assert.deepEqual(w.invalidated, []);
});

test('where nothing can be written a valid save says so, and an invalid one still says what is wrong first', async () => {
  const w = world([row()], { writeClient: async () => { throw new ReadOnlyEnvironment(); } });
  assert.equal((await callTool('save_draft', { id: ID, version: '7', title: 'x' }, w.deps)).reason, 'read_only');
  assert.equal((await callTool('save_draft', { id: ID, version: '7', slug: 'Not A Slug' }, w.deps)).reason, 'invalid');
});

test('a write that fails outright still leaves its line, and a write refused by the switch does too', async () => {
  const failing = world([row()], { writeClient: async () => { throw new Error('database unreachable'); } });
  await assert.rejects(callTool('save_draft', { id: ID, version: '7', title: 'x' }, failing.deps), /database unreachable/);
  assert.deepEqual(failing.lines.map((line) => line.result), ['error']);
  const readOnly = world([row()], { mode: 'read' });
  await callTool('publish_change', { id: ID, version: '7', action: 'publish' }, readOnly.deps);
  assert.deepEqual(readOnly.lines.map((line) => [line.tool, line.result]), [['publish_change', 'not_available']]);
});
