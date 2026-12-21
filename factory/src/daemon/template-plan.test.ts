import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { openDb } from './db.ts';
import { createBus } from './bus.ts';
import { createStore } from './store.ts';
import { runSession, type SessionOptions } from './omp.ts';
import * as worktrees from './worktrees.ts';
import { DEFAULT_CONFIG } from '../shared/config.ts';
import { createQueue, git } from './git.ts';
import { makeRepos } from '../../test/fixtures/git-repos.ts';
import { nextStep, parsePlan, planMarkdown } from './template-plan.ts';
import { INTERRUPTED, type ChangeContext } from './template-change.ts';
import { RUNNERS, createEngine } from './engine.ts';
import { createForge, type Forge } from './forge.ts';
import type { Gate, NodeRun, Run } from '../shared/types.ts';

// ── parsePlan ──

const child = (o: object = {}) => ({ title: 't', body: 'b', tier: 'standard', template: 'change', depends_on: [], ...o });
const plan = (children: object[], summary = 's') => '```json\n' + JSON.stringify({ summary, children }) + '\n```';

test('parsePlan: valid plan is normalized from the last fenced block', () => {
  const p = parsePlan(`thinking\n\`\`\`json\n{}\n\`\`\`\n${plan([child({ title: ' a ' }), child({ tier: 'heavy', template: 'plan', depends_on: [0, 0], test_cmd: 'true', extra: 1 })])}`);
  assert.deepEqual(p, {
    summary: 's',
    children: [
      { title: 'a', body: 'b', tier: 'standard', template: 'change', depends_on: [] },
      { title: 't', body: 'b', tier: 'heavy', template: 'plan', test_cmd: 'true', depends_on: [0] },
    ],
  });
  assert.equal(parsePlan(`here: ${JSON.stringify({ summary: '', children: [child()] })}`).children.length, 1); // unfenced object
});

test('parsePlan: rejects cycles, bad indexes, unknown template or tier, empty fields', () => {
  assert.throws(() => parsePlan(plan([child({ depends_on: [1] }), child({ depends_on: [2] }), child({ depends_on: [0] })])), /cycle/);
  assert.throws(() => parsePlan(plan([child({ depends_on: [1] })])), /out of range/);
  assert.throws(() => parsePlan(plan([child({ depends_on: [-1] })])), /out of range/);
  assert.throws(() => parsePlan(plan([child({ depends_on: [0.5] })])), /out of range/);
  assert.throws(() => parsePlan(plan([child({ depends_on: [0] })])), /itself/);
  assert.throws(() => parsePlan(plan([child({ template: 'bogus' })])), /unknown template/);
  for (const t of ['research', 'decision', 'design', 'external']) assert.equal(parsePlan(plan([child({ template: t })])).children[0].template, t);
  assert.throws(() => parsePlan(plan([child({ template: 'learn' })])), /unknown template "learn"/); // a planner never schedules learn runs
  assert.throws(() => parsePlan(plan([child({ tier: 'huge' })])), /unknown tier/);
  assert.throws(() => parsePlan(plan([child({ title: ' ' })])), /title/);
  assert.throws(() => parsePlan(plan([child({ body: '' })])), /body/);
  assert.throws(() => parsePlan(plan([])), /non-empty/);
  assert.throws(() => parsePlan(plan([child({ depends_on: undefined })])), /depends_on must be an array/); // missing
  assert.throws(() => parsePlan(plan([child({ depends_on: null })])), /depends_on must be an array/);
  assert.throws(() => parsePlan('no plan here'), /no parseable JSON/);
});

test('parsePlan: a child\'s repo must be a registered name', () => {
  assert.equal(parsePlan(plan([child({ repo: 'lib' }), child()]), ['app', 'lib']).children[0].repo, 'lib');
  assert.equal('repo' in parsePlan(plan([child()]), ['app']).children[0], false);
  assert.throws(() => parsePlan(plan([child({ repo: 'nope' })]), ['app', 'lib']), /child 0: unknown repository "nope"/);
  assert.throws(() => parsePlan(plan([child({ repo: 'app' })])), /unknown repository/); // none registered
  assert.throws(() => parsePlan(plan([child({ repo: 7 })]), ['app']), /unknown repository 7/);
});

