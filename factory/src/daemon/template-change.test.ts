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
import { addToRepoItem, cutDiff, INTERRUPTED, MERGE_RETRY, nextStep, RESTART_HINT, REVERTED, runChange, type ChangeContext } from './template-change.ts';
import { actionLabel, costGateSpend, PROFILE_CLOSE, PROFILE_OPEN, type StepInput } from './run-kit.ts';
import { git } from './git.ts';
import { testText } from './retro.ts';
import { artifactDir, DECISION, DESIGN, outputDir, RESEARCH, storedOutputs } from './artifacts.ts';
import { makeRepos } from '../../test/fixtures/git-repos.ts';
import type { Forge } from './forge.ts';
import { isCostGate, type Activity, type Gate, type NodeRun, type Run, type WorkItem } from '../shared/types.ts';

// ── nextStep table ──

// Two review rounds, not the default three: the loop tests script exactly two.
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
const ok = (i: number) => [nr('build', i, 'completed'), nr('test', i, 'completed', JSON.stringify({ exit: 0, accept_check: true }))];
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
  assert.deepEqual(step([...pre, mg], [gate('merge_gate', 'merge', 'reject')]), { kind: 'stop' });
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
  assert.deepEqual(step(failedTests(1, 3)), { kind: 'open_failure_gate', node: 'test', count: 3, limit: 3 });
  const builds = [1, 2, 3].map((i) => nr('build', i, 'failed', 'timeout'));
  assert.deepEqual(step(builds), { kind: 'open_failure_gate', node: 'build', count: 3, limit: 3 });
  assert.deepEqual(step(failedTests(1, 3), [gate('test', 'failure', 'approve')]), { kind: 'build', iteration: 4 });
  assert.deepEqual(step(failedTests(1, 6), [gate('test', 'failure', 'approve')]), { kind: 'open_failure_gate', node: 'test', count: 6, limit: 6 });
  assert.deepEqual(step(failedTests(1, 3), [gate('test', 'failure', 'reject')]), { kind: 'stop' });

  const r1 = [...ok(1), nr('review', 1, 'completed', verdict('changes'))];
  assert.deepEqual(step(r1), { kind: 'build', iteration: 2 });
  assert.deepEqual(step([...r1, ...ok(2)]), { kind: 'pr', iteration: 2 }); // D-162: the answer is not reviewed again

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
  const costGate = (decision: Gate['decision']) => ({ ...gate('build', 'failure', decision), question: `Item #1 has spent $2 (cap $2).` });
  assert.deepEqual(step(failedTests(1, 3), [costGate('approve')]), { kind: 'open_failure_gate', node: 'test', count: 3, limit: 3 });
  assert.deepEqual(step(ok(1), [costGate('reject')], { itemCost: cap }), { kind: 'stop' });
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
  const atGate = { ...gate('build', 'failure', 'approve'), question: 'Item #1 has spent $4.0009 (cap $2).' };
  const o = { config: cfg, tier: 'heavy' as const, approvedSpend: costGateSpend(atGate) };
  assert.deepEqual(step(ok(1), [], { config: cfg, tier: 'heavy', itemCost: 4.0009 }), { kind: 'open_cost_gate', node: 'review', spent: 4.0009, cap: 2 });
  assert.equal(step(ok(1), [atGate], { ...o, itemCost: 4.0009 }).kind, 'review'); // no immediate second gate
  assert.equal(step(ok(1), [atGate], { ...o, itemCost: 6.0008 }).kind, 'review'); // under spend + cap
  assert.deepEqual(step(ok(1), [atGate], { ...o, itemCost: 6.0009 }), { kind: 'open_cost_gate', node: 'review', spent: 6.0009, cap: 6.0009 }); // the next session was paid for
});

