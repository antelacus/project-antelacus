// REQ mcp-publishing — the criteria that need a browser or a real token from the local stack's OAuth server.
// Each is `todo` with its batch until that batch lands. connector-harness.mjs (Batch 2) registers a client,
// approves it on the consent page as the seeded connector account, and speaks MCP to the running server.
import test from 'node:test';
import assert from 'node:assert/strict';

const h = () => import('./harness.mjs');
const c = () => import('./connector-harness.mjs');

test('acceptance mcp-publishing §5.1-g the connector account gets no admin page, no upload, and no session from the login page', async () => {
  const { loginAs, CONNECTOR_ACCOUNT } = await c();
  const { page, close } = await loginAs(CONNECTOR_ACCOUNT, '/admin/login');
  try {
    assert.match(page.url(), /\/admin\/login/, 'the login page let the connector account in');
    assert.deepEqual((await page.context().cookies()).filter((cookie) => /auth-token/.test(cookie.name)), []);
    await page.goto('/admin/content/post');
    assert.match(page.url(), /\/admin\/login/);
    const upload = await page.request.post('/api/admin/upload', { multipart: { type: 'post', slug: 'seed', file: { name: 'a.png', mimeType: 'image/png', buffer: Buffer.from('x') } } });
    assert.ok([401, 403].includes(upload.status()), `upload answered ${upload.status()}`);
  } finally { await close(); }
});

test('acceptance mcp-publishing §5.1-h consent: the connector account reviews an HTTPS destination and the admin session is untouched', async () => {
  const { authorize, ADMIN_ACCOUNT, CONNECTOR_ACCOUNT } = await c();
  assert.equal((await authorize({ approveAs: ADMIN_ACCOUNT })).refusal, 'credentials', 'the admin reached review');
  const ok = await authorize({ approveAs: CONNECTOR_ACCOUNT, signedInAs: ADMIN_ACCOUNT, redirectUri: 'https://elsewhere.example/callback' });
  assert.equal(ok.approved, true);
  assert.equal(ok.browserUser, ADMIN_ACCOUNT.email, 'the browser session changed hands');
});

test('acceptance mcp-publishing §5.1-j review responses reveal no credentials or code, and another browser is shown only the sign-in form', async () => {
  const { authorize, CONNECTOR_ACCOUNT } = await c();
  const ok = await authorize({ approveAs: CONNECTOR_ACCOUNT, checkIsolation: true });
  assert.equal(ok.approved, true);
  assert.equal(ok.browserUser, null);
  const denied = await authorize({ approveAs: CONNECTOR_ACCOUNT, decision: 'deny' });
  assert.equal(denied.approved, false);
  assert.equal(denied.refusal, 'access_denied');
});

test('acceptance mcp-publishing §5.1-k a returning client shows its target again, cancel keeps the old token, continue delivers a code', async () => {
  const { authorize, connect, CONNECTOR_ACCOUNT, setSwitch } = await c();
  const mcp = await connect({ mode: 'read' });
  try {
    const request = { approveAs: CONNECTOR_ACCOUNT, clientId: mcp.clientId };
    const canceled = await authorize({ ...request, decision: 'deny' });
    assert.equal(canceled.approved, false);
    assert.equal(canceled.refusal, 'declined');
    assert.ok((await mcp.tools()).includes('list_items'), 'cancel invalidated the original token');
    assert.equal((await authorize(request)).approved, true);
  } finally {
    await setSwitch('off');
  }
});

test('acceptance mcp-publishing §5.2-a/-b, §5.6-a/-e on the stack: a real authorization reads a seeded draft; at read no write tool is offered; off refuses', async () => {
  const { SEED } = await h();
  const { connect, setSwitch } = await c();
  const mcp = await connect({ mode: 'read' });
  try {
    assert.deepEqual((await mcp.tools()).sort(), ['get_item', 'list_items', 'list_tags']);
    const { items } = await mcp.call('list_items', { type: 'post', status: 'draft' });
    const draft = items.find((entry) => entry.title === SEED.draftTitle);
    assert.ok(draft, 'the seeded draft is not in the list the connector account reads');
    const read = await mcp.call('get_item', { type: 'post', slug: draft.slug });
    assert.equal(read.item.title, SEED.draftTitle);
    assert.match(read.version, /^\d+$/);
    assert.equal(read.public_url, undefined, 'a draft was given a public address');
    assert.equal((await mcp.call('get_item', { type: 'post', slug: 'no-such-item' })).reason, 'not_found');
    await setSwitch('off');
    for (const [method, params] of [['tools/list', {}], ['tools/call', { name: 'list_items', arguments: {} }]]) {
      assert.equal((await mcp.raw(method, params)).status, 503, `${method} was answered with the switch off`);
    }
  } finally {
    await setSwitch('off');
  }
});

test('acceptance mcp-publishing §5.3-a a new draft is invisible to the public and readable through the connector', async () => {
  const { anonymousHtml } = await h();
  const { connect } = await c();
  const mcp = await connect();
  const slug = `draft-${Date.now()}`;
  assert.equal((await mcp.call('save_draft', { type: 'post', slug, locale: 'en', title: 'Draft', body: 'text' })).ok, true);
  assert.doesNotMatch(await anonymousHtml('/en/posts'), new RegExp(slug));
  assert.equal((await fetch(`${mcp.base}/en/posts/${slug}`)).status, 404);
  assert.equal((await mcp.call('get_item', { type: 'post', slug })).item.title, 'Draft');
});

