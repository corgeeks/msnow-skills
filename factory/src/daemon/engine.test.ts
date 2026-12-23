import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openDb } from './db.ts';
import { createBus } from './bus.ts';
import { createStore } from './store.ts';
import { runSession } from './omp.ts';
import * as worktrees from './worktrees.ts';
import { DEFAULT_CONFIG } from '../shared/config.ts';
import { createEngine, type Runner } from './engine.ts';
import { validateReviewerMapping } from '../shared/config.ts';
import { INTERRUPTED, runChange as realRunChange, type ChangeContext } from './template-change.ts';
import { makeRepos } from '../../test/fixtures/git-repos.ts';
import { createForge } from './forge.ts';
import { createQueue, git } from './git.ts';

async function until(cond: () => boolean, ms = 3000) {
  for (const end = Date.now() + ms; !cond(); await sleep(10)) if (Date.now() > end) throw new Error('timed out');
}

const paths = (repos: ReturnType<typeof makeRepos>) => ({
  root: repos.root, packageDir: join(repos.root, 'factory'), sessionsDir: join(repos.dir, 'sessions'), artifactsDir: join(repos.dir, 'artifacts'),
  stateDir: join(repos.dir, 'state'), worktreesDir: join(repos.dir, 'worktrees'),
});

/** Two registered repositories, x and y, each with its own origin, main worktree and forge; runs hang until the test ends. */
function setupTwo(t: TestContext, maxParallel: number, mainPollMs = 0, clock?: () => number, down?: string, hold: Record<string, Promise<void>> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-engine-'));
  const db = openDb(join(dir, 'f.db'));
  const bus = createBus();
  const store = createStore(db, bus);
  const config = structuredClone(DEFAULT_CONFIG);
  config.loop.maxParallel = maxParallel;
  config.defaultTestCmd = 'test ! -e BROKEN';
  const [x, y] = ['x', 'y'].map((name) => {
    const repos = makeRepos();
    git(repos.root, ['worktree', 'add', '--detach', repos.mainWorktree, 'origin/main']);
    const push = (file: string) => {
      writeFileSync(join(repos.root, file), file);
      git(repos.root, ['add', file]);
      git(repos.root, ['commit', '-m', file]);
      git(repos.root, ['push', 'origin', 'main']);
      return git(repos.root, ['rev-parse', 'HEAD']);
    };
    return { repos, push, row: store.createRepository({ name, path: repos.root }), queue: createQueue() };
  });
  const calls: ChangeContext[] = [];
  const engine = createEngine({
    store, bus, config, runSession, worktrees, tickMs: 60_000, mainPollMs, clock,
    runners: { change: (ctx) => { calls.push(ctx); return new Promise(() => {}); }, feature: (ctx) => { calls.push(ctx); return new Promise(() => {}); } },
    openRepository: async (repo) => {
      await hold[repo.name];
      if (repo.name === down) throw new Error(`no ${repo.path}`);
      const r = [x, y].find((r) => r.row.path === repo.path)!;
      r.queue = createQueue(); // each open gets its own forge queue, as in production
      const forge = createForge({ root: r.repos.root, mainWorktree: r.repos.mainWorktree, queue: r.queue });
      await forge.ensureMainWorktree();
      return { config, mainDir: r.repos.mainWorktree, paths: paths(r.repos), forge };
    },
  });
  t.after(async () => {
    await engine.stop();
    db.close();
    for (const d of [dir, x.repos.dir, y.repos.dir]) rmSync(d, { recursive: true, force: true });
  });
  const item = (repo: { row: { id: number } }, title: string, o: { priority?: number; depends_on?: number[]; status?: 'queued' | 'done' } = {}) =>
    store.createItem({ title, status: 'queued', repository_id: repo.row.id, ...o });
  const repoOf = (ctx: ChangeContext) => store.getRun(ctx.runId).repository_id;
  const health = (name: string) => engine.repositories().find((r) => r.name === name)?.main;
  return { store, engine, x, y, calls, item, repoOf, health };
}

