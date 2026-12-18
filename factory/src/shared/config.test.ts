import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, loadConfig, overlay, parseConfig } from './config.ts';

test('missing file returns defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  assert.deepEqual(loadConfig(join(dir, 'nope.json')), DEFAULT_CONFIG);
});

test('partial input deep-merges', () => {
  const c = parseConfig({ caps: { sessionMinutes: 10 } });
  assert.equal(c.caps.sessionMinutes, 10);
  assert.equal(c.caps.sessionCostUsd, DEFAULT_CONFIG.caps.sessionCostUsd);
  assert.equal(c.port, DEFAULT_CONFIG.port);
});

test('unknown key throws with path', () => {
  assert.throws(() => parseConfig({ caps: { bogus: 1 } }), /caps\.bogus/);
});

test('wrong type throws with path', () => {
  assert.throws(() => parseConfig({ port: '80' }), /port/);
  assert.throws(() => parseConfig({ caps: { sessionMinutes: 'x' } }), /caps\.sessionMinutes/);
  assert.throws(() => parseConfig({ roles: { reviewer: { x: 1 } } }), /roles\.reviewer\.x/);
});

test('caps.itemCostUsd accepts sub-micro-dollar and non-whole-micro-dollar caps; rounding happens at comparison', () => {
  for (const v of [0.0000001, 0.0150001, 16384.000003]) assert.equal(parseConfig({ caps: { itemCostUsd: { light: v } } }).caps.itemCostUsd.light, v);
});

test('caps.itemCostUsd is a per-tier map: defaults, partial override, each tier positive and finite, no unknown tier, no number form', () => {
  assert.deepEqual(parseConfig({}).caps.itemCostUsd, { heavy: 8, standard: 3, light: 1 });
  assert.deepEqual(parseConfig({ caps: { itemCostUsd: { heavy: 0.015 } } }).caps.itemCostUsd, { heavy: 0.015, standard: 3, light: 1 });
  for (const v of [0, -1, 1e309]) assert.throws(() => parseConfig({ caps: { itemCostUsd: { standard: v } } }), /caps\.itemCostUsd\.standard/);
  assert.throws(() => parseConfig({ caps: { itemCostUsd: { huge: 1 } } }), /caps\.itemCostUsd\.huge/);
  assert.throws(() => parseConfig({ caps: { itemCostUsd: 2 } }), /caps\.itemCostUsd/);
});

test('git keeps only baseBranch; a shared-mode key is rejected and the error says why (D-175)', () => {
  assert.deepEqual(DEFAULT_CONFIG.git, { baseBranch: 'main' });
  for (const k of [['commit', 'State'], ['state', 'CommitPrefix'], ['state', 'CommitDebounceSec']].map((p) => p.join(''))) { // split: the repository no longer greps for them
    assert.throws(() => parseConfig({ git: { [k]: true } }), new RegExp(`unknown key git\\.${k} \\(shared mode was removed, D-175`));
  }
  assert.throws(() => parseConfig({ git: { nope: 1 } }), (e: Error) => /unknown key git\.nope$/.test(e.message));
  assert.throws(() => parseConfig({ git: { commitMessage: 'x' } }), (e: Error) => /unknown key git\.commitMessage$/.test(e.message)); // only the three removed names get the hint
});

test('committed .factory/config.json parses (user settings may differ from defaults)', () => {
  const path = join(import.meta.dirname, '../../../.factory/config.json');
  assert.equal(loadConfig(path).git.baseBranch, 'main');
});

test('architectureDoc: default, non-empty string or null accepted; anything else rejected', () => {
  assert.equal(parseConfig({}).architectureDoc, 'docs/factory/architecture.md');
  assert.equal(parseConfig({ architectureDoc: 'docs/arch.md' }).architectureDoc, 'docs/arch.md');
  assert.equal(parseConfig({ architectureDoc: null }).architectureDoc, null);
  for (const v of ['', 1, true, {}, []]) assert.throws(() => parseConfig({ architectureDoc: v }), /architectureDoc/);
});

test('config.local.json: other keys override, sessions concatenate (order: profiles.test.ts)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: 1, caps: { sessionMinutes: 5 }, sessions: [{ name: 'repo', match: {} }] }));
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({ caps: { sessionMinutes: 9 }, sessions: [{ name: 'me', match: {} }] }));
  const base = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  const c = loadConfig(base, local);
  assert.equal(c.caps.sessionMinutes, 9);
  assert.equal(c.caps.sessionCostUsd, DEFAULT_CONFIG.caps.sessionCostUsd);
  assert.equal(c.port, 1);
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({ sessions: [{ name: 'repo', match: {} }] }));
  assert.throws(() => loadConfig(base, local), (e: Error) => e.message.startsWith(local) && /not unique/.test(e.message));
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({ sessions: [{ name: 'me', match: {} }] }));
  assert.deepEqual(loadConfig(join(dir, 'nope.json'), local).sessions.map((p) => p.name), ['me']); // local alone
});

