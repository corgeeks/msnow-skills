import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from './db.ts';
import { createBus } from './bus.ts';
import { createStore } from './store.ts';
import * as worktrees from './worktrees.ts';
import { artifactDir, MAX_FILE, outputDir } from './artifacts.ts';
import { DEFAULT_CONFIG } from '../shared/config.ts';
import { addToRepoItem, INTERRUPTED, nextExternalStep, runExternal, type ChangeContext } from './template-change.ts';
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
const kept = JSON.stringify({ exit: 0, kept: '/s/outputs/1', tail: 'f.png' });
const committed = JSON.stringify({ exit: 0, head_sha: 'a', tail: 'f.png' }); // a collect from before D-194

test('nextExternalStep (D-194): human gate, collect, then the run finishes; a refused collect opens another human gate', () => {
  assert.deepEqual(step([]), { kind: 'open_human_gate', iteration: 1 });
  const hg = nr('human_gate', 1, 'running');
  assert.deepEqual(step([hg]), { kind: 'open_human_gate', iteration: 1, row: hg }); // crashed between the row and its gate
  assert.deepEqual(step([hg], [gate('human_gate', 'human')]), { kind: 'wait' });
  assert.deepEqual(step([hg], [gate('human_gate', 'human', 'approve')]), { kind: 'collect', iteration: 1 });
  assert.deepEqual(step([hg], [gate('human_gate', 'human', 'reject')]), { kind: 'reject' });
  const done = nr('human_gate', 1, 'completed');
  const g1 = gate('human_gate', 'human', 'approve');
  assert.deepEqual(step([done, nr('collect', 1, 'failed', JSON.stringify({ exit: 1, tail: 'x' }))], [g1]), { kind: 'open_human_gate', iteration: 2 });
  assert.deepEqual(step([done, nr('collect', 1, 'completed', kept)], [g1]), { kind: 'finalize' });
  assert.deepEqual(step([done, nr('collect', 1, 'completed', kept)], [g1], { run: { ...baseRun, status: 'completed' } }), { kind: 'retro' });
  const c = nr('collect', 1, 'failed', INTERRUPTED);
  assert.deepEqual(step([done, c], [g1]), { kind: 'collect', iteration: 1, row: c });
  const ih = nr('human_gate', 1, 'failed', INTERRUPTED);
  assert.deepEqual(step([ih]), { kind: 'revive', row: ih });
});

test('nextExternalStep: a run whose collect committed before D-194 finishes the PR flow', () => {
  const g1 = gate('human_gate', 'human', 'approve');
  const done = nr('human_gate', 1, 'completed');
  // no pr row yet: collected again into the store, not published
  const c1 = nr('collect', 1, 'completed', committed);
  assert.deepEqual(step([done, c1], [g1]), { kind: 'collect', iteration: 1, row: c1 });
  assert.deepEqual(step([done, nr('collect', 1, 'completed', committed), nr('pr', 1, 'failed')], [g1]), { kind: 'pr', iteration: 1 });
  const rows = [done, nr('collect', 1, 'completed', committed), nr('pr', 1, 'completed')];
  assert.deepEqual(step(rows, [g1]), { kind: 'open_merge_gate', iteration: 1 });
  const mg = (d: Gate['decision']) => gate('merge_gate', 'merge', d);
  const withGate = [...rows, nr('merge_gate', 1, 'completed')];
  assert.deepEqual(step(withGate, [g1, mg('approve')]), { kind: 'merge', iteration: 1 });
  assert.deepEqual(step(withGate, [g1, mg('reject')]), { kind: 'stop' });
  assert.deepEqual(step(withGate, [g1, mg('changes')]), { kind: 'open_human_gate', iteration: 2 });
  assert.deepEqual(step([...withGate, nr('merge', 1, 'completed')], [g1, mg('approve')]), { kind: 'finalize' });
});

// ── runner ──