test('nextStep: an accepted sub-micro-dollar cap still lets the next session run after approval', () => {
  const cfg = { ...config, caps: { ...config.caps, itemCostUsd: { ...config.caps.itemCostUsd, heavy: 1e-7 } } };
  const atGate = { ...gate('build', 'failure', 'approve'), question: 'Item #1 has spent $4.0009 (cap $0.000001).' };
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

test('nextStep (D-162): one second opinion, one answer, then the PR; no review budget', () => {
  const free = {};
  const opinion = (verdict: string) => nr('review', 1, 'completed', JSON.stringify({ verdict, findings: verdict === 'changes' ? [{ severity: 'blocking', text: 'a' }] : [] }));
  assert.deepEqual(step(ok(1), [], free), { kind: 'review', iteration: 1 });
  assert.deepEqual(step([...ok(1), opinion('approve')], [], free), { kind: 'pr', iteration: 1 });
  assert.deepEqual(step([...ok(1), opinion('changes')], [], free), { kind: 'build', iteration: 2 });
  assert.deepEqual(step([...ok(1), opinion('changes'), ...ok(2)], [], free), { kind: 'pr', iteration: 2 }); // not reviewed again
  // a failed test after the answer is ordinary rework, and still ends at the PR without another opinion
  const rows = [...ok(1), opinion('changes'), nr('build', 2, 'completed'), nr('test', 2, 'failed', 'exit 1')];
  assert.deepEqual(step(rows, [], free), { kind: 'build', iteration: 3 });
  assert.deepEqual(step([...rows, ...ok(3)], [], free), { kind: 'pr', iteration: 3 });
});

test('nextStep (D-121): a research run is the change loop; its test row is the artifact check', () => {
  const check = (exit: number, tail: string) => JSON.stringify({ exit, head_sha: 'a', tail });
  assert.deepEqual(step([nr('build', 1, 'completed')]), { kind: 'test', iteration: 1 });
  assert.deepEqual(step([nr('build', 1, 'completed'), nr('test', 1, 'failed', check(1, 'd/README.md is missing'))]), { kind: 'build', iteration: 2 });
  assert.deepEqual(step([nr('build', 1, 'completed'), nr('test', 1, 'completed', check(0, 'artifact check of d/ passed'))]), { kind: 'review', iteration: 1 });
});

test('nextStep (D-179, D-193): a research round ends at an Accept gate; Accept keeps the folder, Revise starts the next round, Discard stops', () => {
  const r = (nodeRuns: NodeRun[], gates: Gate[] = []) =>
    nextStep({ run: baseRun, nodeRuns, gates, retro: false, config, itemCost: 0, tier: null, approvedSpend: 0 }, RESEARCH);
  const reviewed = [...ok(1), nr('review', 1, 'completed', verdict('approve'))];
  const rg = nr('accept_gate', 1, 'running');
  const decided = (decision: Gate['decision'], note: string | null = null) => [gate('accept_gate', 'accept', decision, note)];
  assert.deepEqual(r(reviewed), { kind: 'open_accept_gate', iteration: 1 });
  assert.deepEqual(r([...reviewed, rg]), { kind: 'open_accept_gate', iteration: 1, row: rg }); // revived, gate not yet opened
  assert.deepEqual(r([...reviewed, rg], decided(null)), { kind: 'wait' });
  assert.deepEqual(r([...reviewed, rg], decided('approve')), { kind: 'accept', iteration: 1 });
  assert.deepEqual(r([...reviewed, rg], decided('reject')), { kind: 'stop' });
  const irg = nr('accept_gate', 1, 'failed', INTERRUPTED);
  assert.deepEqual(r([...reviewed, irg], decided(null)), { kind: 'revive', row: irg });
  // a gate opened before D-193 (node research_gate, kind research) is revived, decided and followed the same way
  const old = nr('research_gate', 1, 'running');
  const oldGate = (decision: Gate['decision']) => [gate('research_gate', 'research', decision)];
  assert.deepEqual(r([...reviewed, old]), { kind: 'open_accept_gate', iteration: 1, row: old });
  const iold = nr('research_gate', 1, 'failed', INTERRUPTED);
  assert.deepEqual(r([...reviewed, iold], oldGate(null)), { kind: 'revive', row: iold });
  assert.deepEqual(r([...reviewed, old], oldGate('approve')), { kind: 'accept', iteration: 1 });
  assert.deepEqual(r([...reviewed, nr('research_gate', 1, 'completed')], [gate('research_gate', 'research', 'changes', 'x')]), { kind: 'build', iteration: 2 });
  const accepted = [...reviewed, nr('accept_gate', 1, 'completed')];
  const acc = nr('accept', 1, 'failed', INTERRUPTED);
  assert.deepEqual(r([...accepted, acc], decided('approve')), { kind: 'accept', iteration: 1, row: acc });
  assert.deepEqual(r([...accepted, nr('accept', 1, 'completed')], decided('approve')), { kind: 'finalize' });
  // Revise: a new round with its own second opinion; a concern goes to the builder once, then the next Accept gate
  const revised = decided('changes', 'cite it');
  assert.deepEqual(r(accepted, revised), { kind: 'build', iteration: 2 });
  assert.deepEqual(r([...accepted, ...ok(2)], revised), { kind: 'review', iteration: 2 });
  const c2 = [...accepted, ...ok(2), nr('review', 2, 'completed', verdict('changes'))];
  assert.deepEqual(r(c2, revised), { kind: 'build', iteration: 3 });
  assert.deepEqual(r([...c2, ...ok(3)], revised), { kind: 'open_accept_gate', iteration: 3 });
  // a research run that opened its PR before D-179 finishes under the PR flow, also in a Request changes round
  assert.deepEqual(kind(r([...reviewed, nr('pr', 1, 'completed')])), { kind: 'open_merge_gate', iteration: 1, row: undefined });
  const merged = [...reviewed, nr('pr', 1, 'completed'), nr('merge_gate', 1, 'completed'), ...ok(2), nr('review', 2, 'completed', verdict('approve'))];
  assert.deepEqual(r(merged, [gate('merge_gate', 'merge', 'changes', 'x')]), { kind: 'pr', iteration: 2 });
});

test('nextStep (D-122): a decision run drafts options and waits on the decision gate; Decide continues at build 1, Cancel item rejects', () => {
  const d = (nodeRuns: NodeRun[], gates: Gate[] = [], o: Partial<StepInput> = {}) =>
    nextStep({ run: baseRun, nodeRuns, gates, retro: false, config, itemCost: 0, tier: null, approvedSpend: 0, ...o }, DECISION);
  const opts = nr('options', 1, 'completed', JSON.stringify({ head_sha: 'a' }));
  const dg = nr('decision_gate', 1, 'running');
  const decided = (decision: Gate['decision']) => [gate('decision_gate', 'decision', decision, decision && 'Option 2')];
  assert.deepEqual(d([]), { kind: 'options' });
  assert.deepEqual(d([opts]), { kind: 'open_decision_gate' });
  assert.deepEqual(d([opts, dg]), { kind: 'open_decision_gate', row: dg }); // revived, gate not yet opened
  assert.deepEqual(d([opts, dg], decided(null)), { kind: 'wait' });
  assert.deepEqual(d([opts, dg], decided('approve')), { kind: 'build', iteration: 1 });
  assert.deepEqual(d([opts, dg, ...ok(1)], decided('approve')), { kind: 'review', iteration: 1 });
  assert.deepEqual(d([opts, dg], decided('reject')), { kind: 'reject' });
  const io = nr('options', 1, 'failed', INTERRUPTED);
  assert.deepEqual(d([io]), { kind: 'options', row: io });
  const idg = nr('decision_gate', 1, 'failed', INTERRUPTED);
  assert.deepEqual(d([opts, idg]), { kind: 'revive', row: idg });
  const cap = config.caps.itemCostUsd.standard;
  assert.deepEqual(d([], [], { itemCost: cap }), { kind: 'open_cost_gate', node: 'options', spent: cap, cap });
  assert.deepEqual(d([io], [], { itemCost: cap + 1 }), { kind: 'open_cost_gate', node: 'options', spent: cap + 1, cap });
  const costGate = (decision: Gate['decision']) => ({ ...gate('options', 'failure', decision), question: `Item #1 has spent $${cap} (cap $${cap}).` });
  assert.deepEqual(d([io], [costGate(null)], { itemCost: cap + 1 }), { kind: 'wait' }); // recovery at the cap: the open cost gate holds the interrupted row
  assert.equal(d([], [], { itemCost: cap - 0.01 }).kind, 'options');
  assert.deepEqual(d([], [costGate(null)], { itemCost: cap }), { kind: 'wait' });
  assert.deepEqual(d([], [costGate('approve')], { itemCost: cap, approvedSpend: cap }), { kind: 'options' });
  assert.deepEqual(d([], [costGate('reject')], { itemCost: cap }), { kind: 'stop' });
  assert.deepEqual(d([opts, dg], decided('reject'), { run: { ...baseRun, status: 'cancelled' }, retro: true }), { kind: 'done' });
  assert.deepEqual(step([]), { kind: 'build', iteration: 1 }); // the same rows without the profile are a change run
  // D-193: the round ends at an Accept gate; a run that opened its PR before D-193 finishes under the PR flow, to its merge gate
  const reviewed = [opts, nr('decision_gate', 1, 'completed'), ...ok(1), nr('review', 1, 'completed', verdict('approve'))];
  assert.deepEqual(d(reviewed, decided('approve')), { kind: 'open_accept_gate', iteration: 1 });
  assert.deepEqual(kind(d([...reviewed, nr('pr', 1, 'completed')], decided('approve'))), { kind: 'open_merge_gate', iteration: 1, row: undefined });
  const mg = [...reviewed, nr('pr', 1, 'completed'), nr('merge_gate', 1, 'running')];
  assert.deepEqual(d(mg, [...decided('approve'), gate('merge_gate', 'merge', 'approve')]), { kind: 'merge', iteration: 1 });
  assert.deepEqual(nextStep({ run: baseRun, nodeRuns: reviewed, gates: decided('approve'), retro: false, config, itemCost: 0, tier: null, approvedSpend: 0 }, DESIGN),
    { kind: 'open_accept_gate', iteration: 1 });
  // D-193: a round tested before D-193 (for its PR, no Accept check) is checked again before its Accept gate; a failure goes back to the builder
  const old = [opts, nr('decision_gate', 1, 'completed'), nr('build', 1, 'completed'), nr('test', 1, 'completed', JSON.stringify({ exit: 0, head_sha: 'a' })), nr('review', 1, 'completed', verdict('approve'))];
  assert.deepEqual(d(old, decided('approve')), { kind: 'test', iteration: 1, row: old[3] }); // again on its own row: (run_id, node, iteration) is unique
  const retested = (status: NodeRun['status'], output: object) => old.map((n) => n === old[3] ? { ...n, status, output: JSON.stringify(output) } : n);
  assert.deepEqual(d(retested('failed', { exit: 1, accept_check: true }), decided('approve')), { kind: 'build', iteration: 2 });
  assert.deepEqual(d(retested('completed', { exit: 0, accept_check: true }), decided('approve')), { kind: 'open_accept_gate', iteration: 1 });
  assert.deepEqual(kind(d([...old, nr('pr', 1, 'completed')], decided('approve'))), { kind: 'open_merge_gate', iteration: 1, row: undefined }); // with its PR, no re-check
});

test('addToRepoItem (D-193): the follow-up is routed as the accepted item, its own repository and base branch included; a root item\'s stays in its project', () => {
  const i = { id: 7, parent_id: 3, title: 'feat(x): pick a store', repository_id: 2, base_branch: 'hotfix', project_key: 'P' } as WorkItem;
  const { body, ...f } = addToRepoItem(i, 'design', 'd/7-x', '/s/outputs/7', 'docs/a.md');
  assert.deepEqual(f, { title: 'docs: add pick a store (#7) to the repository', template: 'change', status: 'queued', parent_id: 3, depends_on: [7], repository_id: 2, base_branch: 'hotfix' });
  assert.equal(body, 'Copy the folder `/s/outputs/7/`, item #7\'s accepted design, to `d/7-x/`, unchanged and with all its files.'); // no decision log for a design
  assert.equal(addToRepoItem({ ...i, parent_id: null }, 'decision', 'd/7-x', '/s/outputs/7', null).project_key, 'P');
});

test('nextStep (D-123): a design run is the options-first loop; options complete a design gate, Choose continues at build 1, Cancel item rejects', () => {
  const d = (nodeRuns: NodeRun[], gates: Gate[] = []) =>
    nextStep({ run: baseRun, nodeRuns, gates, retro: false, config, itemCost: 0, tier: null, approvedSpend: 0 }, DESIGN);
  const opts = nr('options', 1, 'completed', JSON.stringify({ head_sha: 'a' }));
  const dg = nr('decision_gate', 1, 'running');
  const decided = (decision: Gate['decision']) => [gate('decision_gate', 'design', decision, decision && 'Option 2')];
  assert.deepEqual(d([]), { kind: 'options' });
  assert.deepEqual(d([opts]), { kind: 'open_decision_gate' });
  assert.deepEqual(d([opts, dg], decided(null)), { kind: 'wait' });
  assert.deepEqual(d([opts, dg], decided('approve')), { kind: 'build', iteration: 1 });
  assert.deepEqual(d([opts, dg], decided('reject')), { kind: 'reject' });
});

test('nextStep (D-119): Request changes on a merge gate starts a new round on the same PR; earlier pr and merge_gate rows are history', () => {
  const round1 = [...ok(1), nr('review', 1, 'completed', verdict('approve')), nr('pr', 1, 'completed'), nr('merge_gate', 1, 'completed')];
  const asked = [gate('merge_gate', 'merge', 'changes', 'rename x')];
  assert.deepEqual(step(round1, asked), { kind: 'build', iteration: 2 });
  assert.deepEqual(step([...round1, nr('build', 2, 'completed')], asked), { kind: 'test', iteration: 2 });
  assert.deepEqual(step([...round1, ...ok(2)], asked), { kind: 'review', iteration: 2 }); // the new round gets its own second opinion
  const r2 = [...round1, ...ok(2), nr('review', 2, 'completed', verdict('approve'))];
  assert.deepEqual(step(r2, asked), { kind: 'pr', iteration: 2 });
  assert.deepEqual(kind(step([...r2, nr('pr', 2, 'completed')], asked)), { kind: 'open_merge_gate', iteration: 2, row: undefined });
  const mg2 = nr('merge_gate', 2, 'running');
  assert.deepEqual(step([...r2, nr('pr', 2, 'completed'), mg2], asked), { kind: 'open_merge_gate', iteration: 2, row: mg2 }); // the decided gate is round 1's
  assert.deepEqual(step([...r2, nr('pr', 2, 'completed'), mg2], [...asked, gate('merge_gate', 'merge', 'approve')]), { kind: 'merge', iteration: 2 });
  // a concern in the new round goes to the builder once, then to the PR
  const c2 = [...round1, ...ok(2), nr('review', 2, 'completed', verdict('changes'))];
  assert.deepEqual(step(c2, asked), { kind: 'build', iteration: 3 });
  assert.deepEqual(step([...c2, ...ok(3)], asked), { kind: 'pr', iteration: 3 });
  // test failures in the new round count against maxBuildAttempts
  assert.deepEqual(step([...round1, ...failedTests(2, 4)], asked), { kind: 'open_failure_gate', node: 'test', count: 3, limit: 3 });
});

test('nextStep (D-119): Rework on a review-budget failure gate opened before D-162 grants one more second opinion', () => {
  const at = (s: number) => `2026-01-01T00:00:0${s}.000Z`;
  const timed = (n: NodeRun, s: number) => ({ ...n, started_at: at(s) });
  const legacy = [...ok(1), timed(nr('review', 1, 'completed', verdict('changes')), 1), ...ok(2), timed(nr('review', 2, 'completed', verdict('changes')), 2)];
  const rework = { ...gate('review', 'failure', 'approve', 'try once more'), opened_at: at(3) };
  assert.deepEqual(step(legacy, [rework]), { kind: 'build', iteration: 3 });
  assert.deepEqual(step([...legacy, ...ok(3)], [rework]), { kind: 'review', iteration: 3 });
  assert.deepEqual(step([...legacy, ...ok(3)], []), { kind: 'pr', iteration: 3 }); // without the Rework the opinion was given
  const r3 = [...legacy, ...ok(3), timed(nr('review', 3, 'completed', verdict('changes')), 4)];
  assert.deepEqual(step(r3, [rework]), { kind: 'build', iteration: 4 });
  assert.deepEqual(step([...r3, ...ok(4)], [rework]), { kind: 'pr', iteration: 4 }); // the answer is not reviewed again
});

// ── runChange against a real store, worktree and fake-omp ──

const fakeOmp = join(import.meta.dirname, '../../test/fakes/fake-omp.ts');
const approve = '```json\n{"verdict":"approve","findings":[]}\n```';
type Script = (call: { role: 'build' | 'review'; n: number }) => string[];
const defaultScript: Script = ({ role, n }) => role === 'build'
  ? ['FAKE_OMP_SCENARIO=edit', `FAKE_OMP_EDIT=mkdir -p factory && echo ${n} > factory/f${n}.txt`]
  : ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`];

/** `parent`: the item is a child of a new item with these fields. */
function setup(t: TestContext, o: { script?: Script; test_cmd?: string | null; attempt?: number; parent?: { base_branch?: string } } = {}) {
  const repos = makeRepos();
  const db = openDb(join(repos.dir, 'f.db'));
  const bus = createBus();
  const store = createStore(db, bus);
  t.after(() => { db.close(); rmSync(repos.dir, { recursive: true, force: true }); });
  const parent = o.parent && store.createItem({ title: 'parent', ...o.parent });
  const item = store.createItem({ title: 'thing', body: 'do the thing', status: 'active', test_cmd: o.test_cmd ?? null, parent_id: parent?.id ?? null });
  const wt = worktrees.createWorktree(repos.root, join(repos.dir, 'worktrees'), { itemId: item.id, attempt: o.attempt ?? 1, base: 'origin/main' });
  const run = store.createRun({ item_id: item.id, template: 'change', attempt: o.attempt ?? 1 });
  store.updateRun(run.id, { branch: wt.branch, worktree: wt.path });
  store.transitionRun(run.id, 'pending', 'running');

  const calls: unknown[][] = [];
  let prState = 'OPEN';
  let mergedAt: unknown;
  const rec = (name: string, ret?: (...a: unknown[]) => unknown) => async (...a: unknown[]) => { calls.push([name, ...a]); return ret?.(...a); };
  const forge = {
    pushBranch: rec('pushBranch'),
    openPr: rec('openPr', () => ({ number: 7, url: 'https://example.test/pull/7' })),
    commentPr: rec('commentPr'),
    prState: async () => ({ state: prState, headRefOid: mergedAt }),
    mergePr: rec('mergePr', (_n, sha) => { prState = 'MERGED'; mergedAt = sha; }),
    closePr: rec('closePr', () => { prState = 'CLOSED'; }),
    syncMain: rec('syncMain'),
    deleteRemoteBranch: rec('deleteRemoteBranch'),
  } as unknown as Forge;
  const prompts: { role: string; n: number; prompt: string }[] = [];
  const counts = { build: 0, review: 0 };
  const f = {
    ...repos, db, store, bus, item, wt, runId: run.id, calls, prompts, stop: false,
    resumes: [] as (SessionOptions['resume'])[], // `--resume` of each build session launch, in order
    ctx: undefined as unknown as ChangeContext,
    rows: () => store.listNodeRuns(run.id),
    row: (node: string, iteration: number) => store.listNodeRuns(run.id).findLast((n) => n.node === node && n.iteration === iteration),
    decide: (decision: Gate['decision'] & string, note?: string) => store.decideGate(store.listGates({ run_id: run.id, open: true })[0].id, decision, note),
  };
  f.ctx = {
    runId: run.id, stopped: () => f.stop, store, bus, config, paths: { root: repos.root, packageDir: join(repos.root, 'factory'), sessionsDir: join(repos.dir, 'sessions'), artifactsDir: join(repos.dir, 'artifacts'), stateDir: join(repos.dir, 'state') },
    worktrees, forge, forgeOf: () => undefined,
    runSession: (prompt: string, opts: SessionOptions) => {
      const role = opts.model === config.roles.executor.standard ? 'build' : 'review';
      const n = ++counts[role];
      prompts.push({ role, n, prompt });
      if (role === 'build') f.resumes.push(opts.resume);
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
  assert.match(g.recommendation!, /^Merge — tests pass[\s\S]*\n\nArtifacts skipped: ` \*b\*\.exe ` \(invalid name\)\n\nArtifacts skipped: ` tool\.exe ` \(unsupported type\)$/);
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
    assert.equal(g.recommendation!.includes('Artifacts skipped: ` (staging dir) ` (unreadable: EACCES)'), !listed);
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
  assert.ok(g.recommendation!.includes('Artifacts skipped: ` (artifact store) ` (unreadable: EACCES)'));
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
  assert.equal(g.recommendation, `Merge — tests pass, the second opinion has no veto; it and the builder's reply follow.\n\n## Second opinion\n\nFrom: ${config.roles.reviewer.anthropic}\nWould merge.`);
  assert.ok(seen.some((a) => a.node === 'build' && a.run_id === f.runId && a.text === 'read a.txt'));
  const open = f.calls.find((c) => c[0] === 'openPr')![1] as { title: string; body: string };
  assert.equal(open.title, `#${f.item.id} thing`);
  assert.match(open.body, /do the thing[\s\S]*## Tests[\s\S]*`true`: exit 0[\s\S]*## Second opinion[\s\S]*Would merge\./);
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

/** D-119 stop rule outcome: run and item cancelled, a retro, and the worktree and local branch removed. */
const cancelled = (f: ReturnType<typeof setup>) => {
  assert.equal(f.store.getRun(f.runId).status, 'cancelled');
  assert.equal(f.store.getItem(f.item.id).status, 'cancelled');
  assert.ok(f.store.getRetro(f.runId));
  assert.equal(existsSync(f.wt.path), false);
  assert.throws(() => git(f.root, ['rev-parse', '--verify', `refs/heads/${f.wt.branch}`]));
};

test('build without commits fails; exhausted budget opens a failure gate; reject cancels the item and removes the worktree', async (t) => {
  const f = setup(t, { script: ({ role }) => role === 'build' ? ['FAKE_OMP_SCENARIO=complete'] : [] });
  await runChange(f.ctx);
  assert.equal(f.row('build', 1)!.output, 'no commits ahead of origin/main');
  assert.deepEqual(f.rows().map((n) => `${n.node}${n.iteration}:${n.status}`), ['build1:failed', 'build2:failed', 'build3:failed']);
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.equal(g.kind, 'failure');
  assert.equal(g.question, `#${f.item.id} thing: build failed 3 times (budget 3).`);
  assert.equal(g.recommendation, `Cancel item — latest build output:\n\n\`\`\`\nno commits ahead of origin/main\n\`\`\`\n\ninspect worktree \`${f.wt.path}\``); // Markdown: the raw output is fenced
  assert.equal(f.store.getItem(f.item.id).status, 'blocked');
  assert.equal(f.store.getRun(f.runId).status, 'paused');

  f.decide('reject');
  await runChange(f.ctx);
  cancelled(f);
  assert.equal(f.store.getRetro(f.runId)!.failures.length, 3);
  assert.deepEqual(f.calls.filter((c) => c[0] === 'closePr' || c[0] === 'deleteRemoteBranch'), []); // no PR, nothing pushed
});

test('rejecting a review-budget failure gate (opened before D-162) cancels the item and removes the worktree', async (t) => {
  const f = setup(t);
  f.store.transitionItem(f.item.id, 'active', 'blocked');
  f.store.openGate({ run_id: f.runId, node: 'review', kind: 'failure', question: `#${f.item.id} thing: review failed 3 times.` });
  f.store.transitionRun(f.runId, 'running', 'paused');
  f.decide('reject');
  await runChange(f.ctx);
  cancelled(f);
});

test('rejecting a failure gate with a PR on the run closes it with the note', async (t) => {
  const f = setup(t, { script: ({ role }) => role === 'build' ? ['FAKE_OMP_SCENARIO=complete'] : [] });
  await runChange(f.ctx);
  f.store.updateRun(f.runId, { pr_number: 7 }); // e.g. a Request changes round that ran out of build attempts
  f.decide('reject', 'not worth it');
  await runChange(f.ctx);
  assert.deepEqual(f.calls.filter((c) => c[0] === 'closePr'), [['closePr', 7, 'not worth it']]);
  cancelled(f);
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
  assert.match(g.recommendation!, /^Cancel item — latest test output:\n\n```\nexit 1\n/);

  f.store.updateItem(f.item.id, { test_cmd: 'true' });
  const note = 'Ignore "do the thing": instead do the other thing, and never touch the thing.';
  f.store.updateItem(f.item.id, { body: 'Requirement: do the thing.' });
  f.decide('approve', note);
  await runChange(f.ctx);
  const notes = '## From the human';
  const build4 = f.prompts.find((p) => p.role === 'build' && p.n === 4)!.prompt;
  const review4 = f.prompts.find((p) => p.role === 'review')!.prompt;
  for (const p of [build4, review4]) {
    assert.ok(p.includes('Requirement: do the thing.'));
    assert.ok(p.slice(p.indexOf(notes)).includes(`- (failure gate, Rework) ${note}`));
  }
  assert.equal(f.row('test', 4)!.status, 'completed');
  assert.equal(f.store.getItem(f.item.id).status, 'active');
  assert.equal(f.store.listGates({ run_id: f.runId, open: true })[0].kind, 'merge');

  f.decide('reject', 'wrong approach');
  await runChange(f.ctx);
  assert.deepEqual(f.calls.find((c) => c[0] === 'closePr'), ['closePr', 7, 'wrong approach']);
  assert.deepEqual(f.calls.find((c) => c[0] === 'deleteRemoteBranch'), ['deleteRemoteBranch', f.wt.branch]);
  assert.equal(f.row('merge_gate', 4)!.status, 'failed');
  cancelled(f);
});

test('research (D-121): the artifact check replaces the default test; its reasons feed the next build; the brief and the review focus reach the prompts', async (t) => {
  const f = setup(t, {
    script: ({ role, n }) => role === 'review' ? ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`]
      : ['FAKE_OMP_SCENARIO=edit', n === 1 ? `mkdir -p ${dir} && printf '## Question\\n' > ${dir}/README.md && echo x > stray.txt`
        : `git rm -q stray.txt && printf '## Question\\n## Findings\\n## Options and implications\\n## Confidence and unknowns\\n## Recommendation\\n' > ${dir}/README.md`].map((v, k) => k ? `FAKE_OMP_EDIT=${v}` : v),
  });
  const dir = artifactDir(f.item);
  config.defaultTestCmd = 'exit 7'; // never run for research
  t.after(() => { config.defaultTestCmd = 'true'; });
  await runChange(f.ctx, RESEARCH);
  const t1 = JSON.parse(f.row('test', 1)!.output!);
  assert.equal(t1.exit, 1);
  assert.match(t1.head_sha, /^[0-9a-f]{40}$/);
  assert.equal(t1.tail, [`${dir}/README.md has no \`## Findings\` heading`, `${dir}/README.md has no \`## Options and implications\` heading`,
    `${dir}/README.md has no \`## Confidence and unknowns\` heading`, `${dir}/README.md has no \`## Recommendation\` heading`, `stray.txt is outside ${dir}/`].join('\n'));
  const build = (n: number) => f.prompts.find((p) => p.role === 'build' && p.n === n)!.prompt;
  assert.match(build(1), new RegExp(`\\n## Output\\n\\nThis item's deliverable is a research document[^\\n]*\`${dir}/README\\.md\``));
  assert.ok(build(2).includes(`## The last attempt did not pass\n\n\`\`\`\nexit 1\n${t1.tail}\n\`\`\``));
  assert.deepEqual(JSON.parse(f.row('test', 2)!.output!).tail, `artifact check of ${dir}/ passed`);
  const review = f.prompts.find((p) => p.role === 'review')!.prompt;
  assert.match(review, new RegExp(`\\n## Focus\\n\\nThis is a research item\\. Its deliverable is the document \`${dir}/README\\.md\``));
  assert.ok(review.includes(`## Test output (\`artifact check of ${dir}/\`)`));
  assert.equal(f.store.listGates({ run_id: f.runId, open: true })[0].kind, 'accept'); // D-179: no PR
});

const HEADINGS = `printf '## Question\\n## Findings\\n## Options and implications\\n## Confidence and unknowns\\n## Recommendation\\n'`;
/** A research build that writes a passing README and a nested results file; the reviewer approves. */
const researching = (dir: () => string): Script => ({ role, n }) => role === 'review' ? ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`]
  : ['FAKE_OMP_SCENARIO=edit', `FAKE_OMP_EDIT=mkdir -p ${dir()}/raw && ${HEADINGS} > ${dir()}/README.md && echo ${n} > ${dir()}/raw/r${n}.csv`];
const acceptGate = (f: ReturnType<typeof setup>) => f.store.listGates({ run_id: f.runId, open: true }).find((g) => g.kind === 'accept');

test('research (D-179, D-191): the round ends at an Accept gate with no PR or push; Accept keeps the checked folder in the state directory, commits nothing, then done and cleaned up', async (t) => {
  const f = setup(t, { script: researching(() => dir) });
  const dir = artifactDir(f.item);
  const kept = outputDir(f.ctx.paths.stateDir, f.item.id);
  await runChange(f.ctx, RESEARCH);
  const g = acceptGate(f)!;
  assert.equal(g.node, 'accept_gate');
  assert.equal(g.question, `Accept the research for #${f.item.id} thing? Accept keeps \`${dir}/\` in the factory (${kept}); nothing is committed.`);
  assert.equal(g.recommendation, `Accept — the document passes its check, the second opinion has no veto; it and the builder's reply follow.\n\n## Second opinion\n\nFrom: ${config.roles.reviewer.anthropic}\nWould merge.`);
  const t1 = JSON.parse(f.row('test', 1)!.output!);
  assert.equal(t1.dir, dir);
  assert.equal(f.store.getRun(f.runId).head_sha, t1.head_sha);
  assert.equal(f.store.getRun(f.runId).status, 'paused');
  assert.equal(f.store.getItem(f.item.id).status, 'active');
  assert.deepEqual(f.calls, []); // nothing pushed, no PR

  await runChange(f.ctx, RESEARCH); // still open: no-op
  assert.deepEqual(f.calls, []);
  writeFileSync(join(f.wt.path, dir, 'README.md'), 'changed after the check\n'); // Accept keeps the checked commit, not the worktree
  const main = git(f.root, ['rev-parse', 'main']);
  f.decide('approve');
  await runChange(f.ctx, RESEARCH);
  assert.deepEqual(f.calls, []); // nothing committed, pushed or opened; no remote branch to delete
  assert.equal(git(f.root, ['rev-parse', 'main']), main);
  assert.deepEqual(storedOutputs(f.ctx.paths.stateDir, f.item.id), { dir: kept, files: ['README.md', 'raw/r1.csv'], more: 0 });
  assert.match(readFileSync(join(kept, 'README.md'), 'utf8'), /^## Question\n/);
  assert.deepEqual(JSON.parse(f.row('accept', 1)!.output!), { head_sha: t1.head_sha, dir, kept });
  assert.equal(f.store.getItem(f.item.id).status, 'done');
  assert.equal(f.store.getRun(f.runId).status, 'completed');
  assert.equal(existsSync(f.wt.path), false);
  assert.throws(() => git(f.root, ['rev-parse', '--verify', `refs/heads/${f.wt.branch}`]));
  assert.deepEqual(f.rows().map((n) => `${n.node}:${n.status}`),
    ['build:completed', 'test:completed', 'review:completed', 'accept_gate:completed', 'accept:completed', 'retro:completed']);
});

