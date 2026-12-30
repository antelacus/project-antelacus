// What the server sends a browser, taken before the browser has it. Asking the browser afterwards is not
// evidence: Chromium drops the body of a response a navigation or the router has left behind, and Playwright
// then throws, or for a POST answers an empty text. Here each request is made by the test, its headers and
// whole body are kept, and the same response is handed on. (Unit test: tests/response-capture.test.ts.)
import assert from 'node:assert/strict';

/**
 * Keeps every response to requests of `page` that `matches` accepts, until `finish()`.
 * `finish()` waits until nothing more is under way and returns the records; it fails if a request was made
 * that is not among them in full. A failure names methods, statuses and steps only, never an address, a
 * header or a body.
 */
export async function captureResponses(page, matches, { quietMs = 250 } = {}) {
  const requested = [];
  const captured = [];
  const onRequest = (request) => { if (matches(new URL(request.url()))) requested.push(request.method()); };

  async function take(route) {
    const method = route.request().method();
    const kept = { method, step: 'fetch' };
    try {
      const response = await route.fetch({ maxRedirects: 0 });
      kept.status = response.status();
      kept.step = 'body';
      const record = { url: route.request().url(), method, status: response.status(), headers: response.headersArray(), body: await response.text() };
      kept.step = 'deliver';
      await route.fulfill({ response });
      kept.record = record;
    } catch {
      // The error's own words can quote the request. The step says enough, and finish() fails on it.
      await route.abort().catch(() => undefined);
    }
    return kept;
  }
  const handler = (route) => {
    const work = take(route);
    captured.push(work);
    return work.then(() => undefined);
  };

  page.on('request', onRequest);
  await page.route(matches, handler);

  return {
    async finish() {
      let kept = [];
      let before;
      do {
        before = captured.length;
        kept = await Promise.all(captured);
        await new Promise((resolve) => setTimeout(resolve, quietMs));
      } while (captured.length > before);
      page.off('request', onRequest);
      await page.unroute(matches, handler);
      const summary = kept.map(({ method, status, step, record }) => `${method} ${status ?? '-'} ${record ? 'kept' : `failed at ${step}`}`).join(', ');
      assert.ok(kept.every(({ record }) => record), `a response could not be inspected: ${summary}`);
      // A request the interception never saw (the second leg of a redirect is one) would go unread.
      assert.deepEqual([...requested].sort(), kept.map(({ method }) => method).sort(), `requests made and responses kept differ: ${summary}`);
      return kept.map(({ record }) => record);
    },
  };
}