test('planMarkdown: each child shows its repository, its own or the parent\'s; none when neither has one', () => {
  const p = { summary: 's', children: [child({ title: 'a', repo: 'lib' }), child({ title: 'b' })] as never };
  const md = planMarkdown(p, 'app');
  assert.match(md, /1\. \*\*a\*\* \(tier: standard, template: change, repository: lib, depends on: none\)/);
  assert.match(md, /2\. \*\*b\*\* \(tier: standard, template: change, repository: app, depends on: none\)/);
  assert.doesNotMatch(planMarkdown(p, null).split('\n\n')[2], /repository/);
});

test('planMarkdown: child bodies indent by their list-marker width', () => {
  const children = Array.from({ length: 10 }, (_, i) => ({ title: `c${i + 1}`, body: 'line one\n\nline two', tier: 'standard' as const, template: 'change' as const, depends_on: [] }));
  const md = planMarkdown({ summary: 's', children }).split('\n');
  const at = (prefix: string) => md.findIndex((l) => l.startsWith(prefix));
  const c1 = at('1. **c1**'), c10 = at('10. **c10**');
  assert.equal(md[c1 + 2], '   line one');
  assert.equal(md[c1 + 4], '   line two');
  assert.equal(md[c10 + 2], '    line one');
  assert.equal(md[c10 + 4], '    line two');
});

test('nextStep: plan → gate → decision; cost cap; interrupted rows', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  const run = { id: 1, item_id: 1, status: 'running' } as Run;
  const nr = (id: number, node: string, status: NodeRun['status'], output: string | null = null) => ({ id, node, status, output, iteration: 1 }) as NodeRun;
  const gate = (id: number, node: string, kind: string, decision: Gate['decision'] = null, question = 'q') =>
    ({ id, node, kind, question, decision, closed_at: decision ? 'x' : null }) as Gate;
  const step = (nodeRuns: NodeRun[], gates: Gate[] = [], itemCost = 0) =>
    nextStep({ run, nodeRuns, gates, retro: false, config: cfg, itemCost, tier: null, approvedSpend: 0 });
  const done = nr(1, 'plan', 'completed', '{}');
  assert.deepEqual(step([]), { kind: 'plan' });
  const cap = cfg.caps.itemCostUsd.standard;
  assert.deepEqual(step([], [], cap), { kind: 'open_cost_gate', node: 'plan', spent: cap, cap });
  assert.deepEqual(step([done]), { kind: 'open_plan_gate' });
  const pg = nr(2, 'plan_gate', 'running');
  assert.deepEqual(step([done, pg]), { kind: 'open_plan_gate', row: pg });
  assert.deepEqual(step([done, pg], [gate(3, 'plan_gate', 'plan')]), { kind: 'wait' });
  assert.deepEqual(step([done, pg], [gate(3, 'plan_gate', 'plan', 'approve')]), { kind: 'approve' });
  assert.deepEqual(step([done, pg], [gate(3, 'plan_gate', 'plan', 'reject')]), { kind: 'reject' });
  assert.deepEqual(step([done, pg], [gate(3, 'plan_gate', 'plan', 'changes')]), { kind: 'changes' });
  const ip = nr(1, 'plan', 'failed', INTERRUPTED);
  assert.deepEqual(step([ip]), { kind: 'plan', row: ip });
  const ig = nr(2, 'plan_gate', 'failed', INTERRUPTED);
  assert.deepEqual(step([done, ig]), { kind: 'revive', row: ig });
  assert.deepEqual(step([ip], [gate(3, 'plan', 'failure', 'reject', 'Item #1 has spent $2 (cap $2).')]), { kind: 'stop' });
});

// ── runPlan against a real store, worktree and fake-omp ──

const fakeOmp = join(import.meta.dirname, '../../test/fakes/fake-omp.ts');
const config = { ...structuredClone(DEFAULT_CONFIG), defaultTestCmd: 'true' };
const goodPlan = plan([
  child({ title: 'first', body: '**Do:** a\n\n**Out of scope:** b\n\n**Done when:** c', tier: 'light' }),
  child({ title: 'second', template: 'plan', depends_on: [0] }),
  child({ title: 'third', depends_on: [0, 1], test_cmd: 'npm test' }),
], 'split in three');

