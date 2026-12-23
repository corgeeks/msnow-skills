import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ActiveRun, ItemStatus, ItemSummary, RepositoryHealth } from './api.ts';
import { attentionLine, itemCounts, mainState, needsAttention, repositoryWork, sortRepositories, statusCounts, summaryLine } from './repositories.ts';

const main = (status: 'green' | 'red') => ({ sha: 'abc1234def', status, checked_at: '2026-01-01T00:00:00Z' });
const repo = (name: string, state: 'green' | 'red' | 'unchecked' | 'down'): RepositoryHealth => ({
  name, path: `/${name}`, main: state === 'green' || state === 'red' ? main(state) : null, ...(state === 'down' ? { error: 'config.json: unknown key port' } : {}),
});
const many = (spec: Record<string, number>) => Object.entries(spec).flatMap(([state, n]) => Array.from({ length: n }, (_, i) => repo(`${state}${i}`, state as 'green')));

test('needsAttention: red and down only; unchecked and green are normal; down wins over a stale main', () => {
  assert.deepEqual((['green', 'red', 'unchecked', 'down'] as const).map((s) => needsAttention(repo('r', s))), [false, true, false, true]);
  const stale = { ...repo('r', 'green'), error: 'gone' };
  assert.equal(needsAttention(stale), true);
  assert.equal(mainState(stale), 'down');
});

test('sortRepositories: red and down first, then the rest, each by name; input untouched', () => {
  const input = [repo('web', 'green'), repo('api', 'unchecked'), repo('payments', 'red'), repo('Zeta', 'green'), repo('customer', 'down'), repo('admin', 'green')];
  assert.deepEqual(sortRepositories(input).map((r) => r.name), ['customer', 'payments', 'admin', 'api', 'web', 'Zeta']);
  assert.equal(input[0].name, 'web');
});

test('summaryLine', () => {
  assert.equal(summaryLine(many({ green: 11, red: 1, down: 1, unchecked: 2 })), '15 repositories · 2 need attention · 11 green · 2 unchecked');
  assert.equal(summaryLine(many({ green: 2 })), '2 repositories · all green');
  assert.equal(summaryLine(many({ unchecked: 1 })), '1 repository · all unchecked');
  assert.equal(summaryLine(many({ green: 2, unchecked: 1 })), '3 repositories · 2 green · 1 unchecked');
  assert.equal(summaryLine(many({ red: 1 })), '1 repository · 1 needs attention');
  assert.equal(summaryLine(many({ down: 1, green: 3 })), '4 repositories · 1 needs attention · 3 green');
  assert.equal(summaryLine([]), 'No repositories yet');
});

test('attentionLine', () => {
  assert.equal(attentionLine(2, 15), '2 of 15 repositories need attention');
  assert.equal(attentionLine(1, 1), '1 of 1 repository needs attention');
});

const item = (repository: string | null, status: ItemStatus): ItemSummary => ({ repository, status }) as ItemSummary;

test('itemCounts: per repository, items without one are left out; statusCounts keeps status order and drops zero and cancelled', () => {
  const counts = itemCounts([item('a', 'done'), item('a', 'queued'), item('a', 'done'), item('a', 'cancelled'), item('a', 'active'), item(null, 'done'), item('b', 'ready')]);
  assert.deepEqual([...counts.keys()], ['a', 'b']);
  assert.equal(counts.get('a')!.total, 5);
  assert.deepEqual(statusCounts(counts.get('a')!), [['queued', 1], ['active', 1], ['done', 2]]);
  assert.deepEqual(statusCounts(counts.get('a')!, true).at(-1), ['cancelled', 1]);
  assert.deepEqual(statusCounts(counts.get('b')!), [['ready', 1]]);
});

const run = (repository: string | null, runStatus: 'running' | 'paused', node: 'running' | 'completed', gates: number[] = []) => ({
  run: { status: runStatus }, item: { repository, status: 'active' },
  node_runs: [{ status: node }], gates: gates.map((closed) => ({ closed_at: closed ? 'x' : null })),
}) as unknown as ActiveRun;

test('repositoryWork: running runs and open gates per repository', () => {
  const work = repositoryWork([run('a', 'running', 'running'), run('a', 'running', 'running'), run('a', 'paused', 'completed', [0, 1]), run('b', 'paused', 'completed', [0]), run(null, 'running', 'running')]);
  assert.deepEqual(work.get('a'), { running: 2, gates: 1 });
  assert.deepEqual(work.get('b'), { running: 0, gates: 1 });
  assert.equal(work.size, 2);
});
