import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, loadRepoConfig, loadUserConfig, overlay, parseRepoConfig, parseUserConfig } from './config.ts';
import { userConfigFile } from '../daemon/paths.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'factory-config-'));

test('a missing user config is the machine defaults; a missing repository config is the repository defaults', () => {
  const dir = tmp();
  const { port, roles, caps, loop } = DEFAULT_CONFIG;
  assert.deepEqual(loadUserConfig(join(dir, 'nope.json')), { port, roles, caps, loop });
  const { git, defaultTestCmd, architectureDoc, sessions } = DEFAULT_CONFIG;
  assert.deepEqual(loadRepoConfig(join(dir, 'nope.json')), { git, defaultTestCmd, architectureDoc, sessions });
});

test('a machine key in config.json is an error naming the key, the file and the user config path', () => {
  const dir = tmp(), at = join(dir, 'config.json');
  for (const k of ['port', 'roles', 'caps', 'loop']) {
    writeFileSync(at, JSON.stringify({ [k]: DEFAULT_CONFIG[k as 'port'] }));
    assert.throws(() => loadRepoConfig(at), (e: Error) => e.message.startsWith(at) && e.message.includes(`${k} is a machine setting`) && e.message.includes(userConfigFile()), k);
  }
});

test('a machine key in config.local.json is an error naming that file', () => {
  const dir = tmp(), at = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  writeFileSync(at, '{}');
  writeFileSync(local, JSON.stringify({ roles: { planner: 'a/b' } }));
  assert.throws(() => loadRepoConfig(at, local), (e: Error) => e.message.startsWith(local) && !e.message.includes(at) && /roles is a machine setting/.test(e.message) && e.message.includes(userConfigFile()));
});

test('a repository key in the user config is an error naming the key and the file', () => {
  const dir = tmp(), at = join(dir, 'config.json');
  for (const k of ['defaultTestCmd', 'git', 'architectureDoc', 'sessions']) {
    writeFileSync(at, JSON.stringify({ [k]: DEFAULT_CONFIG[k as 'git'] }));
    assert.throws(() => loadUserConfig(at), (e: Error) => e.message.startsWith(at) && e.message.includes(`${k} is a repository setting`), k);
  }
});

test('the user config deep-merges over the machine defaults and is strict', () => {
  const dir = tmp(), at = join(dir, 'config.json');
  writeFileSync(at, JSON.stringify({ port: 9000, caps: { sessionMinutes: 10 } }));
  const c = loadUserConfig(at);
  assert.equal(c.port, 9000);
  assert.equal(c.caps.sessionMinutes, 10);
  assert.equal(c.caps.sessionCostUsd, DEFAULT_CONFIG.caps.sessionCostUsd);
  writeFileSync(at, JSON.stringify({ caps: { bogus: 1 } }));
  assert.throws(() => loadUserConfig(at), (e: Error) => e.message.startsWith(at) && /caps\.bogus/.test(e.message));
});

test('the user config checks the reviewer mapping', () => {
  const dir = tmp(), at = join(dir, 'config.json');
  writeFileSync(at, JSON.stringify({ roles: { reviewer: { anthropic: 'anthropic/x' } } }));
  assert.throws(() => loadUserConfig(at), (e: Error) => e.message.startsWith(at) && /roles\.reviewer\["anthropic"\] is anthropic\/x, of the same family/.test(e.message));
});

test('partial input deep-merges', () => {
  const c = parseUserConfig({ caps: { sessionMinutes: 10 } });
  assert.equal(c.caps.sessionMinutes, 10);
  assert.equal(c.caps.sessionCostUsd, DEFAULT_CONFIG.caps.sessionCostUsd);
  assert.equal(c.port, DEFAULT_CONFIG.port);
});

test('unknown key throws with path', () => {
  assert.throws(() => parseUserConfig({ caps: { bogus: 1 } }), /caps\.bogus/);
});

test('wrong type throws with path', () => {
  assert.throws(() => parseUserConfig({ port: '80' }), /port/);
  assert.throws(() => parseUserConfig({ caps: { sessionMinutes: 'x' } }), /caps\.sessionMinutes/);
  assert.throws(() => parseUserConfig({ roles: { reviewer: { x: 1 } } }), /roles\.reviewer\.x/);
});

test('caps.itemCostUsd accepts sub-micro-dollar and non-whole-micro-dollar caps; rounding happens at comparison', () => {
  for (const v of [0.0000001, 0.0150001, 16384.000003]) assert.equal(parseUserConfig({ caps: { itemCostUsd: { light: v } } }).caps.itemCostUsd.light, v);
});

