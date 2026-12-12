import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openDb } from './db.ts';
import { createBus } from './bus.ts';
import { createStore } from './store.ts';
import { runSession } from './omp.ts';
import * as worktrees from './worktrees.ts';
import { DEFAULT_CONFIG } from '../shared/config.ts';
import { createEngine, validateReviewerMapping, type Runner } from './engine.ts';
import { INTERRUPTED, runChange as realRunChange, type ChangeContext } from './template-change.ts';
import { makeRepos } from '../../test/fixtures/git-repos.ts';
import { createForge } from './forge.ts';
import { createQueue, git } from './git.ts';

async function until(cond: () => boolean, ms = 3000) {
  for (const end = Date.now() + ms; !cond(); await sleep(10)) if (Date.now() > end) throw new Error('timed out');
}

function setup(t: TestContext, maxParallel = 2, failFirst = false, mainPollMs = 0, clock?: () => number, extraRunners: Record<string, Runner> = {}) {
  const repos = makeRepos();
  const db = openDb(join(repos.dir, 'f.db'));
  const bus = createBus();
  const store = createStore(db, bus);
  const config = structuredClone(DEFAULT_CONFIG);
  config.loop.maxParallel = maxParallel;
  // Red while BROKEN exists on main; each run is logged outside the worktree.
  const testLog = join(repos.dir, 'main-tests.log');
  config.defaultTestCmd = `echo run >> ${testLog}; echo broken main; test ! -e BROKEN`;
  git(repos.root, ['worktree', 'add', '--detach', repos.mainWorktree, 'origin/main']);
  const calls: { ctx: ChangeContext; resolve: () => void }[] = [];
  const runChange = (ctx: ChangeContext) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    calls.push({ ctx, resolve });
    // Real runChange whose build session throws unexpectedly; later calls hang like the stub.
    if (failFirst && calls.length === 1) return realRunChange({ ...ctx, runSession: () => { throw new Error('boom'); } });
    return promise;
  };
  const queue = createQueue();
  const forge = createForge({ root: repos.root, mainWorktree: repos.mainWorktree, queue });
  const engine = createEngine({
    store, bus, config, paths: { root: repos.root, packageDir: join(repos.root, 'factory'), sessionsDir: join(repos.dir, 'sessions'), artifactsDir: join(repos.dir, 'artifacts') }, runSession,
    worktrees, forge, committer: { flush: async () => {} }, runners: { change: runChange, ...extraRunners }, tickMs: 60_000, mainPollMs, clock,
  });
  t.after(async () => { await engine.stop(); db.close(); rmSync(repos.dir, { recursive: true, force: true }); });
  const runIds = () => calls.map((c) => c.ctx.runId);
  const pausedRun = (itemId: number) => {
    const r = store.createRun({ item_id: itemId, template: 'change' });
    store.transitionRun(r.id, 'pending', 'running');
    store.transitionRun(r.id, 'running', 'paused');
    return r;
  };
  const testRuns = () => { try { return readFileSync(testLog, 'utf8').split('\n').filter(Boolean).length; } catch { return 0; } };
  /** Commits `files` (null = delete) to the clone and pushes to origin/main. */
  const pushMain = (files: Record<string, string | null>) => {
    for (const [f, body] of Object.entries(files)) {
      if (body === null) rmSync(join(repos.root, f)); else { mkdirSync(join(repos.root, f, '..'), { recursive: true }); writeFileSync(join(repos.root, f), body); }
    }
    git(repos.root, ['add', '-A', '--', ...Object.keys(files)]); // not -A alone: dispatch leaves worktrees under .factory/
    git(repos.root, ['commit', '-m', 'change']);
    git(repos.root, ['push', 'origin', 'main']);
    return git(repos.root, ['rev-parse', 'HEAD']);
  };
  const mainEvents = () => store.listEvents().filter((e) => e.type.startsWith('main.'));
  return { db, repos, config, store, engine, calls, runIds, pausedRun, testRuns, pushMain, mainEvents, queue };
}