function setup(t: TestContext, maxParallel = 2, failFirst = false, mainPollMs = 0, clock?: () => number, extraRunners: Record<string, Runner> = {}) {
  const repos = makeRepos();
  const db = openDb(join(repos.dir, 'f.db'));
  const bus = createBus();
  const store = createStore(db, bus);
  // Every item lands in the one registered repository unless a test says otherwise (D-175).
  const repository = store.createRepository({ name: 'fixture', path: repos.root });
  const createItem = store.createItem;
  store.createItem = (i) => createItem({ repository_id: repository.id, ...i });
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
    store, bus, config, runSession, worktrees, runners: { change: runChange, ...extraRunners }, tickMs: 60_000, mainPollMs, clock,
    openRepository: async () => ({ config, forge, mainDir: repos.mainWorktree, paths: paths(repos) }),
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
  assert.equal(run.worktree, join(repos.dir, 'worktrees', `${item.id}-2`));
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
  assert.deepEqual({ sha: (engine.repositories()[0]?.main ?? undefined)?.sha, status: (engine.repositories()[0]?.main ?? undefined)?.status }, { sha, status: 'red' });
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
  assert.equal((engine.repositories()[0]?.main ?? undefined)?.sha, fixed);
  assert.equal((engine.repositories()[0]?.main ?? undefined)?.status, 'green');
});

test('a new main SHA is re-tested, even when it changes only .factory/factory.db', async (t) => {
  const { store, engine, testRuns, pushMain } = setup(t, 5);
  store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  assert.equal(testRuns(), 1);
  store.createItem({ title: 'b', status: 'queued' });
  const dbSha = pushMain({ '.factory/factory.db': 'state' });
  await engine.tick();
  assert.equal(testRuns(), 2);
  assert.equal((engine.repositories()[0]?.main ?? undefined)?.sha, dbSha);
});

test('a red main is tested again only while a change waits for it, whatever is pushed meanwhile (D-46a)', async (t) => {
  const { store, engine, calls, testRuns, pushMain, mainEvents } = setup(t);
  pushMain({ BROKEN: 'x' });
  const a = store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  assert.equal(engine.repositories()[0].main?.status, 'red');
  assert.equal(testRuns(), 1);
  store.transitionItem(a.id, 'queued', 'cancelled');
  pushMain({ more: '1' });
  await engine.tick();
  const fixed = pushMain({ BROKEN: null });
  await engine.tick();
  assert.equal(testRuns(), 1);
  store.createItem({ title: 'b', status: 'queued' });
  await engine.tick();
  assert.deepEqual([engine.repositories()[0].main?.sha, engine.repositories()[0].main?.status], [fixed, 'green']);
  assert.equal(testRuns(), 2);
  assert.equal(calls.length, 1);
  assert.deepEqual(mainEvents().map((e) => e.type), ['main.red', 'main.green']);
});

test('the worktree is created from the checked SHA', async (t) => {
  const { store, engine, calls, pushMain } = setup(t);
  const sha = pushMain({ ok: 'x' });
  store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  assert.equal((engine.repositories()[0]?.main ?? undefined)?.sha, sha);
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
  assert.equal((engine.repositories()[0]?.main ?? undefined), undefined);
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
  assert.deepEqual({ sha: (engine.repositories()[0]?.main ?? undefined)?.sha, status: (engine.repositories()[0]?.main ?? undefined)?.status }, { sha: red, status: 'red' });
});

test('origin is fetched at most once per poll interval', async (t) => {
  const { store, engine, calls, pushMain } = setup(t, 5, false, 60_000);
  const first = pushMain({ ok: '1' });
  store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  pushMain({ BROKEN: 'x' });
  store.createItem({ title: 'b', status: 'queued' });
  await engine.tick();
  assert.equal((engine.repositories()[0]?.main ?? undefined)?.sha, first);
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
  assert.equal((engine.repositories()[0]?.main ?? undefined)?.sha, merged);
  assert.equal(git(calls[0].ctx.paths.root, ['rev-parse', `factory/${b.id}-1`]), merged);
});

