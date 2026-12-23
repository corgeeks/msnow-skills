import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ActiveRun, ItemSummary, RepositoryHealth } from './api.ts';
import { groupByRepository, queueReasons } from './running.ts';

const item = (id: number, repository: string | null, over: Partial<ItemSummary> = {}): ItemSummary => ({
  id, parent_id: null, type: 'task', title: `t${id}`, body: '', spec_path: null, tier: null, test_cmd: null, priority: 0, template: 'change', status: 'queued',
  source_ref: null, created_at: '2026-01-01', updated_at: '2026-01-01', closed_at: null, project_key: null, project_seq: null, base_branch: null, feature_branch: null,
  repository_id: repository === null ? null : 1, repository, open_deps: 0, ...over,
});
const main = (status: 'green' | 'red') => ({ sha: 'abc1234', status, checked_at: '' });
const repos: RepositoryHealth[] = [
  { name: 'a', path: '/a', main: main('green'), branches: [{ branch: 'feature/1-red', ...main('red') }] }, { name: 'b', path: '/b', main: main('red'), branches: [] },
  { name: 'c', path: '/c', main: null, branches: [] }, { name: 'd', path: '/d', main: null, branches: [], error: 'config broken' },
];
const running = (n: number) => Array.from({ length: n }, (_, i) => ({ run: { status: 'running', id: i } }) as ActiveRun);
const why = (items: ItemSummary[], r = repos, runs = running(0), slots: number | undefined = 2) => queueReasons(items, runs, r, slots).map((q) => [q.item.id, q.why]);

test('groupByRepository: named groups by name, no repository last, entry order kept', () => {
  const g = groupByRepository([item(1, 'b'), item(2, null), item(3, 'a'), item(4, 'b')], (i) => i.repository);
  assert.deepEqual(g.map((x) => [x.repository, x.entries.map((i) => i.id)]), [['a', [3]], ['b', [1, 4]], [null, [2]]]);
  assert.deepEqual(groupByRepository([], () => null), []);
});

test('queueReasons: each item is judged by its own repository; a held leaf takes no slot', () => {
  assert.deepEqual(why([item(1, 'b'), item(2, 'a'), item(3, 'a'), item(4, 'a')]), [
    [1, ['main red']], // held by b: does not count as ahead of a's items
    [2, []], [3, []], [4, ['2 items ahead of it for 2 free slots']],
  ]);
  assert.deepEqual(why([item(1, 'c'), item(2, 'd'), item(3, null), item(4, 'gone')]), [
    [1, ['waiting for the main check']], [2, ['repository down: config broken']], [3, ['no repository']], [4, ['repository not registered']],
  ]);
});

test('queueReasons: only a change on the repository\'s base branch waits for main', () => {
  assert.deepEqual(why([item(1, 'b', { template: 'plan' }), item(2, 'b', { base_branch: 'feat/x' }), item(3, 'c', { template: 'research' })]), [[1, []], [2, []], [3, []]]);
});

test('queueReasons: a change under a feature branch the factory created waits for that branch\'s check, not main\'s; a person\'s branch has none (D-197)', () => {
  const plan = (id: number, branch: string, created: boolean) => item(id, 'a', { template: 'plan', status: 'active', base_branch: branch, feature_branch: created ? JSON.stringify({ branch, repositories: ['a'], from: null }) : null });
  const items = [plan(1, 'feature/1-red', true), plan(2, 'feature/2-new', true), plan(3, 'mine', false),
    item(4, 'a', { parent_id: 1 }), item(5, 'a', { parent_id: 1, template: 'research' }), item(6, 'a', { parent_id: 2 }), item(7, 'a', { parent_id: 3 })];
  assert.deepEqual(why(items), [[4, ['feature/1-red red']], [5, []], [6, ['waiting for the feature/2-new check']], [7, []]]);
});

test('queueReasons: another repository\'s queued items are never ahead, whatever their priority', () => {
  const items = [item(1, 'c', { priority: 5 }), item(2, 'a'), item(3, 'a')];
  assert.deepEqual(why(items, repos, running(1), 2), [[1, ['waiting for the main check']], [2, []], [3, ['1 item ahead of it for 1 free slot']]]);
});

test('queueReasons: slots are shared by every repository; health not loaded yet is unknown capacity', () => {
  assert.deepEqual(why([item(1, 'a')], repos, running(2)), [[1, ['all 2 slots in use']]]);
  assert.deepEqual(queueReasons([item(1, 'a')], [], undefined, 2).map((q) => q.why), [['capacity unknown']]);
  assert.deepEqual(why([item(1, 'a', { open_deps: 2 }), item(2, 'b', { open_deps: 1 })]), [[1, ['2 open deps']], [2, ['1 open dep', 'main red']]]);
});
