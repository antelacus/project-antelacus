import assert from 'node:assert/strict';
import { test } from 'node:test';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const load = (): Promise<any> => import('../scripts/node-eol.mjs');
const schedule = { v24: { start: '2025-05-06', end: '2028-04-30' }, v25: { start: '2025-10-15' } };

test('a major before its end date is supported', async () => {
  const { nodeSupport } = await load();
  assert.deepEqual(nodeSupport(schedule, '24', new Date('2028-04-29T23:59:59Z')), { supported: true, line: 'Node 24 is supported until 2028-04-30' });
});

test('a major on or after its end date is not', async () => {
  const { nodeSupport } = await load();
  assert.equal(nodeSupport(schedule, '24', new Date('2028-04-30T00:00:00Z')).supported, false);
  assert.equal(nodeSupport(schedule, '24', new Date('2030-01-01T00:00:00Z')).supported, false);
});

test('a major the schedule cannot date is a failure, not a pass', async () => {
  const { nodeSupport } = await load();
  assert.equal(nodeSupport(schedule, '25', new Date('2026-01-01T00:00:00Z')).supported, false);
  assert.equal(nodeSupport(schedule, '99', new Date('2026-01-01T00:00:00Z')).supported, false);
  assert.equal(nodeSupport({ v24: { end: 'soon' } }, '24', new Date('2026-01-01T00:00:00Z')).supported, false);
});