function setup(t: TestContext) {
  const repos = makeRepos();
  const db = openDb(join(repos.dir, 'f.db'));
  const bus = createBus();
  const store = createStore(db, bus);
  t.after(() => { db.close(); rmSync(repos.dir, { recursive: true, force: true }); });
  const item = store.createItem({ title: 'mockups', body: 'make mockups', status: 'active', template: 'external' });
  const state = join(repos.dir, 'state');
  const calls: unknown[][] = [];
  const rec = (name: string, ret?: () => unknown) => async (...a: unknown[]) => { calls.push([name, ...a]); return ret?.(); };
  let prState = 'OPEN';
  const forge = {
    pushBranch: rec('pushBranch'), openPr: rec('openPr', () => ({ number: 7, url: 'https://example.test/pull/7' })), commentPr: rec('commentPr'),
    prState: async () => ({ state: prState }), closePr: rec('closePr', () => { prState = 'CLOSED'; }), mergePr: rec('mergePr'), syncMain: rec('syncMain'), deleteRemoteBranch: rec('deleteRemoteBranch'),
  } as unknown as Forge;
  /** A run of the item, as the engine starts one: a worktree, then running. */
  const attempt = (n: number) => {
    const wt = worktrees.createWorktree(repos.root, join(repos.dir, 'worktrees'), { itemId: item.id, attempt: n, base: 'origin/main' });
    const run = store.createRun({ item_id: item.id, template: 'external', attempt: n });
    store.updateRun(run.id, { branch: wt.branch, worktree: wt.path });
    store.transitionRun(run.id, 'pending', 'running');
    const ctx: ChangeContext = {
      runId: run.id, stopped: () => false, store, bus, config: { ...structuredClone(DEFAULT_CONFIG), defaultTestCmd: 'true' },
      paths: { root: repos.root, packageDir: join(repos.root, 'factory'), sessionsDir: join(repos.dir, 'sessions'), artifactsDir: join(repos.dir, 'artifacts'), stateDir: state },
      runSession: () => { throw new Error('an external run starts no model session'); },
      worktrees, forge,
    };
    return {
      wt, ctx, runId: run.id,
      open: () => store.listGates({ run_id: run.id, open: true })[0],
      decide: (d: 'approve' | 'reject' | 'changes', note?: string, addToRepo = false) => store.decideGate(store.listGates({ run_id: run.id, open: true })[0].id, d, note, addToRepo),
    };
  };
  const folder = outputDir(state, item.id);
  return { ...repos, db, store, item, calls, attempt, state, folder, put: (name: string, data = 'x') => writeFileSync(join(folder, name), data) };
}