test('acceptance mcp-publishing §5.3-j what the connector wrote comes back unchanged from a save in the admin form that did not touch it', async () => {
  const { connect, loginAs, ADMIN_ACCOUNT } = await c();
  const mcp = await connect();
  const slug = `two-doors-${Date.now()}`;
  // A date the form's picker cannot show, and tags: the two fields the form re-reads from what it displays.
  const written = { display_date: '2024-05', tags: ['Two doors', 'travel notes'] };
  assert.equal((await mcp.call('save_draft', { type: 'post', slug, locale: 'en', title: 'Two doors', body: 'text', ...written })).ok, true);
  const before = (await mcp.call('get_item', { type: 'post', slug })).item;
  const { page, close } = await loginAs(ADMIN_ACCOUNT, '/admin/login');
  try {
    await page.goto(`/admin/content/post/${slug}`);
    await page.getByRole('button', { name: 'Save draft', exact: true }).click();
    await page.getByRole('status').filter({ hasText: 'Saved as' }).waitFor();
  } finally { await close(); }
  const after = (await mcp.call('get_item', { type: 'post', slug })).item;
  // The order of an item's tags is not a stored fact.
  const comparable = (item) => ({ ...item, updated_at: null, tags: [...item.tags].sort() });
  assert.deepEqual([after.display_date, comparable(after).tags], [written.display_date, [...written.tags].sort()]);
  assert.deepEqual(comparable(after), comparable(before), 'a save that changed nothing changed a field');
});

test('a submission of the admin form that names neither button saves nothing: a published item stays published', async () => {
  const { connect, loginAs, ADMIN_ACCOUNT } = await c();
  const mcp = await connect();
  const slug = `no-intent-${Date.now()}`;
  const { id, version } = await mcp.call('save_draft', { type: 'post', slug, locale: 'en', title: 'No intent', body: 'text' });
  assert.equal((await mcp.call('publish_change', { id, version, action: 'publish' })).ok, true);
  const { page, close } = await loginAs(ADMIN_ACCOUNT, '/admin/login');
  try {
    await page.goto(`/admin/content/post/${slug}`);
    await page.waitForLoadState('networkidle');
    // The editor's own form (the page's first is the sign-out), submitted as a script would: no button named.
    await page.evaluate(() => document.querySelector('button[name=intent]').form.requestSubmit());
    await page.getByRole('alert').filter({ hasText: 'Not saved' }).waitFor();
    assert.equal((await mcp.call('get_item', { type: 'post', slug })).item.status, 'published');
  } finally {
    await close();
    // Off the public pages again, whatever happened: the tests after this one judge the seeded home page.
    const now = await mcp.call('get_item', { type: 'post', slug });
    if (now.item?.status === 'published') await mcp.call('publish_change', { id, version: now.version, action: 'unpublish' });
  }
});

test('acceptance mcp-publishing §6-c the connector account\'s token, sent past the connector to the data API, reads no draft', async () => {
  const { connect } = await c();
  const mcp = await connect();
  assert.ok((await mcp.call('list_items', { status: 'draft' })).items.length > 0, 'there is no draft to keep from it');
  // The published read shows the request itself was accepted, so the empty one is not a refusal.
  const direct = async (status) => { const res = await mcp.direct(`content_items?select=slug&status=eq.${status}`); assert.equal(res.status, 200); return res.json(); };
  assert.ok((await direct('published')).length > 0, 'the token read nothing at all from the data API: the check below would prove nothing');
  assert.deepEqual(await direct('draft'), [], 'the token read drafts straight from the data API');
});

/** One visit that must show `pattern`. When it does not, a second look later only words the failure: stale, or absent. */
async function shows(path, pattern, what) {
  const { BASE } = await h();
  const visit = async () => { const res = await fetch(BASE + path); return { text: await res.text(), cache: res.headers.get('x-nextjs-cache'), status: res.status }; };
  const first = await visit();
  if (pattern.test(first.text)) return;
  await new Promise((resolve) => setTimeout(resolve, 5000));
  const later = await visit();
  assert.fail(`${what}: ${path} answered ${first.status} (cache ${first.cache}) without it; five seconds later ${pattern.test(later.text) ? 'it was there: the page was stale' : `still absent (cache ${later.cache}): not a matter of time`}`);
}