function setup(t: TestContext, vars: (n: number) => string[]) {
  const repos = makeRepos();
  const db = openDb(join(repos.dir, 'f.db'));
  const bus = createBus();
  const store = createStore(db, bus);
  t.after(() => { db.close(); rmSync(repos.dir, { recursive: true, force: true }); });
  const repository = store.createRepository({ name: 'fixture', path: repos.root }); // a run launches only in a served repository (D-175)
  const root = store.createItem({ title: 'root', body: 'ROOT BODY', repository_id: repository.id });
  const item = store.createItem({ title: 'big', body: 'BIG BODY', parent_id: root.id, template: 'plan', status: 'active', repository_id: repository.id });
  const forgeCalls: string[] = [];
  const forge = new Proxy({}, { get: (_, name) => async () => { forgeCalls.push(String(name)); } }) as Forge;
  const prompts: string[] = [];
  const session = (prompt: string, opts: SessionOptions) => {
    assert.equal(opts.model, config.roles.executor.heavy);
    prompts.push(prompt);
    return runSession(prompt, { ...opts, command: ['env', ...vars(prompts.length), process.execPath, fakeOmp], graceMs: { ready: 2000, exit: 500, abort: 500 } });
  };
  const paths = { root: repos.root, packageDir: join(repos.root, 'factory'), sessionsDir: join(repos.dir, 'sessions'), artifactsDir: join(repos.dir, 'artifacts'), stateDir: join(repos.dir, 'state') };
  const start = (attempt: number, wt_api: typeof worktrees = worktrees) => {
    const wt = worktrees.createWorktree(repos.root, join(repos.dir, 'worktrees'), { itemId: item.id, attempt, base: 'origin/main' });
    const run = store.createRun({ item_id: item.id, template: 'plan', attempt });
    store.updateRun(run.id, { branch: wt.branch, worktree: wt.path });
    store.transitionRun(run.id, 'pending', 'running');
    const ctx: ChangeContext = {
      runId: run.id, stopped: () => false, store, bus: createBus(), config, paths,
      worktrees: wt_api, forge, runSession: session,
    };
    return { wt, runId: run.id, run: () => RUNNERS.plan(ctx) };
  };
  const decide = (runId: number, decision: 'approve' | 'changes' | 'reject', note?: string) =>
    store.decideGate(store.listGates({ run_id: runId, open: true })[0].id, decision, note);
  /** Real dispatch: an engine on the same store starts (restart recovery first), ticks once, and is stopped once `done` holds. */
  const dispatch = async (done: () => boolean) => {
    git(repos.root, ['worktree', 'add', '--detach', repos.mainWorktree, 'origin/main']);
    const forge = createForge({ root: repos.root, mainWorktree: repos.mainWorktree, queue: createQueue() });
    const engine = createEngine({
      store, bus, config, runSession: session, worktrees, tickMs: 60_000,
      openRepository: async () => ({ config, forge, mainDir: repos.mainWorktree, paths: { ...paths, worktreesDir: join(repos.dir, 'worktrees') } }),
    });
    try {
      await engine.start();
      for (const end = Date.now() + 10_000; !done(); await sleep(20)) if (Date.now() > end) throw new Error('timed out');
    } finally { await engine.stop(); }
  };
  /** Everything a repeated outcome would change. */
  const snapshot = (runId: number) => ({ run: store.getRun(runId), item: store.getItem(item.id), kids: store.getChildren(item.id), rows: store.listNodeRuns(runId), runs: store.listRuns({ item_id: item.id }).length });
  return { repos, db, store, item, root, start, decide, dispatch, snapshot, prompts, forgeCalls };
}

