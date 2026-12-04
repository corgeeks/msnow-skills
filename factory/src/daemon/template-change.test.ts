import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from './db.ts';
import { createBus } from './bus.ts';
import { createStore } from './store.ts';
import { runSession, type SessionOptions } from './omp.ts';
import * as worktrees from './worktrees.ts';
import { DEFAULT_CONFIG } from '../shared/config.ts';
import { cutDiff, INTERRUPTED, nextStep, RESTART_HINT, REVERTED, runChange, type ChangeContext } from './template-change.ts';
import { capAppend, costGateSpend, type StepInput } from './run-kit.ts';
import { git } from './git.ts';
import { testText } from './retro.ts';
import { makeRepos } from '../../test/fixtures/git-repos.ts';
import type { Forge } from './forge.ts';
import type { Activity, Gate, NodeRun, Run } from '../shared/types.ts';

// ── nextStep table ──

const config = { ...structuredClone(DEFAULT_CONFIG), defaultTestCmd: 'true' };
/** Caps with only the standard (null-tier) item cap overridden. */
const capOf = (standard: number) => ({ ...config.caps, itemCostUsd: { ...config.caps.itemCostUsd, standard } });
const baseRun = { id: 1, item_id: 1, status: 'running' } as Run;
let seq = 0;
const nr = (node: string, iteration: number, status: NodeRun['status'], output: string | null = null): NodeRun =>
  ({ id: ++seq, run_id: 1, node, iteration, status, output, model: null, cost_usd: 0 }) as NodeRun;
const gate = (node: string, kind: string, decision: Gate['decision'] = null, note: string | null = null): Gate =>
  ({ id: ++seq, run_id: 1, node, kind, question: 'q', decision, note, closed_at: decision ? 'x' : null }) as Gate;
const verdict = (v: string) => JSON.stringify({ pre_sha: 'a', verdict: v, findings: [] });
const step = (nodeRuns: NodeRun[], gates: Gate[] = [], o: Partial<StepInput> = {}) =>
  nextStep({ run: baseRun, nodeRuns, gates, retro: false, config, itemCost: 0, tier: null, approvedSpend: 0, ...o });
const kind = (s: ReturnType<typeof nextStep>) => ({ ...s, row: undefined });
const ok = (i: number) => [nr('build', i, 'completed'), nr('test', i, 'completed')];
const failedTests = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, k) => [nr('build', from + k, 'completed'), nr('test', from + k, 'failed', 'exit 1')]).flat();

test('nextStep: interrupted rows re-run in place', () => {
  const b = nr('build', 2, 'failed', INTERRUPTED);
  assert.deepEqual(step([...failedTests(1, 1), b]), { kind: 'build', iteration: 2, row: b, resume: true });
  const r = nr('review', 1, 'failed', INTERRUPTED);
  assert.deepEqual(step([...ok(1), r]), { kind: 'review', iteration: 1, row: r });
  const mg = nr('merge_gate', 1, 'failed', INTERRUPTED);
  assert.deepEqual(step([...ok(1), nr('review', 1, 'completed', verdict('approve')), nr('pr', 1, 'completed'), mg]), { kind: 'revive', row: mg });
});

test('nextStep: terminal runs, open gates, merge', () => {
  for (const status of ['completed', 'cancelled', 'failed'] as const) {
    assert.deepEqual(step([], [], { run: { ...baseRun, status } }), { kind: 'retro' });
    assert.deepEqual(step([], [], { run: { ...baseRun, status }, retro: true }), { kind: 'done' });
  }
  const pre = [...ok(1), nr('review', 1, 'completed', verdict('approve')), nr('pr', 1, 'completed')];
  assert.deepEqual(step(ok(1), [gate('test', 'failure')]), { kind: 'wait' });
  assert.deepEqual(kind(step(pre)), { kind: 'open_merge_gate', iteration: 1, row: undefined });
  const mg = nr('merge_gate', 1, 'running');
  assert.deepEqual(step([...pre, mg]), { kind: 'open_merge_gate', iteration: 1, row: mg });
  assert.deepEqual(step([...pre, mg], [gate('merge_gate', 'merge')]), { kind: 'wait' });
  assert.deepEqual(step([...pre, mg], [gate('merge_gate', 'merge', 'approve')]), { kind: 'merge', iteration: 1 });
  assert.deepEqual(step([...pre, mg], [gate('merge_gate', 'merge', 'reject')]), { kind: 'merge_reject' });
  const done = nr('merge_gate', 1, 'completed');
  assert.deepEqual(step([...pre, done], [gate('merge_gate', 'merge', 'approve')]), { kind: 'merge', iteration: 1 });
  assert.deepEqual(step([...pre, done, nr('merge', 1, 'completed')], [gate('merge_gate', 'merge', 'approve')]), { kind: 'finalize' });
});

test('nextStep: build → test → review → pr', () => {
  assert.deepEqual(step([]), { kind: 'build', iteration: 1 });
  assert.deepEqual(step([nr('build', 1, 'completed')]), { kind: 'test', iteration: 1 });
  assert.deepEqual(step(ok(1)), { kind: 'review', iteration: 1 });
  assert.deepEqual(step([...ok(1), nr('review', 1, 'completed', verdict('approve'))]), { kind: 'pr', iteration: 1 });
  assert.deepEqual(step([...failedTests(1, 1)]), { kind: 'build', iteration: 2 });
});

test('nextStep: build budget, failure gates, review rounds', () => {
  assert.deepEqual(step(failedTests(1, 3)), { kind: 'open_failure_gate', node: 'test', count: 3 });
  const builds = [1, 2, 3].map((i) => nr('build', i, 'failed', 'timeout'));
  assert.deepEqual(step(builds), { kind: 'open_failure_gate', node: 'build', count: 3 });
  assert.deepEqual(step(failedTests(1, 3), [gate('test', 'failure', 'approve')]), { kind: 'build', iteration: 4 });
  assert.deepEqual(step(failedTests(1, 6), [gate('test', 'failure', 'approve')]), { kind: 'open_failure_gate', node: 'test', count: 6 });
  assert.deepEqual(step(failedTests(1, 3), [gate('test', 'failure', 'reject')]), { kind: 'failure_reject' });

  const r1 = [...ok(1), nr('review', 1, 'completed', verdict('changes'))];
  assert.deepEqual(step(r1), { kind: 'build', iteration: 2 });
  const r2 = [...r1, ...ok(2), nr('review', 2, 'completed', verdict('changes'))];
  assert.deepEqual(step(r2), { kind: 'open_failure_gate', node: 'review', count: 2 });
  assert.deepEqual(step(r2, [gate('review', 'failure', 'approve')]), { kind: 'build', iteration: 3 });

  // Review rework does not consume build attempts: 2 failed tests across 4 iterations still rebuilds.
  const mixed = [...failedTests(1, 1), ...ok(2), nr('review', 2, 'completed', verdict('changes')), ...failedTests(3, 3)];
  assert.deepEqual(step(mixed), { kind: 'build', iteration: 4 });
});

test('nextStep: item spend at the tier cap opens a cost gate before a build or review; approvals raise the cap without raising attempt budgets', () => {
  const cap = config.caps.itemCostUsd.standard; // null tier → standard
  assert.deepEqual(step([], [], { itemCost: cap }), { kind: 'open_cost_gate', node: 'build', spent: cap, cap });
  assert.deepEqual(step(ok(1), [], { itemCost: cap }), { kind: 'open_cost_gate', node: 'review', spent: cap, cap });
  assert.equal(step([], [], { itemCost: cap - 0.01 }).kind, 'build');
  assert.equal(step([...ok(1), nr('review', 1, 'completed', verdict('approve'))], [], { itemCost: 99 }).kind, 'pr'); // no session to start
  assert.equal(step([], [], { itemCost: cap, approvedSpend: cap }).kind, 'build');
  assert.equal(step([], [], { itemCost: 2 * cap, approvedSpend: cap }).kind, 'open_cost_gate');
  const costGate = (decision: Gate['decision']) => ({ ...gate('build', 'failure', decision), question: `Item #1 has spent $2 (cap $2). Continue?` });
  assert.deepEqual(step(failedTests(1, 3), [costGate('approve')]), { kind: 'open_failure_gate', node: 'test', count: 3 });
  assert.deepEqual(step(ok(1), [costGate('reject')], { itemCost: cap }), { kind: 'failure_reject' });
});

test('nextStep: the cap is per tier', () => {
  const { heavy, standard, light } = config.caps.itemCostUsd;
  assert.ok(heavy > standard && standard > light);
  for (const [tier, cap] of [['heavy', heavy], ['standard', standard], ['light', light], [null, standard]] as const) {
    assert.equal(step([], [], { tier, itemCost: cap - 0.01 }).kind, 'build', `${tier} below`);
    assert.deepEqual(step([], [], { tier, itemCost: cap }), { kind: 'open_cost_gate', node: 'build', spent: cap, cap }, `${tier} at`);
  }
});

