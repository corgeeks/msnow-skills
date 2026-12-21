import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Gate, MainHealth, Run, WorkItem } from '../shared/types.ts';
import { deriveStatus, statusSequence, type StatusSnapshot } from './herdr-status.ts';

const item = (id: number, status: WorkItem['status'], parent_id: number | null = null) => ({ id, status, parent_id }) as WorkItem;
const run = (id: number, item_id: number, status: Run['status']) => ({ id, item_id, status }) as Run;
const gate = (run_id: number, closed_at: string | null = null) => ({ id: run_id * 10, run_id, closed_at }) as Gate;
const main = (status: MainHealth['status']) => ({ sha: 'abc', status, checked_at: '' }) as MainHealth;
const snap = (p: Partial<StatusSnapshot> = {}): StatusSnapshot => ({ main: null, items: [], runs: [], gates: [], ...p });

test('blocked beats error, error beats working; each clears in turn', () => {
  const base = { items: [item(1, 'active')], runs: [run(7, 1, 'running')] };
  assert.equal(deriveStatus(snap({ ...base, main: main('red'), gates: [gate(7)] }), []), 'blocked');
  assert.equal(deriveStatus(snap({ ...base, main: main('red') }), []), 'error');
  assert.equal(deriveStatus(snap({ ...base, main: main('green') }), []), 'working');
  assert.equal(deriveStatus(snap({ items: [item(1, 'active')], runs: [run(7, 1, 'completed')] }), []), 'idle');
  assert.equal(deriveStatus(snap({ items: [item(1, 'done')] }), []), 'done');
});

test('scope: ids take their descendants; other items and a parent cycle do not count', () => {
  const items = [item(1, 'active'), item(2, 'active', 1), item(3, 'active', 9), item(9, 'draft', 8), item(8, 'draft', 9)];
  const runs = [run(5, 2, 'running')];
  assert.equal(deriveStatus(snap({ items, runs }), [1]), 'working');
  assert.equal(deriveStatus(snap({ items, runs }), [3]), 'idle');
  assert.equal(deriveStatus(snap({ items, runs, gates: [gate(5)] }), [3]), 'idle');
  assert.equal(deriveStatus(snap({ items, runs }), []), 'working');
});

test('repo: ancestry is walked across repositories, then only that repository\'s items count', () => {
  const at = (i: WorkItem, repository: string) => ({ ...i, repository }) as WorkItem;
  const items = [at(item(1, 'active'), 'a'), at(item(2, 'active', 1), 'b'), at(item(3, 'active', 2), 'a')]; // a -> b -> a
  const runs = [run(5, 3, 'running'), run(6, 2, 'running')];
  assert.equal(deriveStatus(snap({ items, runs: [runs[0]], gates: [gate(5)] }), [1], 'a'), 'blocked'); // the grandchild's gate, through a parent in b
  assert.equal(deriveStatus(snap({ items, runs: [runs[1]], gates: [gate(6)] }), [1], 'a'), 'idle'); // b's own run and gate are not a's
  assert.equal(deriveStatus(snap({ items, runs: [runs[1]], gates: [gate(6)] }), [1]), 'blocked');
});

test('done needs every in-scope item done; an empty scope is idle', () => {
  const items = [item(1, 'done'), item(2, 'ready', 1), item(3, 'done')];
  assert.equal(deriveStatus(snap({ items }), [1]), 'idle');
  assert.equal(deriveStatus(snap({ items }), [3]), 'done');
  assert.equal(deriveStatus(snap({ items: [item(3, 'done')] }), [4]), 'idle');
  assert.equal(deriveStatus(snap(), []), 'idle');
});

test('statusSequence is the OSC 7501 report herdr reads', () => {
  assert.equal(statusSequence('blocked'), '\x1b]7501;state=blocked:app=factory\x1b\\');
});