test('dispatches up to maxParallel, then more as runs finish', async (t) => {
  const { store, engine, calls } = setup(t);
  const ids = [1, 2, 3].map((n) => store.createItem({ title: `i${n}`, status: 'queued' }).id);
  await engine.start();
  assert.equal(calls.length, 2);
  assert.equal(store.getItem(ids[2]).status, 'queued');
  assert.deepEqual(store.listRuns({}).map((r) => [r.item_id, r.status]), [[ids[0], 'running'], [ids[1], 'running']]);
  calls[0].resolve();
  store.transitionRun(calls[0].ctx.runId, 'running', 'completed');
  await until(() => calls.length === 3);
  assert.equal(store.getItem(ids[2]).status, 'active');
});

test('concurrent ticks dispatch each item once', async (t) => {
  const { store, engine, calls } = setup(t, 5);
  store.createItem({ title: 'a', status: 'queued' });
  store.createItem({ title: 'b', status: 'queued' });
  await Promise.all([engine.tick(), engine.tick()]);
  assert.equal(calls.length, 2);
  assert.deepEqual(store.listRuns({}).map((r) => r.item_id).sort(), [1, 2]);
});

test('new attempt after a prior run', async (t) => {
  const { store, engine, repos } = setup(t);
  const item = store.createItem({ title: 'a', status: 'queued' });
  const old = store.createRun({ item_id: item.id, template: 'change', attempt: 1 });
  store.transitionRun(old.id, 'pending', 'cancelled');
  await engine.tick();
  const run = store.listRuns({ item_id: item.id }).at(-1)!;
  assert.equal(run.attempt, 2);
  assert.equal(run.worktree, join(repos.root, '.factory', 'worktrees', `${item.id}-2`));
  assert.equal(run.branch, `factory/${item.id}-2`);
  assert.ok(run.started_at);
});

test('undone deps and containers are not dispatched', async (t) => {
  const { store, engine, calls } = setup(t);
  const dep = store.createItem({ title: 'dep', status: 'ready' });
  store.createItem({ title: 'waits', status: 'queued', depends_on: [dep.id] });
  const parent = store.createItem({ title: 'container', status: 'queued' });
  store.createItem({ title: 'child', status: 'draft', parent_id: parent.id });
  await engine.tick();
  assert.equal(calls.length, 0);
});

test('container roll-up walks to the root', async (t) => {
  const { store, engine } = setup(t);
  const gp = store.createItem({ title: 'gp', status: 'active' });
  const p = store.createItem({ title: 'p', status: 'active', parent_id: gp.id });
  const c1 = store.createItem({ title: 'c1', status: 'active', parent_id: p.id });
  const c2 = store.createItem({ title: 'c2', status: 'active', parent_id: p.id });
  const q = store.createItem({ title: 'q', status: 'ready' });
  store.createItem({ title: 'd1', status: 'done', parent_id: q.id });
  const d2 = store.createItem({ title: 'd2', status: 'active', parent_id: q.id });
  await engine.start();
  store.transitionItem(c1.id, 'active', 'done');
  assert.equal(store.getItem(p.id).status, 'active');
  store.transitionItem(c2.id, 'active', 'cancelled');
  assert.equal(store.getItem(p.id).status, 'done');
  assert.equal(store.getItem(gp.id).status, 'done');
  assert.notEqual(store.getItem(p.id).closed_at, null);
  assert.notEqual(store.getItem(gp.id).closed_at, null);
  store.transitionItem(d2.id, 'active', 'blocked');
  assert.equal(store.getItem(q.id).status, 'active');
});