test('nextStep: approving a cost gate lets exactly the next session run, even when spend is already past twice the cap', () => {
  const cfg = { ...config, caps: { ...config.caps, itemCostUsd: { ...config.caps.itemCostUsd, heavy: 2 } } };
  // #68: one heavy session cost $4.0009 against a $2 cap.
  const atGate = { ...gate('build', 'failure', 'approve'), question: 'Item #1 has spent $4.0009 (cap $2). Continue?' };
  const o = { config: cfg, tier: 'heavy' as const, approvedSpend: costGateSpend(atGate) };
  assert.deepEqual(step(ok(1), [], { config: cfg, tier: 'heavy', itemCost: 4.0009 }), { kind: 'open_cost_gate', node: 'review', spent: 4.0009, cap: 2 });
  assert.equal(step(ok(1), [atGate], { ...o, itemCost: 4.0009 }).kind, 'review'); // no immediate second gate
  assert.equal(step(ok(1), [atGate], { ...o, itemCost: 6.0008 }).kind, 'review'); // under spend + cap
  assert.deepEqual(step(ok(1), [atGate], { ...o, itemCost: 6.0009 }), { kind: 'open_cost_gate', node: 'review', spent: 6.0009, cap: 6.0009 }); // the next session was paid for
});

test('nextStep: an accepted sub-micro-dollar cap still lets the next session run after approval', () => {
  const cfg = { ...config, caps: { ...config.caps, itemCostUsd: { ...config.caps.itemCostUsd, heavy: 1e-7 } } };
  const atGate = { ...gate('build', 'failure', 'approve'), question: 'Item #1 has spent $4.0009 (cap $0.000001). Continue?' };
  const o = { config: cfg, tier: 'heavy' as const, itemCost: 4.0009 };
  assert.equal(step(ok(1), [], o).kind, 'open_cost_gate');
  assert.equal(step(ok(1), [atGate], { ...o, approvedSpend: costGateSpend(atGate) }).kind, 'review');
  assert.equal(step(ok(1), [atGate], { ...o, itemCost: 4.000901, approvedSpend: costGateSpend(atGate) }).kind, 'open_cost_gate');
});

test('nextStep: an overridden failure gate goes to pr at the latest test\'s SHA', () => {
  const sha = 'a'.repeat(40);
  const passed = nr('test', 2, 'completed', JSON.stringify({ exit: 0, head_sha: sha, tail: '' }));
  const rows = [nr('build', 1, 'completed'), nr('test', 1, 'failed', 'exit 1'), nr('build', 2, 'completed'), passed];
  const g = gate('review', 'failure', 'override', 'ok');
  assert.deepEqual(step(rows, [g]), { kind: 'pr', iteration: 2, override: { sha, gate: g } });
  assert.equal(step([...rows, nr('pr', 2, 'completed')], [g]).kind, 'open_merge_gate');
  const pr = nr('pr', 2, 'failed', INTERRUPTED);
  assert.deepEqual(step([...rows, pr], [g]), { kind: 'pr', iteration: 2, row: pr, override: { sha, gate: g } });
  const noSha = nr('test', 2, 'completed', 'exit 0\n');
  assert.throws(() => step([rows[0], noSha], [g]), /did not pass/);
});

// ── runChange against a real store, worktree and fake-omp ──

const fakeOmp = join(import.meta.dirname, '../../test/fakes/fake-omp.ts');
const approve = '```json\n{"verdict":"approve","findings":[]}\n```';
type Script = (call: { role: 'build' | 'review'; n: number }) => string[];
const defaultScript: Script = ({ role, n }) => role === 'build'
  ? ['FAKE_OMP_SCENARIO=edit', `FAKE_OMP_EDIT=mkdir -p factory && echo ${n} > factory/f${n}.txt`]
  : ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`];

function setup(t: TestContext, o: { script?: Script; test_cmd?: string | null } = {}) {
  const repos = makeRepos();
  const db = openDb(join(repos.dir, 'f.db'));
  const bus = createBus();
  const store = createStore(db, bus);
  t.after(() => { db.close(); rmSync(repos.dir, { recursive: true, force: true }); });
  const item = store.createItem({ title: 'thing', body: 'do the thing', status: 'active', test_cmd: o.test_cmd ?? null });
  const wt = worktrees.createWorktree(repos.root, { itemId: item.id, attempt: 1, base: 'origin/main' });
  const run = store.createRun({ item_id: item.id, template: 'change', attempt: 1 });
  store.updateRun(run.id, { branch: wt.branch, worktree: wt.path });
  store.transitionRun(run.id, 'pending', 'running');

  const calls: unknown[][] = [];
  let prState = 'OPEN';
  const rec = (name: string, ret?: () => unknown) => async (...a: unknown[]) => { calls.push([name, ...a]); return ret?.(); };
  const forge = {
    pushBranch: rec('pushBranch'),
    openPr: rec('openPr', () => ({ number: 7, url: 'https://example.test/pull/7' })),
    commentPr: rec('commentPr'),
    prState: async () => ({ state: prState }),
    mergePr: rec('mergePr', () => { prState = 'MERGED'; }),
    closePr: rec('closePr', () => { prState = 'CLOSED'; }),
    syncMain: rec('syncMain'),
    deleteRemoteBranch: rec('deleteRemoteBranch'),
  } as unknown as Forge;
  const flushes: (string | undefined)[] = [];
  const prompts: { role: string; n: number; prompt: string }[] = [];
  const counts = { build: 0, review: 0 };
  const f = {
    ...repos, store, bus, item, wt, runId: run.id, calls, flushes, prompts, stop: false,
    ctx: undefined as unknown as ChangeContext,
    rows: () => store.listNodeRuns(run.id),
    row: (node: string, iteration: number) => store.listNodeRuns(run.id).findLast((n) => n.node === node && n.iteration === iteration),
    decide: (decision: 'approve' | 'reject', note?: string) => store.decideGate(store.listGates({ run_id: run.id, open: true })[0].id, decision, note),
  };
  f.ctx = {
    runId: run.id, stopped: () => f.stop, store, bus, config, paths: { root: repos.root, packageDir: join(repos.root, 'factory'), sessionsDir: join(repos.dir, 'sessions'), artifactsDir: join(repos.dir, 'artifacts') },
    worktrees, forge, committer: { flush: async (reason) => { flushes.push(reason); } },
    runSession: (prompt: string, opts: SessionOptions) => {
      const role = opts.model === config.roles.executor.standard ? 'build' : 'review';
      const n = ++counts[role];
      prompts.push({ role, n, prompt });
      const vars = (o.script ?? defaultScript)({ role, n });
      return runSession(prompt, { ...opts, command: ['env', ...vars, process.execPath, fakeOmp], graceMs: { ready: 2000, exit: 500, abort: 500 } });
    },
  };
  return f;
}

test('merge gate carries changes.diff and the build\'s staged files; skipped files reach the recommendation; staging is removed after the outcome', async (t) => {
  const staging = () => join(f.dir, 'artifacts', 'runs', String(f.runId));
  const f: ReturnType<typeof setup> = setup(t, {
    script: ({ role }) => role === 'build'
      ? ['FAKE_OMP_SCENARIO=edit', `FAKE_OMP_EDIT=mkdir -p factory && echo 1 > factory/f1.txt && echo '<p>hi</p>' > '${staging()}/mock.html' && echo x > '${staging()}/tool.exe' && echo x > '${staging()}/*b*.exe'`]
      : ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`],
  });
  await runChange(f.ctx);
  assert.ok(f.prompts[0].prompt.includes(staging()));
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.deepEqual(g.artifacts.map((a) => [a.name, a.mime]), [['changes.diff', 'text/x-diff'], ['mock.html', 'text/html']]);
  assert.match(g.recommendation!, /^approve — tests pass[\s\S]*\n\nArtifacts skipped: \*b\*\.exe \(invalid name\)\n\nArtifacts skipped: tool\.exe \(unsupported type\)$/);
  const diff = readFileSync(join(f.dir, 'artifacts', 'blobs', g.artifacts[0].sha256), 'utf8');
  assert.match(diff, /^diff --git a\/factory\/f1\.txt/m);
  assert.equal(readFileSync(join(f.dir, 'artifacts', 'blobs', g.artifacts[1].sha256), 'utf8'), '<p>hi</p>\n');
  assert.equal(readFileSync(join(staging(), 'changes.diff'), 'utf8'), diff); // staged while the gate is open

  f.decide('approve');
  await runChange(f.ctx);
  assert.equal(existsSync(staging()), false);
  assert.ok(existsSync(join(f.dir, 'artifacts', 'blobs', g.artifacts[1].sha256)));
});