test('external run (D-194): the gate names the item\'s folder in the state directory; a refused collect names its reasons; a passing one keeps the files and ends the run with no commit, push or PR', async (t) => {
  const f = setup(t);
  const a = f.attempt(1);
  const main = git(a.wt.path, ['rev-parse', 'HEAD']);
  await runExternal(a.ctx);
  const g1 = a.open();
  assert.equal(g1.kind, 'human');
  assert.equal(g1.question, `Human step for #${f.item.id} mockups: put the results in ${f.folder}/, then approve`);
  assert.equal(g1.recommendation, 'make mockups');
  assert.deepEqual(readdirSync(f.folder), []); // the gate created the folder
  assert.equal(f.store.getItem(f.item.id).status, 'blocked');
  assert.equal(f.store.getRun(a.runId).status, 'paused');

  a.decide('approve'); // nothing in it
  await runExternal(a.ctx);
  assert.equal(a.open().question, `${g1.question}\n\nThe previous attempt was refused: no files in ${f.folder}/`);

  // Each kind of entry the folder cannot keep is named; the regular files beside them stay untouched.
  f.put('home page · v2.html', '<p>home</p>');
  mkdirSync(join(f.folder, 'shots'));
  f.put('shots/A (dark).png', 'png');
  symlinkSync('/etc/hostname', join(f.folder, 'link.png'));
  execFileSync('mkfifo', [join(f.folder, 'pipe')]);
  mkdirSync(join(f.folder, 'nested', '.git'), { recursive: true });
  f.put('big.bin');
  truncateSync(join(f.folder, 'big.bin'), MAX_FILE + 1);
  a.decide('approve');
  await runExternal(a.ctx);
  assert.equal(a.open().question.split('The previous attempt was refused: ')[1],
    [`"big.bin" is over ${MAX_FILE >> 20} MiB`, '"link.png" is a symlink', '"nested" is a repository', '"pipe" is not a regular file'].join('\n'));
  assert.equal(readFileSync(join(f.folder, 'home page · v2.html'), 'utf8'), '<p>home</p>');

  for (const p of ['big.bin', 'link.png', 'nested', 'pipe']) rmSync(join(f.folder, p), { recursive: true });
  a.decide('approve');
  await runExternal(a.ctx);
  assert.equal(f.store.getRun(a.runId).status, 'completed');
  assert.equal(f.store.getItem(f.item.id).status, 'done');
  assert.ok(f.store.getRetro(a.runId));
  assert.equal(existsSync(a.wt.path), false);
  assert.equal(git(f.root, ['branch', '--list', a.wt.branch]), '');
  assert.deepEqual(f.calls, []); // no push, PR or merge
  assert.equal(git(f.root, ['rev-parse', 'origin/main']), main);
  assert.deepEqual(readdirSync(f.folder, { recursive: true }).sort(), ['home page · v2.html', 'shots', 'shots/A (dark).png']);
  assert.deepEqual(f.store.listNodeRuns(a.runId).map((n) => `${n.node}:${n.iteration}:${n.status}`),
    ['human_gate:1:completed', 'collect:1:failed', 'human_gate:2:completed', 'collect:2:failed', 'human_gate:3:completed', 'collect:3:completed', 'retro:3:completed']);
  assert.deepEqual(JSON.parse(f.store.listNodeRuns(a.runId).find((n) => n.node === 'collect' && n.status === 'completed')!.output!),
    { exit: 0, kept: f.folder, tail: 'home page · v2.html\nshots/A (dark).png' });
  assert.equal(f.store.listItems().length, 1); // no Add to the repository asked
});

test('external run (D-194): approve with Add to the repository queues a change that commits the kept folder', async (t) => {
  const f = setup(t);
  const a = f.attempt(1);
  await runExternal(a.ctx);
  f.put('home.html');
  a.decide('approve', undefined, true);
  await runExternal(a.ctx);
  assert.equal(f.store.getItem(f.item.id).status, 'done');
  const add = f.store.listItems().find((i) => i.id !== f.item.id)!;
  assert.deepEqual([add.title, add.template, add.status, f.store.getDeps(add.id).map((d) => d.id)], [`docs: add mockups (#${f.item.id}) to the repository`, 'change', 'queued', [f.item.id]]);
  assert.equal(add.body, `Copy the folder \`${f.folder}/\`, item #${f.item.id}'s accepted files, to \`${artifactDir(f.item)}/\`, unchanged and with all its files.`);
});

test('external run (D-194): Cancel at the human gate keeps the files and says where; the next attempt\'s gate lists them and collects them', async (t) => {
  const f = setup(t);
  const a = f.attempt(1);
  await runExternal(a.ctx);
  f.put('home.html');
  a.decide('reject', 'later');
  await runExternal(a.ctx);
  assert.equal(f.store.getRun(a.runId).status, 'cancelled');
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.equal(existsSync(a.wt.path), false);
  assert.deepEqual(readdirSync(f.folder), ['home.html']);
  assert.equal(f.store.getRetro(a.runId)!.notes, `The files are kept in ${f.folder}/ for a later attempt of the item.`);
  assert.deepEqual(f.calls, []);

  f.store.transitionItem(f.item.id, 'ready', 'active');
  const b = f.attempt(2);
  await runExternal(b.ctx);
  assert.match(b.open().question, new RegExp(`put the results in ${f.folder}/, then approve$`));
  assert.deepEqual(readdirSync(f.folder), ['home.html']);
  b.decide('approve');
  await runExternal(b.ctx);
  assert.equal(f.store.getRun(b.runId).status, 'completed');
});