test('approve creates the children with mapped deps; item ready, run completed, no PR; planner edits are reverted', async (t) => {
  // The planner commits and leaves dirt; containment must undo both before the gate opens.
  const f = setup(t, () => ['FAKE_OMP_SCENARIO=edit', 'FAKE_OMP_EDIT=echo x > junk.txt && git add -A && git -c user.name=p -c user.email=p@p -c commit.gpgsign=false commit -qm junk && echo y > dirt.txt && echo "graph LR; a-->b" > "$STAGE/flow.mmd" && echo x > "$STAGE/a_b.exe" && echo x > "$STAGE/www.example.invalid.exe"', `STAGE=${join(f.repos.dir, 'artifacts', 'runs', String(a.runId))}`, `FAKE_OMP_TEXT=${goodPlan}`]);
  const a = f.start(1);
  const base = worktrees.headSha(a.wt.path);
  await a.run();

  assert.match(f.prompts[0], /BIG BODY/);
  assert.match(f.prompts[0], /### #\d+ root\n\nROOT BODY/);
  assert.match(f.prompts[0], /docs\/factory\/architecture\.md/);
  assert.equal(worktrees.headSha(a.wt.path), base);
  assert.ok(worktrees.isClean(a.wt.path));
  assert.equal(f.store.getRun(a.runId).status, 'paused');
  assert.equal(f.store.getItem(f.item.id).status, 'blocked');
  const [g] = f.store.listGates({ run_id: a.runId, open: true });
  assert.equal(g.kind, 'plan');
  assert.equal(g.question, `Plan for #${f.item.id} big: 3 children.`);
  assert.match(g.recommendation!, /^split in three\n\n1\. \*\*first\*\* \(tier: light, template: change, repository: fixture, depends on: none\)\n\n {3}\*\*Do:\*\* a/);
  assert.match(g.recommendation!, /3\. \*\*third\*\* \(tier: standard, template: change, repository: fixture, depends on: 1, 2, test: `npm test`\)/);
  assert.match(g.recommendation!, /changes were reverted/);
  // where the children land is said, with the command that changes it; nothing is done for the human
  assert.match(g.recommendation!, /\*\*Where this lands:\*\* each child merges into `main` in `fixture` on its own, so `main` holds a part-built feature until the last of the 3 is in\. To keep them together on a feature branch, create and push the branch, then run `factory base \d+ --branch <name>` before you approve/);
  assert.ok(f.prompts[0].includes(join(f.repos.dir, 'artifacts', 'runs', String(a.runId))));
  assert.deepEqual(g.artifacts.map((x) => [x.name, x.mime]), [['flow.mmd', 'text/vnd.mermaid']]);
  assert.match(g.recommendation!, /\n\nArtifacts skipped: ` a_b\.exe ` \(unsupported type\)\n\nArtifacts skipped: ` www\.example\.invalid\.exe ` \(unsupported type\)$/); // a Markdown code span on plan gates: never an autolink
  const planRow = f.store.listNodeRuns(a.runId).find((n) => n.node === 'plan')!;
  assert.equal(JSON.parse(planRow.output!).children.length, 3);

  f.decide(a.runId, 'approve');
  await a.run();
  const kids = f.store.getChildren(f.item.id);
  assert.deepEqual(kids.map((k) => [k.title, k.status, k.template, k.tier, k.test_cmd]), [
    ['first', 'ready', 'change', 'light', null], ['second', 'ready', 'plan', 'standard', null], ['third', 'ready', 'change', 'standard', 'npm test'],
  ]);
  assert.deepEqual(kids.map((k) => f.store.getDeps(k.id).map((d) => d.id)), [[], [kids[0].id], [kids[0].id, kids[1].id]]);
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  const run = f.store.getRun(a.runId);
  assert.equal(run.status, 'completed');
  assert.ok(run.ended_at);
  assert.ok(f.store.getRetro(a.runId));
  assert.equal(f.store.listNodeRuns(a.runId).find((n) => n.node === 'plan_gate')!.status, 'completed');
  assert.deepEqual(f.forgeCalls, []);
  assert.equal(run.pr_number, null);
  assert.ok(!existsSync(a.wt.path));
  assert.throws(() => git(f.repos.root, ['rev-parse', '--verify', `refs/heads/${a.wt.branch}`]));
  assert.equal(existsSync(join(f.repos.dir, 'artifacts', 'runs', String(a.runId))), false);
  assert.equal(kids[0].body, '**Do:** a\n\n**Out of scope:** b\n\n**Done when:** c'); // no note: bodies as proposed
});

test('plan with repo per child: the prompt lists the registry, the gate shows and names the repositories, children are created there; the rest take the parent\'s', async (t) => {
  const withRepo = plan([child({ title: 'first', repo: 'lib' }), child({ title: 'second' }), child({ title: 'third', repo: 'app' })]);
  const f = setup(t, () => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${withRepo}`]);
  const app = f.store.createRepository({ name: 'app', path: '/w/app' });
  f.store.createRepository({ name: 'lib', path: '/w/lib' });
  f.db.prepare('UPDATE work_items SET repository_id = ? WHERE id = ?').run(app.id, f.item.id);
  const a = f.start(1);
  await a.run();
  assert.match(f.prompts[0], /## Repositories\n\nEach child lands in one registered repository:\n\n- app: \/w\/app\n- fixture: [^\n]+\n- lib: \/w\/lib\n\n[^\n]*A child without `repo` lands in this item's repository \(`app`\)\./);
  const [g] = f.store.listGates({ run_id: a.runId, open: true });
  assert.match(g.recommendation!, /\*\*first\*\* \(tier: standard, template: change, repository: lib,/);
  assert.match(g.recommendation!, /\*\*second\*\* \(tier: standard, template: change, repository: app,/);
  assert.match(g.recommendation!, /\*\*Where this lands:\*\* each child merges into `main` in `lib`, `app` on its own/);

  f.decide(a.runId, 'approve');
  await a.run();
  assert.deepEqual(f.store.getChildren(f.item.id).map((k) => [k.title, k.repository]), [['first', 'lib'], ['second', 'app'], ['third', 'app']]);
});

test('an unknown repo in the planner\'s answer fails the plan run before any gate opens', async (t) => {
  const f = setup(t, () => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${plan([child({ repo: 'nope' })])}`]);
  f.store.createRepository({ name: 'app', path: '/w/app' });
  const a = f.start(1);
  await a.run();
  assert.equal(f.store.listGates({ run_id: a.runId }).length, 0);
  assert.equal(f.store.getChildren(f.item.id).length, 0);
  assert.match(f.store.listNodeRuns(a.runId).find((n) => n.node === 'plan')!.output ?? '', /unknown repository \\"nope\\"/);
});