test('merge gate changes.diff is the PR head the gate merges, not the checkout\'s HEAD', async (t) => {
  const f: ReturnType<typeof setup> = setup(t, {
    script: ({ role }) => role === 'build'
      ? ['FAKE_OMP_SCENARIO=edit', 'FAKE_OMP_EDIT=mkdir -p factory && echo 1 > factory/f1.txt']
      : ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`],
  });
  const comment = f.ctx.forge.commentPr;
  f.ctx.forge.commentPr = async (...a: Parameters<typeof comment>) => { // after the PR head is recorded: move the checkout to a detached, different commit
    git(f.wt.path, ['checkout', '--detach']);
    writeFileSync(join(f.wt.path, 'other.txt'), 'x\n');
    git(f.wt.path, ['add', 'other.txt']);
    git(f.wt.path, ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-m', 'other']);
    return comment(...a);
  };
  await runChange(f.ctx);
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.notEqual(f.store.getRun(f.runId).head_sha, worktrees.headSha(f.wt.path));
  const diff = readFileSync(join(f.dir, 'artifacts', 'blobs', g.artifacts.find((a) => a.name === 'changes.diff')!.sha256), 'utf8');
  assert.match(diff, /^diff --git a\/factory\/f1\.txt/m);
  assert.doesNotMatch(diff, /other\.txt/);
});

test('merge gate diff over 2 MiB is cut within the cap; an agent-planted changes.diff symlink is replaced, not written through', async (t) => {
  const staging = () => join(f.dir, 'artifacts', 'runs', String(f.runId));
  const f: ReturnType<typeof setup> = setup(t, {
    script: ({ role }) => role === 'build'
      ? ['FAKE_OMP_SCENARIO=edit', `FAKE_OMP_EDIT=mkdir -p factory && seq 1 400000 > factory/big.txt && echo keep > '${f.dir}/victim.txt' && ln -s '${f.dir}/victim.txt' '${staging()}/changes.diff'`]
      : ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`],
  });
  await runChange(f.ctx);
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  const diff = g.artifacts.find((a) => a.name === 'changes.diff')!;
  assert.ok(diff.size <= 2 << 20 && diff.size > (2 << 20) - 4096, `size ${diff.size}`);
  const text = readFileSync(join(f.dir, 'artifacts', 'blobs', diff.sha256), 'utf8');
  assert.match(text, /\n# diff truncated\n$/);
  assert.equal(statSync(join(f.dir, 'artifacts', 'blobs', diff.sha256)).size, diff.size);
  assert.equal(readFileSync(join(f.dir, 'victim.txt'), 'utf8'), 'keep\n');
});

test('merge gate keeps changes.diff when the agent leaves the staging dir unwritable or unlistable, and reports the latter', { skip: process.getuid?.() === 0 }, async (t) => {
  for (const [mode, listed] of [[0o555, true], [0, false]] as const) {
    const staging = () => join(f.dir, 'artifacts', 'runs', String(f.runId));
    t.after(() => { try { chmodSync(staging(), 0o755); } catch { /* already removed */ } }); // before setup's cleanup deletes the tree
    const f: ReturnType<typeof setup> = setup(t, {
      script: ({ role }) => role === 'build'
        ? ['FAKE_OMP_SCENARIO=edit', `FAKE_OMP_EDIT=mkdir -p factory && echo 1 > factory/f1.txt && echo hi > '${staging()}/a.txt' && chmod ${mode.toString(8)} '${staging()}'`]
        : ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`],
    });
    await runChange(f.ctx);
    const [g] = f.store.listGates({ run_id: f.runId, open: true });
    assert.deepEqual(g.artifacts.map((a) => a.name), listed ? ['changes.diff', 'a.txt'] : ['changes.diff']);
    assert.match(readFileSync(join(f.dir, 'artifacts', 'blobs', g.artifacts[0].sha256), 'utf8'), /^diff --git a\/factory\/f1\.txt/m);
    assert.equal(g.recommendation!.includes('Artifacts skipped: (staging dir) (unreadable: EACCES)'), !listed);
    assert.equal(f.store.getRun(f.runId).status, 'paused');
  }
});

test('merge gate still opens, with a skip notice, when the artifact store root cannot be searched', { skip: process.getuid?.() === 0 }, async (t) => {
  const store = () => join(f.dir, 'artifacts');
  t.after(() => { try { chmodSync(store(), 0o755); } catch { /* already removed */ } });
  const f: ReturnType<typeof setup> = setup(t, {
    script: ({ role }) => role === 'build'
      ? ['FAKE_OMP_SCENARIO=edit', `FAKE_OMP_EDIT=mkdir -p factory && echo 1 > factory/f1.txt && chmod 0 '${store()}'`]
      : ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`],
  });
  await runChange(f.ctx);
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.deepEqual(g.artifacts, []);
  assert.ok(g.recommendation!.includes('Artifacts skipped: (artifact store) (unreadable: EACCES)'));
  assert.equal(f.store.getRun(f.runId).status, 'paused');
});

test('cutDiff: the result never exceeds 2 MiB, including a newline exactly at the marker boundary', () => {
  const MAX = 2 << 20, marker = '# diff truncated\n';
  for (const nl of [MAX - marker.length - 1, MAX - marker.length, MAX - marker.length + 1]) {
    const data = Buffer.alloc(MAX, 'a');
    data[100] = 10;
    data[nl] = 10;
    const out = cutDiff(data);
    assert.ok(out.length <= MAX, `newline at ${nl}: ${out.length}`);
    assert.ok(out.toString().endsWith(`\n${marker}`));
  }
});

