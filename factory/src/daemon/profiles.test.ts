import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveProfiles } from './profiles.ts';
import { DEFAULT_CONFIG, loadRepoConfig, parseRepoConfig } from '../shared/config.ts';
import type { SessionProfile } from '../shared/types.ts';

const at = { node: 'build', type: 'task', project_key: 'FAC' as string | null };
const sessions = (...s: SessionProfile[]) => ({ sessions: s });
const names = (c: { sessions: SessionProfile[] }, o: Partial<typeof at> = {}) => resolveProfiles(c, { ...at, ...o }).profiles.map((p) => p.name);

test('matches by node, type and project; a missing matcher matches anything; all given matchers must hold', () => {
  const c = sessions(
    { name: 'any', match: {} },
    { name: 'rev', match: { nodes: ['review'] } },
    { name: 'bug', match: { types: ['bug'] } },
    { name: 'fac', match: { projects: ['FAC'] } },
    { name: 'both', match: { nodes: ['build'], types: ['bug'] } },
  );
  assert.deepEqual(names(c), ['any', 'fac']);
  assert.deepEqual(names(c, { node: 'review' }), ['any', 'rev', 'fac']);
  assert.deepEqual(names(c, { type: 'bug' }), ['any', 'bug', 'fac', 'both']);
  assert.deepEqual(names(c, { project_key: 'OTH' }), ['any']);
  assert.deepEqual(names(c, { project_key: null }), ['any']); // no project matches no `projects` list
});

test('skills and extensions are de-duplicated in order; append paths keep profile and file order', () => {
  const r = resolveProfiles(sessions(
    { name: 'a', match: {}, skills: ['x', 'y'], extensions: ['e1'], append: ['p1', 'p2'] },
    { name: 'b', match: {}, skills: ['y', 'z'], extensions: ['e1', 'e2'], append: ['p1'] },
  ), at);
  assert.deepEqual(r.skills, ['x', 'y', 'z']);
  assert.deepEqual(r.extensions, ['e1', 'e2']);
  assert.deepEqual(r.append, [{ profile: 'a', path: 'p1' }, { profile: 'a', path: 'p2' }, { profile: 'b', path: 'p1' }]);
});

test('committed and local sessions concatenate, committed first; both resolve in that order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-profiles-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ sessions: [{ name: 'repo', match: {}, skills: ['a'] }, { name: 'repo2', match: {}, skills: ['b'] }] }));
  writeFileSync(join(dir, 'config.local.json'), JSON.stringify({ sessions: [{ name: 'me', match: {}, skills: ['b', 'c'] }] }));
  const r = resolveProfiles(loadRepoConfig(join(dir, 'config.json'), join(dir, 'config.local.json')), at);
  assert.deepEqual(r.profiles.map((p) => p.name), ['repo', 'repo2', 'me']);
  assert.deepEqual(r.skills, ['a', 'b', 'c']);
});

test('no profiles resolves to nothing', () => {
  assert.deepEqual(resolveProfiles(DEFAULT_CONFIG, at), { profiles: [], skills: [], extensions: [], append: [] });
});

test('config validation: defaults, unique names, known fields, strings only', () => {
  assert.deepEqual(parseRepoConfig({}).sessions, []);
  const ok = { name: 'a', match: { nodes: ['build'] }, skills: ['s'], extensions: ['e.ts'], append: ['p.md'] };
  assert.deepEqual(parseRepoConfig({ sessions: [ok] }).sessions, [ok]);
  const bad = (sessions: unknown, re: RegExp) => assert.throws(() => parseRepoConfig({ sessions }), re);
  bad({}, /sessions must be an array/);
  bad([{ name: 'a', match: {} }, { name: 'a', match: {} }], /sessions\[1\]\.name 'a' is not unique/);
  bad([{ name: '', match: {} }], /sessions\[0\]\.name/);
  bad([{ name: 'a' }], /sessions\[0\]\.match must be an object/);
  bad([{ name: 'a', match: {}, bogus: 1 }], /unknown key sessions\[0\]\.bogus/);
  bad([{ name: 'a', match: { node: ['x'] } }], /unknown key sessions\[0\]\.match\.node/);
  bad([{ name: 'a', match: { nodes: 'build' } }], /sessions\[0\]\.match\.nodes must be an array of strings/);
  bad([{ name: 'a', match: {}, skills: [1] }], /sessions\[0\]\.skills must be an array of strings/);
  bad([{ name: 'a', match: {}, extensions: 'e' }], /sessions\[0\]\.extensions/);
  bad([{ name: 'a', match: {}, append: [null] }], /sessions\[0\]\.append/);
  bad(['a'], /sessions\[0\] must be an object/);
});