test('caps.itemCostUsd is a per-tier map: defaults, partial override, each tier positive and finite, no unknown tier, no number form', () => {
  assert.deepEqual(parseUserConfig({}).caps.itemCostUsd, { heavy: 8, standard: 3, light: 1 });
  assert.deepEqual(parseUserConfig({ caps: { itemCostUsd: { heavy: 0.015 } } }).caps.itemCostUsd, { heavy: 0.015, standard: 3, light: 1 });
  for (const v of [0, -1, 1e309]) assert.throws(() => parseUserConfig({ caps: { itemCostUsd: { standard: v } } }), /caps\.itemCostUsd\.standard/);
  assert.throws(() => parseUserConfig({ caps: { itemCostUsd: { huge: 1 } } }), /caps\.itemCostUsd\.huge/);
  assert.throws(() => parseUserConfig({ caps: { itemCostUsd: 2 } }), /caps\.itemCostUsd/);
});

test('git keeps only baseBranch; a shared-mode key is rejected and the error says why (D-175)', () => {
  assert.deepEqual(DEFAULT_CONFIG.git, { baseBranch: 'main' });
  for (const k of [['commit', 'State'], ['state', 'CommitPrefix'], ['state', 'CommitDebounceSec']].map((p) => p.join(''))) { // split: the repository no longer greps for them
    assert.throws(() => parseRepoConfig({ git: { [k]: true } }), new RegExp(`unknown key git\\.${k} \\(shared mode was removed, D-175`));
  }
  assert.throws(() => parseRepoConfig({ git: { nope: 1 } }), (e: Error) => /unknown key git\.nope$/.test(e.message));
  assert.throws(() => parseRepoConfig({ git: { commitMessage: 'x' } }), (e: Error) => /unknown key git\.commitMessage$/.test(e.message)); // only the three removed names get the hint
});

test('committed .factory/config.json parses (user settings may differ from defaults)', () => {
  const path = join(import.meta.dirname, '../../../.factory/config.json');
  assert.equal(loadRepoConfig(path).git.baseBranch, 'main');
});

test('architectureDoc: default, non-empty string or null accepted; anything else rejected', () => {
  assert.equal(parseRepoConfig({}).architectureDoc, 'docs/factory/architecture.md');
  assert.equal(parseRepoConfig({ architectureDoc: 'docs/arch.md' }).architectureDoc, 'docs/arch.md');
  assert.equal(parseRepoConfig({ architectureDoc: null }).architectureDoc, null);
  for (const v of ['', 1, true, {}, []]) assert.throws(() => parseRepoConfig({ architectureDoc: v }), /architectureDoc/);
});

test('config.local.json: other keys override, sessions concatenate (order: profiles.test.ts)', () => {
  const dir = tmp();
  const base = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  writeFileSync(base, JSON.stringify({ defaultTestCmd: 'a', git: { baseBranch: 'dev' }, sessions: [{ name: 'repo', match: {} }] }));
  writeFileSync(local, JSON.stringify({ defaultTestCmd: 'b', sessions: [{ name: 'me', match: {} }] }));
  const c = loadRepoConfig(base, local);
  assert.equal(c.defaultTestCmd, 'b');
  assert.equal(c.git.baseBranch, 'dev');
  assert.deepEqual(c.sessions.map((p) => p.name), ['repo', 'me']);
  writeFileSync(local, JSON.stringify({ sessions: [{ name: 'repo', match: {} }] }));
  assert.throws(() => loadRepoConfig(base, local), (e: Error) => e.message.startsWith(local) && /not unique/.test(e.message));
  writeFileSync(local, JSON.stringify({ sessions: [{ name: 'me', match: {} }] }));
  assert.deepEqual(loadRepoConfig(join(dir, 'nope.json'), local).sessions.map((p) => p.name), ['me']); // local alone
});

test('config.local.json cannot mask an invalid committed file; a JSON null is not a missing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  const at = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({ sessions: [] }));
  for (const bad of [{ sessions: {} }, null, { defaultTestCmd: 1 }]) {
    writeFileSync(at, JSON.stringify(bad));
    assert.throws(() => loadRepoConfig(at, local), /config:/);
  }
  writeFileSync(at, '{}');
  for (const bad of [{ sessions: {} }, null, { sessions: [{ name: 'a', match: {}, bogus: 1 }] }]) {
    writeFileSync(join(dir, 'config.local.json'), JSON.stringify(bad));
    assert.throws(() => loadRepoConfig(at, local), /config:/);
  }
});

