import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import ts from 'typescript';

// The service-role client bypasses RLS and can read drafts. Its only legitimate
// holder is the admin guard; a layout-level check does not protect a page, because
// Next renders layout and page in parallel and streams the page regardless.

const ROOT = join(import.meta.dirname, '..');
const SERVICE_ROLE_MODULE = 'src/lib/supabase/service-role.ts';
const GUARD_MODULE = 'src/lib/server/admin-auth.ts';
const GUARD_FUNCTION = 'getAdminServiceRoleClient';

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

function importsServiceRole(path: string): boolean {
  const { importedFiles } = ts.preProcessFile(readFileSync(path, 'utf8'), true, true);
  return importedFiles.some(({ fileName }) => /(^|\/)service-role$/.test(fileName));
}

test('only the admin guard imports the service-role client', () => {
  const files = sourceFiles(join(ROOT, 'src'));
  assert.ok(files.length > 50, `scanned ${files.length} files — the scan itself looks broken`);

  const importers = files.filter(importsServiceRole).map((path) => relative(ROOT, path));
  assert.deepEqual(importers, [GUARD_MODULE]);
});

test('the guard checks the credential it was handed before creating the service-role client, on both roads', () => {
  const source = ts.createSourceFile(
    GUARD_MODULE,
    readFileSync(join(ROOT, GUARD_MODULE), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const guard = source.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === GUARD_FUNCTION,
  );
  assert.ok(guard?.body, `${GUARD_FUNCTION} is missing from ${GUARD_MODULE}`);

  // The first statement is the fork on the credential's kind; each arm is one awaited check and nothing else,
  // so no road reaches the rest of the function unchecked and neither check can stand in for the other.
  const [fork, ...rest] = guard.body.statements;
  assert.ok(fork && ts.isIfStatement(fork) && fork.elseStatement, 'the first statement must be the fork on the credential kind');
  assert.equal(fork.expression.getText(source), "credential.kind === 'token'");
  assert.match(fork.thenStatement.getText(source), /^await requireConnectorToken\(credential\.token\);$/, 'the token road must check the token');
  assert.match(fork.elseStatement.getText(source), /^await requireAdminUser\(credential\.nextPath\);$/, 'the session road must check the admin');
  assert.ok(
    rest.some((statement) => statement.getText(source).includes('createSupabaseServiceRoleClient(')),
    'the client must be created after the fork, inside the guard',
  );
  // And nowhere else in the module.
  assert.equal(source.getFullText().split('createSupabaseServiceRoleClient(').length - 1, 1);
});

test(`${SERVICE_ROLE_MODULE} still exists (the scan above is not vacuous)`, () => {
  assert.ok(statSync(join(ROOT, SERVICE_ROLE_MODULE)).isFile());
});
