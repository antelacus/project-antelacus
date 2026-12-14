import test from 'node:test';
import assert from 'node:assert/strict';

import { getPublished, listPublished, listPublishedSlugs, saveContent, type ContentClient } from '../src/lib/server/content-repo';
import { fakeSupabase } from './fakes/supabase';

// The one repo behind four content types (DESIGN §2.1): what differs per type comes from the registry.

const base = {
  title: 'T', summary: null, body_markdown: 'b', status: 'published', published_at: '2026-01-02T00:00:00.000Z',
  created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-03T00:00:00.000Z', locale: 'en', cover_image_url: null, extra_metadata: null,
};
const seed = () => fakeSupabase({
  content_items: [
    { id: 'p1', content_type: 'post', slug: 'hello', ...base },
    { id: 'p2', content_type: 'post', slug: 'draft', ...base, status: 'draft' },
    { id: 'g1', content_type: 'gallery', slug: 'album', ...base, gallery_images: [{ storage_path: 'album/1.jpg', public_url: 'https://cdn/album/1.jpg', alt_text: null, sort_order: 1, captured_at: null, created_at: '2026-01-01T00:00:00.000Z' }] },
    { id: 'j1', content_type: 'project', slug: 'tool', ...base, project_links: [{ label: 'Repo', url: 'https://github.com/x', link_type: 'repository' }] },
  ],
});
const asClient = (db: ReturnType<typeof fakeSupabase>) => db.client as unknown as ContentClient;

test('listPublished selects each type\'s own relation and only published rows', async () => {
  const db = seed();
  const posts = await listPublished(asClient(db), 'post');
  assert.deepEqual(posts.map((p) => p.slug), ['hello']);
  const photos = await listPublished(asClient(db), 'gallery');
  assert.equal(photos[0].photoCount, 1);
  const projects = await listPublished(asClient(db), 'project');
  assert.equal(projects[0].repo, 'https://github.com/x');
  const selects = db.selects('content_items');
  assert.ok(selects.some((s) => s.includes('gallery_images')), 'gallery selects its images');
  assert.ok(selects.some((s) => s.includes('project_links')), 'projects select their links');
  assert.ok(!selects[0].includes('gallery_images') && !selects[0].includes('project_links'), 'posts select no relation');
});

test('listPublishedSlugs is the slug column of published rows', async () => {
  const db = seed();
  assert.deepEqual(await listPublishedSlugs(asClient(db), 'post'), ['hello']);
  assert.deepEqual(db.selects('content_items'), ['slug']);
});

test('getPublished maps a hit and returns null for a miss or a draft', async () => {
  const db = seed();
  assert.equal((await getPublished(asClient(db), 'post', 'hello'))?.content, 'b');
  assert.equal(await getPublished(asClient(db), 'post', 'draft'), null);
  assert.equal(await getPublished(asClient(db), 'note', 'hello'), null, 'a slug of another type is not found');
});

test('saveContent is one call to the transactional function, carrying the type, the normalised tags and the relations', async () => {
  const db = seed();
  const result = await saveContent(asClient(db), 'note', { slug: 'n', title: 'N', content: 'c', tags: [' a ', 'b', 'a'], lang: 'en', status: 'draft' });
  assert.deepEqual(result.ok && [result.tags, result.version, result.status], [['a', 'b'], '1', 'draft']);
  const [call] = db.rpcCalls('save_content_item');
  const payload = (call.args as { payload: Record<string, unknown> }).payload;
  assert.equal(payload.content_type, 'note');
  assert.deepEqual(payload.tags, ['a', 'b']);
  assert.deepEqual(payload.images, []);
  assert.equal(payload.published_at, null, 'no display date, so the function decides the publication date');
  assert.equal(db.rows('content_items').find((r) => r.slug === 'n')?.content_type, 'note');
});

test('a project\'s links live in the link table alone: the two metadata keys that once held them are not carried on', async () => {
  const save = async (type: 'project' | 'post') => {
    const db = fakeSupabase();
    await saveContent(asClient(db), type, { slug: 's', title: 'T', content: 'b', tags: [], lang: 'en', status: 'draft', metadata: { repo: 'https://old.example/repo', demo: 'https://old.example/demo', star: 3 } });
    return (db.rpcCalls('save_content_item')[0].args as { payload: { extra_metadata: unknown } }).payload.extra_metadata;
  };
  assert.deepEqual(await save('project'), { star: 3 });
  assert.deepEqual(await save('post'), { repo: 'https://old.example/repo', demo: 'https://old.example/demo', star: 3 }, 'another type\'s keys of the same name are not this rule\'s');
});

test('a display date becomes the publication date only when it is a whole date; a year or a month stays what the page shows', async () => {
  const sent = async (displayDate: string) => {
    const db = fakeSupabase();
    await saveContent(asClient(db), 'post', { slug: 's', title: 'T', content: 'b', tags: [], lang: 'en', status: 'published', displayDate });
    const { published_at, extra_metadata } = (db.rpcCalls('save_content_item')[0].args as { payload: Record<string, unknown> }).payload;
    return [published_at, extra_metadata];
  };
  assert.deepEqual(await sent('2026-03-04T05:06'), ['2026-03-04T05:06', { displayDate: '2026-03-04T05:06' }]);
  assert.deepEqual(await sent('2026-03'), [null, { displayDate: '2026-03' }]);
  assert.deepEqual(await sent(''), [null, {}]);
});

test('a unique violation the save function did not name is still an outcome: the slug is taken', async () => {
  const client = { rpc: async () => ({ data: null, error: { code: '23505', details: null, message: 'duplicate key' } }) } as unknown as ContentClient;
  assert.deepEqual(await saveContent(client, 'post', { slug: 'taken', title: 'T', content: 'b', tags: [], lang: 'en', status: 'draft' }), { ok: false, reason: 'already_exists' });
  const broken = { rpc: async () => ({ data: null, error: { code: '08006', details: null, message: 'connection failure' } }) } as unknown as ContentClient;
  await assert.rejects(saveContent(broken, 'post', { slug: 's', title: 'T', content: 'b', tags: [], lang: 'en', status: 'draft' }), /connection failure/);
});