test('research (D-179): Revise with a note runs a new round (build, check, second opinion) on the same branch and opens a new Accept gate', async (t) => {
  const f = setup(t, { script: researching(() => dir) });
  const dir = artifactDir(f.item);
  await runChange(f.ctx, RESEARCH);
  f.decide('changes', 'cite the benchmark source');
  await runChange(f.ctx, RESEARCH);
  const build2 = f.prompts.find((p) => p.role === 'build' && p.n === 2)!.prompt;
  assert.ok(build2.includes('- (accept gate, Revise) cite the benchmark source'));
  assert.ok(f.prompts.find((p) => p.role === 'review' && p.n === 2)!.prompt.includes('- (accept gate, Revise) cite the benchmark source'));
  assert.equal(f.store.getRun(f.runId).branch, f.wt.branch);
  assert.equal(acceptGate(f)!.id, f.store.listRunGates(f.runId).at(-1)!.id);
  assert.equal(f.store.listRunGates(f.runId).filter((g) => g.kind === 'accept').length, 2);
  const t2 = JSON.parse(f.row('test', 2)!.output!);
  assert.equal(f.store.getRun(f.runId).head_sha, t2.head_sha); // the new round's checked head
  assert.deepEqual(f.rows().map((n) => `${n.node}#${n.iteration}:${n.status}`),
    ['build#1:completed', 'test#1:completed', 'review#1:completed', 'accept_gate#1:completed', 'build#2:completed', 'test#2:completed', 'review#2:completed', 'accept_gate#2:running']);
  assert.deepEqual(f.calls, []);
  assert.ok(git(f.wt.path, ['ls-tree', '-r', '--name-only', 'HEAD', '--', `${dir}/raw/`]).includes(`${dir}/raw/r2.csv`));
});