test('gate.closed resumes a paused run once', async (t) => {
  const { store, engine, runIds, pausedRun } = setup(t);
  const item = store.createItem({ title: 'a', status: 'blocked' });
  const run = pausedRun(item.id);
  const g1 = store.openGate({ run_id: run.id, node: 'merge_gate', kind: 'merge', question: 'q?' });
  const g2 = store.openGate({ run_id: run.id, node: 'merge_gate', kind: 'merge', question: 'q2?' });
  await engine.start();
  assert.deepEqual(runIds(), []);
  store.decideGate(g1.id, 'approve');
  store.decideGate(g2.id, 'approve');
  assert.deepEqual(runIds(), [run.id]);
});

test('recovery fails interrupted nodes and relaunches before dispatch', async (t) => {
  const { store, engine, runIds, pausedRun } = setup(t);
  const a = store.createItem({ title: 'a', status: 'active' });
  const run = store.createRun({ item_id: a.id, template: 'change' });
  store.transitionRun(run.id, 'pending', 'running');
  const nr = store.createNodeRun({ run_id: run.id, node: 'build' });
  store.transitionNodeRun(nr.id, 'pending', 'running');
  const b = store.createItem({ title: 'b', status: 'blocked' });
  const open = pausedRun(b.id);
  store.openGate({ run_id: open.id, node: 'build', kind: 'failure', question: 'q?' });
  const c = store.createItem({ title: 'c', status: 'active' });
  const decided = pausedRun(c.id);
  store.decideGate(store.openGate({ run_id: decided.id, node: 'build', kind: 'failure', question: 'q?' }).id, 'approve');
  const queued = store.createItem({ title: 'd', status: 'queued' });
  await engine.start();
  const row = store.listNodeRuns(run.id)[0];
  assert.equal(row.status, 'failed');
  assert.equal(row.output, INTERRUPTED);
  assert.ok(row.ended_at);
  const fresh = store.listRuns({ item_id: queued.id })[0].id;
  assert.deepEqual(runIds(), [run.id, decided.id, fresh]);
});

test('validateReviewerMapping rejects an unmapped executor family', () => {
  const config = structuredClone(DEFAULT_CONFIG);
  validateReviewerMapping(config);
  config.roles.executor.light = 'acme/tiny';
  assert.throws(() => validateReviewerMapping(config), /roles\.reviewer has no entry for family "acme" \(executor acme\/tiny\)/);
  config.roles.reviewer.acme = 'acme/big';
  assert.throws(() => validateReviewerMapping(config), /roles\.reviewer\["acme"\] is acme\/big, of the same family/);
});

test('stop() does not wait for runs and silences the engine', async (t) => {
  const { store, engine, calls, pausedRun } = setup(t);
  store.createItem({ title: 'a', status: 'queued' });
  const b = store.createItem({ title: 'b', status: 'blocked' });
  const run = pausedRun(b.id);
  const g = store.openGate({ run_id: run.id, node: 'build', kind: 'failure', question: 'q?' });
  await engine.start();
  assert.equal(calls.length, 1);
  await engine.stop();
  assert.equal(calls[0].ctx.stopped(), true);
  const late = store.createItem({ title: 'late', status: 'queued' });
  store.decideGate(g.id, 'approve');
  await engine.tick();
  await sleep(30);
  assert.equal(calls.length, 1);
  assert.equal(store.getItem(late.id).status, 'queued');
});

test('an unexpected node error frees the slot', async (t) => {
  const { store, engine, calls } = setup(t, 1, true);
  const [a, b] = ['a', 'b'].map((title) => store.createItem({ title, status: 'queued' }));
  await engine.start();
  await until(() => calls.length === 2); // b dispatched at maxParallel 1 once a's run failed
  assert.equal(store.getRun(1).status, 'failed');
  assert.equal(store.getItem(a.id).status, 'ready');
  assert.equal(store.getItem(b.id).status, 'active');
  assert.equal(store.getRetro(1)?.notes, 'node build errored: boom');
});