test('main is not tested until a change item is queued, nor again while none is (D-46a)', async (t) => {
  const { store, engine, calls, testRuns, pushMain } = setup(t);
  await engine.start();
  assert.equal(testRuns(), 0);
  assert.equal(engine.repositories()[0].main, null);
  store.createItem({ title: 'a', status: 'queued' });
  await engine.tick();
  assert.equal(testRuns(), 1);
  assert.equal(calls.length, 1);
  pushMain({ ok: '2' });
  await engine.tick();
  assert.equal(testRuns(), 1);
});

test('work that runs no repository tests starts from the fetched tip without a check, also while main is red (D-46a)', async (t) => {
  const kinds = ['plan', 'learn', 'research', 'decision', 'design', 'external'] as const;
  const got: ChangeContext[] = [];
  const runner: Runner = (ctx) => { got.push(ctx); return new Promise(() => {}); };
  const { repos, store, engine, calls, testRuns, pushMain } = setup(t, 20, false, 0, undefined, Object.fromEntries(kinds.map((k) => [k, runner])));
  const tip = pushMain({ BROKEN: 'x' });
  const items = kinds.map((template) => store.createItem({ title: template, status: 'queued', template }));
  await engine.start();
  assert.equal(got.length, kinds.length);
  assert.equal(testRuns(), 0);
  for (const i of items) assert.equal(git(repos.root, ['rev-parse', `factory/${i.id}-1`]), tip);

  const change = store.createItem({ title: 'change', status: 'queued' });
  await engine.tick();
  assert.equal(engine.repositories()[0].main?.status, 'red');
  const later = store.createItem({ title: 'later', status: 'queued', template: 'plan' });
  await engine.tick();
  assert.equal(store.getItem(later.id).status, 'active');
  assert.equal(store.getItem(change.id).status, 'queued');
  assert.equal(calls.length, 0);
});

