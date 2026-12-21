import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from './db.ts';
import { createBus } from './bus.ts';
import { createStore } from './store.ts';
import * as worktrees from './worktrees.ts';
import { artifactDir } from './artifacts.ts';
import { DEFAULT_CONFIG } from '../shared/config.ts';
import { INTERRUPTED, nextExternalStep, runExternal, type ChangeContext } from './template-change.ts';
import type { StepInput } from './run-kit.ts';
import { git } from './git.ts';
import { makeRepos } from '../../test/fixtures/git-repos.ts';
import type { Forge } from './forge.ts';
import type { Gate, NodeRun, Run } from '../shared/types.ts';

// ── nextExternalStep table ──

const baseRun = { id: 1, item_id: 1, status: 'running' } as Run;
let seq = 0;
const nr = (node: string, iteration: number, status: NodeRun['status'], output: string | null = null): NodeRun =>
  ({ id: ++seq, run_id: 1, node, iteration, status, output, model: null, cost_usd: 0 }) as NodeRun;
const gate = (node: string, kind: string, decision: Gate['decision'] = null): Gate =>
  ({ id: ++seq, run_id: 1, node, kind, question: 'q', decision, note: null, closed_at: decision ? 'x' : null }) as Gate;
const step = (nodeRuns: NodeRun[], gates: Gate[] = [], o: Partial<StepInput> = {}) =>
  nextExternalStep({ run: baseRun, nodeRuns, gates, retro: false, config: DEFAULT_CONFIG, itemCost: 0, tier: null, approvedSpend: 0, ...o });
const pass = JSON.stringify({ exit: 0, head_sha: 'a', tail: 'f.png' });

test('nextExternalStep: human gate, collect, pr, merge gate', () => {
  assert.deepEqual(step([]), { kind: 'open_human_gate', iteration: 1 });
  const hg = nr('human_gate', 1, 'running');
  assert.deepEqual(step([hg]), { kind: 'open_human_gate', iteration: 1, row: hg }); // crashed between the row and its gate
  assert.deepEqual(step([hg], [gate('human_gate', 'human')]), { kind: 'wait' });
  assert.deepEqual(step([hg], [gate('human_gate', 'human', 'approve')]), { kind: 'collect', iteration: 1 });
  assert.deepEqual(step([hg], [gate('human_gate', 'human', 'reject')]), { kind: 'reject' });
  const done = nr('human_gate', 1, 'completed');
  const g1 = gate('human_gate', 'human', 'approve');
  assert.deepEqual(step([done, nr('collect', 1, 'failed', JSON.stringify({ exit: 1, tail: 'x' }))], [g1]), { kind: 'open_human_gate', iteration: 2 });
  assert.deepEqual(step([done, nr('collect', 1, 'completed', pass)], [g1]), { kind: 'pr', iteration: 1 });
  const rows = [done, nr('collect', 1, 'completed', pass), nr('pr', 1, 'completed')];
  assert.deepEqual(step(rows, [g1]), { kind: 'open_merge_gate', iteration: 1 });
});

test('nextExternalStep: merge gate outcomes, Request changes, interruption', () => {
  const g1 = gate('human_gate', 'human', 'approve');
  const rows = [nr('human_gate', 1, 'completed'), nr('collect', 1, 'completed', pass), nr('pr', 1, 'completed'), nr('merge_gate', 1, 'completed')];
  const mg = (d: Gate['decision']) => gate('merge_gate', 'merge', d);
  assert.deepEqual(step(rows, [g1, mg('approve')]), { kind: 'merge', iteration: 1 });
  assert.deepEqual(step(rows, [g1, mg('reject')]), { kind: 'stop' });
  assert.deepEqual(step(rows, [g1, mg('changes')]), { kind: 'open_human_gate', iteration: 2 });
  assert.deepEqual(step([...rows, nr('merge', 1, 'completed')], [g1, mg('approve')]), { kind: 'finalize' });
  const hg = nr('human_gate', 1, 'failed', INTERRUPTED);
  assert.deepEqual(step([hg]), { kind: 'revive', row: hg });
  const c = nr('collect', 1, 'failed', INTERRUPTED);
  assert.deepEqual(step([nr('human_gate', 1, 'completed'), c], [g1]), { kind: 'collect', iteration: 1, row: c });
});

// ── runner ──