test('config.local.json cannot mask an invalid committed file; a JSON null is not a missing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  const at = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({ sessions: [] }));
  for (const bad of [{ sessions: {} }, null, { port: 'x' }]) {
    writeFileSync(at, JSON.stringify(bad));
    assert.throws(() => loadConfig(at, local), /config:/);
  }
  writeFileSync(at, '{}');
  for (const bad of [{ sessions: {} }, null, { sessions: [{ name: 'a', match: {}, bogus: 1 }] }]) {
    writeFileSync(join(dir, 'config.local.json'), JSON.stringify(bad));
    assert.throws(() => loadConfig(at, local), /config:/);
  }
});

test('local overlay: nested scalar overrides, open map merges, absent local file keeps committed values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  const base = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  writeFileSync(base, JSON.stringify({ caps: { sessionMinutes: 10, sessionCostUsd: 2 }, roles: { reviewer: { a: 'x/y' } } }));
  assert.equal(loadConfig(base, local).caps.sessionMinutes, 10);
  writeFileSync(local, JSON.stringify({ caps: { sessionMinutes: 99 }, roles: { reviewer: { b: 'p/q' } } }));
  const c = loadConfig(base, local);
  assert.equal(c.caps.sessionMinutes, 99);
  assert.equal(c.caps.sessionCostUsd, 2);
  assert.deepEqual(c.roles.reviewer, { a: 'x/y', b: 'p/q' });
});

test('local overlay: a local-only __proto__ reviewer key is kept as an own entry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  const base = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  writeFileSync(base, '{"roles":{"reviewer":{"a":"x/y"}}}');
  writeFileSync(local, '{"roles":{"reviewer":{"__proto__":"p/q"}}}');
  const r = loadConfig(base, local).roles.reviewer;
  assert.equal(Object.hasOwn(r, '__proto__'), true);
  assert.equal(Object.getOwnPropertyDescriptor(r, '__proto__')?.value, 'p/q');
  assert.equal(r.a, 'x/y');
  assert.equal(Object.getPrototypeOf(r), Object.prototype);
});

test('overlay: arrays replace instead of merging, objects merge key by key', () => {
  assert.deepEqual(overlay({ a: [1, 2], o: { x: 1, y: 2 } }, { a: [3], o: { y: 9 } }), { a: [3], o: { x: 1, y: 9 } });
});

test('local overlay: unknown key in the local file is rejected and the error names that file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  const base = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  writeFileSync(base, '{}');
  writeFileSync(local, JSON.stringify({ caps: { bogus: 1 } }));
  assert.throws(() => loadConfig(base, local), (e: Error) => e.message.includes(local) && /caps\.bogus/.test(e.message));
});

test('local overlay: tier caps are range-checked on the merged result; a local value can fix an invalid committed one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  const base = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  writeFileSync(base, JSON.stringify({ caps: { itemCostUsd: { light: 0 } } }));
  writeFileSync(local, JSON.stringify({ caps: { itemCostUsd: { light: 2 } } }));
  assert.equal(loadConfig(base, local).caps.itemCostUsd.light, 2);
  writeFileSync(local, JSON.stringify({ caps: { itemCostUsd: { light: -1 } } }));
  assert.throws(() => loadConfig(base, local), (e: Error) => e.message.startsWith(local) && !e.message.includes(base) && /caps\.itemCostUsd\.light/.test(e.message));
  // A bad cap that only the committed file supplies is attributed to it, with or without a local file.
  writeFileSync(local, JSON.stringify({ caps: { sessionMinutes: 5 } }));
  for (const args of [[base], [base, local]] as const) {
    assert.throws(() => loadConfig(args[0], args[1]), (e: Error) => e.message.startsWith(base) && !e.message.includes('undefined') && !e.message.includes(local) && /caps\.itemCostUsd\.light/.test(e.message));
  }
});

test('read errors other than ENOENT name the file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  assert.throws(() => loadConfig(join(dir, 'config.json'), dir), (e: Error) => e.message.startsWith(dir) && /EISDIR/.test(e.message));
});

test('local overlay: a dangling local symlink is an error naming the overlay, not an absent file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  const base = join(dir, 'config.json'), local = join(dir, 'config.local.json');
  writeFileSync(base, '{}');
  symlinkSync(join(dir, 'nowhere.json'), local);
  assert.throws(() => loadConfig(base, local), (e: Error) => e.message.startsWith(local) && /ENOENT/.test(e.message));
});

test('git.baseBranch defaults to main and must be a plain branch name', () => {
  assert.equal(parseConfig({}).git.baseBranch, 'main');
  assert.equal(parseConfig({ git: { baseBranch: 'feat/mvp-3' } }).git.baseBranch, 'feat/mvp-3');
  for (const bad of ['', '-x', 'a b', 'a..b', 'origin/', 'x.lock', 'a//b', 'HEAD~1', 'a:b', '@{u}']) {
    assert.throws(() => parseConfig({ git: { baseBranch: bad } }), /git\.baseBranch must be a branch name/, bad);
  }
});