test('red main blocks dispatch; rechecking an already-red SHA emits no duplicate main.red', async (t) => {
  const { store, engine, calls, testRuns, pushMain, mainEvents } = setup(t);
  const sha = pushMain({ BROKEN: 'x' });
  const item = store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  await engine.tick();
  assert.equal(calls.length, 0);
  assert.equal(store.getItem(item.id).status, 'queued');
  assert.equal(testRuns(), 1);
  const [e, ...rest] = mainEvents();
  assert.equal(rest.length, 0);
  assert.equal(e.type, 'main.red');
  assert.equal(e.data.sha, sha);
  assert.equal(e.data.exit_code, 1);
  assert.match(String(e.data.output), /broken main/);
  assert.deepEqual({ sha: engine.mainHealth()?.sha, status: engine.mainHealth()?.status }, { sha, status: 'red' });
});

test('the first green check emits main.green once, so a UI showing "unchecked" refetches', async (t) => {
  const { store, engine, mainEvents } = setup(t);
  store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  await engine.tick();
  assert.deepEqual(mainEvents().map((e) => e.type), ['main.green']);
});

test('a fix on origin/main resumes dispatch and emits main.green', async (t) => {
  const { store, engine, calls, pushMain, mainEvents } = setup(t);
  pushMain({ BROKEN: 'x' });
  store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  assert.equal(calls.length, 0);
  const fixed = pushMain({ BROKEN: null });
  await engine.tick();
  assert.equal(calls.length, 1);
  assert.deepEqual(mainEvents().map((e) => e.type), ['main.red', 'main.green']);
  assert.equal(engine.mainHealth()?.sha, fixed);
  assert.equal(engine.mainHealth()?.status, 'green');
});

test('a factory.db-only commit reuses the previous main result; a code commit re-tests', async (t) => {
  const { store, engine, testRuns, pushMain } = setup(t, 5);
  store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  assert.equal(testRuns(), 1);
  store.createItem({ title: 'b', status: 'queued' });
  const dbSha = pushMain({ '.factory/factory.db': 'state' });
  await engine.tick();
  assert.equal(testRuns(), 1);
  assert.equal(engine.mainHealth()?.sha, dbSha);
  store.createItem({ title: 'c', status: 'queued' });
  pushMain({ '.factory/factory.db': 'state2', 'src.txt': 'code' });
  await engine.tick();
  assert.equal(testRuns(), 2);
});

test('health refreshes on a tick with nothing dispatchable', async (t) => {
  const { engine, pushMain, mainEvents } = setup(t);
  pushMain({ BROKEN: 'x' });
  await engine.tick();
  assert.equal(engine.mainHealth()?.status, 'red');
  const fixed = pushMain({ BROKEN: null });
  await engine.tick();
  assert.deepEqual({ sha: engine.mainHealth()?.sha, status: engine.mainHealth()?.status }, { sha: fixed, status: 'green' });
  assert.deepEqual(mainEvents().map((e) => e.type), ['main.red', 'main.green']);
});

test('the worktree is created from the checked SHA', async (t) => {
  const { store, engine, calls, pushMain } = setup(t);
  const sha = pushMain({ ok: 'x' });
  store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  assert.equal(engine.mainHealth()?.sha, sha);
  assert.equal(git(calls[0].ctx.paths.root, ['rev-parse', 'factory/1-1']), sha);
});

test('stop() kills a running main check', async (t) => {
  const { store, engine, config } = setup(t);
  config.defaultTestCmd = 'sleep 30';
  store.createItem({ title: 'a', status: 'queued' });
  void engine.tick();
  await sleep(300);
  const started = Date.now();
  await engine.stop();
  assert.ok(Date.now() - started < 5000);
  assert.equal(engine.mainHealth(), undefined);
});