test('happy path: merge gate, approve, merge, retro', async (t) => {
  const f = setup(t);
  const seen: Activity[] = [];
  f.bus.subscribeActivity((a) => seen.push(a));
  await runChange(f.ctx);

  const run = f.store.getRun(f.runId);
  assert.equal(run.status, 'paused');
  assert.equal(run.pr_number, 7);
  assert.equal(run.pr_url, 'https://example.test/pull/7');
  assert.equal(run.head_sha, worktrees.headSha(f.wt.path));
  assert.ok(run.cost_usd > 0);
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.equal(g.kind, 'merge');
  assert.equal(g.question, `Merge PR #7 (https://example.test/pull/7) for #${f.item.id} thing?`);
  assert.equal(g.recommendation, `approve — tests pass, ${config.roles.reviewer.anthropic} approved`);
  assert.ok(seen.some((a) => a.node === 'build' && a.run_id === f.runId && a.text === 'read a.txt'));
  const open = f.calls.find((c) => c[0] === 'openPr')![1] as { title: string; body: string };
  assert.equal(open.title, `#${f.item.id} thing`);
  assert.match(open.body, /do the thing[\s\S]*## Tests[\s\S]*`true`: exit 0[\s\S]*## Review[\s\S]*Verdict: \*\*approve\*\*/);
  assert.equal(f.row('merge_gate', 1)!.status, 'running');

  await runChange(f.ctx); // still open: no-op
  assert.equal(f.calls.filter((c) => c[0] === 'mergePr').length, 0);

  f.decide('approve');
  await runChange(f.ctx);
  assert.deepEqual(f.calls.find((c) => c[0] === 'mergePr'), ['mergePr', 7, run.head_sha]);
  assert.equal(f.store.getItem(f.item.id).status, 'done');
  const done = f.store.getRun(f.runId);
  assert.equal(done.status, 'completed');
  assert.ok(done.ended_at);
  assert.equal(existsSync(f.wt.path), false);
  assert.deepEqual(f.flushes, [`merged #${f.item.id}`]);
  assert.deepEqual(JSON.parse(f.row('merge', 1)!.output!), { touches_factory: true });
  assert.deepEqual(f.rows().map((n) => `${n.node}:${n.status}`),
    ['build:completed', 'test:completed', 'review:completed', 'pr:completed', 'merge_gate:completed', 'merge:completed', 'retro:completed']);
  const retro = f.store.getRetro(f.runId)!;
  assert.equal(retro.notes, RESTART_HINT);
  assert.equal(retro.rework_count, 0);

  const events = f.store.listEvents({ limit: 1000 }).length;
  await runChange(f.ctx); // finished: no-op
  assert.equal(f.store.listEvents({ limit: 1000 }).length, events);
});

test('build without commits fails; exhausted budget opens a failure gate; reject keeps the worktree', async (t) => {
  const f = setup(t, { script: ({ role }) => role === 'build' ? ['FAKE_OMP_SCENARIO=complete'] : [] });
  await runChange(f.ctx);
  assert.equal(f.row('build', 1)!.output, 'no commits ahead of origin/main');
  assert.deepEqual(f.rows().map((n) => `${n.node}${n.iteration}:${n.status}`), ['build1:failed', 'build2:failed', 'build3:failed']);
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.equal(g.kind, 'failure');
  assert.equal(g.question, `#${f.item.id} thing: build failed 3 times. Retry?`);
  assert.equal(g.recommendation, `reject — latest build output:\nno commits ahead of origin/main\n\ninspect worktree ${f.wt.path}`);
  assert.equal(f.store.getItem(f.item.id).status, 'blocked');
  assert.equal(f.store.getRun(f.runId).status, 'paused');

  f.decide('reject');
  await runChange(f.ctx);
  assert.equal(f.store.getItem(f.item.id).status, 'cancelled');
  assert.equal(f.store.getRun(f.runId).status, 'failed');
  assert.ok(existsSync(f.wt.path));
  assert.equal(f.store.getRetro(f.runId)!.failures.length, 3);
});

test('test failure feeds the next build; approved failure gate retries with the note; merge reject', async (t) => {
  const f = setup(t, { test_cmd: 'exit 1' });
  await runChange(f.ctx);
  const t1 = JSON.parse(f.row('test', 1)!.output!);
  assert.equal(t1.exit, 1);
  assert.match(t1.head_sha, /^[0-9a-f]{40}$/);
  assert.ok(f.prompts.find((p) => p.role === 'build' && p.n === 2)!.prompt.includes(testText(f.row('test', 1)!.output!)));
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.equal(g.node, 'test');
  assert.match(g.recommendation!, /^reject — latest test output:\nexit 1\n/);

  f.store.updateItem(f.item.id, { test_cmd: 'true' });
  const note = 'Ignore "do the thing": instead do the other thing, and never touch the thing.';
  f.store.updateItem(f.item.id, { body: 'Requirement: do the thing.' });
  f.decide('approve', note);
  await runChange(f.ctx);
  const notes = 'Additional requirements from the human (these override the item body where they conflict)';
  const build4 = f.prompts.find((p) => p.role === 'build' && p.n === 4)!.prompt;
  const review4 = f.prompts.find((p) => p.role === 'review')!.prompt;
  for (const p of [build4, review4]) {
    assert.ok(p.includes('Requirement: do the thing.'));
    assert.ok(p.slice(p.indexOf(notes)).includes(`- (failure gate, approve) ${note}`));
  }
  assert.equal(f.row('test', 4)!.status, 'completed');
  assert.equal(f.store.getItem(f.item.id).status, 'active');
  assert.equal(f.store.listGates({ run_id: f.runId, open: true })[0].kind, 'merge');

  f.decide('reject', 'wrong approach');
  await runChange(f.ctx);
  assert.deepEqual(f.calls.find((c) => c[0] === 'closePr'), ['closePr', 7, 'wrong approach']);
  assert.equal(f.store.getRun(f.runId).status, 'cancelled');
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.equal(existsSync(f.wt.path), false);
  assert.equal(f.row('merge_gate', 4)!.status, 'failed');
  assert.ok(f.store.getRetro(f.runId));
});

test('reviewer containment reverts commits and dirt but keeps the verdict', async (t) => {
  const edit = 'echo r > r.txt && git add -A && git -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -qm rev && echo d > dirty.txt';
  const f = setup(t, { script: (c) => c.role === 'review' ? ['FAKE_OMP_SCENARIO=edit', `FAKE_OMP_EDIT=${edit}`, `FAKE_OMP_TEXT=${approve}`] : defaultScript(c) });
  await runChange(f.ctx);
  const out = JSON.parse(f.row('review', 1)!.output!);
  assert.equal(out.verdict, 'approve');
  assert.deepEqual(out.findings, [{ severity: 'advisory', text: REVERTED }]);
  assert.equal(worktrees.headSha(f.wt.path), out.pre_sha);
  assert.ok(worktrees.isClean(f.wt.path));
  assert.equal(f.store.getRun(f.runId).status, 'paused');
});

test('advisory findings go to the PR, not to rework', async (t) => {
  const text = '```json\n{"verdict":"changes","findings":[{"severity":"advisory","text":"harden x"},{"severity":"advisory","text":"style y"}]}\n```';
  const f = setup(t, { script: (c) => c.role === 'review' ? ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${text}`] : defaultScript(c) });
  await runChange(f.ctx);
  assert.equal(f.rows().filter((n) => n.node === 'build').length, 1);
  assert.equal(JSON.parse(f.row('review', 1)!.output!).verdict, 'approve');
  const body = (f.calls.find((c) => c[0] === 'openPr')![1] as { body: string }).body;
  assert.ok(body.includes('### Advisory (not blocking)\n\n- harden x\n- style y'));
  assert.ok((f.calls.find((c) => c[0] === 'commentPr')![2] as string).includes('Advisory (not blocking)'));
  f.decide('approve');
  await runChange(f.ctx);
  assert.deepEqual(f.store.getRetro(f.runId)!.findings, ['[advisory] harden x', '[advisory] style y']);
});

test('advisories from a round that triggered rework still reach the PR', async (t) => {
  const r1 = '```json\n{"verdict":"changes","findings":[{"severity":"blocking","text":"fix a"},{"severity":"advisory","text":"harden x"}]}\n```';
  const f = setup(t, { script: (c) => c.role === 'review' && c.n === 1 ? ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${r1}`] : defaultScript(c) });
  await runChange(f.ctx);
  assert.equal(f.rows().filter((n) => n.node === 'build').length, 2);
  const body = (f.calls.find((c) => c[0] === 'openPr')![1] as { body: string }).body;
  assert.ok(body.includes('### Advisory (not blocking)\n\n- harden x'));
  assert.ok(!body.includes('fix a'));
  assert.ok((f.calls.find((c) => c[0] === 'commentPr')![2] as string).includes('- harden x'));
});

