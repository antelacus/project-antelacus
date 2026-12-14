import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

// What the code runs on is written once. Node's major: .nvmrc, read by every workflow (the Dockerfile cannot
// read a file: tests/acceptance-content-publishing.test.ts §5.5-d holds its base image to the same number).
// The runners: one named release, because `ubuntu-latest` moves without a commit and takes the deploy path with it.

const read = (path: string) => readFileSync(path, 'utf8');
const ymlUnder = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? ymlUnder(path) : /\.ya?ml$/.test(entry.name) ? [path] : [];
  });
const ci = ymlUnder('.github');
const all = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((match) => match[1]);

test('.nvmrc holds a bare Node major', () => {
  assert.match(read('.nvmrc'), /^\d+\n$/);
});

test('every workflow that sets Node up reads the version from .nvmrc', () => {
  let setups = 0;
  for (const path of ci) {
    const text = read(path);
    const used = all(text, /(actions\/setup-node@)/g).length;
    setups += used;
    assert.equal(all(text, /(node-version-file: \.nvmrc)\s/g).length, used, `${path}: a setup-node step without node-version-file: .nvmrc`);
    assert.doesNotMatch(text, /^\s*node-version:/m, `${path}: a Node version written in the workflow`);
  }
  assert.ok(setups > 0, 'no setup-node step found: the scan is looking in the wrong place');
});

test('every job runs on the same named runner release', () => {
  const runners = ci.flatMap((path) => all(read(path), /^\s*runs-on:\s*(.+?)\s*$/gm));
  assert.ok(runners.length > 0, 'no runs-on line found');
  assert.equal(new Set(runners).size, 1, `more than one runner: ${[...new Set(runners)].join(', ')}`);
  assert.match(runners[0], /^ubuntu-\d+\.\d+$/);
});