test('a factory.db-only commit on red main reuses the result and emits nothing: the status did not change', async (t) => {
  const { store, engine, testRuns, pushMain, mainEvents } = setup(t);
  const red = pushMain({ BROKEN: 'x' });
  store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  const dbSha = pushMain({ '.factory/factory.db': 'state' });
  await engine.tick();
  await engine.tick();
  assert.equal(testRuns(), 1);
  assert.deepEqual(mainEvents().map((e) => [e.type, e.data.sha]), [['main.red', red]]);
  assert.equal(engine.mainHealth()?.sha, dbSha);
  assert.equal(engine.mainHealth()?.status, 'red');
});

test('main returning to a cached red SHA re-emits main.red; re-checking while red emits nothing', async (t) => {
  const { repos, store, engine, testRuns, pushMain, mainEvents } = setup(t);
  store.createItem({ title: 'a', status: 'queued' });
  const red = pushMain({ BROKEN: 'x' });
  await engine.tick();
  const green = pushMain({ BROKEN: null });
  await engine.tick();
  store.createItem({ title: 'b', status: 'queued' }); // a green main is not fetched while nothing is dispatchable
  git(repos.root, ['push', '--force', 'origin', `${red}:main`]); // origin/main back to the red SHA
  await engine.tick();
  await engine.tick();
  assert.equal(testRuns(), 2); // the red SHA's result is cached: no third run
  assert.deepEqual(mainEvents().map((e) => [e.type, e.data.sha]), [['main.red', red], ['main.green', green], ['main.red', red]]);
  assert.equal(mainEvents()[2].data.exit_code, 1);
  assert.match(String(mainEvents()[2].data.output), /broken main/);
  assert.deepEqual({ sha: engine.mainHealth()?.sha, status: engine.mainHealth()?.status }, { sha: red, status: 'red' });
});

test('origin is fetched at most once per poll interval', async (t) => {
  const { store, engine, calls, pushMain } = setup(t, 5, false, 60_000);
  const first = pushMain({ ok: '1' });
  store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  pushMain({ BROKEN: 'x' });
  store.createItem({ title: 'b', status: 'queued' });
  await engine.tick();
  assert.equal(engine.mainHealth()?.sha, first);
  assert.equal(calls.length, 2); // dispatched on the cached green result
});

test('an item turning done makes the next check fetch: a dependent starts from main with the merged files, inside the poll interval', async (t) => {
  const { store, engine, calls, pushMain } = setup(t, 5, false, 60_000);
  pushMain({ ok: '1' });
  const a = store.createItem({ title: 'a', status: 'queued' });
  const b = store.createItem({ title: 'b', status: 'queued', depends_on: [a.id] });
  await engine.start();
  assert.equal(calls.length, 1);
  const merged = pushMain({ 'docs/out.md': 'x' }); // what a's merge put on origin/main
  store.transitionItem(a.id, 'active', 'done');
  await until(() => calls.length === 2);
  assert.equal(calls[1].ctx.runId, store.listRuns({ item_id: b.id })[0].id);
  assert.equal(engine.mainHealth()?.sha, merged);
  assert.equal(git(calls[0].ctx.paths.root, ['rev-parse', `factory/${b.id}-1`]), merged);
});

test('a green main is not fetched while nothing is dispatchable', async (t) => {
  const { store, engine, pushMain } = setup(t);
  const first = pushMain({ ok: '1' });
  await engine.tick();
  pushMain({ ok: '2' });
  await engine.tick();
  assert.equal(engine.mainHealth()?.sha, first);
  store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  assert.notEqual(engine.mainHealth()?.sha, first);
});

test('a slot freeing while checkMain waits does not dispatch on the cached SHA', async (t) => {
  const { store, engine, calls, queue, pushMain } = setup(t, 1);
  store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  assert.equal(calls.length, 1); // slot full, main green and cached
  store.createItem({ title: 'b', status: 'queued' });
  const gate = Promise.withResolvers<void>();
  const held = queue.run(() => gate.promise);
  const ticking = engine.tick(); // eligible() is empty: checkMain(false) waits in the forge queue
  const fresh = pushMain({ ok: '1' });
  store.transitionRun(calls[0].ctx.runId, 'running', 'completed');
  gate.resolve();
  await held;
  await ticking;
  assert.equal(calls.length, 2);
  assert.equal(engine.mainHealth()?.sha, fresh);
  assert.equal(git(calls[1].ctx.paths.root, ['rev-parse', 'factory/2-1']), fresh);
});

