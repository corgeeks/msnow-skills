import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePaths, unignoredLocalConfig } from './paths.ts';

test('uiDir and packageDir come from the factory package, not the target repo', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'factory-paths-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const pkg = fileURLToPath(new URL('../..', import.meta.url));
  const p = resolvePaths(repo);
  assert.equal(p.packageDir, pkg);
  assert.equal(p.uiDir, join(pkg, 'ui', 'dist'));
});

test('a relative root resolves to an absolute artifacts dir (sessions run in other cwds)', () => {
  const p = resolvePaths('.');
  assert.equal(p.root, process.cwd());
  assert.equal(p.artifactsDir, join(process.cwd(), '.factory', 'artifacts'));
});

test('a local config git does not ignore is refused; an ignored or absent one is accepted', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'factory-paths-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  const p = resolvePaths(repo);
  assert.equal(unignoredLocalConfig(repo, p.localConfig), null); // absent
  mkdirSync(p.factoryDir);
  writeFileSync(p.localConfig, '{}');
  assert.match(unignoredLocalConfig(repo, p.localConfig)!, /\*\.local\.\*/);
  writeFileSync(join(p.factoryDir, '.gitignore'), '*.local.*\n');
  assert.equal(unignoredLocalConfig(repo, p.localConfig), null);
});