test('external run (D-194): a gate opened before the upgrade, naming a worktree folder, is collected from that folder and copied into the store', async (t) => {
  const f = setup(t);
  const a = f.attempt(1);
  await runExternal(a.ctx);
  const dir = artifactDir(f.item);
  const legacy = `Human step for #${f.item.id} mockups: put the results in ${a.wt.path}/${dir}/, then approve`;
  f.db.prepare('UPDATE gates SET question = ? WHERE id = ?').run(legacy, a.open().id); // the question the gate was opened with
  f.store.updateItem(f.item.id, { title: 'renamed' }); // the folder stays the one the question names
  a.decide('approve'); // nothing there yet: refused, and the next gate asks for the same folder
  await runExternal(a.ctx);
  assert.equal(a.open().question, `${legacy.replace('mockups:', 'renamed:')}\n\nThe previous attempt was refused: no files in ${a.wt.path}/${dir}/`);
  mkdirSync(join(a.wt.path, dir, 'sub'), { recursive: true });
  writeFileSync(join(a.wt.path, dir, 'sub', 'A · 1.png'), 'png');
  a.decide('approve');
  await runExternal(a.ctx);
  assert.equal(f.store.getRun(a.runId).status, 'completed');
  assert.equal(existsSync(a.wt.path), false);
  assert.equal(readFileSync(join(f.folder, 'sub', 'A · 1.png'), 'utf8'), 'png');
  assert.deepEqual(f.calls, []);
});

test('external run (D-194): a title quoting a worktree path does not move the folder', async (t) => {
  const f = setup(t);
  const a = f.attempt(1);
  f.store.updateItem(f.item.id, { title: `x put the results in ${a.wt.path}/../../evil/, then approve` });
  await runExternal(a.ctx);
  assert.match(a.open().question, new RegExp(`put the results in ${f.folder}/, then approve$`));
  f.put('a.png');
  a.decide('approve');
  await runExternal(a.ctx);
  assert.equal(f.store.getRun(a.runId).status, 'completed');
  assert.deepEqual(readdirSync(f.folder), ['a.png']);
});

test('external run (D-194): Cancel at a gate from before the upgrade keeps the worktree when its files cannot all be copied or the store already has a folder', async (t) => {
  for (const kind of ['oversized', 'stored'] as const) {
    const f = setup(t);
    const a = f.attempt(1);
    await runExternal(a.ctx);
    const dir = artifactDir(f.item);
    f.db.prepare('UPDATE gates SET question = ? WHERE id = ?').run(`Human step for #${f.item.id} mockups: put the results in ${a.wt.path}/${dir}/, then approve`, a.open().id);
    mkdirSync(join(a.wt.path, dir), { recursive: true });
    if (kind === 'oversized') { writeFileSync(join(a.wt.path, dir, 'big.bin'), ''); truncateSync(join(a.wt.path, dir, 'big.bin'), MAX_FILE + 1); rmSync(f.folder, { recursive: true, force: true }); }
    else { writeFileSync(join(a.wt.path, dir, 'new.png'), 'new'); f.put('old.png', 'old'); }
    a.decide('reject');
    await runExternal(a.ctx);
    assert.equal(f.store.getRun(a.runId).status, 'cancelled', kind);
    assert.equal(existsSync(join(a.wt.path, dir, kind === 'oversized' ? 'big.bin' : 'new.png')), true, kind);
    assert.equal(f.store.getRetro(a.runId)!.notes, `The files are kept in ${join(a.wt.path, dir)}/ for a later attempt of the item.`);
    if (kind === 'stored') assert.deepEqual(readdirSync(f.folder), ['old.png']);
  }
});

