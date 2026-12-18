import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRepos } from '../../test/fixtures/git-repos.ts';
import { git } from './git.ts';
import { resolvePaths, stateDir, unignoredLocalConfig, userConfigFile } from './paths.ts';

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
  const r = makeRepos();
  t.after(() => rmSync(r.dir, { recursive: true, force: true }));
  // Deterministic: a repo-local, empty global-excludes file, so the user's own excludes cannot match *.local.*.
  const excludes = join(r.dir, 'excludes');
  writeFileSync(excludes, '');
  git(r.root, ['config', 'core.excludesFile', excludes]);
  const p = resolvePaths(r.root);
  assert.equal(unignoredLocalConfig(r.root, p.localConfig), null); // absent
  mkdirSync(p.factoryDir);
  writeFileSync(p.localConfig, '{}');
  assert.match(unignoredLocalConfig(r.root, p.localConfig)!, /\*\.local\.\*/);
  writeFileSync(join(p.factoryDir, '.gitignore'), '*.local.*\n');
  assert.equal(unignoredLocalConfig(r.root, p.localConfig), null);
});

test('a dangling config.local.json symlink counts as present and is refused when not ignored', (t) => {
  const r = makeRepos();
  t.after(() => rmSync(r.dir, { recursive: true, force: true }));
  const excludes = join(r.dir, 'excludes');
  writeFileSync(excludes, '');
  git(r.root, ['config', 'core.excludesFile', excludes]);
  const p = resolvePaths(r.root);
  mkdirSync(p.factoryDir);
  symlinkSync(join(r.dir, 'nowhere.json'), p.localConfig);
  assert.match(unignoredLocalConfig(r.root, p.localConfig)!, /\*\.local\.\*/);
  writeFileSync(join(p.factoryDir, '.gitignore'), '*.local.*\n');
  assert.equal(unignoredLocalConfig(r.root, p.localConfig), null);
});

test('a tracked local config is refused even when an ignore rule matches; a negated rule does not ignore it', (t) => {
  const r = makeRepos();
  t.after(() => rmSync(r.dir, { recursive: true, force: true }));
  const excludes = join(r.dir, 'excludes');
  writeFileSync(excludes, '');
  git(r.root, ['config', 'core.excludesFile', excludes]);
  const p = resolvePaths(r.root);
  mkdirSync(p.factoryDir);
  writeFileSync(p.localConfig, '{}');
  const ignore = join(p.factoryDir, '.gitignore');
  writeFileSync(ignore, '*.local.*\n!config.local.json\n');
  assert.match(unignoredLocalConfig(r.root, p.localConfig)!, /git rm --cached/); // negated
  writeFileSync(ignore, '*.local.*\n');
  assert.equal(unignoredLocalConfig(r.root, p.localConfig), null);
  git(r.root, ['add', '-f', p.localConfig]);
  assert.match(unignoredLocalConfig(r.root, p.localConfig)!, /git rm --cached/); // staged
  git(r.root, ['rm', '-q', '--cached', p.localConfig]);
  assert.equal(unignoredLocalConfig(r.root, p.localConfig), null);
});

test('stateDir and userConfigFile honour an absolute XDG variable and fall back to ~ when it is unset, empty or relative', () => {
  const app = join('corgeek.net', 'software-factory');
  assert.equal(stateDir({ XDG_STATE_HOME: '/x/state' }), join('/x/state', app));
  assert.equal(userConfigFile({ XDG_CONFIG_HOME: '/x/cfg' }), join('/x/cfg', app, 'config.json'));
  for (const v of [undefined, '', 'rel/state']) {
    assert.equal(stateDir({ XDG_STATE_HOME: v }), join(homedir(), '.local/state', app));
    assert.equal(userConfigFile({ XDG_CONFIG_HOME: v }), join(homedir(), '.config', app, 'config.json'));
  }
});
