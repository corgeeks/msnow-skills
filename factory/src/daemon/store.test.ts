import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from './db.ts';
import { createBus } from './bus.ts';
import { ConflictError, CycleError, NotFoundError, createStore } from './store.ts';
import type { FactoryEvent } from '../shared/types.ts';

function setup() {
  const db = openDb(join(mkdtempSync(join(tmpdir(), 'factory-store-')), 'f.db'));
  const bus = createBus();
  const seen: FactoryEvent[] = [];
  bus.subscribe((e) => seen.push(e));
  return { db, bus, seen, store: createStore(db, bus) };
}

test('transitionItem is CAS; loser throws ConflictError and emits nothing', () => {
  const { store, seen } = setup();
  const a = store.createItem({ title: 'a', status: 'ready' });
  store.transitionItem(a.id, 'ready', 'active');
  assert.throws(() => store.transitionItem(a.id, 'ready', 'active'), ConflictError);
  assert.equal(store.getItem(a.id).status, 'active');
  assert.equal(store.listEvents().filter((e) => e.type === 'item.updated').length, 1);
  assert.equal(seen.filter((e) => e.type === 'item.updated').length, 1);
});

test('addDep rejects cycles and self-deps', () => {
  const { store } = setup();
  const [a, b, c] = ['a', 'b', 'c'].map((title) => store.createItem({ title }).id);
  store.addDep(a, b);
  store.addDep(b, c);
  assert.throws(() => store.addDep(c, a), CycleError);
  assert.throws(() => store.addDep(a, a), CycleError);
  assert.deepEqual(store.getDeps(a).map((i) => i.id), [b]);
  assert.deepEqual(store.getDependents(c).map((i) => i.id), [b]);
});

test('removeDep deletes the edge, emits item.updated, and misses → NotFoundError', () => {
  const { store, seen } = setup();
  const [a, b] = ['a', 'b'].map((title) => store.createItem({ title }).id);
  store.addDep(a, b);
  store.removeDep(a, b);
  assert.deepEqual(store.getDeps(a), []);
  assert.equal(seen.at(-1)!.type, 'item.updated');
  assert.deepEqual(seen.at(-1)!.data, { depends_on: b, removed: true });
  store.addDep(b, a); // the removed edge no longer blocks the reverse one
  assert.deepEqual(store.getDeps(b).map((i) => i.id), [a]);
  assert.throws(() => store.removeDep(a, b), NotFoundError);
});

test('dispatchableItems: queued, deps done, priority order', () => {
  const { store } = setup();
  const dep = store.createItem({ title: 'dep', status: 'queued' });
  const blocked = store.createItem({ title: 'blocked', status: 'queued', priority: 9, depends_on: [dep.id] });
  const lo = store.createItem({ title: 'lo', status: 'queued', priority: 1 });
  store.createItem({ title: 'ready', status: 'ready', priority: 99 });
  const ids = () => store.dispatchableItems().map((i) => i.id);
  assert.deepEqual(ids(), [lo.id, dep.id]);
  assert.equal(store.listItems({ status: 'queued' }).find((i) => i.id === blocked.id)!.open_deps, 1);
  store.transitionItem(dep.id, 'queued', 'done');
  assert.deepEqual(ids(), [blocked.id, lo.id]);
  assert.equal(store.getItemDetail(blocked.id).deps[0].id, dep.id);
});

