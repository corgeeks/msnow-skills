import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ItemStatus, ItemSummary } from './api.ts';
import { bucketOf, itemSections, type Section, type SectionRow } from './item-sections.ts';
import { validateItemsSearch } from './items-search.ts';

const item = (id: number, parent_id: number | null, status: ItemStatus = 'active', over: Partial<ItemSummary> = {}): ItemSummary => ({
  id, parent_id, type: 'task', title: `t${id}`, body: '', spec_path: null, tier: null, test_cmd: null, priority: 0, template: 'change', status,
  source_ref: null, created_at: `2026-01-${String(id).padStart(2, '0')}`, updated_at: '2026-01-01', closed_at: null, project_key: null, project_seq: null, base_branch: null, feature_branch: null, repository_id: null, repository: null, open_deps: 0, ...over,
});
const heads = (s: Section[]) => s.map((x) => x.head.item.id);
const flat = (r: SectionRow): number[] => [r.item.id, ...r.kids.flatMap(flat)];

test('status → bucket for all seven statuses', () => {
  const got = (['active', 'blocked', 'queued', 'ready', 'draft', 'done', 'cancelled'] as const).map(bucketOf);
  assert.deepEqual(got, ['active', 'active', 'next', 'next', 'backlog', 'closed', 'closed']);
});

test('sections: active, next, backlog; priority DESC, then sort/dir', () => {
  // opened dates of the ready items disagree with their ids, so each of the four orders differs
  const items = [
    item(1, null, 'draft'), item(2, null, 'ready', { created_at: '2026-02-01' }), item(3, null, 'blocked'), item(4, null, 'queued', { priority: 5 }),
    item(5, null, 'active'), item(6, null, 'ready', { created_at: '2026-01-10' }), item(7, null, 'ready', { created_at: '2026-01-20' }),
  ];
  assert.deepEqual(heads(itemSections(items, {})), [3, 5, 4, 2, 6, 7, 1]);
  assert.deepEqual(heads(itemSections(items, { dir: 'desc' })), [5, 3, 4, 7, 6, 2, 1]);
  assert.deepEqual(heads(itemSections(items, { sort: 'opened' })), [3, 5, 4, 6, 7, 2, 1]);
  assert.deepEqual(heads(itemSections(items, { sort: 'opened', dir: 'desc' })), [5, 3, 4, 2, 7, 6, 1]);
  assert.deepEqual(itemSections(items, {}).map((s) => s.bucket), ['active', 'active', 'next', 'next', 'next', 'next', 'backlog']);
});

test('a context header ranks by the best matched row at any depth, past a matched middle row', () => {
  const items = [item(1, null, 'done'), item(2, 1, 'draft'), item(3, 2, 'active'), item(4, null, 'ready')];
  const s = itemSections(items, {});
  assert.deepEqual(s.map((x) => [x.head.item.id, x.head.matched, x.bucket]), [[1, false, 'active'], [4, true, 'next']]);
});

test('rows inside a section follow the same order at depth > 1', () => {
  const items = [item(1, null), item(2, 1), item(3, 2, 'draft'), item(4, 2, 'ready'), item(5, 2, 'ready', { priority: 1 }), item(6, 2, 'blocked')];
  assert.deepEqual(flat(itemSections(items, {})[0].head), [1, 2, 6, 5, 4, 3]);
  assert.deepEqual(flat(itemSections(items, { dir: 'desc' })[0].head), [1, 2, 6, 5, 4, 3]);
  const tie = [item(1, null), item(2, 1), item(3, 2, 'ready'), item(4, 2, 'ready')];
  assert.deepEqual(flat(itemSections(tie, { dir: 'desc' })[0].head), [1, 2, 4, 3]);
});

test('progress: done leaves over leaves, cancelled left out, hidden done leaves still counted', () => {
  const items = [
    item(1, null), item(2, 1), item(3, 2, 'done'), item(4, 2), item(5, 2, 'cancelled'), item(6, 1, 'done'),
    item(7, null, 'draft'), item(8, null, 'ready'), item(9, 8, 'cancelled'),
  ];
  const [a, b, c] = itemSections(items, {});
  assert.deepEqual([a.head.item.id, a.progress], [1, { done: 2, total: 3 }]);
  assert.deepEqual(a.head.kids[0].progress, { done: 1, total: 2 }); // nested parent
  assert.equal(a.head.kids[0].kids[0].progress, null); // leaf
  assert.deepEqual([b.head.item.id, b.progress], [8, { done: 0, total: 0 }]); // only cancelled children
  assert.deepEqual([c.head.item.id, c.progress], [7, { done: 0, total: 1 }]); // childless root is its own leaf
  assert.deepEqual(itemSections(items, { done: true })[0].progress, { done: 2, total: 3 });
});