test('a dependent\'s worktree contains its dep\'s merge, inside the poll window', async (t) => {
  const { store, engine, calls, pushMain } = setup(t, 2, false, 60_000);
  await engine.start();
  const a = store.createItem({ title: 'a', status: 'queued' });
  const b = store.createItem({ title: 'b', status: 'queued', depends_on: [a.id] });
  await engine.tick(); // fetched; the poll window is open
  assert.equal(calls.length, 1);
  const merged = pushMain({ 'a.txt': 'code' });
  store.transitionItem(a.id, 'active', 'done');
  await until(() => calls.length === 2);
  assert.equal(store.getItem(b.id).status, 'active');
  git(calls[1].ctx.paths.root, ['merge-base', '--is-ancestor', merged, `factory/${b.id}-1`]);
});

test('a dep created as done inside the poll window invalidates the cached base', async (t) => {
  const { store, engine, calls, pushMain } = setup(t, 2, false, 60_000);
  await engine.start(); // fetched; the poll window is open
  const merged = pushMain({ 'a.txt': 'code' });
  const a = store.createItem({ title: 'a', status: 'done' });
  const b = store.createItem({ title: 'b', status: 'queued', depends_on: [a.id] });
  await engine.tick();
  assert.equal(calls.length, 1);
  git(calls[0].ctx.paths.root, ['merge-base', '--is-ancestor', merged, `factory/${b.id}-1`]);
});

test('a dependent created while an idle check waits is dispatched on the next pass, not on the timer', async (t) => {
  const { store, engine, calls, queue, pushMain } = setup(t, 2, false, 60_000);
  await engine.start();
  const a = store.createItem({ title: 'a', status: 'done' }); // invalidates the cache; nothing dispatchable yet
  const gate = Promise.withResolvers<void>();
  const held = queue.run(() => gate.promise);
  const ticking = engine.tick(); // sampled empty: checkMain(false) waits in the forge queue
  const merged = pushMain({ 'a.txt': 'code' });
  const b = store.createItem({ title: 'b', status: 'queued', depends_on: [a.id] });
  gate.resolve();
  await held;
  await ticking;
  assert.equal(calls.length, 1);
  git(calls[0].ctx.paths.root, ['merge-base', '--is-ancestor', merged, `factory/${b.id}-1`]);
});

test('a dep that merges after a failed fetch is not dispatched on the old SHA; the retry waits for the poll interval', async (t) => {
  let now = 0;
  const { repos, store, engine, calls, pushMain } = setup(t, 2, false, 60_000, () => now);
  await engine.start();
  const a = store.createItem({ title: 'a', status: 'queued' });
  const b = store.createItem({ title: 'b', status: 'queued', depends_on: [a.id] });
  await engine.tick();
  assert.equal(calls.length, 1);
  const merged = pushMain({ 'a.txt': 'code' });
  const good = git(repos.root, ['remote', 'get-url', 'origin']);
  git(repos.root, ['remote', 'set-url', 'origin', join(repos.dir, 'missing.git')]);
  store.transitionItem(a.id, 'active', 'done');
  await engine.tick(); // forced fetch fails
  git(repos.root, ['remote', 'set-url', 'origin', good]);
  now = 59_999;
  await engine.tick();
  assert.equal(calls.length, 1);
  assert.equal(store.getItem(b.id).status, 'queued');
  now = 60_000;
  await engine.tick();
  assert.equal(calls.length, 2);
  git(calls[1].ctx.paths.root, ['merge-base', '--is-ancestor', merged, `factory/${b.id}-1`]);
});