test('listItems closed_at is the persisted column: a same-status PATCH keeps it, so the Closed order is stable', () => {
  const { store, db } = setup();
  const a = store.createItem({ title: 'a', status: 'queued' });
  const b = store.createItem({ title: 'b', status: 'queued' });
  store.transitionItem(a.id, 'queued', 'done');
  store.transitionItem(b.id, 'queued', 'done');
  db.prepare(`UPDATE work_items SET closed_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(a.id);
  const order = () => store.listItems().filter((i) => i.closed_at).toSorted((x, y) => x.closed_at!.localeCompare(y.closed_at!)).map((i) => i.id);
  assert.deepEqual(order(), [a.id, b.id]);
  store.transitionItem(a.id, 'done', 'done');
  store.updateItem(a.id, { body: 'edited' });
  assert.equal(store.listItems().find((i) => i.id === a.id)!.closed_at, '2020-01-01T00:00:00.000Z');
  assert.deepEqual(order(), [a.id, b.id]);
});

test('createItemsBatch resolves refs, is idempotent, and rolls back on cycle', () => {
  const { store, seen } = setup();
  const batch = [
    { ref: 'kid', title: 'kid', parent_ref: 'epic', depends_on_refs: ['dep'], source_ref: 's:kid' },
    { ref: 'epic', title: 'epic', type: 'epic', source_ref: 's:epic' },
    { ref: 'dep', title: 'dep', source_ref: 's:dep' },
  ];
  const r1 = store.createItemsBatch(batch);
  assert.deepEqual(r1.created, ['kid', 'epic', 'dep']);
  assert.equal(store.getItem(r1.ids.kid).parent_id, r1.ids.epic);
  assert.deepEqual(store.getDeps(r1.ids.kid).map((i) => i.id), [r1.ids.dep]);
  assert.deepEqual(store.getChildren(r1.ids.epic).map((i) => i.id), [r1.ids.kid]);

  const r2 = store.createItemsBatch(batch);
  assert.deepEqual(r2, { ids: r1.ids, created: [], skipped: ['kid', 'epic', 'dep'] });

  const before = store.listItems().length;
  const n = seen.length;
  assert.throws(() => store.createItemsBatch([
    { ref: 'x', title: 'x', depends_on_refs: ['y'] },
    { ref: 'y', title: 'y', depends_on_refs: ['x'] },
  ]), CycleError);
  assert.equal(store.listItems().length, before);
  assert.equal(seen.length, n);
});

test('bus receives events in seq order, nothing on rollback', () => {
  const { store, seen } = setup();
  const a = store.createItem({ title: 'a' });
  store.updateItem(a.id, { title: 'a2' });
  const run = store.createRun({ item_id: a.id, template: 't' });
  const nr = store.createNodeRun({ run_id: run.id, node: 'build' });
  store.transitionNodeRun(nr.id, 'pending', 'running');
  store.recordRetro({ run_id: run.id, failures: ['f'], findings: [], rework_count: 0, cost_usd: 0, duration_s: 1, notes: '' });
  const n = seen.length;
  assert.throws(() => store.transitionRun(run.id, 'running', 'completed'), ConflictError);
  assert.equal(seen.length, n);
  assert.deepEqual(seen.map((e) => e.seq), store.listEvents().map((e) => e.seq));
  assert.deepEqual(seen.map((e) => e.seq), [...seen.map((e) => e.seq)].sort((x, y) => x - y));
  assert.deepEqual(store.listEvents().at(-1)!.data.failures, ['f']);
  assert.deepEqual(store.getRetro(run.id)!.failures, ['f']);
  assert.equal(seen[1].data.title, 'a2');
});

test('decideGate twice throws ConflictError', () => {
  const { store } = setup();
  const run = store.createRun({ item_id: store.createItem({ title: 'a' }).id, template: 't' });
  const g = store.openGate({ run_id: run.id, node: 'merge', kind: 'merge', question: 'ok?' });
  assert.equal(store.listGates({ open: true }).length, 1);
  assert.equal(store.decideGate(g.id, 'approve', 'lgtm').decision, 'approve');
  assert.throws(() => store.decideGate(g.id, 'reject'), ConflictError);
  assert.equal(store.listGates({ open: true }).length, 0);
  assert.equal(store.listGates().length, 1);
});

test('listGates carries the run PR', () => {
  const { store } = setup();
  const run = store.createRun({ item_id: store.createItem({ title: 'a' }).id, template: 't' });
  store.openGate({ run_id: run.id, node: 'merge', kind: 'merge', question: 'ok?' });
  assert.equal(store.listGates()[0].pr_url, null);
  store.updateRun(run.id, { pr_number: 7, pr_url: 'https://example.test/pull/7' });
  assert.deepEqual(store.listGates().map((g) => [g.pr_number, g.pr_url]), [[7, 'https://example.test/pull/7']]);
});

test('listRunGates is uncapped while listGates caps at 100', () => {
  const { store } = setup();
  const run = store.createRun({ item_id: store.createItem({ title: 'a' }).id, template: 't' });
  for (let i = 0; i < 101; i++) store.decideGate(store.openGate({ run_id: run.id, node: 'merge', kind: 'merge', question: 'ok?' }).id, 'approve', `n${i}`);
  assert.equal(store.listGates({ run_id: run.id }).length, 100);
  const all = store.listRunGates(run.id);
  assert.equal(all.length, 101);
  assert.equal(all[0].note, 'n0');
});

test('events publish in sequence order even when a subscriber writes re-entrantly', () => {
  const { store, bus, seen } = setup();
  let wrote = false;
  bus.subscribe((e) => {
    if (e.type === 'item.created' && !wrote) { wrote = true; store.createItem({ title: 'from subscriber' }); }
  });
  store.atomic(() => { store.createItem({ title: 'a' }); store.createItem({ title: 'b' }); });
  assert.deepEqual(seen.map((e) => e.seq), seen.map((e) => e.seq).toSorted((x, y) => x - y));
  assert.equal(seen.length, 3);
});

test('closed_at is stamped on entering done or cancelled, re-stamped on done↔cancelled, cleared only on leaving a closed status; same-status writes keep it', () => {
  const { store, db } = setup();
  const kid = store.createItem({ title: 'k', status: 'active' });
  const other = store.createItem({ title: 'o', status: 'ready' });
  assert.equal(store.getItem(kid.id).closed_at, null);
  store.transitionItem(kid.id, 'active', 'done');
  assert.match(store.getItem(kid.id).closed_at!, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  db.prepare(`UPDATE work_items SET closed_at = 'closed' WHERE id = ?`).run(kid.id);
  store.transitionItem(kid.id, 'done', 'done');
  assert.equal(store.getItem(kid.id).closed_at, 'closed');
  store.transitionItem(kid.id, 'done', 'cancelled');
  assert.notEqual(store.getItem(kid.id).closed_at, 'closed');
  assert.notEqual(store.getItem(kid.id).closed_at, null);
  store.transitionItem(kid.id, 'cancelled', 'ready');
  assert.equal(store.getItem(kid.id).closed_at, null);
  store.transitionItem(other.id, 'ready', 'cancelled');
  assert.notEqual(store.getItem(other.id).closed_at, null);
  store.transitionItem(other.id, 'cancelled', 'ready');
  assert.equal(store.getItem(other.id).closed_at, null);
});

test('closed_at is set at creation when the initial status is done or cancelled, single and batch', () => {
  const { store } = setup();
  const done = store.createItem({ title: 'd', status: 'done' });
  assert.notEqual(done.closed_at, null);
  const res = store.createItemsBatch([
    { ref: 'c', title: 'c', status: 'cancelled' },
    { ref: 'r', title: 'r', status: 'ready' },
  ]);
  assert.notEqual(store.getItem(res.ids.c).closed_at, null);
  assert.equal(store.getItem(res.ids.r).closed_at, null);
});

test('repository: a child copies its parent\'s at creation, in a batch too; a change is allowed only while draft or ready; runs record it; deps cross repositories', () => {
  const { store } = setup();
  const app = store.createRepository({ name: 'app', path: '/w/app' });
  const lib = store.createRepository({ name: 'lib', path: '/w/lib' });
  const repo = (id: number) => store.getItem(id).repository;

  const a = store.createItem({ title: 'a', repository_id: app.id });
  assert.deepEqual([a.repository_id, a.repository], [app.id, 'app']);
  assert.equal(repo(store.createItem({ title: 'kid', parent_id: a.id }).id), 'app');
  assert.equal(repo(store.createItem({ title: 'own', parent_id: a.id, repository_id: lib.id }).id), 'lib');
  assert.equal(repo(store.createItem({ title: 'none' }).id), null);

  // kid's parent comes later in the list; 'own' overrides; un-parented items take parentId's repository
  const r = store.createItemsBatch([
    { ref: 'kid', title: 'kid', parent_ref: 'epic' },
    { ref: 'epic', title: 'epic', repository_id: lib.id },
    { ref: 'own', title: 'own', parent_ref: 'epic', repository_id: app.id },
    { ref: 'grand', title: 'grand', parent_ref: 'kid' },
    { ref: 'top', title: 'top' },
  ], a.id);
  assert.deepEqual(['kid', 'epic', 'own', 'grand', 'top'].map((ref) => repo(r.ids[ref])), ['lib', 'lib', 'app', 'lib', 'app']);
  assert.deepEqual(store.listItems({ repository: 'lib' }).map((i) => i.id).includes(r.ids.epic), true);
  assert.deepEqual(store.listItems({ repository: 'nope' }), []);
  assert.equal(store.listItems().find((i) => i.id === a.id)!.repository, 'app');

  // set or clear while draft or ready; after that it is a conflict
  assert.equal(store.updateItem(a.id, { repository_id: lib.id }).repository, 'lib');
  assert.equal(store.updateItem(a.id, { repository_id: null }).repository, null);
  store.transitionItem(a.id, 'draft', 'ready');
  assert.equal(store.updateItem(a.id, { repository_id: app.id }).repository, 'app');
  store.transitionItem(a.id, 'ready', 'queued');
  assert.throws(() => store.updateItem(a.id, { repository_id: lib.id }), ConflictError);
  assert.equal(repo(a.id), 'app');

  // a run records its item's repository
  const run = store.createRun({ item_id: a.id, template: 'change' });
  assert.deepEqual([run.repository_id, run.repository], [app.id, 'app']);
  assert.equal(store.listRuns({ item_id: a.id })[0].repository, 'app');
  assert.equal(store.getItemDetail(a.id).runs[0].repository, 'app');

  // a dependency on an item in another repository is met when that item is done
  const dep = store.createItem({ title: 'dep', repository_id: lib.id, status: 'ready' });
  const user = store.createItem({ title: 'user', repository_id: app.id, status: 'ready', depends_on: [dep.id] });
  store.transitionItem(user.id, 'ready', 'queued');
  assert.deepEqual(store.dispatchableItems().map((i) => i.id), [a.id]); // a only: user waits on dep
  store.transitionItem(dep.id, 'ready', 'done');
  assert.deepEqual(store.dispatchableItems().map((i) => [i.id, i.repository]), [[a.id, 'app'], [user.id, 'app']]);
});

test('project_seq is 1-based per project; children and batch items inherit; a move takes the next seq', () => {
  const { store, seen } = setup();
  store.createProject({ key: 'FAC', name: 'Factory' });
  store.createProject({ key: 'WEB', name: 'Web' });
  assert.throws(() => store.createProject({ key: 'FAC', name: 'again' }), ConflictError);
  assert.equal(seen.filter((e) => e.type === 'project.created').length, 2);
  const label = (id: number) => { const i = store.getItem(id); return i.project_key && `${i.project_key}-${i.project_seq}`; };

  const a = store.createItem({ title: 'a', project_key: 'FAC' });
  const w = store.createItem({ title: 'w', project_key: 'WEB' });
  const kid = store.createItem({ title: 'kid', parent_id: a.id });
  const none = store.createItem({ title: 'none' });
  assert.deepEqual([a.id, w.id, kid.id, none.id].map(label), ['FAC-1', 'WEB-1', 'FAC-2', null]);
  assert.throws(() => store.createItem({ title: 'x', project_key: 'NOPE' }), NotFoundError);

  // kid's parent comes later in the list; 'own' overrides; un-parented items take parentId's project
  const r = store.createItemsBatch([
    { ref: 'kid', title: 'kid', parent_ref: 'epic' },
    { ref: 'epic', title: 'epic', project_key: 'WEB' },
    { ref: 'own', title: 'own', parent_ref: 'epic', project_key: 'FAC' },
    { ref: 'top', title: 'top' },
  ], a.id);
  assert.deepEqual(['kid', 'epic', 'own', 'top'].map((ref) => label(r.ids[ref])), ['WEB-2', 'WEB-3', 'FAC-3', 'FAC-4']);
  assert.equal(label(store.createItemsBatch([{ ref: 'c', title: 'c' }]).ids.c), null);

  assert.equal(label(store.updateItem(a.id, { project_key: 'WEB' }).id), 'WEB-4');
  assert.deepEqual(seen.at(-1)!.data, { project_key: 'WEB', project_seq: 4 });
  assert.equal(label(store.createItem({ title: 'next', project_key: 'FAC' }).id), 'FAC-5');
  assert.equal(label(store.updateItem(a.id, { project_key: 'WEB', title: 'same' }).id), 'WEB-4');
  const cleared = store.updateItem(a.id, { project_key: null });
  assert.deepEqual([cleared.project_key, cleared.project_seq], [null, null]);
  assert.equal(label(store.updateItem(a.id, { project_key: 'FAC' }).id), 'FAC-6');
  assert.deepEqual(store.listProjects().map((p) => [p.key, p.counts]), [['FAC', { draft: 5 }], ['WEB', { draft: 3 }]]);
});

test('keys are never reused: after FAC-1 moves out of an otherwise empty project, the next item is FAC-2', () => {
  const { store } = setup();
  store.createProject({ key: 'FAC', name: 'Factory' });
  store.createProject({ key: 'WEB', name: 'Web' });
  const a = store.createItem({ title: 'a', project_key: 'FAC' });
  assert.equal(store.updateItem(a.id, { project_key: 'WEB' }).project_seq, 1);
  assert.deepEqual(store.listProjects().map((p) => [p.key, p.counts]), [['FAC', {}], ['WEB', { draft: 1 }]]);
  const b = store.createItem({ title: 'b', project_key: 'FAC' });
  assert.deepEqual([b.project_key, b.project_seq], ['FAC', 2]);
});

test('batch: a repeated new source_ref is skipped and mapped to the first item; its children inherit that item\'s project', () => {
  const { store } = setup();
  store.createProject({ key: 'FAC', name: 'Factory' });
  store.createProject({ key: 'WEB', name: 'Web' });
  const r = store.createItemsBatch([
    { ref: 'a', title: 'a', source_ref: 's', project_key: 'FAC' },
    { ref: 'b', title: 'b', source_ref: 's', project_key: 'WEB' },
    { ref: 'kid', title: 'kid', parent_ref: 'b' },
  ]);
  assert.deepEqual([r.created, r.skipped], [['a', 'kid'], ['b']]);
  assert.equal(r.ids.b, r.ids.a);
  const kid = store.getItem(r.ids.kid);
  assert.deepEqual([kid.parent_id, kid.project_key, kid.project_seq], [r.ids.a, 'FAC', 2]);
});

test('batch: an explicit empty project_key is an unknown project, not inheritance', () => {
  const { store } = setup();
  store.createProject({ key: 'FAC', name: 'Factory' });
  const p = store.createItem({ title: 'p', project_key: 'FAC' });
  assert.throws(() => store.createItemsBatch([{ ref: 'x', title: 'x', project_key: '' }], p.id), NotFoundError);
  assert.throws(() => store.createItemsBatch([
    { ref: 'e', title: 'e', project_key: 'FAC' }, { ref: 'x', title: 'x', parent_ref: 'e', project_key: '' }]), NotFoundError);
  assert.equal(store.listItems().length, 1);
});

test('batch: a deep child-first chain inherits the root project without recursion', () => {
  const { store } = setup();
  store.createProject({ key: 'FAC', name: 'Factory' });
  const n = 20_000;
  const items = Array.from({ length: n }, (_, i) => (
    i === n - 1 ? { ref: `r${i}`, title: 't', project_key: 'FAC' } : { ref: `r${i}`, title: 't', parent_ref: `r${i + 1}` }));
  const r = store.createItemsBatch(items);
  assert.equal(store.getItem(r.ids.r0).project_key, 'FAC');
  assert.equal(store.listProjects()[0].counts.draft, n);
});

test('batch: refs like __proto__ and toString are ordinary refs', () => {
  const { store } = setup();
  const r = store.createItemsBatch([
    { ref: 'kid', title: 'kid', parent_ref: '__proto__', depends_on_refs: ['toString'] },
    { ref: '__proto__', title: 'p' },
    { ref: 'toString', title: 't' },
  ]);
  assert.ok(Object.hasOwn(r.ids, '__proto__') && Object.hasOwn(r.ids, 'toString'));
  assert.equal(store.getItem(r.ids.kid).parent_id, r.ids['__proto__']);
  assert.deepEqual(store.getDeps(r.ids.kid).map((i) => i.id), [r.ids.toString]);
  assert.throws(() => store.createItemsBatch([{ ref: 'x', title: 'x', parent_ref: 'constructor' }]), NotFoundError);
  assert.throws(() => store.createItemsBatch([{ ref: '__proto__', title: 'a' }, { ref: '__proto__', title: 'b' }]), ConflictError);
});

test('baseBranchOf: the nearest ancestor that has one wins; an item of its own overrides; null when none', () => {
  const { store } = setup();
  const root = store.createItem({ title: 'root' });
  const feature = store.createItem({ title: 'feature', parent_id: root.id, base_branch: 'feat/big' });
  const child = store.createItem({ title: 'child', parent_id: feature.id });
  const grandchild = store.createItem({ title: 'grandchild', parent_id: child.id });
  const own = store.createItem({ title: 'own', parent_id: feature.id, base_branch: 'feat/other' });
  assert.equal(store.baseBranchOf(root.id), null);
  assert.equal(store.baseBranchOf(feature.id), 'feat/big');
  assert.equal(store.baseBranchOf(grandchild.id), 'feat/big');
  assert.equal(store.baseBranchOf(own.id), 'feat/other');
  assert.equal(store.updateItem(feature.id, { base_branch: null }).base_branch, null);
  assert.equal(store.baseBranchOf(grandchild.id), null);
  assert.equal(store.baseBranchOf(own.id), 'feat/other');
  store.updateItem(root.id, { base_branch: 'feat/root' });
  assert.equal(store.baseBranchOf(grandchild.id), 'feat/root'); // set later on an ancestor: existing descendants follow
});

test('repositories: create, list, get; a duplicate name or path conflicts and emits nothing; delete emits', () => {
  const { store, seen } = setup();
  const a = store.createRepository({ name: 'a', path: '/r/a' });
  store.createRepository({ name: 'b', path: '/r/b' });
  assert.deepEqual(store.listRepositories().map((r) => [r.name, r.path]), [['a', '/r/a'], ['b', '/r/b']]);
  assert.equal(store.getRepositoryByName('a').id, a.id);
  assert.throws(() => store.getRepositoryByName('nope'), NotFoundError);
  const n = seen.length;
  assert.throws(() => store.createRepository({ name: 'a', path: '/r/other' }), ConflictError);
  assert.throws(() => store.createRepository({ name: 'other', path: '/r/a' }), ConflictError);
  assert.equal(seen.length, n);
  store.deleteRepository('a');
  assert.deepEqual(seen.map((e) => e.type).filter((t) => t.startsWith('repository.')), ['repository.created', 'repository.created', 'repository.deleted']);
  assert.throws(() => store.deleteRepository('a'), NotFoundError);
});

test('deleteRepository refuses while an item of the repository is not done or cancelled', () => {
  const { store, db } = setup();
  const repo = store.createRepository({ name: 'a', path: '/r/a' });
  const other = store.createRepository({ name: 'b', path: '/r/b' });
  const item = store.createItem({ title: 't' });
  db.prepare('UPDATE work_items SET repository_id = ? WHERE id = ?').run(repo.id, item.id);
  assert.throws(() => store.deleteRepository('a'), ConflictError);
  store.deleteRepository('b'); // another repository's open item does not block it
  assert.equal(other.name, 'b');
  store.transitionItem(item.id, 'draft', 'cancelled');
  store.deleteRepository('a');
  assert.deepEqual(store.listRepositories().map((r) => r.name), []);
  assert.deepEqual({ ...db.prepare('SELECT repository_id FROM work_items WHERE id = ?').get(item.id) }, { repository_id: null }); // the closed item keeps its row, not the link
});