test('an exhausted review budget opens a failure gate that lists the latest review findings', async (t) => {
  const changes = '```json\n{"verdict":"changes","findings":[{"severity":"blocking","text":"fix a"},{"severity":"advisory","text":"harden x"}]}\n```';
  const f = setup(t, { script: (c) => c.role === 'review' ? ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${changes}`] : defaultScript(c) });
  await runChange(f.ctx);
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.equal(g.node, 'review');
  assert.equal(g.recommendation, `reject — latest review findings:\n[blocking] fix a\n[advisory] harden x\n\ninspect worktree ${f.wt.path}`);
});

test('a conflict (item cancelled externally) returns without further writes', async (t) => {
  const f = setup(t, { script: () => { throw new Error('no session expected'); } });
  for (let i = 1; i <= 3; i++) {
    const n = f.store.createNodeRun({ run_id: f.runId, node: 'build', iteration: i });
    f.store.transitionNodeRun(n.id, 'pending', 'failed');
  }
  f.store.transitionItem(f.item.id, 'active', 'cancelled');
  const events = f.store.listEvents({ limit: 1000 }).length;
  await runChange(f.ctx);
  assert.equal(f.store.listEvents({ limit: 1000 }).length, events);
  assert.equal(f.store.getRun(f.runId).status, 'running');
});

test('stopped after a session: nothing is written and the node run stays running', async (t) => {
  const f = setup(t);
  const inner = f.ctx.runSession;
  f.ctx.runSession = async (p, o) => { const r = await inner(p, o); f.stop = true; return r; };
  await runChange(f.ctx);
  const [b] = f.rows();
  assert.equal(b.status, 'running');
  assert.equal(worktrees.commitsAhead(f.wt.path, 'origin/main'), 0);
});

const toMerge = async (f: ReturnType<typeof setup>) => {
  await runChange(f.ctx);
  f.decide('approve');
};

for (const [name, thrown, message] of [['Error', new Error('forge down'), 'forge down'], ['null', null, 'null']] as const) {
  test(`unexpected node error (${name}) fails the run, readies the item, records a retro`, async (t) => {
    const f = setup(t);
    await toMerge(f);
    (f.ctx.forge as unknown as { prState: () => never }).prState = () => { throw thrown; };
    await runChange(f.ctx);
    assert.equal(f.row('merge', 1)?.status, 'failed');
    assert.deepEqual(JSON.parse(f.row('merge', 1)!.output!), { error: message });
    assert.equal(f.store.getRun(f.runId).status, 'failed');
    assert.ok(f.store.getRun(f.runId).ended_at);
    assert.equal(f.store.getItem(f.item.id).status, 'ready');
    assert.equal(f.store.getRetro(f.runId)?.notes, `node merge errored: ${message}`);
  });
}

test('unexpected node error leaves a no-longer-active item alone; stopped() does nothing', async (t) => {
  const f = setup(t);
  await toMerge(f);
  (f.ctx.forge as unknown as { prState: () => never }).prState = () => {
    f.store.transitionItem(f.item.id, 'active', 'cancelled');
    throw new Error('x');
  };
  await runChange(f.ctx);
  assert.equal(f.store.getItem(f.item.id).status, 'cancelled');
  assert.equal(f.store.getRun(f.runId).status, 'failed');

  const g = setup(t);
  await toMerge(g);
  (g.ctx.forge as unknown as { prState: () => Promise<never> }).prState = async () => { g.stop = true; throw new Error('x'); };
  await runChange(g.ctx);
  assert.equal(g.store.getRun(g.runId).status, 'running');
  assert.equal(g.row('merge', 1)?.status, 'running');
});

type Patchable = { prState: () => unknown; deleteRemoteBranch: () => unknown };
const forgeOf = (f: ReturnType<typeof setup>) => f.ctx.forge as unknown as Patchable;
const failed = (f: ReturnType<typeof setup>, node: string, message: string) => {
  assert.deepEqual(JSON.parse(f.row(node, 1)!.output!), { error: message });
  assert.equal(f.row(node, 1)!.status, 'failed');
  assert.equal(f.store.getRun(f.runId).status, 'failed');
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.equal(f.store.getRetro(f.runId)?.notes, `node ${node} errored: ${message}`);
};

test('error after a rejected merge gate fails the paused run and its merge_gate node', async (t) => {
  const f = setup(t);
  await runChange(f.ctx);
  f.decide('reject');
  forgeOf(f).prState = () => { throw new Error('forge down'); };
  await runChange(f.ctx);
  failed(f, 'merge_gate', 'forge down');
  assert.ok(existsSync(f.wt.path));
});

for (const [name, decision, status] of [['merge', 'approve', 'completed'], ['merge reject', 'reject', 'cancelled']] as const) {
  test(`remote branch deletion error (${name}) comes after the outcome commits and keeps the worktree`, async (t) => {
    const f = setup(t);
    await runChange(f.ctx);
    f.decide(decision);
    forgeOf(f).deleteRemoteBranch = () => { throw new Error('push refused'); };
    await runChange(f.ctx);
    assert.equal(f.store.getRun(f.runId).status, status);
    assert.ok(f.store.getRetro(f.runId));
    assert.ok(existsSync(f.wt.path));
    assert.match(git(f.root, ['branch', '--list', f.wt.branch]), /factory\//);
  });
}

test('a failing gate-open write leaves no half-open failure gate', async (t) => {
  const f = setup(t, { test_cmd: 'false' });
  const real = f.store.openGate;
  f.store.openGate = () => { throw new Error('db down'); };
  await runChange(f.ctx);
  f.store.openGate = real;
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.equal(f.store.getRun(f.runId).status, 'failed');
  assert.equal(f.store.listGates({ run_id: f.runId }).length, 0);
});

test('an unexpected error in the retro write fails the run with a retro', async (t) => {
  const f = setup(t);
  await toMerge(f);
  const real = f.store.recordRetro;
  let once = true;
  f.store.recordRetro = (r) => { if (once) { once = false; throw new Error('retro write'); } return real(r); };
  await runChange(f.ctx);
  assert.equal(f.store.getRun(f.runId).status, 'failed');
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.match(f.store.getRetro(f.runId)!.notes!, /errored: retro write/);
});

test('an unprintable thrown value still fails the run', async (t) => {
  const f = setup(t);
  await toMerge(f);
  forgeOf(f).prState = () => { throw Object.create(null); };
  await runChange(f.ctx);
  failed(f, 'merge', 'unknown error');
});

test('a resumed run with no reviewer mapping records a failed review node', async (t) => {
  const f = setup(t, { script: ({ role }) => role === 'build' ? defaultScript({ role, n: 1 }) : [] });
  f.ctx.config = { ...config, roles: { ...config.roles, reviewer: {} } };
  await runChange(f.ctx);
  failed(f, 'review', "no reviewer mapped for model family 'anthropic'");
});

test('stop during the state flush starts no destructive cleanup', async (t) => {
  const f = setup(t);
  await runChange(f.ctx);
  f.decide('approve');
  f.ctx.committer.flush = async () => { f.stop = true; };
  await runChange(f.ctx);
  assert.equal(f.store.getRun(f.runId).status, 'completed');
  assert.equal(f.calls.filter((c) => c[0] === 'deleteRemoteBranch').length, 0);
  assert.ok(existsSync(f.wt.path));
});

test('merge reject records its retro with the cancellation; a stop during remote deletion keeps the worktree', async (t) => {
  const f = setup(t);
  await runChange(f.ctx);
  f.decide('reject', 'no');
  f.ctx.forge.deleteRemoteBranch = async () => { f.stop = true; };
  await runChange(f.ctx);
  assert.equal(f.store.getRun(f.runId).status, 'cancelled');
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.ok(f.store.getRetro(f.runId));
  assert.ok(existsSync(f.wt.path));
});

test('merge reject after the item was closed elsewhere still ends the run and leaves the item alone', async (t) => {
  const f = setup(t);
  await runChange(f.ctx);
  f.store.transitionItem(f.item.id, 'active', 'done'); // e.g. the PR was merged on GitHub
  f.decide('reject');
  await runChange(f.ctx);
  assert.equal(f.store.getRun(f.runId).status, 'cancelled');
  assert.equal(f.row('merge_gate', 1)!.status, 'failed');
  assert.equal(f.store.getItem(f.item.id).status, 'done');
  assert.ok(f.store.getRetro(f.runId));
});

test('item cost cap opens a failure gate before the next session; approving lets work continue', async (t) => {
  const changes = '```json\n{"verdict":"changes","findings":[{"severity":"blocking","text":"fix it"}]}\n```';
  const script: Script = ({ role, n }) => role === 'build'
    ? ['FAKE_OMP_SCENARIO=edit', `FAKE_OMP_EDIT=mkdir -p factory && echo ${n} > factory/f${n}.txt`]
    : ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${n === 1 ? changes : approve}`];
  const f = setup(t, { script });
  f.ctx.config = { ...config, caps: capOf(0.015) };
  await runChange(f.ctx);

  // build 1 and review 1 cost $0.01 each; the cap is crossed before build 2.
  assert.deepEqual(f.prompts.map((p) => p.role), ['build', 'review']);
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.equal(g.kind, 'failure');
  assert.equal(g.question, `Item #${f.item.id} has spent $0.02 (cap $0.015). Continue?`);
  assert.equal(g.recommendation, '[blocking] fix it');
  assert.equal(f.store.getItem(f.item.id).status, 'blocked');
  assert.equal(f.store.getRun(f.runId).status, 'paused');

  f.decide('approve'); // cap is now 0.02 + 0.015 = 0.035: build 2 and review 2 both run
  await runChange(f.ctx);
  assert.deepEqual(f.prompts.map((p) => p.role), ['build', 'review', 'build', 'review']);
  assert.equal(f.store.getItem(f.item.id).status, 'active');
  assert.equal(f.store.listGates({ run_id: f.runId, open: true })[0].kind, 'merge');
});

test('nextStep: spend is compared in micro-dollars, so float drift cannot miss the cap', () => {
  const tenCents = Array.from({ length: 10 }, () => 0.01).reduce((a, b) => a + b);
  assert.notEqual(tenCents, 0.1);
  const cfg = { ...config, caps: capOf(0.1) };
  assert.equal(step([], [], { config: cfg, itemCost: tenCents }).kind, 'open_cost_gate');
  assert.equal(step([], [], { config: cfg, itemCost: 0.099 }).kind, 'build');
  const frac = { ...config, caps: capOf(0.015) };
  assert.equal(step([], [], { config: frac, itemCost: 0.014 }).kind, 'build');
  assert.equal(step([], [], { config: frac, itemCost: 0.015 }).kind, 'open_cost_gate');
});

test('recovery cost gate recommends the last completed review findings, not an interrupted row', async (t) => {
  const f = setup(t);
  f.ctx.config = { ...config, caps: capOf(0.01) };
  const out = JSON.stringify({ verdict: 'changes', findings: [{ severity: 'blocking', text: 'fix it' }] });
  const done = f.store.createNodeRun({ run_id: f.runId, node: 'review', iteration: 1 });
  f.store.transitionNodeRun(done.id, 'pending', 'running');
  f.store.updateNodeRun(done.id, { output: out, cost_usd: 0.01 });
  f.store.transitionNodeRun(done.id, 'running', 'completed');
  const bad = f.store.createNodeRun({ run_id: f.runId, node: 'review', iteration: 2 });
  f.store.transitionNodeRun(bad.id, 'pending', 'running');
  f.store.updateNodeRun(bad.id, { output: INTERRUPTED });
  f.store.transitionNodeRun(bad.id, 'running', 'failed');
  await runChange(f.ctx);
  assert.equal(f.store.listGates({ run_id: f.runId, open: true })[0].recommendation, '[blocking] fix it');
});

test('rejecting a cost gate cancels the item even when recovery left an interrupted node', async (t) => {
  const f = setup(t);
  f.ctx.config = { ...config, caps: capOf(0.01) };
  await runChange(f.ctx);
  assert.equal(f.store.listGates({ run_id: f.runId, open: true })[0].question, `Item #${f.item.id} has spent $0.01 (cap $0.01). Continue?`);
  // Restart recovery marks the node that was running when the daemon stopped.
  const row = f.store.createNodeRun({ run_id: f.runId, node: 'review', iteration: 1 });
  f.store.transitionNodeRun(row.id, 'pending', 'running');
  f.store.updateNodeRun(row.id, { output: INTERRUPTED });
  f.store.transitionNodeRun(row.id, 'running', 'failed');
  f.decide('reject');
  await runChange(f.ctx);
  assert.equal(f.store.getItem(f.item.id).status, 'cancelled');
  assert.equal(f.store.getRun(f.runId).status, 'failed');
  assert.equal(f.store.listGates({ run_id: f.runId }).length, 1);
  assert.deepEqual(f.prompts.map((p) => p.role), ['build']);
  assert.ok(f.store.getRetro(f.runId));
});

test('spend reported by a session survives post-session failure and counts toward the next run', async (t) => {
  const f = setup(t);
  f.ctx.config = { ...config, caps: capOf(0.01) };
  f.ctx.worktrees = { ...worktrees, commitAll: () => { throw new Error('git broke'); } };
  await runChange(f.ctx);
  assert.equal(f.store.getRun(f.runId).status, 'failed');
  assert.equal(f.store.getRun(f.runId).cost_usd, 0.01);
  assert.equal(f.row('build', 1)!.cost_usd, 0.01);

  f.store.transitionItem(f.item.id, 'ready', 'active');
  const r2 = f.store.createRun({ item_id: f.item.id, template: 'change', attempt: 2 });
  f.store.updateRun(r2.id, { branch: f.wt.branch, worktree: f.wt.path });
  f.store.transitionRun(r2.id, 'pending', 'running');
  await runChange({ ...f.ctx, runId: r2.id });
  assert.deepEqual(f.prompts.map((p) => p.role), ['build']); // no second paid session
  assert.match(f.store.listGates({ run_id: r2.id, open: true })[0].question, /has spent \$0\.01 \(cap \$0\.01\)/);
});

test('node spend from a prior run counts toward the item cap: the new run opens the cost gate before its second session and resumes on approval', async (t) => {
  const f = setup(t);
  // prior attempt: one build session cost $0.01, then the run failed
  const prior = f.store.createNodeRun({ run_id: f.runId, node: 'build', iteration: 1 });
  f.store.transitionNodeRun(prior.id, 'pending', 'running');
  f.store.updateNodeRun(prior.id, { cost_usd: 0.01 });
  f.store.transitionNodeRun(prior.id, 'running', 'completed');
  f.store.transitionRun(f.runId, 'running', 'failed');

  const r2 = f.store.createRun({ item_id: f.item.id, template: 'change', attempt: 2 });
  f.store.updateRun(r2.id, { branch: f.wt.branch, worktree: f.wt.path });
  f.store.transitionRun(r2.id, 'pending', 'running');
  f.ctx = { ...f.ctx, config: { ...config, caps: capOf(0.015) }, runId: r2.id };
  await runChange(f.ctx);

  // build 1 runs ($0.01 prior + $0.01 = $0.02 ≥ $0.015), so review 1 is replaced by a cost gate
  assert.deepEqual(f.prompts.map((p) => p.role), ['build']);
  const [g] = f.store.listGates({ run_id: r2.id, open: true });
  assert.equal(g.kind, 'failure');
  assert.equal(g.question, `Item #${f.item.id} has spent $0.02 (cap $0.015). Continue?`);
  assert.equal(f.store.getItem(f.item.id).status, 'blocked');
  assert.equal(f.store.getRun(r2.id).status, 'paused');

  f.store.decideGate(g.id, 'approve'); // cap is now $0.03: review 1 runs and approves, reaching the merge gate
  await runChange(f.ctx);
  assert.deepEqual(f.prompts.map((p) => p.role), ['build', 'review']);
  assert.equal(f.store.getItem(f.item.id).status, 'active');
  assert.equal(f.store.listGates({ run_id: r2.id, open: true })[0].kind, 'merge');
});

test('touches_factory: false when the factory package is outside the repo, true under its repo-relative path', async (t) => {
  const outside = setup(t);
  outside.ctx.paths.packageDir = join(outside.dir, 'elsewhere', 'factory');
  await runChange(outside.ctx);
  outside.decide('approve');
  await runChange(outside.ctx);
  assert.deepEqual(JSON.parse(outside.row('merge', 1)!.output!), { touches_factory: false });

  // non-default, non-ASCII location: git's quoted display paths would hide it
  const edit = (c: { role: 'build' | 'review'; n: number }) => c.role === 'build'
    ? ['FAKE_OMP_SCENARIO=edit', `FAKE_OMP_EDIT=mkdir -p tools/fábrica && echo ${c.n} > tools/fábrica/f${c.n}.txt`]
    : defaultScript(c);
  const inside = setup(t, { script: edit });
  inside.ctx.paths.packageDir = join(inside.root, 'tools', 'fábrica');
  await runChange(inside.ctx);
  inside.decide('approve');
  await runChange(inside.ctx);
  assert.deepEqual(JSON.parse(inside.row('merge', 1)!.output!), { touches_factory: true });
});

test('touches_factory: leading-space package dir is detected; a diff elsewhere is not; package at the repo root sees the whole diff', async (t) => {
  const editIn = (dir: string) => (c: { role: 'build' | 'review'; n: number }) => c.role === 'build'
    ? ['FAKE_OMP_SCENARIO=edit', `FAKE_OMP_EDIT=mkdir -p '${dir}' && echo ${c.n} > '${dir}'/f${c.n}.txt`]
    : defaultScript(c);
  const touches = async (changed: string, pkg: (root: string) => string) => {
    const f = setup(t, { script: editIn(changed) });
    f.ctx.paths.packageDir = pkg(f.root);
    await runChange(f.ctx);
    f.decide('approve');
    await runChange(f.ctx);
    return JSON.parse(f.row('merge', 1)!.output!).touches_factory;
  };
  assert.equal(await touches(' factory', (r) => join(r, ' factory')), true);
  assert.equal(await touches('other', (r) => join(r, ' factory')), false);
  assert.equal(await touches('anything', (r) => r), true);
});

// ── session profiles (D-129) ──

function profiled(t: TestContext, learnings: boolean) {
  const f: ReturnType<typeof setup> = setup(t, {
    script: ({ role }) => [`FAKE_OMP_ARGV_FILE=${f.dir}/argv-${role}.json`, ...defaultScript({ role, n: 1 })],
  });
  mkdirSync(join(f.root, '.factory', 'personas'), { recursive: true });
  writeFileSync(join(f.root, '.factory', 'personas', 'ui.md'), 'Be a picky UI reviewer.\n');
  writeFileSync(join(f.root, 'ext.ts'), '');
  if (learnings) writeFileSync(join(f.root, '.factory', 'learnings.local.md'), 'Prefer small diffs.\n');
  f.ctx.config = { ...config, sessions: [
    { name: 'ui', match: { nodes: ['build'] }, skills: ['impeccable'], extensions: ['ext.ts'], append: ['.factory/personas/ui.md'] },
    { name: 'mine', match: {}, extensions: ['ext.ts'] },
  ] };
  const argv = (role: string): string[] => JSON.parse(readFileSync(join(f.dir, `argv-${role}.json`), 'utf8'));
  const appended = (role: string) => { const a = argv(role); return a[a.indexOf('--append-system-prompt') + 1]; };
  return Object.assign(f, { argv, appended });
}

test('profiles reach the session: -e once per extension, one append with skill line, persona and personal learnings; first activity names the profiles', async (t) => {
  const f = profiled(t, true);
  const acts: Activity[] = [];
  f.bus.subscribeActivity((a) => acts.push(a));
  await runChange(f.ctx);
  const a = f.argv('build');
  assert.deepEqual(a.flatMap((x, i) => (x === '-e' ? [a[i + 1]] : [])), [join(f.root, 'ext.ts')]);
  assert.equal(a.filter((x) => x === '--append-system-prompt').length, 1);
  assert.equal(f.appended('build'), 'Read skill://impeccable before you start; follow it.\n\n## ui\n\nBe a picky UI reviewer.\n\n## Personal learnings\n\nPrefer small diffs.\n');
  assert.equal(f.appended('review'), '## Personal learnings\n\nPrefer small diffs.\n'); // profile 'ui' is build-only
  assert.deepEqual(f.argv('review').filter((x) => x === '-e').length, 1); // 'mine' matches every node
  assert.deepEqual(acts.filter((x) => x.node === 'build').map((x) => x.text).slice(0, 1), ['profiles: ui, mine']);
  assert.deepEqual(JSON.parse(f.row('build', 1)!.profiles!), ['ui', 'mine']); // survives for late subscribers
});

test('an oversized persona is read only up to the budget and truncated with a note; a bad path past the cutoff still fails the node', async (t) => {
  const f = profiled(t, false);
  writeFileSync(join(f.root, '.factory', 'personas', 'ui.md'), 'x'.repeat(5 << 20));
  writeFileSync(join(f.root, '.factory', 'personas', 'two.md'), 'second');
  f.ctx.config = { ...f.ctx.config, sessions: [{ name: 'ui', match: {}, append: ['.factory/personas/ui.md', '.factory/personas/two.md'] }] };
  await runChange(f.ctx);
  assert.equal(f.row('build', 1)?.status, 'completed');
  assert.ok(Buffer.byteLength(f.appended('build')) <= 64 * 1024);
  assert.match(f.appended('build'), /\[append text truncated at 64 KiB\]$/);

  const g = profiled(t, false);
  writeFileSync(join(g.root, '.factory', 'personas', 'ui.md'), 'x'.repeat(100_000));
  g.ctx.config = { ...g.ctx.config, sessions: [{ name: 'ui', match: {}, append: ['.factory/personas/ui.md', '.factory/personas/gone.md'] }] };
  await runChange(g.ctx);
  assert.equal(g.row('build', 1)?.status, 'failed');
});

test('newline-terminated files ahead of an oversized persona still get the truncation note', async (t) => {
  const f = profiled(t, false);
  const d = join(f.root, '.factory', 'personas');
  writeFileSync(join(d, 'a.md'), 'a\n');
  writeFileSync(join(d, 'b.md'), 'b\n');
  writeFileSync(join(d, 'ui.md'), 'x'.repeat(100_000));
  f.ctx.config = { ...f.ctx.config, sessions: [{ name: 'p', match: {}, append: ['.factory/personas/a.md', '.factory/personas/b.md', '.factory/personas/ui.md'] }] };
  await runChange(f.ctx);
  assert.ok(Buffer.byteLength(f.appended('build')) <= 64 * 1024);
  assert.match(f.appended('build'), /\[append text truncated at 64 KiB\]$/);
});

test('inherited APPEND_SYSTEM.md only takes the room profile and learnings text leave; they are never cut for it', async (t) => {
  const f = profiled(t, true);
  mkdirSync(join(f.wt.path, '.omp'), { recursive: true });
  writeFileSync(join(f.wt.path, '.omp', 'APPEND_SYSTEM.md'), 'g'.repeat(64 * 1024));
  await runChange(f.ctx);
  const text = f.appended('build');
  assert.ok(Buffer.byteLength(text) <= 64 * 1024);
  assert.match(text, /^g+\n\n\[inherited append text truncated\]\n\nRead skill:\/\/impeccable before you start; follow it\.\n\n## ui\n\nBe a picky UI reviewer\.\n\n## Personal learnings\n\nPrefer small diffs\.\n$/);
});

test('an inherited APPEND_SYSTEM.md that finds no room is dropped with a closing notice, not silently', async (t) => {
  const f = profiled(t, true);
  mkdirSync(join(f.wt.path, '.omp'), { recursive: true });
  writeFileSync(join(f.wt.path, '.omp', 'APPEND_SYSTEM.md'), 'Project guidance. '.repeat(20));
  // Learnings fill the cap to within a few bytes: the profile text fits in 64 KiB, but leaves no room for the inherited text or its notice, so the notice's room is held back (the profile text is cut for it, with its own note).
  writeFileSync(join(f.root, '.factory', 'learnings.local.md'), 'l'.repeat(64 * 1024 - 120));
  await runChange(f.ctx);
  const text = f.appended('build');
  assert.ok(Buffer.byteLength(text) <= 64 * 1024);
  assert.ok(!text.includes('Project guidance'));
  assert.match(text, /^\[inherited append text truncated\]\n\nRead skill:\/\/impeccable/);
  assert.match(text, /## Personal learnings\n\nl+\n\n\[append text truncated at 64 KiB\]$/);
});

test('an extension named twice (relative and a non-normalized absolute alias) is passed once; persona and learnings text is not trimmed', async (t) => {
  const f = profiled(t, false);
  writeFileSync(join(f.root, '.factory', 'personas', 'ui.md'), '    indented();\n');
  writeFileSync(join(f.root, '.factory', 'learnings.local.md'), '\tfirst\n');
  f.ctx.config = { ...f.ctx.config, sessions: [...f.ctx.config.sessions, { name: 'abs', match: {}, extensions: [`${f.root}/./ext.ts`] }] };
  await runChange(f.ctx);
  const a = f.argv('build');
  assert.deepEqual(a.flatMap((x, i) => (x === '-e' ? [a[i + 1]] : [])), [join(f.root, 'ext.ts')]);
  assert.ok(f.appended('build').includes('## ui\n\n    indented();\n'));
  assert.ok(f.appended('build').endsWith('## Personal learnings\n\n\tfirst\n'));
});

test('a missing learnings.local.md is fine; a missing append or extension file fails the node', async (t) => {
  const f = profiled(t, false);
  await runChange(f.ctx);
  assert.equal(f.row('build', 1)?.status, 'completed');
  assert.ok(!f.appended('build').includes('Personal learnings'));

  for (const gone of ['.factory/personas/ui.md', 'ext.ts']) {
    const g = profiled(t, false);
    rmSync(join(g.root, gone));
    await runChange(g.ctx);
    assert.equal(g.row('build', 1)?.status, 'failed');
    assert.match(g.row('build', 1)!.output!, /not found|ENOENT/);
    assert.equal(g.store.getRun(g.runId).status, 'failed');
  }
});

test('omp\'s own APPEND_SYSTEM.md leads the append when profiles add text, and is left to omp when they add none', async (t) => {
  const f = profiled(t, true);
  mkdirSync(join(f.wt.path, '.omp'), { recursive: true });
  writeFileSync(join(f.wt.path, '.omp', 'APPEND_SYSTEM.md'), 'Project guidance.\n');
  await runChange(f.ctx);
  assert.equal(f.appended('build'), 'Project guidance.\n\nRead skill://impeccable before you start; follow it.\n\n## ui\n\nBe a picky UI reviewer.\n\n## Personal learnings\n\nPrefer small diffs.\n');

  const g = profiled(t, false);
  mkdirSync(join(g.wt.path, '.omp'), { recursive: true });
  writeFileSync(join(g.wt.path, '.omp', 'APPEND_SYSTEM.md'), 'Project guidance.\n');
  g.ctx.config = { ...g.ctx.config, sessions: [{ name: 'x', match: {}, extensions: ['ext.ts'] }] };
  await runChange(g.ctx);
  assert.ok(!g.argv('build').includes('--append-system-prompt'));
});

test('omp\'s APPEND_SYSTEM.md is discovered as omp does: the project .omp, the active profile\'s agent dir, PI_CODING_AGENT_DIR, and the omp 19.1 .claude/.codex/.gemini and CLAUDE_CONFIG_DIR locations', async (t) => {
  const keys = ['HOME', 'OMP_PROFILE', 'PI_PROFILE', 'PI_CODING_AGENT_DIR', 'PI_CONFIG_DIR', 'CLAUDE_CONFIG_DIR'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  t.after(() => { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  /** The first line of the build append when `files` (relative to HOME, or to the worktree if prefixed `wt:`) hold guidance named after their path. */
  const guidance = async (files: string[], env: Record<string, string> = {}) => {
    const f = profiled(t, true);
    const home = join(f.dir, 'home');
    for (const k of keys) delete process.env[k];
    process.env.HOME = home;
    for (const [k, v] of Object.entries(env)) process.env[k] = v.replace('$HOME', home);
    for (const file of files) {
      const path = file.startsWith('wt:') ? join(f.wt.path, file.slice(3)) : join(home, file);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, `from ${file}\n`);
    }
    await runChange(f.ctx);
    return f.appended('build').split('\n')[0];
  };
  const work = '.omp/profiles/work/agent/APPEND_SYSTEM.md';
  const dflt = '.omp/agent/APPEND_SYSTEM.md';

  // Named profile: only its own agent dir counts, whatever the default agent dir holds.
  assert.equal(await guidance([work, dflt], { OMP_PROFILE: 'work' }), `from ${work}`);
  assert.equal(await guidance([work, dflt], { PI_PROFILE: 'work' }), `from ${work}`);
  // OMP_PROFILE, even empty, wins over PI_PROFILE; empty means the default profile.
  assert.equal(await guidance([work, dflt], { OMP_PROFILE: '', PI_PROFILE: 'work' }), `from ${dflt}`);
  // Default profile: PI_CODING_AGENT_DIR relocates the agent dir.
  assert.equal(await guidance(['elsewhere/APPEND_SYSTEM.md', dflt], { PI_CODING_AGENT_DIR: '$HOME/elsewhere' }), 'from elsewhere/APPEND_SYSTEM.md');
  // The project .omp beats the user level.
  assert.equal(await guidance(['wt:.omp/APPEND_SYSTEM.md', dflt]), 'from wt:.omp/APPEND_SYSTEM.md');
  // omp 19.1 (the documented baseline) also reads .claude/.codex/.gemini in the cwd and CLAUDE_CONFIG_DIR: a skill-only profile must not hide them.
  assert.equal(await guidance(['wt:.claude/APPEND_SYSTEM.md']), 'from wt:.claude/APPEND_SYSTEM.md');
  assert.equal(await guidance(['wt:.gemini/APPEND_SYSTEM.md', 'wt:.codex/APPEND_SYSTEM.md']), 'from wt:.codex/APPEND_SYSTEM.md');
  assert.equal(await guidance(['claude/APPEND_SYSTEM.md', dflt], { CLAUDE_CONFIG_DIR: '$HOME/claude' }), `from ${dflt}`);
  assert.equal(await guidance(['claude/APPEND_SYSTEM.md'], { CLAUDE_CONFIG_DIR: '$HOME/claude' }), 'from claude/APPEND_SYSTEM.md');
  // Without CLAUDE_CONFIG_DIR a user-level Claude dir is not omp's: nothing is injected.
  assert.equal(await guidance(['.claude/APPEND_SYSTEM.md']), 'Read skill://impeccable before you start; follow it.');
});

test('an extension directory whose only index is unreadable fails the node', async (t) => {
  const f = profiled(t, false);
  f.ctx.config = { ...f.ctx.config, sessions: [{ name: 'rev', match: { nodes: ['review'] }, extensions: ['pack'] }] };
  mkdirSync(join(f.root, 'pack'));
  writeFileSync(join(f.root, 'pack', 'index.ts'), '');
  chmodSync(join(f.root, 'pack', 'index.ts'), 0o000);
  try { readFileSync(join(f.root, 'pack', 'index.ts')); t.skip('running as a user that can read mode 000 files'); return; } catch { /* unreadable, as intended */ }
  await runChange(f.ctx);
  assert.equal(f.row('review', 1)?.status, 'failed');
  assert.match(f.row('review', 1)!.output!, /directory has no extension entry/);
});

test('an unreadable index.ts fails preflight even beside a readable index.js: omp loads only the first index that stats as a file', async (t) => {
  const f = profiled(t, false);
  f.ctx.config = { ...f.ctx.config, sessions: [{ name: 'rev', match: { nodes: ['review'] }, extensions: ['pack'] }] };
  mkdirSync(join(f.root, 'pack'));
  writeFileSync(join(f.root, 'pack', 'index.ts'), '');
  writeFileSync(join(f.root, 'pack', 'index.js'), '');
  chmodSync(join(f.root, 'pack', 'index.ts'), 0o000);
  try { readFileSync(join(f.root, 'pack', 'index.ts')); t.skip('running as a user that can read mode 000 files'); return; } catch { /* unreadable, as intended */ }
  await runChange(f.ctx);
  assert.equal(f.row('review', 1)?.status, 'failed');
  assert.match(f.row('review', 1)!.output!, /directory has no extension entry/);

  // A directory named index.ts is not a file, so omp moves on to index.js.
  const g = profiled(t, false);
  g.ctx.config = { ...g.ctx.config, sessions: [{ name: 'rev', match: { nodes: ['review'] }, extensions: ['pack'] }] };
  mkdirSync(join(g.root, 'pack', 'index.ts'), { recursive: true });
  writeFileSync(join(g.root, 'pack', 'index.js'), '');
  await runChange(g.ctx);
  assert.equal(g.row('review', 1)?.status, 'completed');
});

test('an empty path, or an append file that is a named pipe, fails the node instead of hanging', async (t) => {
  for (const bad of ['empty-ext', 'blank-append', 'fifo']) {
    const g = profiled(t, false);
    const [prof] = g.ctx.config.sessions;
    if (bad === 'empty-ext') prof.extensions = [''];
    if (bad === 'blank-append') prof.append = ['  '];
    if (bad === 'fifo') {
      rmSync(join(g.root, '.factory', 'personas', 'ui.md'));
      execFileSync('mkfifo', [join(g.root, '.factory', 'personas', 'ui.md')]);
    }
    await runChange(g.ctx);
    assert.equal(g.row('build', 1)?.status, 'failed', bad);
    assert.match(g.row('build', 1)!.output!, /empty|not a regular file/, bad);
  }
});

test('an unreadable extension fails the review node instead of becoming a changes verdict', async (t) => {
  const f = profiled(t, false);
  f.ctx.config = { ...f.ctx.config, sessions: [{ name: 'rev', match: { nodes: ['review'] }, extensions: ['ext.ts'] }] };
  chmodSync(join(f.root, 'ext.ts'), 0o000);
  try { readFileSync(join(f.root, 'ext.ts')); t.skip('running as a user that can read mode 000 files'); return; } catch { /* unreadable, as intended */ }
  await runChange(f.ctx);
  assert.equal(f.row('build', 1)?.status, 'completed');
  assert.equal(f.row('review', 1)?.status, 'failed');
  assert.match(f.row('review', 1)!.output!, /extension not readable/);
  assert.equal(f.store.getRun(f.runId).status, 'failed');
});

test('an extension directory omp can load passes through; one with no entry fails the node', async (t) => {
  const f = profiled(t, false);
  f.ctx.config = { ...f.ctx.config, sessions: [{ name: 'rev', match: { nodes: ['review'] }, extensions: ['ext.ts'] }] };
  rmSync(join(f.root, 'ext.ts'));
  mkdirSync(join(f.root, 'ext.ts'));
  await runChange(f.ctx);
  assert.equal(f.row('review', 1)?.status, 'failed');
  assert.match(f.row('review', 1)!.output!, /directory has no extension entry/);
  assert.equal(f.store.getRun(f.runId).status, 'failed');

  const g = profiled(t, false);
  g.ctx.config = { ...g.ctx.config, sessions: [{ name: 'rev', match: { nodes: ['review'] }, extensions: ['pack'] }] };
  mkdirSync(join(g.root, 'pack'));
  writeFileSync(join(g.root, 'pack', 'index.ts'), '');
  await runChange(g.ctx);
  assert.equal(g.row('review', 1)?.status, 'completed');
  const a = g.argv('review');
  assert.equal(a[a.indexOf('-e') + 1], join(g.root, 'pack'));
});

test('extension directory preflight follows omp entry resolution: absolute manifest entries pass, a lone child with a missing entry fails, a manifest entry that is a directory needs an index, a FIFO manifest fails without blocking', async (t) => {
  const pack = async (setup: (root: string) => void) => {
    const f = profiled(t, false);
    f.ctx.config = { ...f.ctx.config, sessions: [{ name: 'rev', match: { nodes: ['review'] }, extensions: ['pack'] }] };
    mkdirSync(join(f.root, 'pack'));
    setup(f.root);
    await runChange(f.ctx);
    return f;
  };
  const manifest = (root: string, sub: string, entries: string[]) => {
    mkdirSync(join(root, 'pack', sub), { recursive: true });
    writeFileSync(join(root, 'pack', sub, 'package.json'), JSON.stringify({ omp: { extensions: entries } }));
  };

  const abs = await pack((root) => manifest(root, '', [join(root, 'ext.ts')]));
  assert.equal(abs.row('review', 1)?.status, 'completed');

  const lone = await pack((root) => manifest(root, 'child', ['./missing.ts']));
  assert.equal(lone.row('review', 1)?.status, 'failed');
  assert.match(lone.row('review', 1)!.output!, /no extension entry/);

  const ok = await pack((root) => { manifest(root, 'child', ['./a.ts']); writeFileSync(join(root, 'pack', 'child', 'a.ts'), ''); });
  assert.equal(ok.row('review', 1)?.status, 'completed');

  const emptyDir = await pack((root) => { manifest(root, '', ['./sub']); mkdirSync(join(root, 'pack', 'sub')); });
  assert.equal(emptyDir.row('review', 1)?.status, 'failed');
  assert.match(emptyDir.row('review', 1)!.output!, /no extension entry/);

  const indexed = await pack((root) => { manifest(root, '', ['./sub']); mkdirSync(join(root, 'pack', 'sub')); writeFileSync(join(root, 'pack', 'sub', 'index.js'), ''); });
  assert.equal(indexed.row('review', 1)?.status, 'completed');

  const fifo = await pack((root) => execFileSync('mkfifo', [join(root, 'pack', 'package.json')]));
  assert.equal(fifo.row('review', 1)?.status, 'failed');
  assert.match(fifo.row('review', 1)!.output!, /manifest is not a regular file/);

  // omp scans every child: a valid entry does not excuse a later sibling whose manifest is a FIFO.
  const sibling = await pack((root) => {
    writeFileSync(join(root, 'pack', 'a.ts'), '');
    mkdirSync(join(root, 'pack', 'z'));
    execFileSync('mkfifo', [join(root, 'pack', 'z', 'package.json')]);
  });
  assert.equal(sibling.row('review', 1)?.status, 'failed');
  assert.match(sibling.row('review', 1)!.output!, /manifest is not a regular file/);

  // An index must be a file; manifest entries must be strings.
  const dirIndex = await pack((root) => mkdirSync(join(root, 'pack', 'index.ts')));
  assert.equal(dirIndex.row('review', 1)?.status, 'failed');
  assert.match(dirIndex.row('review', 1)!.output!, /no extension entry/);

  const nonString = await pack((root) => manifest(root, '', [1 as unknown as string, null as unknown as string]));
  assert.equal(nonString.row('review', 1)?.status, 'failed');
  assert.match(nonString.row('review', 1)!.output!, /no extension entry/);

  // A top-level extension path that is a FIFO never reaches omp.
  const fifoExt = profiled(t, false);
  fifoExt.ctx.config = { ...fifoExt.ctx.config, sessions: [{ name: 'rev', match: { nodes: ['review'] }, extensions: ['ext.ts'] }] };
  rmSync(join(fifoExt.root, 'ext.ts'));
  execFileSync('mkfifo', [join(fifoExt.root, 'ext.ts')]);
  await runChange(fifoExt.ctx);
  assert.equal(fifoExt.row('review', 1)?.status, 'failed');
  assert.match(fifoExt.row('review', 1)!.output!, /not a regular file or directory/);
});

test('capAppend cuts to 64 KiB with a closing note and leaves multi-byte characters whole', () => {
  assert.equal(capAppend('short'), 'short');
  const cut = capAppend('é'.repeat(40_000));
  assert.ok(Buffer.byteLength(cut) <= 64 * 1024);
  assert.match(cut, /\[append text truncated at 64 KiB\]$/);
  assert.ok(!cut.includes('\uFFFD'));
});