test('external run (D-194): a collect that committed before the upgrade, with no pr row yet, runs again on its row into the store, with no PR', async (t) => {
  const f = setup(t);
  const a = f.attempt(1);
  const dir = artifactDir(f.item);
  const ask = `Human step for #${f.item.id} mockups: put the results in ${a.wt.path}/${dir}/, then approve`;
  for (const node of ['human_gate', 'collect']) {
    const n = f.store.createNodeRun({ run_id: a.runId, node, iteration: 1 });
    f.store.transitionNodeRun(n.id, 'pending', 'running');
    if (node === 'collect') f.store.updateNodeRun(n.id, { output: committed });
    f.store.transitionNodeRun(n.id, 'running', 'completed');
  }
  f.store.decideGate(f.store.openGate({ run_id: a.runId, node: 'human_gate', kind: 'human', question: ask }).id, 'approve');
  mkdirSync(join(a.wt.path, dir), { recursive: true });
  writeFileSync(join(a.wt.path, dir, 'home.html'), 'x');
  await runExternal(a.ctx);
  assert.equal(f.store.getRun(a.runId).status, 'completed');
  assert.equal(readFileSync(join(f.folder, 'home.html'), 'utf8'), 'x');
  assert.deepEqual(f.calls, []);
});

test('external run: a run that opened a PR before D-194 finishes the old flow: Request changes asks for the worktree folder again, collect commits, the PR updates', async (t) => {
  const f = setup(t);
  const a = f.attempt(1);
  const dir = artifactDir(f.item);
  const row = (node: string, iteration: number, output: string | null, status: 'completed' | 'running' = 'completed') => {
    const n = f.store.createNodeRun({ run_id: a.runId, node, iteration });
    f.store.transitionNodeRun(n.id, 'pending', 'running');
    if (status === 'completed') { f.store.updateNodeRun(n.id, { output }); f.store.transitionNodeRun(n.id, 'running', 'completed'); }
  };
  // Round 1 as the old flow left it: committed, a PR, a merge gate sent back with Request changes.
  const ask = `Human step for #${f.item.id} mockups: put the results in ${a.wt.path}/${dir}/, then approve`;
  row('human_gate', 1, null);
  f.store.decideGate(f.store.openGate({ run_id: a.runId, node: 'human_gate', kind: 'human', question: ask }).id, 'approve');
  row('collect', 1, committed);
  row('pr', 1, 'https://example.test/pull/7');
  f.store.updateRun(a.runId, { pr_number: 7, pr_url: 'https://example.test/pull/7' });
  row('merge_gate', 1, null, 'running');
  f.store.decideGate(f.store.openGate({ run_id: a.runId, node: 'merge_gate', kind: 'merge', question: 'Merge?' }).id, 'changes', 'make it blue');
  f.store.transitionRun(a.runId, 'running', 'paused');
  f.store.transitionItem(f.item.id, 'active', 'blocked');

  await runExternal(a.ctx);
  assert.equal(a.open().question, `${ask}\n\nChanges requested at the merge gate: make it blue`);
  mkdirSync(join(a.wt.path, dir), { recursive: true });
  writeFileSync(join(a.wt.path, dir, 'home.html'), 'blue');
  a.decide('approve');
  await runExternal(a.ctx);
  assert.equal(a.open().kind, 'merge');
  assert.equal(git(a.wt.path, ['log', '-1', '--format=%s']), `factory: #${f.item.id} mockups`);
  assert.equal(git(a.wt.path, ['show', '--format=', '--name-only', 'HEAD']), `${dir}/home.html`);
  assert.deepEqual(f.calls.map((c) => c[0]), ['pushBranch', 'commentPr']);
  assert.equal(existsSync(f.folder), false); // the old flow keeps nothing in the store
});

test('addToRepoItem (D-194): the queued change lands in the external item\'s own repository, also for a child in another repository than its parent', () => {
  const child = { id: 7, title: 'feat: mock the page', parent_id: 3, repository_id: 2, project_key: null, base_branch: null } as unknown as Parameters<typeof addToRepoItem>[0];
  const { body, ...made } = addToRepoItem(child, 'files', 'docs/factory/artifacts/7-mock-the-page', null);
  assert.deepEqual([made.repository_id, made.parent_id, made.depends_on, made.title], [2, 3, [7], 'docs: add mock the page (#7) to the repository']);
  assert.ok(body('/s/outputs/7').startsWith('Copy the folder `/s/outputs/7/`'));
});
