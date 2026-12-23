import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ItemSummary } from './api.ts';
import { itemLabel, itemMatcher, NO_REPOSITORY, treeRows } from './item-tree.ts';

const item = (id: number, parent_id: number | null, over: Partial<ItemSummary> = {}): ItemSummary => ({
  id, parent_id, type: 'task', title: `t${id}`, body: '', spec_path: null, tier: null, test_cmd: null, priority: 0, template: 'change', status: 'active',
  source_ref: null, created_at: '2026-01-01', updated_at: '2026-01-01', closed_at: null, project_key: null, project_seq: null, base_branch: null, feature_branch: null, repository_id: null, repository: null, open_deps: 0, ...over,
});
const opts = { showParents: true, sort: 'id' as const, desc: false };
const ids = (rows: { item: ItemSummary }[]) => rows.map((r) => r.item.id);

test('itemLabel', () => {
  assert.equal(itemLabel(item(1, null, { project_key: 'DEMO', project_seq: 3 })), 'DEMO-3');
  assert.equal(itemLabel(item(1, null)), null);
});

test('project filter selects keys and No project, and combines with type', () => {
  const items = [item(1, null, { project_key: 'A', project_seq: 1 }), item(2, null, { project_key: 'B', project_seq: 1, type: 'bug' }), item(3, null)];
  const rows = (s: Parameters<typeof itemMatcher>[0]) => ids(treeRows(items, { ...opts, showParents: false, match: itemMatcher(s) }));
  assert.deepEqual(rows({ project: ['A', 'none'] }), [1, 3]);
  assert.deepEqual(rows({ project: ['A', 'B'], type: ['bug'] }), [2]);
});

test('repository filter selects names and No repository, and combines with project', () => {
  const items = [item(1, null, { repository: 'a', project_key: 'P', project_seq: 1 }), item(2, null, { repository: 'b', project_key: 'P', project_seq: 2 }), item(3, null), item(4, null, { repository: 'a' })];
  const rows = (s: Parameters<typeof itemMatcher>[0]) => ids(treeRows(items, { ...opts, showParents: false, match: itemMatcher(s) }));
  assert.deepEqual(rows({ repository: ['a'] }), [1, 4]);
  assert.deepEqual(rows({ repository: ['b', NO_REPOSITORY] }), [2, 3]);
  assert.deepEqual(rows({ repository: ['a'], project: ['P'] }), [1]);
});

test('scoped list: ancestors outside the scope never appear, filters that match nothing leave no rows', () => {
  const all = [item(1, null, { project_key: 'DEMO', project_seq: 1 }), item(2, 1, { project_key: 'OPS', project_seq: 1, title: 'Docs' }), item(3, 2, { project_key: 'DEMO', project_seq: 2 })];
  const scoped = all.filter((i) => i.project_key === 'DEMO');
  assert.deepEqual(treeRows(scoped, { ...opts, match: itemMatcher({ q: 'Docs' }) }), []);
  assert.deepEqual(treeRows(scoped, { ...opts, match: null }).map((r) => [r.item.id, r.depth]), [[1, 0], [3, 0]]);
});

test('parent cycles neither hang nor drop items', () => {
  const items = [item(1, 2), item(2, 1), item(3, 2, { status: 'done' })];
  const match = itemMatcher({ status: ['done'] });
  assert.deepEqual(ids(treeRows(items, { ...opts, showParents: true, match })).sort(), [1, 2, 3]);
  assert.deepEqual(ids(treeRows(items, { ...opts, showParents: false, match })), [3]);
  assert.deepEqual(ids(treeRows(items, { ...opts, match: null })).sort(), [1, 2, 3]);
});
