import test from 'node:test';
import assert from 'node:assert/strict';

import type { ContentClient } from '../src/lib/server/content-repo';
import { publishContent } from '../src/lib/server/publishing';
import { ReadOnlyEnvironment } from '../src/lib/server/supabase-env';
import { fakeSupabase } from './fakes/supabase';

// The publishing core: one item in, a named outcome out. What the database function itself does with an
// expectation is scripts/db-function-check.sh's to show; here it is what the core makes of each answer.

const draft = { type: 'note', slug: 'thought', title: 'Thought', content: 'text', tags: ['Travel'], lang: 'en', status: 'draft' };
const world = (rows: Record<string, unknown>[] = []) => {
  const db = fakeSupabase({ content_items: rows });
  let asked = 0;
  const client = async () => { asked += 1; return db.client as unknown as ContentClient; };
  return { db, client, asked: () => asked, payloads: () => db.rpcCalls('save_content_item').map((call) => (call.args as { payload: Record<string, unknown> }).payload) };
};

test('a valid item is saved and comes back with its id, status and version', async () => {
  const w = world();
  const first = await publishContent(w.client, draft);
  assert.deepEqual(first.ok && [first.slug, first.status, first.version], ['thought', 'draft', '1']);
  const second = await publishContent(w.client, { ...draft, id: first.ok ? first.id : '', title: 'Again' }, { kind: 'version', version: '1' });
  assert.deepEqual(second.ok && second.version, '2');
});

test('an invalid item is refused field by field before any client is asked for', async () => {
  const w = world();
  const outcome = await publishContent(w.client, { ...draft, slug: 'Not A Slug', title: ' ', lang: 'xx' });
  assert.deepEqual(outcome, { ok: false, reason: 'invalid', errors: { slug: 'lowercase letters, digits and hyphens only (max 80)', title: 'required', lang: 'not a supported language' } });
  assert.equal(w.asked(), 0);
  assert.equal(w.payloads().length, 0);
});

test('where nothing can be written the answer is read-only, and a mistake is still reported first', async () => {
  const readOnly = async (): Promise<ContentClient> => { throw new ReadOnlyEnvironment(); };
  assert.deepEqual(await publishContent(readOnly, draft), { ok: false, reason: 'read_only' });
  assert.equal((await publishContent(readOnly, { ...draft, title: '' })).ok === false && 'invalid', 'invalid');
  await assert.rejects(publishContent(async () => { throw new Error('database unreachable'); }, draft), /unreachable/);
});

test('the form sets no expectation; a caller that read first sends one and keeps existing tag names', async () => {
  const w = world();
  await publishContent(w.client, draft);
  await publishContent(w.client, { ...draft, slug: 'other' }, { kind: 'absent' });
  const [form, connector] = w.payloads();
  assert.deepEqual(['expect_absent', 'expect_revision', 'keep_tag_names'].filter((key) => key in form), []);
  assert.deepEqual([connector.expect_absent, connector.keep_tag_names], [true, true]);
});

test('an unmet expectation is an outcome with what the caller needs next, and nothing is written', async () => {
  const w = world([{ id: '11111111-1111-4111-8111-111111111111', content_type: 'note', locale: 'en', slug: 'thought', title: 'Thought', revision: 7 }]);
  const id = '11111111-1111-4111-8111-111111111111';
  assert.deepEqual(await publishContent(w.client, { ...draft, id, title: 'Late' }, { kind: 'version', version: '6' }), { ok: false, reason: 'version_conflict', currentVersion: '7' });
  assert.deepEqual(await publishContent(w.client, { ...draft, lang: 'fr' }, { kind: 'absent' }), { ok: false, reason: 'already_exists' });
  assert.deepEqual(await publishContent(w.client, { ...draft, id: '22222222-2222-4222-8222-222222222222' }, { kind: 'version', version: '1' }), { ok: false, reason: 'not_found' });
  assert.deepEqual([w.db.rows('content_items').length, w.db.rows('content_items')[0].title], [1, 'Thought']);
});

test('album images are stored in the order given, whatever order numbers came in', async () => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'https://project.supabase.co';
  const url = (name: string) => `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/object/public/media/gallery/a/${name}`;
  const w = world();
  await publishContent(w.client, { ...draft, type: 'gallery', slug: 'a', content: '', images: [{ storage_path: 'gallery/a/2', public_url: url('2'), sort_order: 9 }, { storage_path: 'gallery/a/1', public_url: url('1') }] });
  assert.deepEqual((w.payloads()[0].images as { storage_path: string; sort_order: number }[]).map((image) => `${image.sort_order}:${image.storage_path}`), ['0:gallery/a/2', '1:gallery/a/1']);
});
