import test from 'node:test';
import assert from 'node:assert/strict';

// The UI gate's reader of consent responses (tests/ui/response-capture.mjs), against a stand-in page: what
// it must never do is lose a response in silence, or quote one in a failure.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- plain .mjs module
const load = (): Promise<any> => import('./ui/response-capture.mjs');

const PRIVATE = 'authorization_id=private-id';
const URL_ = `http://127.0.0.1:3917/admin/oauth/consent?${PRIVATE}`;
type Answer = { method?: string; url?: string; status?: number; body?: string; failAt?: 'fetch' | 'body' | 'deliver'; delay?: number; unrouted?: boolean };

function fakePage() {
  type Handler = (route: unknown) => Promise<void>;
  const listeners = new Set<(request: unknown) => void>();
  const routes = new Map<(url: URL) => boolean, Handler>();
  const delivered: string[] = [];
  let aborted = 0;
  return {
    delivered,
    aborted: () => aborted,
    open: () => listeners.size + routes.size,
    on: (_: string, listener: (request: unknown) => void) => { listeners.add(listener); },
    off: (_: string, listener: (request: unknown) => void) => { listeners.delete(listener); },
    route: async (match: (url: URL) => boolean, handler: Handler) => { routes.set(match, handler); },
    unroute: async (match: (url: URL) => boolean) => { routes.delete(match); },
    /** One request of the page, answered as `answer` says. */
    async request({ method = 'GET', url = URL_, status = 200, body = 'body', failAt, delay = 0, unrouted }: Answer = {}) {
      const request = { method: () => method, url: () => url };
      listeners.forEach((listener) => listener(request));
      const handler = [...routes].find(([match]) => match(new URL(url)))?.[1];
      if (!handler || unrouted) return;
      const fail = (step: string) => { if (failAt === step) throw new Error(`${step} failed for ${url} with ${body}`); };
      await handler({
        request: () => request,
        fetch: async (options: unknown) => {
          assert.deepEqual(options, { maxRedirects: 0 });
          await new Promise((resolve) => setTimeout(resolve, delay));
          fail('fetch');
          return { status: () => status, headersArray: () => [{ name: 'x-kept', value: 'yes' }], text: async () => { fail('body'); return body; } };
        },
        fulfill: async () => { fail('deliver'); delivered.push(body); },
        abort: async () => { aborted += 1; },
      });
    },
  };
}
const consent = (url: URL) => url.pathname === '/admin/oauth/consent';
const start = async (page: ReturnType<typeof fakePage>) => (await load()).captureResponses(page, consent, { quietMs: 5 });

test('every matching response is kept with its headers and body, and handed on; others are left alone', async () => {
  const page = fakePage();
  const capture = await start(page);
  await page.request({ body: 'document' });
  await page.request({ url: 'http://127.0.0.1:3917/_next/static/a.js' });
  await page.request({ method: 'POST', body: 'flight' });
  const records = await capture.finish();
  assert.deepEqual(records, [
    { url: URL_, method: 'GET', status: 200, headers: [{ name: 'x-kept', value: 'yes' }], body: 'document' },
    { url: URL_, method: 'POST', status: 200, headers: [{ name: 'x-kept', value: 'yes' }], body: 'flight' },
  ]);
  assert.deepEqual(page.delivered, ['document', 'flight']);
  assert.equal(page.open(), 0, 'the page is still intercepted');
});

test('finish waits for a response still under way, and for one that starts meanwhile', async () => {
  const page = fakePage();
  const capture = await start(page);
  const slow = page.request({ body: 'slow', delay: 30 }).then(() => page.request({ body: 'late' }));
  assert.deepEqual((await capture.finish()).map(({ body }: { body: string }) => body), ['slow', 'late']);
  await slow;
});

test('a response that cannot be read or handed on fails the check, naming the step and nothing private', async () => {
  for (const failAt of ['fetch', 'body', 'deliver'] as const) {
    const page = fakePage();
    const capture = await start(page);
    await page.request({ body: 'secret-document' });
    await page.request({ method: 'POST', body: 'secret-flight', failAt });
    await assert.rejects(capture.finish(), (error: Error) => {
      assert.match(error.message, new RegExp(`POST (200|-) failed at ${failAt}`));
      assert.doesNotMatch(error.message, /secret|private|authorization_id/);
      return true;
    });
    assert.equal(page.aborted(), 1);
  }
});

test('a request the interception never saw fails the check', async () => {
  const page = fakePage();
  const capture = await start(page);
  await page.request();
  await page.request({ unrouted: true });
  await assert.rejects(capture.finish(), /requests made and responses kept differ: GET 200 kept/);
});