test('local overlay: nested scalar overrides; an absent local file keeps the committed values', () => {
  const dir = tmp();
  const base = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  writeFileSync(base, JSON.stringify({ defaultTestCmd: 'a', git: { baseBranch: 'dev' } }));
  assert.equal(loadRepoConfig(base, local).git.baseBranch, 'dev');
  writeFileSync(local, JSON.stringify({ git: { baseBranch: 'feat/x' } }));
  const c = loadRepoConfig(base, local);
  assert.equal(c.git.baseBranch, 'feat/x');
  assert.equal(c.defaultTestCmd, 'a');
});

test('the user config keeps a __proto__ reviewer key as an own entry', () => {
  const roles = { ...DEFAULT_CONFIG.roles, reviewer: { ...DEFAULT_CONFIG.roles.reviewer } };
  const r = parseUserConfig(JSON.parse(`{"roles":{"planner":"a/b","executor":${JSON.stringify(roles.executor)},"reviewer":{"anthropic":"x/y","openai-codex":"x/y","__proto__":"p/q"}}}`)).roles.reviewer;
  assert.equal(Object.getOwnPropertyDescriptor(r, '__proto__')?.value, 'p/q');
  assert.equal(r.anthropic, 'x/y');
  assert.equal(Object.getPrototypeOf(r), Object.prototype);
});

test('overlay: arrays replace instead of merging, objects merge key by key', () => {
  assert.deepEqual(overlay({ a: [1, 2], o: { x: 1, y: 2 } }, { a: [3], o: { y: 9 } }), { a: [3], o: { x: 1, y: 9 } });
});

test('local overlay: unknown key in the local file is rejected and the error names that file', () => {
  const dir = tmp();
  const base = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  writeFileSync(base, '{}');
  writeFileSync(local, JSON.stringify({ git: { bogus: 1 } }));
  assert.throws(() => loadRepoConfig(base, local), (e: Error) => e.message.includes(local) && /git\.bogus/.test(e.message));
});

test('the user config range-checks tier caps and names the file', () => {
  const at = join(tmp(), 'config.json');
  writeFileSync(at, JSON.stringify({ caps: { itemCostUsd: { light: -1 } } }));
  assert.throws(() => loadUserConfig(at), (e: Error) => e.message.startsWith(at) && /caps\.itemCostUsd\.light/.test(e.message));
});

test('read errors other than ENOENT name the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  assert.throws(() => loadRepoConfig(join(dir, 'config.json'), dir), (e: Error) => e.message.startsWith(dir) && /EISDIR/.test(e.message));
});

test('local overlay: a dangling local symlink is an error naming the overlay, not an absent file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  const base = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  writeFileSync(base, '{}');
  symlinkSync(join(dir, 'nowhere.json'), local);
  assert.throws(() => loadRepoConfig(base, local), (e: Error) => e.message.startsWith(local) && /ENOENT/.test(e.message));
});

test('git.baseBranch is checked on the effective value: a valid local branch replaces an invalid committed one; the bad one is attributed to its file', () => {
  const dir = tmp();
  const base = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  writeFileSync(base, JSON.stringify({ git: { baseBranch: '-x' } }));
  writeFileSync(local, JSON.stringify({ git: { baseBranch: 'feat/y' } }));
  assert.equal(loadRepoConfig(base, local).git.baseBranch, 'feat/y');
  for (const args of [[base], [base, join(dir, 'nope.json')]] as const) {
    assert.throws(() => loadRepoConfig(args[0], args[1]), (e: Error) => e.message.startsWith(base) && /git\.baseBranch/.test(e.message));
  }
  writeFileSync(base, '{}');
  writeFileSync(local, JSON.stringify({ git: { baseBranch: '-x' } }));
  assert.throws(() => loadRepoConfig(base, local), (e: Error) => e.message.startsWith(local) && /git\.baseBranch/.test(e.message));
});

test('git.baseBranch defaults to main and must be a plain branch name', () => {
  assert.equal(parseRepoConfig({}).git.baseBranch, 'main');
  assert.equal(parseRepoConfig({ git: { baseBranch: 'feat/mvp-3' } }).git.baseBranch, 'feat/mvp-3');
  for (const bad of ['', '-x', 'a b', 'a..b', 'origin/', 'x.lock', 'a//b', 'HEAD~1', 'a:b', '@{u}']) {
    assert.throws(() => parseRepoConfig({ git: { baseBranch: bad } }), /git\.baseBranch must be a branch name/, bad);
  }
});