test('acceptance mcp-publishing §5.4-a/-b each type: draft → publish → retitle → unpublish → publish again keeps the first publication time', async () => {
  const { anonymousHtml } = await h();
  const { connect, SECTION } = await c();
  const mcp = await connect();
  // One publish-level call: it must have saved and asked for the rebuild.
  const change = async (input) => {
    const result = await mcp.call('publish_change', input);
    assert.deepEqual([result.ok, result.refresh_requested], [true, true], `${input.action}: ${JSON.stringify(result)}`);
    return result;
  };
  for (const type of ['post', 'note', 'gallery', 'project']) {
    const slug = `flow-${type}-${Date.now()}`;
    const list = `/en/${SECTION[type]}`;
    await anonymousHtml(list); // warm the caches, so the next visit proves the invalidation
    const saved = await mcp.call('save_draft', { type, slug, locale: 'en', title: `First ${slug}`, body: 'text' });
    assert.ok(saved.ok, `${type}: ${JSON.stringify(saved)}`);
    let { id, version } = saved;
    ({ version } = await change({ id, version, action: 'publish' }));
    await shows(list, new RegExp(`First ${slug}`), `${type}: published but not listed`);
    // Read now, so the page is in the cache: the retitled visit below then proves the cache was refreshed.
    await shows(`${list}/${slug}`, new RegExp(`First ${slug}`), `${type}: published but its own page does not show it`);
    const firstPublished = (await mcp.call('get_item', { type, slug })).item.published_at;
    ({ version } = await change({ id, version, action: 'update', title: `Second ${slug}` }));
    await shows(`${list}/${slug}`, new RegExp(`Second ${slug}`), `${type}: the new title is not on the next visit`);
    await shows(list, new RegExp(`Second ${slug}`), `${type}: the new title is not in the list`);
    ({ version } = await change({ id, version, action: 'unpublish' }));
    assert.doesNotMatch(await anonymousHtml(list), new RegExp(slug), `${type}: unpublished but still listed`);
    assert.equal((await fetch(`${mcp.base}${list}/${slug}`)).status, 404);
    ({ version } = await change({ id, version, action: 'publish' }));
    assert.equal((await mcp.call('get_item', { type, slug })).item.published_at, firstPublished, `${type}: the publication time moved`);
    await change({ id, version, action: 'unpublish' }); // the site as it was found
  }
});

test('acceptance mcp-publishing §5.5-a signed out, the upload page sends to the login page and back to itself', async () => {
  const { loginAs, ADMIN_ACCOUNT } = await c();
  const { page, close } = await loginAs(ADMIN_ACCOUNT, '/admin/upload/post/seed-upload');
  try { assert.match(new URL(page.url()).pathname, /^\/admin\/upload\/post\/seed-upload$/); } finally { await close(); }
});

test('acceptance mcp-publishing §5.5-c/-d/-f three images uploaded at 375px become a cover, a body image and an ordered album on the public pages', async () => {
  const { anonymousHtml } = await h();
  const { connect, uploadImages } = await c();
  const mcp = await connect();
  const slug = `album-${Date.now()}`;
  await uploadImages({ type: 'gallery', slug, count: 3, viewport: { width: 375, height: 667 } });
  const { images } = await mcp.call('list_uploads', { type: 'gallery', slug });
  assert.equal(images.length, 3);
  // §5.5-e: one picture per image reaches the client as a picture.
  const blocks = await mcp.content('list_uploads', { type: 'gallery', slug });
  assert.deepEqual(blocks.map((block) => block.type), ['text', 'image', 'image', 'image']);
  assert.ok(blocks.slice(1).every((block) => block.mimeType === 'image/jpeg' && block.data.length > 100), 'a thumbnail is empty');
  const album = [images[2], images[0], images[1]].map((image, i) => ({ public_url: image.url, storage_path: image.path, alt_text: `alt ${i}` }));
  const saved = await mcp.call('save_draft', { type: 'gallery', slug, locale: 'en', title: slug, body: `![in body](${images[0].url})`, cover: images[2].url, images: album });
  assert.ok(saved.ok, JSON.stringify(saved));
  const published = await mcp.call('publish_change', { id: saved.id, version: saved.version, action: 'publish' });
  assert.equal(published.refresh_requested, true, JSON.stringify(published));
  // What the page points at, not what a browser loads: the stack's storage is a private address over http,
  // which next/image will not fetch. That the picture arrives is production's to show.
  const html = await anonymousHtml(`/en/gallery/${slug}`);
  const picture = (alt) => new RegExp(`<img[^>]*alt="${alt}"[^>]*>`).exec(html)?.[0] ?? '';
  const pointsAt = (tag, image) => tag.includes(encodeURIComponent(image.url)) || tag.includes(image.url);
  album.forEach((image, i) => assert.ok(pointsAt(picture(`alt ${i}`), { url: image.public_url }), `album picture ${i} does not point at the image written there`));
  const position = (text) => html.indexOf(text);
  assert.ok(position('alt="alt 0"') > -1 && position('alt="alt 0"') < position('alt="alt 1"') && position('alt="alt 1"') < position('alt="alt 2"'), 'the album is not in the order written');
  assert.ok(pointsAt(picture('in body'), images[0]), 'the body image does not point at the uploaded file');
  const listed = await anonymousHtml('/en/gallery');
  assert.ok(listed.includes(encodeURIComponent(images[2].url)) || listed.includes(images[2].url), 'the list does not show the chosen cover');
  // Leave nothing published that a browser cannot load: the checks after this one look at every image.
  assert.ok((await mcp.call('publish_change', { id: saved.id, version: published.version, action: 'unpublish' })).ok);
});