function setup(t: TestContext) {
  const repos = makeRepos();
  const db = openDb(join(repos.dir, 'f.db'));
  const bus = createBus();
  const store = createStore(db, bus);
  t.after(() => { db.close(); rmSync(repos.dir, { recursive: true, force: true }); });
  const item = store.createItem({ title: 'mockups', body: 'make mockups', status: 'active', template: 'external' });
  const wt = worktrees.createWorktree(repos.root, join(repos.dir, 'worktrees'), { itemId: item.id, attempt: 1, base: 'origin/main' });
  const run = store.createRun({ item_id: item.id, template: 'external', attempt: 1 });
  store.updateRun(run.id, { branch: wt.branch, worktree: wt.path });
  store.transitionRun(run.id, 'pending', 'running');
  const calls: unknown[][] = [];
  const rec = (name: string, ret?: () => unknown) => async (...a: unknown[]) => { calls.push([name, ...a]); return ret?.(); };
  let prState = 'OPEN';
  const forge = {
    pushBranch: rec('pushBranch'), openPr: rec('openPr', () => ({ number: 7, url: 'https://example.test/pull/7' })), commentPr: rec('commentPr'),
    prState: async () => ({ state: prState }), closePr: rec('closePr', () => { prState = 'CLOSED'; }), mergePr: rec('mergePr'), syncMain: rec('syncMain'), deleteRemoteBranch: rec('deleteRemoteBranch'),
  } as unknown as Forge;
  const ctx: ChangeContext = {
    runId: run.id, stopped: () => false, store, bus, config: { ...structuredClone(DEFAULT_CONFIG), defaultTestCmd: 'true' },
    paths: { root: repos.root, packageDir: join(repos.root, 'factory'), sessionsDir: join(repos.dir, 'sessions'), artifactsDir: join(repos.dir, 'artifacts'), stateDir: join(repos.dir, 'state') },
    runSession: () => { throw new Error('an external run starts no model session'); },
    worktrees, forge,
  };
  const dir = artifactDir(item);
  return {
    ...repos, store, item, wt, calls, ctx, dir, runId: run.id,
    put: (path: string) => { mkdirSync(join(wt.path, path, '..'), { recursive: true }); writeFileSync(join(wt.path, path), 'x'); },
    open: () => store.listGates({ run_id: run.id, open: true })[0],
    decide: (d: 'approve' | 'reject' | 'changes', note?: string) => store.decideGate(store.listGates({ run_id: run.id, open: true })[0].id, d, note),
  };
}

test('external run: nothing attached, then a stray file, are refused without a commit; the accepted commit has the folder only', async (t) => {
  const f = setup(t);
  await runExternal(f.ctx);
  const g1 = f.open();
  assert.equal(g1.kind, 'human');
  assert.equal(g1.question, `Human step for #${f.item.id} mockups: put the results in ${f.wt.path}/${f.dir}/, then approve`);
  assert.equal(g1.recommendation, 'make mockups');
  assert.equal(f.store.getItem(f.item.id).status, 'blocked');
  assert.equal(f.store.getRun(f.runId).status, 'paused');
  assert.equal(f.store.listNodeRuns(f.runId)[0].status, 'running');
  const main = git(f.wt.path, ['rev-parse', 'HEAD']);

  f.decide('approve'); // nothing attached
  await runExternal(f.ctx);
  const g2 = f.open();
  assert.notEqual(g2.id, g1.id);
  assert.equal(g2.question, `${g1.question}\n\nThe previous attempt was refused: no files in ${f.dir}/`);
  assert.equal(f.store.getRun(f.runId).status, 'paused');
  assert.equal(f.calls.length, 0);

  f.put(`${f.dir}/home.html`);
  f.put(' stray.txt'); // outside the folder, leading space: must not be trimmed into looking like something else
  f.decide('approve');
  await runExternal(f.ctx);
  assert.equal(f.open().question.split('\n\n')[1], `The previous attempt was refused: changes outside ${f.dir}/: " stray.txt"`);
  assert.equal(git(f.wt.path, ['rev-parse', 'HEAD']), main); // the refused attempt committed nothing
  assert.ok(existsSync(join(f.wt.path, f.dir, 'home.html'))); // and kept the files for correction

  rmSync(join(f.wt.path, ' stray.txt'));
  f.decide('approve');
  await runExternal(f.ctx);

  const g = f.open();
  assert.equal(g.kind, 'merge');
  assert.equal(f.store.getItem(f.item.id).status, 'active');
  const pr = f.calls.find((c) => c[0] === 'openPr')![1] as { title: string; body: string };
  assert.equal(pr.title, `#${f.item.id} mockups`);
  assert.equal(pr.body, `make mockups\n\n## Files\n\n- ${f.dir}/home.html\n\nHuman-performed step; no model review`);
  assert.match(g.recommendation!, /Human-performed step; no model review/);
  const head = f.store.getRun(f.runId).head_sha!;
  assert.equal(head, worktrees.headSha(f.wt.path));
  assert.equal(git(f.wt.path, ['rev-list', '--count', `${main}..${head}`]), '1'); // the history the push sends
  assert.equal(git(f.wt.path, ['log', '--format=%s', `${main}..${head}`]), `factory: #${f.item.id} mockups`);
  assert.equal(git(f.wt.path, ['log', '--format=', '--name-only', `${main}..${head}`]), `${f.dir}/home.html`);
  assert.deepEqual(f.store.listNodeRuns(f.runId).map((n) => `${n.node}:${n.iteration}:${n.status}`),
    ['human_gate:1:completed', 'collect:1:failed', 'human_gate:2:completed', 'collect:2:failed', 'human_gate:3:completed', 'collect:3:completed', 'pr:3:completed', 'merge_gate:3:running']);
});