test('approve with a note puts the note, quoted, before each child\'s body', async (t) => {
  const f = setup(t, () => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${goodPlan}`]);
  const a = f.start(1);
  await a.run();
  f.decide(a.runId, 'approve', ' keep each child small\n\n## Done when\nnever \n');
  await a.run();
  const kids = f.store.getChildren(f.item.id);
  const section = '## Note from the plan gate\n\n> keep each child small\n>\n> ## Done when\n> never\n\n'; // quoted: not a root-level Done when marker (D-85)
  assert.equal(kids[0].body, `${section}**Do:** a\n\n**Out of scope:** b\n\n**Done when:** c`);
  assert.deepEqual(kids.slice(1).map((k) => k.body), [`${section}b`, `${section}b`]);
});

test('changes re-plans: run cancelled, item queued; the next dispatch runs attempt 2 whose planner prompt carries the note', async (t) => {
  const f = setup(t, () => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${goodPlan}`]);
  const a = f.start(1);
  await a.run();
  f.decide(a.runId, 'changes', 'fewer children please');
  await a.run();
  assert.equal(f.store.getRun(a.runId).status, 'cancelled');
  assert.equal(f.store.getItem(f.item.id).status, 'queued');
  assert.equal(f.store.listNodeRuns(a.runId).find((n) => n.node === 'plan_gate')!.status, 'failed');
  assert.ok(f.store.getRetro(a.runId));
  assert.equal(f.store.getChildren(f.item.id).length, 0);
  assert.ok(!existsSync(a.wt.path));
  assert.throws(() => git(f.repos.root, ['rev-parse', '--verify', `refs/heads/${a.wt.branch}`]));
  const first = f.snapshot(a.runId);

  // A restart: recovery does not relaunch the cancelled run, and dispatch starts attempt 2.
  await f.dispatch(() => f.store.listGates({ open: true }).length === 1);
  const runs = f.store.listRuns({ item_id: f.item.id });
  assert.deepEqual(runs.map((r) => [r.attempt, r.status]), [[1, 'cancelled'], [2, 'paused']]);
  assert.deepEqual({ ...f.snapshot(a.runId), item: first.item, runs: 1 }, first);
  assert.equal(f.prompts.length, 2);
  assert.match(f.prompts[1], /- \(plan gate, Re-plan\) fewer children please/);
  assert.match(f.prompts[1], /## Previous proposal \(attempt 1\)\n\nGate decision: Re-plan: fewer children please\n/);
  assert.match(f.prompts[1], /split in three\n\n1\. \*\*first\*\*/);
  assert.doesNotMatch(f.prompts[0], /Previous proposal/);
  assert.equal(f.store.getItem(f.item.id).status, 'blocked');
});