test('a dep that merges while the main check runs is not dispatched on the SHA under test', async (t) => {
  let now = 0;
  const { repos, config, store, engine, calls, testRuns, pushMain } = setup(t, 2, false, 60_000, () => now);
  await engine.start();
  const a = store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  assert.equal(calls.length, 1);
  now = 60_000; // the next check is due
  const flag = join(repos.dir, 'release');
  config.defaultTestCmd = `echo run >> ${join(repos.dir, 'main-tests.log')}; while [ ! -e ${flag} ]; do sleep 0.05; done`;
  pushMain({ ok: '1' }); // a new SHA, so the check runs the test command
  const b = store.createItem({ title: 'b', status: 'queued' }); // sampled: eligible when the check is asked
  void engine.tick();
  await until(() => testRuns() === 2);
  store.addDep(b.id, a.id); // now blocked on a ...
  const merged = pushMain({ 'a.txt': 'code' }); // ... which merges after the fetch, while the test runs
  store.transitionItem(a.id, 'active', 'done');
  writeFileSync(flag, '');
  await until(() => calls.length === 2);
  assert.equal(store.getItem(b.id).status, 'active');
  git(calls[1].ctx.paths.root, ['merge-base', '--is-ancestor', merged, `factory/${b.id}-1`]);
});

test('an item that became eligible during the check and outranks a sampled one is dispatched first', async (t) => {
  const { store, engine, calls, queue } = setup(t, 2);
  const low = store.createItem({ title: 'low', status: 'queued' });
  const gate = Promise.withResolvers<void>();
  const held = queue.run(() => gate.promise);
  const ticking = engine.tick(); // sampled: [low]
  const high = store.createItem({ title: 'high', status: 'queued', priority: 5 });
  gate.resolve();
  await held;
  await ticking;
  assert.equal(calls.length, 2);
  assert.equal(store.getRun(calls[0].ctx.runId).item_id, high.id);
  assert.equal(store.getRun(calls[1].ctx.runId).item_id, low.id);
});

test('a done to done write does not invalidate the cached base', async (t) => {
  const { store, engine, calls, pushMain } = setup(t, 2, false, 60_000);
  await engine.start();
  const a = store.createItem({ title: 'a', status: 'done' }); // a real merge: the next due check fetches
  store.createItem({ title: 'b', status: 'queued', depends_on: [a.id] });
  await engine.tick(); // fetches
  assert.equal(calls.length, 1);
  const merged = pushMain({ 'a.txt': 'code' }); // inside the poll window
  store.transitionItem(a.id, 'done', 'done'); // no-op write
  const c = store.createItem({ title: 'c', status: 'queued', depends_on: [a.id] });
  await engine.tick();
  assert.equal(calls.length, 2);
  assert.notEqual(git(calls[1].ctx.paths.root, ['rev-parse', `factory/${c.id}-1`]), merged);
});

test('red main keeps polling at the poll interval so main.green fires', async (t) => {
  let now = 0;
  const { engine, pushMain, mainEvents } = setup(t, 2, false, 60_000, () => now);
  pushMain({ BROKEN: 'x' });
  await engine.tick();
  pushMain({ BROKEN: null });
  await engine.tick();
  assert.equal(engine.mainHealth()?.status, 'red'); // within the interval: no fetch
  now = 60_000;
  await engine.tick();
  assert.deepEqual(mainEvents().map((e) => e.type), ['main.red', 'main.green']);
});

test('a failed fetch with no cached result is not retried within the poll interval', async (t) => {
  let now = 0;
  const { repos, store, engine } = setup(t, 2, false, 60_000, () => now);
  store.createItem({ title: 'a', status: 'queued' });
  const good = git(repos.root, ['remote', 'get-url', 'origin']);
  git(repos.root, ['remote', 'set-url', 'origin', join(repos.dir, 'missing.git')]);
  await engine.tick();
  git(repos.root, ['remote', 'set-url', 'origin', good]);
  now = 59_999;
  await engine.tick();
  assert.equal(engine.mainHealth(), undefined);
  now = 60_000;
  await engine.tick();
  assert.equal(engine.mainHealth()?.status, 'green');
});

