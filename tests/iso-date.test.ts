import test from 'node:test';
import assert from 'node:assert/strict';

import { isDisplayDate, isTimestamp } from '../src/lib/iso-date';

// The dates a content item carries are checked before the database casts them: what passes here must be
// something Postgres reads as a moment, and what fails here must have a field to be reported against.

test('a timestamp is a whole date, with or without a time of day', () => {
  for (const value of ['2026-03-04', '2026-03-04T05:06', '2026-03-04T05:06:07', '2026-03-04 05:06:07.123456', '2026-03-04T05:06:07Z', '2026-03-04T05:06:07+00:00', '2026-03-04T05:06:07-0830', '2024-02-29']) {
    assert.equal(isTimestamp(value), true, value);
  }
  for (const value of ['', '2026', '2026-03', '2026-02-30', '2025-02-29', '2026-13-01', '2026-00-10', '0000-01-01', '2026-03-04T24:00', '2026-03-04T05:60', '04/03/2026', 'next spring', '2026-03-04; drop table', ' 2026-03-04']) {
    assert.equal(isTimestamp(value), false, value);
  }
});

test('a display date may also be only a year, or a year and a month', () => {
  for (const value of ['2026', '2026-03', '2026-03-04', '2026-03-04T05:06']) assert.equal(isDisplayDate(value), true, value);
  for (const value of ['', '26', '2026-3', '2026-13', '2026-00', '2026-03-', 'March 2026']) assert.equal(isDisplayDate(value), false, value);
});