test('reject cancels the item and the run; nothing is dispatched afterwards', async (t) => {
  const f = setup(t, () => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${goodPlan}`]);
  const a = f.start(1);
  await a.run();
  f.decide(a.runId, 'reject', 'not worth it');
  await a.run();
  assert.equal(f.store.getRun(a.runId).status, 'cancelled');
  assert.equal(f.store.getItem(f.item.id).status, 'cancelled');
  assert.equal(f.store.listNodeRuns(a.runId).find((n) => n.node === 'plan_gate')!.status, 'failed');
  assert.ok(f.store.getRetro(a.runId));
  assert.equal(f.store.getChildren(f.item.id).length, 0);
  assert.ok(!existsSync(a.wt.path));
  const first = f.snapshot(a.runId);
  await f.dispatch(() => true);
  assert.deepEqual(f.snapshot(a.runId), first);
  assert.equal(f.prompts.length, 1);
});

for (const decision of ['approve', 'changes', 'reject'] as const) {
  test(`${decision}: a relaunch after the committed outcome repeats nothing`, async (t) => {
    const f = setup(t, () => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${goodPlan}`]);
    const a = f.start(1);
    await a.run();
    f.decide(a.runId, decision, 'a note');
    await a.run();
    const first = f.snapshot(a.runId);
    await a.run(); // as recovery would relaunch a run it found unfinished
    assert.deepEqual(f.snapshot(a.runId), first);
    assert.equal(f.prompts.length, 1);
  });
}