test('done and cancelled hidden by default, shown with done or a Status filter selecting them', () => {
  const items = [item(1, null), item(2, 1, 'done'), item(3, 1, 'cancelled'), item(4, 1), item(5, null, 'done')];
  const off = itemSections(items, {});
  assert.deepEqual(off.map((s) => flat(s.head)), [[1, 4]]);
  assert.equal(off[0].hidden, 2);
  const on = itemSections(items, { done: true });
  assert.deepEqual(on.map((s) => flat(s.head)), [[1, 4, 2, 3], [5]]);
  assert.equal(on[0].hidden, 0);
  assert.deepEqual(on.map((s) => s.bucket), ['active', 'closed']);
  // Status selects done: closed rows show without the switch, the context parent ranks by its best shown row
  const byStatus = itemSections(items, { status: ['done'] });
  assert.deepEqual(byStatus.map((s) => flat(s.head)), [[1, 2], [5]]);
  assert.deepEqual(byStatus.map((s) => [s.head.matched, s.bucket, s.hidden]), [[false, 'closed', 0], [true, 'closed', 0]]);
  assert.deepEqual(heads(itemSections(items, { status: ['cancelled'], parents: false })), [3]);
});

test('a done ancestor of an open item stays as context; parents off makes the open item a section', () => {
  const items = [item(1, null, 'done'), item(2, 1, 'ready')];
  const s = itemSections(items, {});
  assert.deepEqual([heads(s), s[0].head.matched, s[0].bucket, s[0].progress], [[1], false, 'next', { done: 0, total: 1 }]);
  assert.deepEqual(heads(itemSections(items, { parents: false })), [2]);
});

test('a filtered view keeps only sections with a matching row', () => {
  const items = [item(1, null), item(2, 1, 'blocked'), item(3, null, 'ready'), item(4, 3, 'ready'), item(5, null, 'blocked')];
  const s = itemSections(items, { status: ['blocked'] });
  assert.deepEqual(s.map((x) => flat(x.head)), [[1, 2], [5]]);
  assert.deepEqual(heads(itemSections(items, { q: '#4' })), [3]);
  assert.deepEqual(heads(itemSections(items, { q: '#4', parents: false })), [4]);
  assert.deepEqual(itemSections(items, { q: 'nothing' }), []);
});

test('validateItemsSearch: done round-trips and stays out when off; legacy scalar status parses', () => {
  assert.equal(validateItemsSearch({ done: true }).done, true);
  assert.equal(validateItemsSearch({ done: 'true' }).done, true);
  assert.equal(validateItemsSearch({}).done, undefined);
  assert.equal(validateItemsSearch({ done: false }).done, undefined);
  const once = validateItemsSearch({ done: true, status: 'ready', project: 'none', repository: ['a', 'a', 'b'], q: 'Docs', parents: 'false', sort: 'updated', dir: 'desc', type: ['bug'] });
  assert.deepEqual(once, { done: true, status: ['ready'], project: ['none'], repository: ['a', 'b'], q: 'Docs', parents: false, sort: 'updated', dir: 'desc', type: ['bug'] });
  assert.deepEqual(validateItemsSearch(once), once);
});

test('parent cycles neither hang nor drop items', () => {
  const items = [item(1, 2), item(2, 1), item(3, 2, 'done'), item(4, null)];
  const all = (s: Section[]) => s.flatMap((x) => flat(x.head)).sort();
  assert.deepEqual(all(itemSections(items, { done: true })), [1, 2, 3, 4]);
  assert.deepEqual(all(itemSections(items, {})), [1, 2, 4]);
  assert.deepEqual(all(itemSections(items, { status: ['done'], parents: false })), [3]);
  assert.deepEqual(all(itemSections(items, { status: ['done'] })), [1, 2, 3]);
});

test('a parent cycle that treeRows puts at the root without a match is not a section', () => {
  const items = [item(1, 2, 'done'), item(2, 3), item(3, 2)];
  assert.deepEqual(itemSections(items, { status: ['done'] }).map((s) => flat(s.head)), [[1]]);
});