test('a plan queued while a long main check runs does not wait for it (D-46a)', async (t) => {
  let planned = 0;
  const { store, engine, config, calls } = setup(t, 2, false, 0, undefined, { plan: () => { planned++; return new Promise(() => {}); } });
  config.defaultTestCmd = 'sleep 30';
  store.createItem({ title: 'change', status: 'queued' });
  void engine.start();
  await sleep(300); // the check is running and holds the forge queue
  store.createItem({ title: 'plan', status: 'queued', template: 'plan' });
  void engine.tick();
  await until(() => planned === 1);
  assert.equal(calls.length, 0);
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
  assert.equal((engine.repositories()[0]?.main ?? undefined)?.sha, fresh);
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
  const { store, engine, pushMain, mainEvents } = setup(t, 2, false, 60_000, () => now);
  store.createItem({ title: 'a', status: 'queued' });
  pushMain({ BROKEN: 'x' });
  await engine.tick();
  pushMain({ BROKEN: null });
  await engine.tick();
  assert.equal(engine.repositories()[0].main?.status, 'red'); // within the interval: no fetch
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
  assert.equal((engine.repositories()[0]?.main ?? undefined), undefined);
  now = 60_000;
  await engine.tick();
  assert.equal((engine.repositories()[0]?.main ?? undefined)?.status, 'green');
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
  assert.equal((engine.repositories()[0]?.main ?? undefined)?.sha, first); // 30 s after the fetch: no new fetch
  now = 160_000;
  store.createItem({ title: 'b', status: 'queued' });
  await engine.tick();
  assert.notEqual((engine.repositories()[0]?.main ?? undefined)?.sha, first);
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

test('a red main in one repository holds only its items: they take no slot, and the other repository fills them (D-175)', async (t) => {
  const { store, engine, x, y, calls, item, repoOf, health } = setupTwo(t, 2);
  y.push('BROKEN');
  const held = item(y, 'held', { priority: 9 });
  const xs = [item(x, 'x1'), item(x, 'x2')];
  await engine.start();
  assert.deepEqual(calls.map(repoOf), [x.row.id, x.row.id]);
  assert.deepEqual(calls.map((c) => store.getRun(c.runId).item_id).sort(), xs.map((i) => i.id).sort());
  assert.deepEqual(calls.map((c) => c.paths.root), [x.repos.root, x.repos.root]);
  assert.deepEqual([health('x')?.status, health('y')?.status], ['green', 'red']);
  assert.equal(store.getItem(held.id).status, 'queued');
});

test('maxParallel counts running runs across every repository', async (t) => {
  const { engine, x, y, calls, item, repoOf } = setupTwo(t, 3);
  item(x, 'x1');
  item(x, 'x2');
  await engine.start();
  item(y, 'y1', { priority: 2 });
  item(y, 'y2', { priority: 1 });
  await engine.tick();
  assert.deepEqual(calls.map(repoOf), [x.row.id, x.row.id, y.row.id]); // the one slot left, by priority within y
  assert.equal(calls[2].paths.root, y.repos.root);
  assert.notEqual(calls[0].forge, calls[2].forge);
});

test('a slow main check in one repository does not hold another\'s dispatch (D-175)', async (t) => {
  const { engine, x, y, calls, item, repoOf } = setupTwo(t, 2);
  await engine.start();
  const gate = Promise.withResolvers<void>();
  const held = x.queue.run(() => gate.promise); // x's check waits in its busy forge queue
  item(x, 'x1', { priority: 9 });
  item(y, 'y1');
  const ticking = engine.tick();
  await until(() => calls.length === 1);
  assert.deepEqual(calls.map(repoOf), [y.row.id]);
  gate.resolve();
  await held;
  await ticking;
  assert.deepEqual(calls.map(repoOf), [y.row.id, x.row.id]);
});

test('an item whose worktree cannot be created is tried again once per poll interval, and holds no slot meanwhile (D-185a)', async (t) => {
  let time = 0;
  const { store, engine, calls, repos } = setup(t, 1, false, 60_000, () => time);
  const stuck = store.createItem({ title: 'stuck', status: 'queued', priority: 1 });
  const other = store.createItem({ title: 'other', status: 'queued' });
  git(repos.root, ['branch', `factory/${stuck.id}-1`]); // left over from an earlier database
  await engine.start();
  await until(() => calls.length === 1);
  assert.equal(store.getRun(calls[0].ctx.runId).item_id, other.id);
  store.transitionRun(calls[0].ctx.runId, 'running', 'completed'); // frees the slot
  await engine.tick();
  assert.equal(store.listEvents().filter((e) => e.type === 'item.updated' && e.item_id === stuck.id && e.data.status === 'active').length, 1); // one try
  assert.equal(store.getItem(stuck.id).status, 'queued');

  git(repos.root, ['branch', '-D', `factory/${stuck.id}-1`]);
  time += 60_000;
  await engine.tick();
  assert.equal(store.getRun(calls[1].ctx.runId).item_id, stuck.id);
});

test('main checks run two at a time across repositories (D-185a)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-engine-'));
  const db = openDb(join(dir, 'f.db'));
  const bus = createBus();
  const store = createStore(db, bus);
  const log = join(dir, 'log');
  writeFileSync(log, '');
  // Each check logs its repository's name, then runs until that repository's `go` file exists.
  const config = { ...structuredClone(DEFAULT_CONFIG), defaultTestCmd: `basename "$PWD" >> ${log}; until test -e go; do sleep 0.02; done` };
  config.loop.maxParallel = 1;
  const rows = ['a', 'b', 'c', 'd', 'e'].map((name) => { mkdirSync(join(dir, name)); return store.createRepository({ name, path: join(dir, name) }); });
  const engine = createEngine({
    store, bus, config, runSession, tickMs: 60_000, runners: { change: () => new Promise(() => {}) },
    worktrees: { ...worktrees, pruneWorktrees: () => {}, createWorktree: () => ({ path: dir, branch: 'factory/1-1' }) },
    openRepository: async ({ name, path }) => ({
      config, mainDir: path, paths: { root: path, packageDir: path, sessionsDir: path, artifactsDir: path, stateDir: dir, worktreesDir: path },
      forge: { baseBranch: 'main', withBranch: async (_b: string, fn: (m: { sha: string; path: string }) => Promise<unknown>, due: () => boolean) => (due() ? fn({ sha: name, path }) : undefined) } as unknown as ReturnType<typeof createForge>,
    }),
  });
  t.after(async () => { await engine.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const started = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
  const finish = (name: string) => writeFileSync(join(dir, name, 'go'), '');

  for (const r of rows) store.createItem({ title: r.name, status: 'queued', repository_id: r.id });
  void engine.start();
  await until(() => started().length === 2);
  await sleep(200);
  assert.equal(started().length, 2);
  finish(started()[0]);
  await until(() => started().length === 3);
  for (const r of rows) finish(r.name);
  await until(() => engine.repositories().every((r) => r.main?.status === 'green'));
  assert.equal(started().length, 5);
});

/** A plan item whose feature branch `branch` the factory created in `fixture`, pushed from origin/main with `files`; `push` commits more to it. */
function featureOf(s: ReturnType<typeof setup>, branch: string, files: Record<string, string> = {}) {
  const w = join(s.repos.dir, `fb-${branch.replace(/\W/g, '-')}`);
  git(s.repos.root, ['worktree', 'add', '-q', '--detach', w, 'origin/main']);
  const push = (more: Record<string, string | null>) => {
    for (const [f, body] of Object.entries(more)) if (body === null) rmSync(join(w, f)); else writeFileSync(join(w, f), body);
    git(w, ['add', '-A']);
    git(w, ['commit', '-qm', 'feature']);
    git(w, ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`]);
    return git(w, ['rev-parse', 'HEAD']);
  };
  const sha = push({ [`${branch.replace(/\W/g, '-')}.txt`]: branch, ...files });
  const plan = s.store.createItem({ title: 'plan', status: 'queued', template: 'plan' });
  s.store.transitionItem(plan.id, 'queued', 'active');
  s.store.updateItem(plan.id, { base_branch: branch, feature_branch: JSON.stringify({ branch, repositories: ['fixture'], from: null }) });
  return { plan, sha, push };
}

test('a red feature branch holds only its own children; once green they start from its tip, and health lists it (D-197)', async (t) => {
  const s = setup(t, 5);
  const { store, engine, calls } = s;
  const { plan, sha, push } = featureOf(s, 'feature/1-plan', { BROKEN: 'x' });
  const kid = store.createItem({ title: 'kid', status: 'queued', parent_id: plan.id });
  const other = store.createItem({ title: 'other', status: 'queued' });
  await engine.tick();
  assert.deepEqual(calls.map((c) => store.getRun(c.ctx.runId).item_id), [other.id]);
  assert.equal(store.getItem(kid.id).status, 'queued');
  assert.deepEqual(engine.repositories()[0].branches.map((b) => [b.branch, b.sha, b.status]), [['feature/1-plan', sha, 'red']]);
  assert.equal(engine.repositories()[0].main?.status, 'green');
  const fixed = push({ BROKEN: null });
  await engine.tick();
  assert.deepEqual(calls.map((c) => store.getRun(c.ctx.runId).item_id), [other.id, kid.id]);
  const run = store.getRun(calls[1].ctx.runId);
  assert.deepEqual([run.base_branch, git(s.repos.root, ['rev-parse', run.branch!])], ['feature/1-plan', fixed]);
  assert.deepEqual(engine.repositories()[0].branches.map((b) => [b.branch, b.sha, b.status]), [['feature/1-plan', fixed, 'green']]);
  assert.deepEqual(store.listEvents().filter((e) => e.type.startsWith('branch.')).map((e) => [e.type, e.data.branch]), [['branch.red', 'feature/1-plan'], ['branch.green', 'feature/1-plan']]);
});

test('a feature branch with no waiting change runs no test, also red and pushed to; a child that runs no tests does not wait for it (D-197)', async (t) => {
  const s = setup(t, 5, false, 0, undefined, { research: () => new Promise(() => {}) });
  const { store, engine, testRuns } = s;
  const { plan, push } = featureOf(s, 'feature/1-plan', { BROKEN: 'x' });
  const kid = store.createItem({ title: 'kid', status: 'ready', parent_id: plan.id });
  const research = store.createItem({ title: 'research', status: 'queued', template: 'research', parent_id: plan.id });
  await engine.tick();
  push({ more: '1' });
  await engine.tick();
  assert.equal(testRuns(), 0);
  assert.deepEqual(store.listRuns({}).map((r) => [r.item_id, r.status]), [[research.id, 'running']]);
  store.transitionItem(kid.id, 'ready', 'queued');
  await engine.tick();
  assert.equal(testRuns(), 1);
  assert.equal(engine.repositories()[0].branches[0].status, 'red');
  store.transitionItem(kid.id, 'queued', 'cancelled');
  push({ more: '2' });
  await engine.tick();
  await engine.tick();
  assert.equal(testRuns(), 1);
});

test('checks of two feature branches and main share the check slots (D-185a, D-197)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-engine-'));
  const db = openDb(join(dir, 'f.db'));
  const bus = createBus();
  const store = createStore(db, bus);
  const log = join(dir, 'log');
  writeFileSync(log, '');
  const config = { ...structuredClone(DEFAULT_CONFIG), defaultTestCmd: `basename "$PWD" >> ${log}; until test -e go; do sleep 0.02; done` };
  config.loop.maxParallel = 1;
  const repo = store.createRepository({ name: 'a', path: dir });
  for (const b of ['main', 'f1', 'f2']) mkdirSync(join(dir, b));
  const engine = createEngine({
    store, bus, config, runSession, tickMs: 60_000, runners: { change: () => new Promise(() => {}) },
    worktrees: { ...worktrees, pruneWorktrees: () => {}, createWorktree: () => ({ path: dir, branch: 'factory/1-1' }) },
    openRepository: async () => ({
      config, mainDir: dir, paths: { root: dir, packageDir: dir, sessionsDir: dir, artifactsDir: dir, stateDir: dir, worktreesDir: dir },
      forge: { baseBranch: 'main', withBranch: async (b: string, fn: (m: { sha: string; path: string }) => Promise<unknown>, due: () => boolean) => (due() ? fn({ sha: b, path: join(dir, b) }) : undefined) } as unknown as ReturnType<typeof createForge>,
    }),
  });
  t.after(async () => { await engine.stop(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const started = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
  store.createItem({ title: 'on main', status: 'queued', repository_id: repo.id });
  for (const b of ['f1', 'f2']) {
    const plan = store.createItem({ title: b, status: 'queued', template: 'plan', repository_id: repo.id });
    store.transitionItem(plan.id, 'queued', 'active');
    store.updateItem(plan.id, { base_branch: b, feature_branch: JSON.stringify({ branch: b, repositories: ['a'], from: null }) });
    store.createItem({ title: `kid ${b}`, status: 'queued', repository_id: repo.id, parent_id: plan.id });
  }
  void engine.start();
  await until(() => started().length === 2);
  await sleep(200);
  assert.equal(started().length, 2);
  writeFileSync(join(dir, started()[0], 'go'), '');
  await until(() => started().length === 3);
  assert.deepEqual([...started()].sort(), ['f1', 'f2', 'main']);
  for (const b of ['main', 'f1', 'f2']) writeFileSync(join(dir, b, 'go'), '');
});

test('D-150 per repository: a done item refetches only its own repository\'s main; a dependent in another repository starts on its cached main', async (t) => {
  const { store, engine, x, y, calls, item, health } = setupTwo(t, 4, 60_000, () => 0);
  item(x, 'x0');
  item(y, 'y0');
  await engine.start();
  const [x0, y0] = [health('x')!.sha, health('y')!.sha];
  const [x1, y1] = [x.push('later-x'), y.push('later-y')];
  const dep = item(x, 'merged', { status: 'done' });
  const xd = item(x, 'needs x', { depends_on: [dep.id] });
  const yd = item(y, 'needs x too', { depends_on: [dep.id] });
  await engine.tick();
  assert.equal(calls.length, 4);
  assert.deepEqual([health('x')!.sha, health('y')!.sha], [x1, y0]); // y was not fetched: x's merge says nothing about y's main
  assert.notEqual(x0, x1);
  assert.notEqual(y0, y1);
  assert.equal(git(x.repos.root, ['rev-parse', `factory/${xd.id}-1`]), x1);
  assert.equal(git(y.repos.root, ['rev-parse', `factory/${yd.id}-1`]), y0);
  assert.equal(store.getItem(yd.id).status, 'active');
});

test('a repository slow to open at start holds no other; its paused run resumes once it is open, not failed as down (D-185)', async (t) => {
  const gate = Promise.withResolvers<void>();
  const { store, engine, x, y, calls, item, repoOf } = setupTwo(t, 2, 0, undefined, undefined, { x: gate.promise });
  const i = item(x, 'was paused');
  store.transitionItem(i.id, 'queued', 'active');
  const run = store.createRun({ item_id: i.id, template: 'change' });
  store.transitionRun(run.id, 'pending', 'running');
  store.transitionItem(i.id, 'active', 'blocked');
  store.transitionRun(run.id, 'running', 'paused');
  store.decideGate(store.openGate({ run_id: run.id, node: 'merge_gate', kind: 'merge', question: 'q', recommendation: '' }).id, 'approve');
  item(y, 'y1');
  const starting = engine.start();
  await until(() => calls.length === 1);
  assert.deepEqual(calls.map(repoOf), [y.row.id]);
  assert.equal(store.getRun(run.id).status, 'paused');
  gate.resolve();
  await starting;
  assert.deepEqual(calls.map((c) => c.runId).slice(1), [run.id]);
});

test('a feature run across two repositories is recovered once the last of them is open, not when its own opens (D-196)', async (t) => {
  const gate = Promise.withResolvers<void>();
  const { store, engine, x, calls } = setupTwo(t, 2, 0, undefined, undefined, { y: gate.promise });
  const plan = store.createItem({ title: 'plan', status: 'queued', repository_id: x.row.id });
  store.transitionItem(plan.id, 'queued', 'active');
  store.updateItem(plan.id, { base_branch: 'feature/1-plan', feature_branch: JSON.stringify({ branch: 'feature/1-plan', repositories: ['x', 'y'], from: null }) });
  store.createItem({ title: 'kid', status: 'done', repository_id: x.row.id, parent_id: plan.id } as never);
  const run = store.transitionRun(store.createRun({ item_id: plan.id, template: 'feature' }).id, 'pending', 'running');
  const starting = engine.start();
  await sleep(500); // x is open by now; y is held
  assert.deepEqual(calls.map((c) => c.runId), []);
  gate.resolve();
  await starting;
  assert.deepEqual(calls.map((c) => c.runId), [run.id]);
});

test('a repository that cannot be opened is down: its items stay queued, its running run and one without a repository fail with the reason; the other dispatches', async (t) => {
  const { store, engine, x, y, calls, item, repoOf } = setupTwo(t, 3, 0, undefined, 'y');
  const running = (repository_id: number | null) => {
    const i = store.createItem({ title: 'was running', status: 'queued', repository_id });
    store.transitionItem(i.id, 'queued', 'active');
    const r = store.createRun({ item_id: i.id, template: 'change' });
    store.transitionRun(r.id, 'pending', 'running');
    return r;
  };
  const [inY, nowhere] = [running(y.row.id), running(null)];
  // Paused at an open gate with no repository: the gate is closed (nothing left to decide), the run fails, the item is released.
  const atGate = running(null);
  store.transitionItem(atGate.item_id, 'active', 'blocked');
  store.transitionRun(atGate.id, 'running', 'paused');
  store.openGate({ run_id: atGate.id, node: 'merge_gate', kind: 'merge', question: 'q', recommendation: '' });
  // The same, in the down repository: failed with the down reason, its gate closed.
  const atGateY = running(y.row.id);
  store.transitionItem(atGateY.item_id, 'active', 'blocked');
  store.transitionRun(atGateY.id, 'running', 'paused');
  store.openGate({ run_id: atGateY.id, node: 'merge_gate', kind: 'merge', question: 'q', recommendation: '' });
  const waits = item(y, 'waits');
  item(x, 'goes');
  await engine.start();
  assert.deepEqual(calls.map(repoOf), [x.row.id]);
  assert.equal(store.getItem(waits.id).status, 'queued');
  for (const [r, why] of [[inY, /^repository y is down: no /], [nowhere, /^the run has no repository$/], [atGate, /^the run has no repository$/], [atGateY, /^repository y is down: no /]] as const) {
    assert.equal(store.getRun(r.id).status, 'failed');
    assert.equal(store.getItem(r.item_id).status, 'ready');
    assert.match(store.getRetro(r.id)!.notes!, why);
  }
  for (const r of [atGate, atGateY]) assert.equal(store.listGates({ run_id: r.id, open: true }).length, 0);
  assert.deepEqual(engine.repositories().map((r) => [r.name, r.main, r.error]), [['x', engine.repositories()[0].main, undefined], ['y', null, `no ${y.repos.root}`]]);
});

test('addRepository builds the context before the row; one that fails leaves no row; removeRepository drops it', async (t) => {
  const { store, engine, x, y, calls, item, repoOf } = setupTwo(t, 2);
  store.deleteRepository('y');
  await engine.start();
  await assert.rejects(engine.addRepository({ name: 'x', path: '/elsewhere' }), /repository x already exists/);
  await assert.rejects(engine.addRepository({ name: 'z', path: '/nowhere' }));
  assert.deepEqual(store.listRepositories().map((r) => r.name), ['x']);
  const again = await engine.addRepository({ name: 'y', path: y.repos.root });
  const yi = item({ row: again }, 'in y');
  await until(() => calls.length === 1);
  assert.deepEqual(calls.map(repoOf), [again.id]);
  assert.equal(store.getItem(yi.id).status, 'active');
  // Removed while its forge queue is busy, then added again at once: the new context waits for the old main worktree's removal, so it is not deleted under it.
  const gate = Promise.withResolvers<void>();
  const held = x.queue.run(() => gate.promise);
  store.deleteRepository('x');
  engine.removeRepository('x');
  assert.deepEqual(engine.repositories().map((r) => r.name), ['y']);
  let added = false;
  const readd = engine.addRepository({ name: 'x', path: x.repos.root }).then(() => { added = true; });
  await sleep(50);
  assert.equal(added, false);
  gate.resolve();
  await held;
  await readd;
  assert.equal(git(x.repos.mainWorktree, ['rev-parse', 'HEAD']), git(x.repos.root, ['rev-parse', 'origin/main']));
  assert.deepEqual(engine.repositories().map((r) => r.name).sort(), ['x', 'y']);
});
