import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, loadConfig, parseConfig } from './config.ts';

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

test('git.commitState defaults to true and accepts only a boolean', () => {
  assert.equal(DEFAULT_CONFIG.git.commitState, true);
  assert.equal(parseConfig({ git: { commitState: false } }).git.commitState, false);
  assert.equal(parseConfig({ git: { commitState: false } }).git.stateCommitPrefix, DEFAULT_CONFIG.git.stateCommitPrefix);
  for (const v of ['false', 0, null]) assert.throws(() => parseConfig({ git: { commitState: v } }), /git\.commitState/);
});

test('committed .factory/config.json parses (user settings may differ from defaults)', () => {
  const path = join(import.meta.dirname, '../../../.factory/config.json');
  loadConfig(path);
});

test('architectureDoc: default, non-empty string or null accepted; anything else rejected', () => {
  assert.equal(parseConfig({}).architectureDoc, 'docs/factory/architecture.md');
  assert.equal(parseConfig({ architectureDoc: 'docs/arch.md' }).architectureDoc, 'docs/arch.md');
  assert.equal(parseConfig({ architectureDoc: null }).architectureDoc, null);
  for (const v of ['', 1, true, {}, []]) assert.throws(() => parseConfig({ architectureDoc: v }), /architectureDoc/);
});

test('config.local.json: sessions are concatenated after the committed ones, other keys override', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ port: 1, caps: { sessionMinutes: 5 }, sessions: [{ name: 'repo', match: {} }] }));
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({ caps: { sessionMinutes: 9 }, sessions: [{ name: 'me', match: {} }] }));
  const c = loadConfig(join(dir, 'config.json'));
  assert.deepEqual(c.sessions.map((p) => p.name), ['repo', 'me']);
  assert.equal(c.caps.sessionMinutes, 9);
  assert.equal(c.caps.sessionCostUsd, DEFAULT_CONFIG.caps.sessionCostUsd);
  assert.equal(c.port, 1);
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({ sessions: [{ name: 'repo', match: {} }] }));
  assert.throws(() => loadConfig(join(dir, 'config.json')), /not unique/);
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({ sessions: [{ name: 'me', match: {} }] }));
  assert.deepEqual(loadConfig(join(dir, 'nope.json')).sessions.map((p) => p.name), ['me']); // local alone
});

test('config.local.json cannot mask an invalid committed file; a JSON null is not a missing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-config-'));
  const at = join(dir, 'config.json');
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({ sessions: [] }));
  for (const bad of [{ sessions: {} }, null, { port: 'x' }]) {
    writeFileSync(at, JSON.stringify(bad));
    assert.throws(() => loadConfig(at), /config:/);
  }
  writeFileSync(at, '{}');
  for (const bad of [{ sessions: {} }, null, { sessions: [{ name: 'a', match: {}, bogus: 1 }] }]) {
    writeFileSync(join(dir, 'config.local.json'), JSON.stringify(bad));
    assert.throws(() => loadConfig(at), /config:/);
  }
});