test('research (D-179): Discard cancels the run and the item and removes the worktree and branch; nothing remote is touched', async (t) => {
  const f = setup(t, { script: researching(() => dir) });
  const dir = artifactDir(f.item);
  await runChange(f.ctx, RESEARCH);
  f.decide('reject', 'not needed');
  await runChange(f.ctx, RESEARCH);
  cancelled(f);
  assert.equal(f.row('accept_gate', 1)!.status, 'failed');
  assert.deepEqual(f.calls, []);
  assert.equal(existsSync(join(f.ctx.paths.artifactsDir, 'runs', String(f.runId))), false);
});

test('research (D-121): the check reads committed regular files at the tested head, and paths untrimmed', async (t) => {
  const headings = `printf '## Question\\n## Findings\\n## Options and implications\\n## Confidence and unknowns\\n## Recommendation\\n'`;
  // README.md is a committed symlink to a valid file, and " <dir>/x.md" (leading space) is outside the folder.
  const f = setup(t, { script: () => ['FAKE_OMP_SCENARIO=edit', `FAKE_OMP_EDIT=mkdir -p ${dir} " ${dir}" && ${headings} > ${dir}/real.md && ln -sf real.md ${dir}/README.md && echo x > " ${dir}/x.md"`] });
  const dir = artifactDir(f.item);
  await runChange(f.ctx, RESEARCH);
  // D-179: and Accept would keep a symlink the Accept gate cannot show.
  assert.equal(JSON.parse(f.row('test', 1)!.output!).tail,
    `${dir}/README.md is missing or not a regular file\n ${dir}/x.md is outside ${dir}/\n"${dir}/README.md" is not a regular file; the Accept gate cannot show it`);
});

const ADR = '# Use X\n\nStatus: Proposed\n\n## Context\nc\n## Options\n### Option 1: X\np\n### Option 2: Y\np\n## Recommendation\nX\n';
const ACCEPTED = ADR.replace('Proposed', 'Accepted').replace('## Recommendation\nX\n', '## Decision\nOption 2: Y\n## Consequences\nc\n');
const writeReadme = (dir: string, text: string) => `FAKE_OMP_EDIT=mkdir -p ${dir} && printf '${text.replaceAll('\n', '\\n')}' > ${dir}/README.md`;