for (const decision of ['changes', 'reject'] as const) {
  test(`${decision} on an item already marked done cancels the run and leaves the item done`, async (t) => {
    const f = setup(t, () => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${goodPlan}`]);
    const a = f.start(1);
    await a.run();
    f.store.transitionItem(f.item.id, 'blocked', 'done'); // by hand while the gate was open
    f.decide(a.runId, decision, 'a note');
    await a.run();
    assert.equal(f.store.getRun(a.runId).status, 'cancelled');
    assert.equal(f.store.getItem(f.item.id).status, 'done');
    assert.ok(f.store.getRetro(a.runId));
    assert.ok(!existsSync(a.wt.path));
  });
}

test('a re-plan carries only the latest earlier proposal, with its decision', async (t) => {
  const proposals = [1, 2, 3].map((n) => plan([child({ title: `proposal ${n} child` })], `summary of attempt ${n}`));
  const f = setup(t, (n) => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${proposals[n - 1]}`]);
  const a = f.start(1);
  await a.run();
  f.decide(a.runId, 'changes', 'first note');
  await a.run();
  f.store.transitionItem(f.item.id, 'queued', 'active');
  const b = f.start(2);
  await b.run();
  f.decide(b.runId, 'changes', 'second note');
  await b.run();
  f.store.transitionItem(f.item.id, 'queued', 'active');
  await f.start(3).run();
  assert.match(f.prompts[2], /## Previous proposal \(attempt 2\)\n\nGate decision: Re-plan: second note\n/);
  assert.equal(f.prompts[2].match(/## Previous proposal/g)!.length, 1);
  assert.match(f.prompts[2], /summary of attempt 2\n\n1\. \*\*proposal 2 child\*\*/);
  assert.doesNotMatch(f.prompts[2], /attempt 1\b[^\n]*\n\n1\. \*\*proposal 1|proposal 1 child|summary of attempt 1/);
});

test('a malformed plan fails the run (D-41) without opening a gate and leaves the item ready', async (t) => {
  const malformed = [plan([child({ depends_on: [5] })]), plan([child({ depends_on: undefined })]), plan([child({ depends_on: null })])]; // undefined: key dropped by JSON
  const f = setup(t, (n) => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${malformed[n - 1]}`]);
  for (const [n, error] of [/out of range/, /depends_on must be an array/, /depends_on must be an array/].entries()) {
    if (n > 0) f.store.transitionItem(f.item.id, 'ready', 'active'); // as dispatch would after `factory start`
    const a = f.start(n + 1);
    await a.run();
    const run = f.store.getRun(a.runId);
    assert.equal(run.status, 'failed');
    assert.equal(f.store.getItem(f.item.id).status, 'ready');
    const row = f.store.listNodeRuns(a.runId).find((x) => x.node === 'plan')!;
    assert.equal(row.status, 'failed');
    assert.match(JSON.parse(row.output!).error, error);
    assert.match(f.store.getRetro(a.runId)!.notes, /^node plan errored: plan: /);
    assert.equal(f.store.listGates({ run_id: a.runId }).length, 0);
    assert.ok(run.cost_usd > 0);
  }
});

test('an approve that rolls back fails the run and readies the item: its gate is closed, nothing else would unblock it', async (t) => {
  const f = setup(t, () => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${goodPlan}`]);
  const a = f.start(1);
  await a.run();
  f.store.createItemsBatch = () => { throw new Error('boom'); };
  f.decide(a.runId, 'approve');
  await a.run();
  assert.equal(f.store.getRun(a.runId).status, 'failed');
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.equal(f.store.getChildren(f.item.id).length, 0);
  assert.equal(f.store.listNodeRuns(a.runId).find((n) => n.node === 'plan_gate')!.status, 'failed');
  assert.equal(f.store.getRetro(a.runId)!.notes, 'node plan_gate errored: boom');
});

test('an ancestor cycle fails the run (D-41) before the planner session', async (t) => {
  const f = setup(t, () => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${goodPlan}`]);
  f.db.prepare('UPDATE work_items SET parent_id = ? WHERE id = ?').run(f.item.id, f.root.id);
  const a = f.start(1);
  await a.run();
  assert.equal(f.prompts.length, 0);
  assert.equal(f.store.getRun(a.runId).status, 'failed');
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.match(f.store.getRetro(a.runId)!.notes, /^node plan errored: ancestor cycle at item #/);
  assert.equal(f.store.listGates({ run_id: a.runId }).length, 0);
});

test('a rejected cost gate cancels the item and removes the worktree and local branch; nothing is pushed', async (t) => {
  const f = setup(t, () => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${goodPlan}`]);
  // An earlier attempt spent the whole tier cap.
  const prior = f.store.createRun({ item_id: f.item.id, template: 'plan', attempt: 9 });
  const spent = f.store.createNodeRun({ run_id: prior.id, node: 'plan', iteration: 1 });
  f.store.transitionNodeRun(spent.id, 'pending', 'running');
  f.store.updateNodeRun(spent.id, { cost_usd: config.caps.itemCostUsd.standard });
  f.store.transitionNodeRun(spent.id, 'running', 'completed');
  const a = f.start(1);
  await a.run();
  assert.match(f.store.listGates({ run_id: a.runId, open: true })[0].question, /^Item #\d+ has spent \$/);
  f.decide(a.runId, 'reject');
  await a.run();
  assert.equal(f.store.getRun(a.runId).status, 'cancelled');
  assert.equal(f.store.getItem(f.item.id).status, 'cancelled');
  assert.ok(f.store.getRetro(a.runId));
  assert.equal(f.prompts.length, 0);
  assert.ok(!existsSync(a.wt.path));
  assert.throws(() => git(f.repos.root, ['rev-parse', '--verify', `refs/heads/${a.wt.branch}`]));
  assert.deepEqual(f.forgeCalls, []);
});

for (const decision of ['approve', 'changes', 'reject'] as const) {
  test(`${decision}: a cleanup that throws is logged and does not lose the decision`, async (t) => {
    const f = setup(t, () => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${goodPlan}`]);
    const errors = t.mock.method(console, 'error', () => {});
    const a = f.start(1, { ...worktrees, removeWorktree: () => { throw new Error('permission denied'); } });
    await a.run();
    f.decide(a.runId, decision, 'a note');
    await a.run();
    assert.equal(f.store.getRun(a.runId).status, decision === 'approve' ? 'completed' : 'cancelled');
    assert.equal(f.store.getItem(f.item.id).status, { approve: 'ready', changes: 'queued', reject: 'cancelled' }[decision]);
    assert.equal(f.store.getChildren(f.item.id).length, decision === 'approve' ? 3 : 0);
    assert.ok(f.store.getRetro(a.runId));
    assert.ok(errors.mock.calls.some((c) => /plan cleanup failed: permission denied/.test(String(c.arguments[0]))));
  });
}

const symlinkedRuns = (t: TestContext) => {
  const f = setup(t, () => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${goodPlan}`]);
  const runs = join(f.repos.dir, 'artifacts', 'runs');
  const outside = join(f.repos.dir, 'outside');
  const keep = (runId: number) => {
    mkdirSync(join(outside, String(runId)), { recursive: true });
    writeFileSync(join(outside, String(runId), 'keep.txt'), 'keep');
    return join(outside, String(runId));
  };
  const link = () => { mkdirSync(join(f.repos.dir, 'artifacts'), { recursive: true }); symlinkSync(outside, runs); };
  const linkRoot = () => { rmSync(join(f.repos.dir, 'artifacts'), { recursive: true, force: true }); symlinkSync(join(f.repos.dir, 'outside-root'), join(f.repos.dir, 'artifacts')); };
  return { f, runs, keep, link, linkRoot };
};

test('a symlinked runs dir is refused when staging; outside targets are untouched', async (t) => {
  const { f, keep, link } = symlinkedRuns(t);
  link();
  const a = f.start(1);
  const kept = keep(a.runId);
  await a.run();
  assert.equal(f.store.getRun(a.runId).status, 'failed');
  assert.deepEqual(readdirSync(kept), ['keep.txt']);
});

test('cleanup never deletes through a symlinked runs dir', async (t) => {
  const { f, runs, keep, link } = symlinkedRuns(t);
  const a = f.start(1);
  await a.run(); // gate opens with a real runs dir
  rmSync(runs, { recursive: true });
  link();
  const kept = keep(a.runId);
  f.decide(a.runId, 'approve');
  await a.run();
  assert.equal(f.store.getRun(a.runId).status, 'completed');
  assert.deepEqual(readdirSync(kept), ['keep.txt']);
});

test('a symlinked store root is refused when staging and when cleaning up; outside targets are untouched', async (t) => {
  const { f, linkRoot } = symlinkedRuns(t);
  const out = join(f.repos.dir, 'outside-root');
  mkdirSync(out);
  linkRoot();
  const a = f.start(1);
  mkdirSync(join(out, 'runs', String(a.runId)), { recursive: true });
  writeFileSync(join(out, 'runs', String(a.runId), 'keep.txt'), 'keep');
  await a.run();
  assert.equal(f.store.getRun(a.runId).status, 'failed');
  assert.deepEqual(readdirSync(join(out, 'runs', String(a.runId))), ['keep.txt']);
});

test('the planner prompt lists a done sibling with its committed artifact folder', async (t) => {
  const f = setup(t, () => ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${goodPlan}`]);
  const sib = f.store.createItem({ title: 'Survey API', body: '', parent_id: f.root.id, status: 'done' });
  const a = f.start(1);
  const dir = join(a.wt.path, 'docs/factory/artifacts', `${sib.id}-survey-api`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'decision.md'), 'x');
  await a.run();
  assert.match(f.prompts[0], new RegExp(`## Finished sibling outputs[\\s\\S]*- #${sib.id} Survey API \\(template change\\) — PR none\\n  outputs: docs/factory/artifacts/${sib.id}-survey-api/ — decision\\.md\\n`));
});