test('external run: a symlink, a deletion or only an ignored file is not a delivered file', async (t) => {
  const f = setup(t);
  await runExternal(f.ctx);
  const reason = async () => {
    f.decide('approve');
    await runExternal(f.ctx);
    return f.open().question.split('The previous attempt was refused: ')[1];
  };
  mkdirSync(join(f.wt.path, f.dir), { recursive: true });
  symlinkSync('/etc/hostname', join(f.wt.path, f.dir, 'link.png'));
  assert.equal(await reason(), `no files in ${f.dir}/\n"${f.dir}/link.png" is not a regular file`);
  rmSync(join(f.wt.path, f.dir, 'link.png'));
  writeFileSync(join(f.wt.path, '.gitignore'), 'ignored.png\n'); // outside the folder too
  f.put(`${f.dir}/ignored.png`);
  assert.match(await reason(), /^no files in .*\nchanges outside/);
  assert.equal(f.calls.length, 0);
});

test('external run: renaming the item while the gate is open does not move the folder it asked for', async (t) => {
  const f = setup(t);
  await runExternal(f.ctx);
  f.store.updateItem(f.item.id, { title: 'renamed' });
  f.put(`${f.dir}/home.html`);
  f.decide('approve');
  await runExternal(f.ctx);
  assert.equal(f.open().kind, 'merge');
  assert.match((f.calls.find((c) => c[0] === 'openPr')![1] as { body: string }).body, new RegExp(`- ${f.dir}/home.html`));
  assert.equal(git(f.wt.path, ['log', '-1', '--format=%s']), `factory: #${f.item.id} renamed`);
});

test('external run: Request changes opens another human gate on the same PR; rejecting it closes the PR and readies the item', async (t) => {
  const f = setup(t);
  await runExternal(f.ctx);
  f.put(`${f.dir}/home.html`);
  f.decide('approve');
  await runExternal(f.ctx);
  assert.equal(f.open().kind, 'merge');

  f.decide('changes', 'make it blue');
  await runExternal(f.ctx);
  const g = f.open();
  assert.equal(g.kind, 'human');
  assert.equal(g.question, `Human step for #${f.item.id} mockups: put the results in ${f.wt.path}/${f.dir}/, then approve\n\nChanges requested at the merge gate: make it blue`);
  assert.equal(f.store.getItem(f.item.id).status, 'blocked');

  f.decide('reject', 'not worth it');
  await runExternal(f.ctx);
  assert.deepEqual(f.calls.filter((c) => c[0] === 'closePr'), [['closePr', 7, 'not worth it']]);
  assert.deepEqual(f.calls.filter((c) => c[0] === 'deleteRemoteBranch').length, 1);
  assert.equal(f.store.getRun(f.runId).status, 'cancelled');
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.ok(f.store.getRetro(f.runId));
  assert.equal(existsSync(f.wt.path), false);
});

test('external run: reject cancels the run, readies the item, writes the retro and removes the worktree', async (t) => {
  const f = setup(t);
  await runExternal(f.ctx);
  f.decide('reject', 'not needed');
  await runExternal(f.ctx);
  assert.equal(f.store.getRun(f.runId).status, 'cancelled');
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.ok(f.store.getRetro(f.runId));
  assert.equal(f.store.listNodeRuns(f.runId)[0].status, 'failed');
  assert.equal(existsSync(f.wt.path), false);
  assert.equal(f.calls.length, 0);
});
