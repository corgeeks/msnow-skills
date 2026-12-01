import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePaths } from './paths.ts';

test('uiDir and packageDir come from the factory package, not the target repo', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'factory-paths-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const pkg = fileURLToPath(new URL('../..', import.meta.url));
  const p = resolvePaths(repo);
  assert.equal(p.packageDir, pkg);
  assert.equal(p.uiDir, join(pkg, 'ui', 'dist'));
});