test('the poll interval counts from the fetch, not from the request that waited in the forge queue', async (t) => {
  let now = 0;
  const { store, engine, queue, pushMain } = setup(t, 2, false, 60_000, () => now);
  const first = pushMain({ ok: '1' });
  store.createItem({ title: 'a', status: 'queued' });
  const gate = Promise.withResolvers<void>();
  const held = queue.run(() => gate.promise);
  const ticking = engine.tick();
  now = 100_000;
  gate.resolve();
  await held;
  await ticking;
  pushMain({ ok: '2' });
  now = 130_000;
  await engine.tick();
  assert.equal(engine.mainHealth()?.sha, first); // 30 s after the fetch: no new fetch
  now = 160_000;
  store.createItem({ title: 'b', status: 'queued' });
  await engine.tick();
  assert.notEqual(engine.mainHealth()?.sha, first);
});

test('dispatch persists the item\'s template and launches that template\'s runner', async (t) => {
  const other: ChangeContext[] = [];
  const { db, store, engine, calls } = setup(t, 2, false, 0, undefined, { other: async (ctx) => { other.push(ctx); } });
  const def = store.createItem({ title: 'default', status: 'queued' });
  assert.equal(def.template, 'change');
  const item = store.createItem({ title: 'other', status: 'queued' });
  db.prepare('UPDATE work_items SET template = ? WHERE id = ?').run('other', item.id);
  await engine.start();
  await engine.tick();
  assert.equal(calls.length, 1);
  assert.equal(store.getRun(calls[0].ctx.runId).item_id, def.id);
  assert.equal(store.getRun(calls[0].ctx.runId).template, 'change');
  assert.equal(other.length, 1);
  assert.equal(store.getRun(other[0].runId).item_id, item.id);
  assert.equal(store.getRun(other[0].runId).template, 'other');
});

test('recovery fails runs whose template has no own registry entry (D-41: item ready, retro), freeing their slot', async (t) => {
  const { store, engine, calls } = setup(t, 1);
  const bad = ['toString', 'gone'].map((template) => {
    const item = store.createItem({ title: template, status: 'queued' });
    store.transitionItem(item.id, 'queued', 'active');
    const r = store.createRun({ item_id: item.id, template });
    store.transitionRun(r.id, 'pending', 'running');
    return r;
  });
  // Paused at a gate that is already decided: the item is blocked, but no open gate holds it, so it goes back to ready too.
  const blocked = store.createItem({ title: 'paused', status: 'queued' });
  store.transitionItem(blocked.id, 'queued', 'active');
  store.transitionItem(blocked.id, 'active', 'blocked');
  const paused = store.createRun({ item_id: blocked.id, template: 'gone' });
  store.transitionRun(paused.id, 'pending', 'running');
  store.transitionRun(paused.id, 'running', 'paused');
  store.decideGate(store.openGate({ run_id: paused.id, node: 'x', kind: 'failure', question: 'q', recommendation: '' }).id, 'approve');
  bad.push(store.getRun(paused.id));
  const next = store.createItem({ title: 'next', status: 'queued' });
  await engine.start();
  for (const r of bad) {
    const run = store.getRun(r.id);
    assert.equal(run.status, 'failed');
    assert.ok(run.ended_at);
    assert.equal(store.getItem(r.item_id).status, 'ready');
    assert.equal(store.getRetro(r.id)?.notes, `unsupported template '${run.template}'`);
  }
  assert.equal(calls.length, 1); // maxParallel 1: the queued item got the freed slot
  assert.equal(store.getRun(calls[0].ctx.runId).item_id, next.id);
});