test('decision (D-122): the options session commits a draft, the gate shows it; Cancel item cancels the run, returns the item to ready and removes the worktree', async (t) => {
  const f = setup(t, { script: () => ['FAKE_OMP_SCENARIO=edit', writeReadme(dir, ADR)] });
  const dir = artifactDir(f.item);
  await runChange(f.ctx, DECISION);
  const o = f.row('options', 1)!;
  assert.equal(o.status, 'completed');
  assert.equal(JSON.parse(o.output!).head_sha, git(f.wt.path, ['rev-parse', 'HEAD']));
  assert.equal(git(f.wt.path, ['show', `HEAD:${dir}/README.md`], { raw: true }), ADR);
  assert.match(f.prompts[0].prompt, /\n## Output\n\nThis session drafts the options of an architecture decision record/);
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.deepEqual([g.kind, g.node, g.question, g.recommendation], ['decision', 'decision_gate', `Decide #${f.item.id} thing: which option?`, ADR]);
  assert.deepEqual([f.store.getItem(f.item.id).status, f.store.getRun(f.runId).status, f.row('decision_gate', 1)!.status], ['blocked', 'paused', 'running']);
  f.decide('reject', 'not now');
  await runChange(f.ctx, DECISION);
  assert.deepEqual([f.store.getItem(f.item.id).status, f.store.getRun(f.runId).status, f.row('decision_gate', 1)!.status], ['ready', 'cancelled', 'failed']);
  assert.ok(f.store.getRetro(f.runId));
  assert.equal(existsSync(f.wt.path), false);
  assert.throws(() => git(f.root, ['rev-parse', '--verify', `refs/heads/${f.wt.branch}`]));
  assert.deepEqual(f.calls, []); // nothing pushed, no PR
});

test('decision (D-122): Decide runs the build with the note and the decision brief; the test checks the accepted record', async (t) => {
  const f = setup(t, {
    script: ({ role, n }) => role === 'review' ? ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`] : ['FAKE_OMP_SCENARIO=edit', writeReadme(dir, n === 1 ? ADR : ACCEPTED)],
  });
  const dir = artifactDir(f.item);
  await runChange(f.ctx, DECISION);
  f.decide('approve', 'Option 2: Y');
  await runChange(f.ctx, DECISION);
  assert.equal(f.row('decision_gate', 1)!.status, 'completed');
  const build = f.prompts.find((p) => p.role === 'build' && p.n === 2)!.prompt;
  assert.ok(build.includes('\n- (decision gate, Decide) Option 2: Y\n'));
  assert.match(build, /\n## Output\n\nThis item's deliverable is an architecture decision record/);
  assert.equal(JSON.parse(f.row('test', 1)!.output!).tail, `artifact check of ${dir}/ passed`);
  assert.equal(f.store.listGates({ run_id: f.runId, open: true })[0].kind, 'accept');
});

test('decision (D-193): the round ends at an Accept gate; Accept with Add to the repository keeps the record, commits nothing and queues one change sibling', async (t) => {
  const f = setup(t, {
    parent: { base_branch: 'release' },
    script: ({ role, n }) => role === 'review' ? ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`] : ['FAKE_OMP_SCENARIO=edit', writeReadme(dir, n === 1 ? ADR : ACCEPTED)],
  });
  f.store.updateItem(f.item.id, { title: 'feat(factory): pick a store' });
  const dir = artifactDir(f.store.getItem(f.item.id));
  const kept = outputDir(f.ctx.paths.stateDir, f.item.id);
  await runChange(f.ctx, DECISION);
  f.decide('approve', 'Option 2: Y');
  await runChange(f.ctx, DECISION);
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.deepEqual([g.kind, g.node, g.question], ['accept', 'accept_gate', `Accept the decision for #${f.item.id} feat(factory): pick a store? Accept keeps \`${dir}/\` in the factory (${kept}); nothing is committed.`]);
  const main = git(f.root, ['rev-parse', 'main']);
  f.store.decideGate(g.id, 'approve', undefined, true);
  await runChange(f.ctx, DECISION);
  assert.deepEqual(f.calls, []); // nothing pushed, no PR, no merge gate
  assert.equal(git(f.root, ['rev-parse', 'main']), main);
  assert.deepEqual(storedOutputs(f.ctx.paths.stateDir, f.item.id), { dir: kept, files: ['README.md'], more: 0 });
  assert.equal(readFileSync(join(kept, 'README.md'), 'utf8'), ACCEPTED);
  assert.deepEqual([f.store.getItem(f.item.id).status, f.store.getRun(f.runId).status], ['done', 'completed']);
  const siblings = f.store.getChildren(f.item.parent_id!).filter((s) => s.id !== f.item.id);
  assert.equal(siblings.length, 1);
  const [s] = siblings;
  assert.deepEqual([s.title, s.template, s.status, s.base_branch], [`docs: add pick a store (#${f.item.id}) to the repository`, 'change', 'queued', null]);
  assert.equal(storedOutputs(f.ctx.paths.stateDir, s.id), null); // the follow-up copies the accepted item's kept folder; it keeps nothing of its own
  assert.equal(s.body, `Copy the folder \`${kept}/\`, item #${f.item.id}'s accepted decision, to \`${dir}/\`, unchanged and with all its files.\n\n`
    + `Add an entry to the decision log in \`docs/factory/architecture.md\` that summarises the decision and links \`${dir}/README.md\`.`);
  assert.deepEqual(f.store.getDeps(s.id).map((x) => x.id), [f.item.id]);
  assert.equal(f.store.baseBranchOf(s.id), 'release'); // inherited from the parent
});

test('decision (D-193): a round whose test passed before D-193, with no PR yet, runs the Accept check again on that row and opens the Accept gate', async (t) => {
  const f = setup(t, {
    script: ({ role, n }) => role === 'review' ? ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`] : ['FAKE_OMP_SCENARIO=edit', writeReadme(dir, n === 1 ? ADR : ACCEPTED)],
  });
  const dir = artifactDir(f.item);
  await runChange(f.ctx, DECISION);
  f.decide('approve', 'Option 2: Y');
  await runChange(f.ctx, DECISION);
  // Back to where a pre-D-193 run stood after its second opinion: test passed without the Accept check, no Accept gate, the PR next.
  const test = f.row('test', 1)!;
  const { accept_check, ...before } = JSON.parse(test.output!);
  assert.equal(accept_check, true);
  f.store.updateNodeRun(test.id, { output: JSON.stringify(before) });
  f.db.exec(`DELETE FROM gates WHERE node = 'accept_gate'; DELETE FROM node_runs WHERE node = 'accept_gate'`);
  f.store.transitionRun(f.runId, 'paused', 'running');
  await runChange(f.ctx, DECISION);
  assert.equal(f.store.getRun(f.runId).status, 'paused');
  assert.deepEqual(f.rows().filter((n) => n.node === 'test').map((n) => [n.id, n.status, JSON.parse(n.output!).accept_check]), [[test.id, 'completed', true]]);
  assert.equal(f.store.listGates({ run_id: f.runId, open: true })[0].kind, 'accept');
  assert.deepEqual(f.calls, []);
});

test('decision (D-122): a rename while the gate is open keeps the folder; a note-free Decide points build, rework and review at the draft commit', async (t) => {
  const f = setup(t, {
    script: ({ role, n }) => role === 'review' ? ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`]
      : ['FAKE_OMP_SCENARIO=edit', writeReadme(dir, n === 1 ? ADR : n === 2 ? ACCEPTED.replace('## Consequences\n', '') : ACCEPTED)],
  });
  const dir = artifactDir(f.item);
  await runChange(f.ctx, DECISION);
  const draft = JSON.parse(f.row('options', 1)!.output!);
  assert.deepEqual(draft.dir, dir);
  f.store.updateItem(f.item.id, { title: 'renamed' });
  assert.notEqual(artifactDir(f.store.getItem(f.item.id)), dir);
  f.decide('approve');
  await runChange(f.ctx, DECISION);
  assert.equal(JSON.parse(f.row('test', 1)!.output!).tail, `${dir}/README.md has no \`## Consequences\` heading`);
  assert.equal(JSON.parse(f.row('test', 2)!.output!).tail, `artifact check of ${dir}/ passed`);
  const show = `git show ${draft.head_sha}:${dir}/README.md`;
  for (const p of f.prompts.slice(1)) assert.ok(p.prompt.includes(show), `${p.role} ${p.n}`); // builds 1 and 2, and the review
  assert.deepEqual(f.prompts.slice(1).map((p) => p.role), ['build', 'build', 'review']);
  assert.equal(f.store.listGates({ run_id: f.runId, open: true })[0].kind, 'accept');
});

test('decision (D-122): a draft with one option fails the run and hands the item back as ready', async (t) => {
  const f = setup(t, { script: () => ['FAKE_OMP_SCENARIO=edit', writeReadme(dir, '### Option 1: X\n')] });
  const dir = artifactDir(f.item);
  await runChange(f.ctx, DECISION);
  assert.deepEqual([f.store.getItem(f.item.id).status, f.store.getRun(f.runId).status], ['ready', 'failed']);
  assert.match(f.row('options', 1)!.output!, /options check failed: .*has 1 `### Option N: <name>` heading/);
  assert.equal(f.store.listGates({ run_id: f.runId }).length, 0);
});

const WIRE = '<svg xmlns="http://www.w3.org/2000/svg"/>';
const wireframes = (dir: string, readme: string, ...names: string[]) =>
  `FAKE_OMP_EDIT=mkdir -p ${dir} && printf '${readme.replaceAll('\n', '\\n')}' > ${dir}/README.md${names.map((n) => ` && echo '${WIRE}' > ${dir}/${n}`).join('')}`;

test('design (D-123): the options session commits wireframes, the design gate lists them; Choose builds the final design and the test passes it', async (t) => {
  const readme = '# UI\n\n### Option 1: A\np\n### Option 2: B\np\n## Recommendation\nA\n';
  const final = '# UI\n\n## Chosen design\nB\n## Routes and components\nr\n## States\ns\n## Accessibility\na\n';
  const f = setup(t, {
    script: ({ role, n }) => role === 'review' ? ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${approve}`]
      : ['FAKE_OMP_SCENARIO=edit', n === 1 ? `${wireframes(dir, readme, 'option-1.svg', 'option-2.svg')} && mkdir ${dir}/option-3.svg && echo x > ${dir}/option-3.svg/a` : wireframes(dir, final, 'wireframe.svg')],
  });
  const dir = artifactDir(f.item);
  await runChange(f.ctx, DESIGN);
  assert.match(f.prompts[0].prompt, /\n## Output\n\nThis session proposes the designs/);
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.deepEqual([g.kind, g.node, g.question], ['design', 'decision_gate', `Choose a design for #${f.item.id} thing`]);
  assert.ok(g.recommendation!.startsWith(readme));
  assert.ok(g.recommendation!.endsWith(`\n\n## Wireframes\n\n- \`${dir}/option-1.svg\`\n- \`${dir}/option-2.svg\``));
  // The committed draft's files beside the README are the gate's artifacts, served from the blob store.
  assert.deepEqual(g.artifacts.map((a) => [a.name, a.mime]), [['option-1.svg', 'image/svg+xml'], ['option-2.svg', 'image/svg+xml']]);
  assert.equal(readFileSync(join(f.dir, 'artifacts', 'blobs', g.artifacts[0].sha256), 'utf8'), `${WIRE}\n`);
  f.decide('approve', 'Option 2');
  await runChange(f.ctx, DESIGN);
  const build = f.prompts.find((p) => p.role === 'build' && p.n === 2)!.prompt;
  assert.ok(build.includes('\n- (design gate, Choose) Option 2\n'));
  assert.match(build, /\n## Output\n\nThis item's deliverable is a design/);
  assert.equal(JSON.parse(f.row('test', 1)!.output!).tail, `artifact check of ${dir}/ passed`);
  const ag = f.store.listGates({ run_id: f.runId, open: true })[0];
  assert.deepEqual([ag.kind, ag.question.split('?')[0]], ['accept', `Accept the design for #${f.item.id} thing`]);
  // D-193: Accept without Add to the repository keeps the design and queues nothing
  f.decide('approve');
  await runChange(f.ctx, DESIGN);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(storedOutputs(f.ctx.paths.stateDir, f.item.id)?.files, ['README.md', 'option-1.svg', 'option-2.svg', 'option-3.svg/a', 'wireframe.svg']); // the whole folder
  assert.equal(f.store.getItem(f.item.id).status, 'done');
  assert.deepEqual(f.store.listItems({}).map((i) => i.id), [f.item.id]);
});

test('design (D-123): a draft with one wireframe fails the run and hands the item back as ready', async (t) => {
  const readme = '# UI\n\n### Option 1: A\np\n### Option 2: B\np\n';
  const f = setup(t, { script: () => ['FAKE_OMP_SCENARIO=edit', wireframes(dir, readme, 'option-1.svg')] });
  const dir = artifactDir(f.item);
  await runChange(f.ctx, DESIGN);
  assert.deepEqual([f.store.getItem(f.item.id).status, f.store.getRun(f.runId).status], ['ready', 'failed']);
  assert.match(f.row('options', 1)!.output!, /options check failed: .*option-2\.svg, option-2\.html or option-2\.md is missing/);
  assert.equal(f.store.listGates({ run_id: f.runId }).length, 0);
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

test('an opinion with nothing it would hold the merge for goes to the PR, not back to the builder', async (t) => {
  const text = '```json\n{"verdict":"changes","findings":[{"severity":"advisory","text":"harden x"},{"severity":"advisory","text":"style y"}]}\n```';
  const f = setup(t, { script: (c) => c.role === 'review' ? ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${text}`] : defaultScript(c) });
  await runChange(f.ctx);
  assert.equal(f.rows().filter((n) => n.node === 'build').length, 1);
  assert.equal(JSON.parse(f.row('review', 1)!.output!).verdict, 'approve');
  const body = (f.calls.find((c) => c[0] === 'openPr')![1] as { body: string }).body;
  assert.ok(body.includes('Would merge.\n\n### Also noted\n\n- harden x\n- style y'));
  assert.ok(!body.includes("Builder's reply")); // nothing was put to the builder
  assert.ok((f.calls.find((c) => c[0] === 'commentPr')![2] as string).includes('Also noted'));
  f.decide('approve');
  await runChange(f.ctx);
  assert.deepEqual(f.store.getRetro(f.runId)!.findings, ['[advisory] harden x', '[advisory] style y']);
});

test('the PR carries the whole opinion, also what the builder was asked about, and the builder\'s reply', async (t) => {
  const r1 = '```json\n{"verdict":"changes","findings":[{"severity":"blocking","text":"fix a"},{"severity":"advisory","text":"harden x"}]}\n```';
  const f = setup(t, { script: (c) => c.role === 'review' && c.n === 1 ? ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${r1}`] : defaultScript(c) });
  await runChange(f.ctx);
  assert.equal(f.rows().filter((n) => n.node === 'build').length, 2);
  const body = (f.calls.find((c) => c[0] === 'openPr')![1] as { body: string }).body;
  assert.ok(body.includes('Would not merge yet: **1 concern**\n\n- fix a\n\n### Also noted\n\n- harden x\n\n## Builder\'s reply\n\n'));
  assert.ok((f.calls.find((c) => c[0] === 'commentPr')![2] as string).includes('- harden x'));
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

test('merge reject records its retro with the cancellation; a stop during remote deletion keeps the worktree, and the relaunch repeats nothing', async (t) => {
  const f = setup(t);
  await runChange(f.ctx);
  f.decide('reject', 'no');
  f.ctx.forge.deleteRemoteBranch = async () => { f.stop = true; return true; };
  await runChange(f.ctx);
  assert.equal(f.store.getRun(f.runId).status, 'cancelled');
  assert.equal(f.store.getItem(f.item.id).status, 'cancelled');
  assert.ok(f.store.getRetro(f.runId));
  assert.ok(existsSync(f.wt.path));

  f.stop = false;
  const events = f.store.listEvents({ limit: 1000 }).length;
  const calls = f.calls.length;
  await runChange(f.ctx); // relaunch after the daemon restarts
  assert.equal(f.store.listEvents({ limit: 1000 }).length, events);
  assert.equal(f.calls.length, calls);
  assert.equal(f.rows().filter((n) => n.node === 'retro').length, 1);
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
  assert.equal(g.question, `Item #${f.item.id} has spent $0.02 (cap $0.015).`);
  assert.ok(isCostGate(g));
  assert.equal(costGateSpend(g), 0.02);
  assert.equal(g.recommendation, '- [blocking] fix it');
  assert.equal(f.store.getItem(f.item.id).status, 'blocked');
  assert.equal(f.store.getRun(f.runId).status, 'paused');

  f.decide('approve'); // cap is now 0.02 + 0.015 = 0.035: build 2 runs; its answer is not reviewed again
  await runChange(f.ctx);
  assert.deepEqual(f.prompts.map((p) => p.role), ['build', 'review', 'build']);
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
  assert.equal(f.store.listGates({ run_id: f.runId, open: true })[0].recommendation, '- [blocking] fix it');
});

test('rejecting a cost gate cancels the item even when recovery left an interrupted node', async (t) => {
  const f = setup(t);
  f.ctx.config = { ...config, caps: capOf(0.01) };
  await runChange(f.ctx);
  assert.equal(f.store.listGates({ run_id: f.runId, open: true })[0].question, `Item #${f.item.id} has spent $0.01 (cap $0.01).`);
  // Restart recovery marks the node that was running when the daemon stopped.
  const row = f.store.createNodeRun({ run_id: f.runId, node: 'review', iteration: 1 });
  f.store.transitionNodeRun(row.id, 'pending', 'running');
  f.store.updateNodeRun(row.id, { output: INTERRUPTED });
  f.store.transitionNodeRun(row.id, 'running', 'failed');
  f.decide('reject');
  await runChange(f.ctx);
  cancelled(f);
  assert.equal(f.store.listGates({ run_id: f.runId }).length, 1);
  assert.deepEqual(f.prompts.map((p) => p.role), ['build']);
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
  assert.equal(g.question, `Item #${f.item.id} has spent $0.02 (cap $0.015).`);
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
  /** The session profile block at the head of the role's first prompt; '' when the prompt has none. */
  const appended = (role: string) => {
    const p = f.prompts.find((x) => x.role === role)!.prompt;
    return p.startsWith(PROFILE_OPEN) ? p.slice(PROFILE_OPEN.length, p.indexOf(PROFILE_CLOSE)) : '';
  };
  return Object.assign(f, { argv, appended });
}

test('profiles reach the session: -e once per extension, one prompt block with skill line, persona and personal learnings; first activity names the profiles', async (t) => {
  const f = profiled(t, true);
  const acts: Activity[] = [];
  f.bus.subscribeActivity((a) => acts.push(a));
  await runChange(f.ctx);
  const a = f.argv('build');
  assert.deepEqual(a.flatMap((x, i) => (x === '-e' && !a[i + 1].endsWith('safety-extension.ts') ? [a[i + 1]] : [])), [join(f.root, 'ext.ts')]);
  assert.ok(!a.includes('--append-system-prompt'));
  assert.equal(f.appended('build'), 'Read skill://impeccable before you start; follow it.\n\n## ui\n\nBe a picky UI reviewer.\n\n## Personal learnings\n\nPrefer small diffs.\n');
  assert.equal(f.appended('review'), '## Personal learnings\n\nPrefer small diffs.\n'); // profile 'ui' is build-only
  assert.deepEqual(f.argv('review').filter((x) => x === '-e').length, 2); // 'mine' matches every node, plus the safety extension (D-156)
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
  assert.match(f.appended('build'), /\[session profile text truncated at 64 KiB\]\n$/);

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
  assert.match(f.appended('build'), /\[session profile text truncated at 64 KiB\]\n$/);
});

test('profile text never becomes --append-system-prompt, so omp keeps its own APPEND_SYSTEM.md discovery; a profile with no text leaves the prompt as it was', async (t) => {
  const f = profiled(t, true);
  mkdirSync(join(f.wt.path, '.omp'), { recursive: true });
  writeFileSync(join(f.wt.path, '.omp', 'APPEND_SYSTEM.md'), 'Project guidance.\n');
  await runChange(f.ctx);
  for (const role of ['build', 'review']) assert.ok(!f.argv(role).includes('--append-system-prompt'));
  assert.ok(!f.appended('build').includes('Project guidance.'));
  const build = f.prompts.find((x) => x.role === 'build')!.prompt;
  assert.ok(build.startsWith(PROFILE_OPEN) && build.slice(build.indexOf(PROFILE_CLOSE) + PROFILE_CLOSE.length).startsWith('# '));

  const g = profiled(t, false);
  g.ctx.config = { ...g.ctx.config, sessions: [{ name: 'x', match: {}, extensions: ['ext.ts'] }] };
  await runChange(g.ctx);
  assert.ok(g.prompts.find((x) => x.role === 'build')!.prompt.startsWith('# '));
  assert.equal(g.appended('build'), '');
});

test('an extension named twice (relative and a non-normalized absolute alias) is passed once; persona and learnings text is not trimmed', async (t) => {
  const f = profiled(t, false);
  writeFileSync(join(f.root, '.factory', 'personas', 'ui.md'), '    indented();\n');
  writeFileSync(join(f.root, '.factory', 'learnings.local.md'), '\tfirst\n');
  f.ctx.config = { ...f.ctx.config, sessions: [...f.ctx.config.sessions, { name: 'abs', match: {}, extensions: [`${f.root}/./ext.ts`] }] };
  await runChange(f.ctx);
  const a = f.argv('build');
  assert.deepEqual(a.flatMap((x, i) => (x === '-e' && !a[i + 1].endsWith('safety-extension.ts') ? [a[i + 1]] : [])), [join(f.root, 'ext.ts')]);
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

test('an extension directory is passed through whatever it holds, so a resource-only package reaches omp; a FIFO extension never does', async (t) => {
  const f = profiled(t, false);
  f.ctx.config = { ...f.ctx.config, sessions: [{ name: 'rev', match: { nodes: ['review'] }, extensions: ['pack'] }] };
  mkdirSync(join(f.root, 'pack', 'skills', 'review'), { recursive: true });
  writeFileSync(join(f.root, 'pack', 'skills', 'review', 'SKILL.md'), '# review\n');
  await runChange(f.ctx);
  assert.equal(f.row('review', 1)?.status, 'completed');
  const a = f.argv('review');
  assert.equal(a[a.indexOf('-e') + 1], join(f.root, 'pack'));

  const g = profiled(t, false);
  g.ctx.config = { ...g.ctx.config, sessions: [{ name: 'rev', match: { nodes: ['review'] }, extensions: ['ext.ts'] }] };
  rmSync(join(g.root, 'ext.ts'));
  execFileSync('mkfifo', [join(g.root, 'ext.ts')]);
  await runChange(g.ctx);
  assert.equal(g.row('review', 1)?.status, 'failed');
  assert.match(g.row('review', 1)!.output!, /not a regular file or directory/);
});

test('a multi-byte persona is cut on a character boundary and the prompt ends with the truncation note', async (t) => {
  const f = profiled(t, false);
  writeFileSync(join(f.root, '.factory', 'personas', 'ui.md'), 'é'.repeat(40_000));
  await runChange(f.ctx);
  const text = f.appended('build');
  assert.ok(Buffer.byteLength(text) <= 64 * 1024);
  assert.match(text, /\[session profile text truncated at 64 KiB\]\n$/);
  assert.ok(!text.includes('\uFFFD'));
});

const changesOf = (...findings: object[]) => '```json\n' + JSON.stringify({ verdict: 'changes', findings }) + '\n```';

test('D-160: the answer to the opinion resumes the session of the first build', async (t) => {
  let file = '';
  const f = setup(t, { script: (c) => {
    if (c.role === 'build') return defaultScript(c);
    if (c.n === 1) { // build 1 ran in a session whose file still exists (set before build 2 is prepared)
      file = join(f.dir, 'build1.jsonl');
      writeFileSync(file, '');
      f.store.updateNodeRun(f.row('build', 1)!.id, { session_file: file });
    }
    return ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${changesOf({ severity: 'blocking', text: 'fix a' })}`];
  } });
  await runChange(f.ctx);
  const spent = f.row('build', 1)!.cost_usd;
  assert.deepEqual(f.resumes, [undefined, { file, costUsd: JSON.parse(f.row('build', 1)!.output!).session_cost_usd }]);
  assert.equal(f.resumes[1]!.costUsd, spent);
  assert.equal(f.row('build', 2)!.cost_usd, 0); // the fake reports the same session total again: nothing new was spent
  assert.equal(JSON.parse(f.row('build', 2)!.output!).resumed, true);
});

test('D-160: a resumed session that errors is replaced by one fresh session in the same build attempt', async (t) => {
  const f = setup(t, { script: (c) => {
    if (c.role === 'build') return c.n === 2 ? ['FAKE_OMP_SCENARIO=error'] : defaultScript(c); // launch 2 is the resumed one
    if (c.n === 1) {
      const file = join(f.dir, 'build1.jsonl');
      writeFileSync(file, '');
      f.store.updateNodeRun(f.row('build', 1)!.id, { session_file: file });
    }
    return ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${c.n === 1 ? changesOf({ severity: 'blocking', text: 'fix a' }) : approve}`];
  } });
  await runChange(f.ctx);
  assert.equal(f.resumes.length, 3);
  assert.deepEqual([f.resumes[1] !== undefined, f.resumes[2]], [true, undefined]);
  assert.deepEqual(f.rows().filter((n) => n.node === 'build').map((n) => [n.iteration, n.status]), [[1, 'completed'], [2, 'completed']]);
  assert.equal(f.store.listGates({ run_id: f.runId })[0].kind, 'merge');
});

test('D-162: short descriptive prompts, one opinion the builder answers, and a merge gate that shows both', async (t) => {
  const f = setup(t, { script: (c) => {
    if (c.role === 'review') return ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${changesOf({ severity: 'blocking', text: 'x is wrong' }, { severity: 'advisory', text: 'y is odd' })}`];
    return c.n === 2 ? [...defaultScript(c), 'FAKE_OMP_TEXT=Fixed x. Left y: the item does not ask for it.'] : defaultScript(c);
  } });
  await runChange(f.ctx);
  const [b1, b2] = f.prompts.filter((p) => p.role === 'build').map((p) => p.prompt);
  const reviews = f.prompts.filter((p) => p.role === 'review');
  assert.equal(reviews.length, 1); // the answer is not reviewed again
  assert.equal(f.prompts.filter((p) => p.role === 'build').length, 2);
  // descriptive, not procedural: no process list, no rules, and short
  for (const p of [b1, reviews[0].prompt]) assert.doesNotMatch(p, /## Process|## Rules|\*\*Do not:\*\*|Rules for this round/);
  assert.ok(b1.split(/\s+/).length < 320, `first build prompt is ${b1.split(/\s+/).length} words`);
  assert.match(b1, /do the thing[\s\S]*## Where you are[\s\S]*This item has cost \$0\.00 so far; the human is asked before it passes \$/);
  assert.ok(!b1.includes('A second opinion'));
  assert.match(b2, /## A second opinion on your work[\s\S]*It has no veto[\s\S]*- Would not merge until this is dealt with: x is wrong\n- y is odd\n/);
  assert.match(reviews[0].prompt, /You have no veto[\s\S]*factory\/f1\.txt/);
  assert.equal(JSON.parse(f.row('build', 2)!.output!).reply, 'Fixed x. Left y: the item does not ask for it.');
  assert.deepEqual(f.rows().map((n) => `${n.node}${n.iteration}`), ['build1', 'test1', 'review1', 'build2', 'test2', 'pr2', 'merge_gate2']);
  const g = f.store.listGates({ run_id: f.runId })[0];
  assert.equal(g.kind, 'merge');
  assert.match(g.recommendation!, /^Merge — tests pass, the second opinion has no veto[\s\S]*Would not merge yet: \*\*1 concern\*\*\n\n- x is wrong\n\n### Also noted\n\n- y is odd\n\n## Builder's reply\n\nFixed x\. Left y: the item does not ask for it\./);
  const pr = f.calls.find((c) => c[0] === 'openPr')![1] as { body: string };
  assert.match(pr.body, /## Second opinion[\s\S]*## Builder's reply\n\nFixed x\./);
});

test('D-162: an opinion with no concerns goes straight to the PR', async (t) => {
  const f = setup(t);
  await runChange(f.ctx);
  assert.deepEqual(f.rows().map((n) => `${n.node}${n.iteration}`), ['build1', 'test1', 'review1', 'pr1', 'merge_gate1']);
  const g = f.store.listGates({ run_id: f.runId })[0];
  assert.match(g.recommendation!, /Would merge\./);
  assert.doesNotMatch(g.recommendation!, /Builder's reply/);
});

test('D-119 Request changes: a new round on the same branch and PR, a merge gate on the new head, then a merge whose note is commented first', async (t) => {
  const r1 = '```json\n{"verdict":"approve","findings":[{"severity":"advisory","text":"name x is vague"}]}\n```';
  const f = setup(t, { script: (c) => c.role === 'review' && c.n === 1 ? ['FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${r1}`] : defaultScript(c) });
  await runChange(f.ctx);
  const head1 = f.store.getRun(f.runId).head_sha;
  f.decide('changes', 'rename x to y');
  await runChange(f.ctx);

  assert.deepEqual(f.prompts.map((p) => `${p.role}${p.n}`), ['build1', 'review1', 'build2', 'review2']);
  const build2 = f.prompts[2].prompt;
  assert.match(build2, /## From the human\n\n- \(merge gate, Request changes\) rename x to y\n/);
  assert.match(build2, /## The latest second opinion\n[\s\S]*\n- \[advisory\] name x is vague\n/);
  assert.ok(!build2.includes('A second opinion on your work'));
  assert.ok(f.prompts[3].prompt.includes('## From the human\n\n- (merge gate, Request changes) rename x to y\n'));
  assert.deepEqual(f.rows().map((n) => `${n.node}${n.iteration}:${n.status}`), ['build1:completed', 'test1:completed', 'review1:completed', 'pr1:completed',
    'merge_gate1:completed', 'build2:completed', 'test2:completed', 'review2:completed', 'pr2:completed', 'merge_gate2:running']);
  const run = f.store.getRun(f.runId);
  assert.equal(run.head_sha, worktrees.headSha(f.wt.path));
  assert.notEqual(run.head_sha, head1);
  assert.equal(run.status, 'paused');
  assert.equal(f.store.getItem(f.item.id).status, 'active');
  assert.equal(f.calls.filter((c) => c[0] === 'openPr').length, 1);
  assert.deepEqual(f.calls.filter((c) => c[0] === 'pushBranch').map((c) => c.slice(2)), [[f.wt.branch, head1], [f.wt.branch, run.head_sha]]);
  const comments = f.calls.filter((c) => c[0] === 'commentPr');
  assert.equal(comments.length, 2);
  assert.match(comments[1][2] as string, /^## Changes requested by the human\n\nrename x to y\n\n## Second opinion\n/);
  const [g2] = f.store.listGates({ run_id: f.runId, open: true });
  assert.equal(g2.kind, 'merge');
  const diff = readFileSync(join(f.dir, 'artifacts', 'blobs', g2.artifacts.find((a) => a.name === 'changes.diff')!.sha256), 'utf8');
  assert.match(diff, /^diff --git a\/factory\/f2\.txt/m);

  f.decide('approve', 'ship it');
  await runChange(f.ctx);
  const m = f.calls.findIndex((c) => c[0] === 'mergePr');
  assert.deepEqual(f.calls[m], ['mergePr', 7, run.head_sha]);
  assert.deepEqual(f.calls[m - 1], ['commentPr', 7, 'Merge approved by the human: ship it']);
  assert.equal(f.store.getItem(f.item.id).status, 'done');
});

test('a PR merged or closed outside the factory fails the new round before anything is pushed', async (t) => {
  const f = setup(t);
  await runChange(f.ctx);
  forgeOf(f).prState = async () => ({ state: 'MERGED', headRefOid: f.store.getRun(f.runId).head_sha });
  f.decide('changes', 'one more thing');
  await runChange(f.ctx);
  assert.deepEqual(JSON.parse(f.row('pr', 2)!.output!), { error: 'PR #7 is MERGED; a new round needs it open' });
  assert.equal(f.store.getRun(f.runId).status, 'failed');
  assert.equal(f.calls.filter((c) => c[0] === 'pushBranch').length, 1);
});

test('merge fails instead of finishing when the PR was merged at another head than the approved one', async (t) => {
  const f = setup(t);
  await runChange(f.ctx);
  forgeOf(f).prState = async () => ({ state: 'MERGED', headRefOid: 'b'.repeat(40) });
  f.decide('approve', 'ship');
  await runChange(f.ctx);
  assert.match(JSON.parse(f.row('merge', 1)!.output!).error, /^PR #7 was merged at b{40}, not the approved head [0-9a-f]{40}$/);
  assert.deepEqual(f.calls.filter((c) => c[0] === 'mergePr' || (c[0] === 'commentPr' && String(c[2]).startsWith('Merge approved'))), []);
  assert.notEqual(f.store.getItem(f.item.id).status, 'done');
});

test('an approved merge that conflicts with a moved main starts a new round on the same branch and PR; the next approval merges', async (t) => {
  const f = setup(t);
  await runChange(f.ctx);
  const head1 = f.store.getRun(f.runId).head_sha;
  const forge = f.ctx.forge as unknown as { mergePr: (n: number, sha: string) => Promise<void>; prState: () => Promise<unknown> };
  const { mergePr, prState } = forge;
  forge.mergePr = async () => { f.calls.push(['mergePr:conflict']); throw new Error('gh pr merge 7 failed: X Pull request is not mergeable: the merge commit cannot be cleanly created.'); };
  forge.prState = async () => ({ state: 'OPEN', headRefOid: head1, mergeable: 'CONFLICTING' });
  f.decide('approve', 'ship it');
  await runChange(f.ctx);

  // The run is not failed: the merge row records the main the branch must take in, and a new round ran up to a new merge gate.
  assert.equal(f.calls.filter((c) => c[0] === 'mergePr:conflict').length, 1); // a conflict is not retried
  const merge1 = JSON.parse(f.row('merge', 1)!.output!);
  assert.match(merge1.error, /not mergeable/);
  assert.equal(merge1.main_sha, git(f.wt.path, ['rev-parse', 'origin/main']));
  assert.deepEqual(f.rows().map((n) => `${n.node}${n.iteration}:${n.status}`), ['build1:completed', 'test1:completed', 'review1:completed', 'pr1:completed',
    'merge_gate1:completed', 'merge1:failed', 'build2:completed', 'test2:completed', 'review2:completed', 'pr2:completed', 'merge_gate2:running']);
  const build2 = f.prompts.find((p) => p.role === 'build' && p.n === 2)!.prompt;
  assert.ok(build2.includes(`## Main has moved\n\nThe human approved this branch, but it could not be merged: \`origin/main\` has moved on to \`${merge1.main_sha}\``));
  assert.ok(!build2.includes('A second opinion on your work') && !build2.includes('The latest second opinion'));
  const run = f.store.getRun(f.runId);
  assert.deepEqual([run.status, f.store.getItem(f.item.id).status], ['paused', 'active']);
  assert.notEqual(run.head_sha, head1);
  assert.equal(f.calls.filter((c) => c[0] === 'openPr').length, 1);
  assert.match(f.calls.filter((c) => c[0] === 'commentPr').at(-1)![2] as string, /^## Updated onto main\n\nThe approved head no longer merged cleanly/);
  const [g2] = f.store.listGates({ run_id: f.runId, open: true });
  assert.equal(g2.kind, 'merge');

  forge.mergePr = mergePr;
  forge.prState = prState;
  f.decide('approve');
  await runChange(f.ctx);
  assert.deepEqual(f.calls.findLast((c) => c[0] === 'mergePr'), ['mergePr', 7, run.head_sha]);
  assert.equal(f.store.getItem(f.item.id).status, 'done');
});

test('a merge that fails for another reason is retried; one that had in fact merged counts; a lasting failure still fails the run', async (t) => {
  const delays = MERGE_RETRY.delaysMs;
  MERGE_RETRY.delaysMs = [0, 0];
  t.after(() => { MERGE_RETRY.delaysMs = delays; });
  type F = { mergePr: (n: number, sha: string) => Promise<void>; prState: () => Promise<unknown> };

  // Fails once, then merges.
  const a = setup(t);
  await runChange(a.ctx);
  const fa = a.ctx.forge as unknown as F;
  const real = fa.mergePr;
  let n = 0;
  fa.mergePr = async (pr, sha) => { if (++n === 1) throw new Error('GraphQL: Something went wrong'); return real(pr, sha); };
  a.decide('approve');
  await runChange(a.ctx);
  assert.equal(n, 2);
  assert.deepEqual([a.store.getItem(a.item.id).status, a.row('merge', 1)!.status], ['done', 'completed']);

  // The command failed but the PR is merged at the approved head.
  const b = setup(t);
  await runChange(b.ctx);
  const fb = b.ctx.forge as unknown as F;
  const head = b.store.getRun(b.runId).head_sha;
  let merged = false;
  fb.mergePr = async () => { merged = true; throw new Error('PR #7 not merged within 30s'); };
  fb.prState = async () => ({ state: merged ? 'MERGED' : 'OPEN', headRefOid: head, mergeable: 'MERGEABLE' });
  b.decide('approve');
  await runChange(b.ctx);
  assert.equal(b.store.getItem(b.item.id).status, 'done');

  // Fails every time: three attempts, then the run fails as before.
  const c = setup(t);
  await runChange(c.ctx);
  const fc = c.ctx.forge as unknown as F;
  let tries = 0;
  fc.mergePr = async () => { tries++; throw new Error('forge down'); };
  c.decide('approve');
  await runChange(c.ctx);
  assert.equal(tries, 3);
  assert.equal(JSON.parse(c.row('merge', 1)!.output!).error, 'forge down');
  assert.equal(c.store.getRun(c.runId).status, 'failed');
});

test('D-119: after Request changes, test failures count against the build budget; rejecting that failure gate closes the PR', async (t) => {
  const f = setup(t);
  await runChange(f.ctx);
  f.store.updateItem(f.item.id, { test_cmd: 'exit 1' });
  f.decide('changes', 'add y');
  await runChange(f.ctx);
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.equal(g.question, `#${f.item.id} thing: test failed 3 times (budget 3).`);
  assert.equal(f.store.getItem(f.item.id).status, 'blocked');
  f.decide('reject', 'give up');
  await runChange(f.ctx);
  assert.deepEqual(f.calls.filter((c) => c[0] === 'closePr'), [['closePr', 7, 'give up']]);
  cancelled(f);
});

test('the merge gate after an overridden failure gate quotes the override note', async (t) => {
  const f = setup(t, { script: () => { throw new Error('no session expected'); } });
  writeFileSync(join(f.wt.path, 'x.txt'), 'x\n');
  worktrees.commitAll(f.wt.path, 'x');
  const sha = worktrees.headSha(f.wt.path);
  for (const [node, output] of [['build', { head_sha: sha }], ['test', { exit: 0, head_sha: sha, tail: '' }], ['review', { pre_sha: sha, verdict: 'changes', findings: [{ severity: 'blocking', text: 'x' }] }]] as const) {
    const n = f.store.createNodeRun({ run_id: f.runId, node, iteration: 1 });
    f.store.transitionNodeRun(n.id, 'pending', 'running');
    f.store.updateNodeRun(n.id, { output: JSON.stringify(output) });
    f.store.transitionNodeRun(n.id, 'running', 'completed');
  }
  f.store.transitionItem(f.item.id, 'active', 'blocked');
  f.store.openGate({ run_id: f.runId, node: 'review', kind: 'failure', question: `#${f.item.id} thing: review failed 3 times.` });
  f.store.transitionRun(f.runId, 'running', 'paused');
  f.decide('override', 'the findings are wrong');
  forgeOf(f).prState = async () => ({ state: 'OPEN', headRefOid: sha });
  await runChange(f.ctx);
  const [g] = f.store.listGates({ run_id: f.runId, open: true });
  assert.equal(g.kind, 'merge');
  assert.match(g.recommendation!, /^Merge — tests pass, but the failure gate was overridden by the human; unresolved review findings are listed on it\.\n\nOverride note: the findings are wrong/);
});

test('D-119 note routing: attempt 2\'s build and review prompts carry a note from attempt 1\'s gate, tagged with its attempt', async (t) => {
  const f = setup(t, { attempt: 2 });
  const prev = f.store.createRun({ item_id: f.item.id, template: 'change', attempt: 1 });
  const g = f.store.openGate({ run_id: prev.id, node: 'merge_gate', kind: 'merge', question: 'q' });
  f.store.decideGate(g.id, 'reject', 'do it without a new table');
  await runChange(f.ctx);
  assert.deepEqual(f.prompts.map((p) => p.role), ['build', 'review']);
  for (const p of f.prompts) assert.ok(p.prompt.includes('## From the human\n\n- (attempt 1, merge gate, Cancel item) do it without a new table\n'), p.role);
});

test('humanNotes tag: a closed gate is named by its action label, not the stored decision', () => {
  const g = (kind: string, node: string, decision: Gate['decision'], question = 'q') => ({ id: 1, run_id: 1, kind, node, question, decision, note: 'n', closed_at: 'x' }) as Gate;
  assert.equal(actionLabel(g('failure', 'build', 'approve')), 'Rework');
  assert.equal(actionLabel(g('failure', 'review', 'override')), 'Open PR as-is');
  assert.equal(actionLabel(g('failure', 'build', 'approve', 'Item #1 has spent $2 (cap $2).')), 'Keep spending');
  assert.equal(actionLabel(g('merge', 'merge_gate', 'changes')), 'Request changes');
  assert.equal(actionLabel(g('plan', 'plan_gate', 'reject')), 'Cancel item');
  assert.equal(actionLabel(g('learn', 'learn', 'approve')), 'Apply proposals');
  assert.equal(actionLabel(g('odd', 'x', 'approve')), 'approve'); // outside the Gate actions table
});
