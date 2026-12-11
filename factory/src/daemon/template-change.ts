import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { git, gitBytes, GitError, gitSigningOffEnv } from './git.ts';
import { artifactDir, oneLine, siblingOutputs } from './artifacts.ts';
import { asFinding, buildExecutorPrompt, buildReviewerPrompt, parseVerdict, type Finding, type Verdict } from './prompts.ts';
import { testText } from './retro.ts';
import { costGate, drive, errorMessage, humanNotes, latest, runKit, type StepInput } from './run-kit.ts';
import type { Store } from './store.ts';
import type { Bus } from './bus.ts';
import type { Forge } from './forge.ts';
import type { runSession } from './omp.ts';
import type * as Worktrees from './worktrees.ts';
import { GATE_ACTIONS } from '../shared/gate-actions.ts';
import { isCostGate, type Config, type Gate, type NodeRun, type Run, type WorkItem } from '../shared/types.ts';

export interface ChangeContext {
  runId: number; stopped: () => boolean;
  store: Store; bus: Bus; config: Config; paths: { root: string; packageDir: string; sessionsDir: string; artifactsDir: string };
  runSession: typeof runSession;
  worktrees: Pick<typeof Worktrees, 'commitAll' | 'commitsAhead' | 'headSha' | 'isClean' | 'resetHard' | 'removeWorktree'>;
  forge: Forge; committer: { flush(reason?: string): Promise<void> };
}

export const INTERRUPTED = 'interrupted by daemon restart';
export const REVERTED = 'reviewer modified the worktree (reverted)';
export const RESTART_HINT = 'daemon code changed on main — restart the daemon to pick it up';
const TEST_TIMEOUT_MS = 10 * 60_000;
const MAX_DIFF = 2 << 20;
const DIFF_MARKER = Buffer.from('# diff truncated\n');
/** `data` (at most MAX_DIFF bytes) cut at its last line boundary that leaves room for the marker, so the result is at most MAX_DIFF. */
export const cutDiff = (data: Buffer) =>
  Buffer.concat([data.subarray(0, data.lastIndexOf('\n', MAX_DIFF - DIFF_MARKER.length - 1) + 1), DIFF_MARKER]);

export type Step =
  | { kind: 'build'; iteration: number; row?: NodeRun; resume?: boolean }
  | { kind: 'pr'; iteration: number; row?: NodeRun; override?: { sha: string; gate: Gate } } // override: failure gate overridden at this tested SHA
  | { kind: 'test' | 'review' | 'merge' | 'open_merge_gate'; iteration: number; row?: NodeRun }
  | { kind: 'open_failure_gate'; node: 'build' | 'test' | 'review'; count: number; limit: number } // `review`: only gates opened before D-162
  | { kind: 'open_cost_gate'; node: 'build' | 'review'; spent: number; cap: number }
  | { kind: 'revive'; row: NodeRun } // interrupted merge_gate row: back to running, then re-derive
  | { kind: 'open_human_gate' | 'collect'; iteration: number; row?: NodeRun } // external
  | { kind: 'wait' | 'finalize' | 'stop' | 'retro' | 'done' | 'reject' };

type Out = { pre_sha?: string; rules?: string; head_sha?: string; verdict?: string; findings?: (string | Finding)[]; touches_factory?: boolean; resumed?: boolean; session_cost_usd?: number; reply?: string; tail?: string };
const HUMAN_STEP = 'Human-performed step; no model review';
/** PR body and merge-gate section of an `external` run: the files its collect recorded, in place of a review. */
const humanMarkdown = (collect: NodeRun | undefined) =>
  ['## Files', '', ...(parse(collect?.output).tail ?? '').split('\n').filter(Boolean).map((f) => `- ${oneLine(f)}`), '', HUMAN_STEP].join('\n');
const MERGE = GATE_ACTIONS.merge.forward!.label;
const parse = (s: string | null | undefined): Out => { try { return JSON.parse(s ?? '') ?? {}; } catch { return {}; } };
const findingsOf = (s: string | null | undefined): Finding[] => (parse(s).findings ?? []).map(asFinding);
/** SHA a failure gate may be overridden to: set only if the run's latest test node passed and recorded a head_sha. */
export function testedSha(rows: NodeRun[]): string | undefined {
  const t = lastRow(rows, 'test');
  const sha = t?.status === 'completed' ? parse(t.output).head_sha : undefined;
  return typeof sha === 'string' && sha ? sha : undefined;
}
const lastRow = (rows: NodeRun[], node: string, iteration?: number) =>
  rows.findLast((n) => n.node === node && (iteration === undefined || n.iteration === iteration));
const buildIteration = (rows: NodeRun[]) => Math.max(0, ...rows.filter((n) => n.node === 'build' || n.node === 'human_gate').map((n) => n.iteration)); // a round: a build, or an `external` run's human gate

/** Override context while the latest gate is an overridden failure gate; the tested SHA must still be recorded. */
function overrideOf(rows: NodeRun[], gates: Gate[]): { sha: string; gate: Gate } | undefined {
  const gate = latest(gates);
  if (gate?.kind !== 'failure' || gate.decision !== 'override') return undefined;
  const sha = testedSha(rows);
  if (!sha) throw new Error(`gate ${gate.id} overridden but the latest test did not pass`);
  return { sha, gate };
}

/** Pure: the next step for a run, derived only from persisted rows. A build or review session is replaced by a cost gate once the item's spend reaches its cap. */
export function nextStep(i: StepInput): Step {
  const s = derive(i);
  return s.kind === 'build' || s.kind === 'review' ? costGate(i, s.kind) ?? s : s;
}

/**
 * The build/test attempt budget: iterations with a failed build or test so far, and the count at which the build-budget failure gate opens.
 * Each Rework approval of a build or test failure gate adds one full `maxBuildAttempts`; `extra` counts approvals not yet recorded.
 */
export function buildBudget({ nodeRuns, gates, config }: Pick<StepInput, 'nodeRuns' | 'gates' | 'config'>, extra = 0): { failed: number; limit: number } {
  const failed = new Set(nodeRuns.filter((n) => (n.node === 'build' || n.node === 'test') && n.status === 'failed').map((n) => n.iteration)).size;
  const approved = gates.filter((g) => g.kind === 'failure' && g.decision === 'approve' && (g.node === 'build' || g.node === 'test') && !isCostGate(g)).length;
  return { failed, limit: config.loop.maxBuildAttempts * (1 + approved + extra) };
}

function derive(i: StepInput): Step {
  const { run, nodeRuns, gates, retro } = i;
  const terminal = run.status === 'completed' || run.status === 'cancelled' || run.status === 'failed';
  // A rejected cost gate ends the run even if recovery left an interrupted node behind: retrying it would only reopen the gate.
  const last = latest(gates);
  if (last && isCostGate(last) && last.decision === 'reject') return terminal ? { kind: retro ? 'done' : 'retro' } : { kind: 'stop' };
  const interrupted = nodeRuns.find((n) => n.status === 'failed' && n.output === INTERRUPTED);
  if (interrupted) {
    const { node, iteration } = interrupted;
    if (node === 'merge_gate') return { kind: 'revive', row: interrupted };
    if (node === 'build') return { kind: 'build', iteration, row: interrupted, resume: true };
    if (node === 'pr') return { kind: 'pr', iteration, row: interrupted, override: overrideOf(nodeRuns, gates) };
    return { kind: node as 'test', iteration, row: interrupted };
  }
  if (terminal) return { kind: retro ? 'done' : 'retro' };
  const gate = latest(gates);
  if (gate && gate.closed_at === null) return { kind: 'wait' };
  if (nodeRuns.some((n) => n.node === 'merge' && n.status === 'completed')) return { kind: 'finalize' };
  const it = buildIteration(nodeRuns);
  // D-119 Request changes starts a new round at the next build iteration: `pr` and `merge_gate` rows of earlier rounds are history.
  const mg = lastRow(nodeRuns, 'merge_gate', it);
  if (mg) return afterMergeGate(nodeRuns, gates, mg, { kind: 'build', iteration: it + 1 });
  if (lastRow(nodeRuns, 'pr', it)?.status === 'completed') return { kind: 'open_merge_gate', iteration: it };
  const override = overrideOf(nodeRuns, gates);
  if (override) return { kind: 'pr', iteration: it, override };
  const review = lastRow(nodeRuns, 'review', it);
  const verdict = review?.status === 'completed' ? parse(review.output).verdict : undefined;
  if (verdict === 'approve') return { kind: 'pr', iteration: it };
  if (gate?.kind === 'failure' && gate.decision === 'reject') return { kind: 'stop' };

  if (it === 0) return { kind: 'build', iteration: 1 };
  const build = lastRow(nodeRuns, 'build', it)!;
  const test = lastRow(nodeRuns, 'test', it);
  if (build.status === 'completed' && !test) return { kind: 'test', iteration: it };
  if (test?.status === 'completed' && (!review || review.status === 'failed')) {
    // D-162: one second opinion per round. Once it is given, the builder's answer goes to the human, not back to the reviewer.
    // D-119: a round ends at a merge gate (Request changes), or at a review-budget failure gate sent back (Rework): reviews started before it opened are history.
    const reworked = gates.filter((g) => g.kind === 'failure' && g.node === 'review' && g.decision === 'approve' && !isCostGate(g));
    const round = Math.max(lastRow(nodeRuns, 'merge_gate')?.iteration ?? 0, ...nodeRuns
      .filter((n) => n.node === 'review' && n.started_at !== null && reworked.some((g) => n.started_at! <= g.opened_at)).map((n) => n.iteration));
    const opined = nodeRuns.some((n) => n.node === 'review' && n.status === 'completed' && n.iteration > round && n.iteration < it);
    return opined ? { kind: 'pr', iteration: it } : { kind: 'review', iteration: it };
  }

  if (build.status === 'failed' || test?.status === 'failed') {
    const { failed, limit } = buildBudget(i);
    if (failed >= limit) {
      return { kind: 'open_failure_gate', node: test?.status === 'failed' ? 'test' : 'build', count: failed, limit };
    }
    return { kind: 'build', iteration: it + 1 };
  }
  if (verdict === 'changes') return { kind: 'build', iteration: it + 1 }; // the builder reads the opinion and answers it
  throw new Error(`no next step (build #${it} ${build.status}, test ${test?.status ?? 'none'}, review ${review?.status ?? 'none'})`);
}

/** What follows the latest merge_gate row `mg`: its gate is opened once, after the row. `changes` is the step Request changes starts. */
function afterMergeGate(rows: NodeRun[], gates: Gate[], mg: NodeRun, changes: Step): Step {
  // One merge gate per merge_gate row, opened after it: the row's gate exists once the counts match.
  const mgGates = gates.filter((x) => x.node === 'merge_gate');
  const g = mgGates.length === rows.filter((n) => n.node === 'merge_gate').length ? latest(mgGates) : undefined;
  if (!g) return { kind: 'open_merge_gate', iteration: mg.iteration, row: mg.status === 'running' ? mg : undefined };
  return g.decision === 'approve' ? { kind: 'merge', iteration: mg.iteration } : g.decision === 'changes' ? changes : { kind: 'stop' };
}

/** Pure: the next step for an `external` run. Iteration n is one human gate and its collect; Request changes or a refused collect starts n + 1. */
export function nextExternalStep({ run, nodeRuns, gates, retro }: StepInput): Step {
  const terminal = run.status === 'completed' || run.status === 'cancelled' || run.status === 'failed';
  const interrupted = nodeRuns.find((n) => n.status === 'failed' && n.output === INTERRUPTED);
  if (interrupted) {
    const { node, iteration } = interrupted;
    return node === 'human_gate' || node === 'merge_gate' ? { kind: 'revive', row: interrupted } : { kind: node as 'collect', iteration, row: interrupted };
  }
  if (terminal) return { kind: retro ? 'done' : 'retro' };
  const open = latest(gates);
  if (open && open.closed_at === null) return { kind: 'wait' };
  if (nodeRuns.some((n) => n.node === 'merge' && n.status === 'completed')) return { kind: 'finalize' };
  const it = buildIteration(nodeRuns);
  if (it === 0) return { kind: 'open_human_gate', iteration: 1 };
  const mg = lastRow(nodeRuns, 'merge_gate', it);
  if (mg) return afterMergeGate(nodeRuns, gates, mg, { kind: 'open_human_gate', iteration: it + 1 });
  if (lastRow(nodeRuns, 'pr', it)?.status === 'completed') return { kind: 'open_merge_gate', iteration: it };
  const collect = lastRow(nodeRuns, 'collect', it);
  if (collect) return collect.status === 'completed' ? { kind: 'pr', iteration: it } : { kind: 'open_human_gate', iteration: it + 1 };
  const hg = lastRow(nodeRuns, 'human_gate', it)!;
  const hgGates = gates.filter((g) => g.node === 'human_gate');
  const g = hgGates.length === nodeRuns.filter((n) => n.node === 'human_gate').length ? latest(hgGates) : undefined;
  if (!g) return { kind: 'open_human_gate', iteration: it, row: hg.status === 'running' ? hg : undefined };
  return { kind: g.decision === 'approve' ? 'collect' : 'reject', iteration: it };
}

/** `sh -c cmd` in cwd; stdout+stderr interleaved; process group killed at the timeout or when `signal` aborts. */
export function runTest(cmd: string, cwd: string, signal?: AbortSignal): Promise<{ code: number | string; tail: string }> {
  const { promise, resolve } = Promise.withResolvers<{ code: number | string; tail: string }>();
  const child = spawn('sh', ['-c', cmd], { cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...gitSigningOffEnv() } });
  let out = '';
  let timedOut = false;
  const add = (c: string) => { out += c; if (out.length > 1 << 20) out = out.slice(-(1 << 19)); };
  for (const s of [child.stdout, child.stderr]) { s.setEncoding('utf8'); s.on('data', add); }
  const killGroup = () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ } };
  const timer = setTimeout(() => { timedOut = true; killGroup(); }, TEST_TIMEOUT_MS);
  if (signal?.aborted) killGroup(); else signal?.addEventListener('abort', killGroup, { once: true });
  child.on('error', (e) => add(`${e.message}\n`));
  child.on('close', (code, sig) => {
    clearTimeout(timer);
    signal?.removeEventListener('abort', killGroup);
    resolve({ code: timedOut ? 'timeout' : code ?? sig ?? 'unknown', tail: out.replace(/\n$/, '').split('\n').slice(-200).join('\n') });
  });
  return promise;
}

export const NO_OPINION = 'No second opinion could be obtained';
/** D-162: PR and merge-gate section: what the other family said in `review`, and what the builder answered (the final message of the latest completed build after it that was shown the opinion). */
const opinionMarkdown = (review: NodeRun, rows: NodeRun[]) => {
  const reply = parse(rows.findLast((n) => n.node === 'build' && n.status === 'completed' && n.iteration > review.iteration && parse(n.output).reply !== undefined)?.output).reply ?? '';
  const fs = findingsOf(review.output);
  const would = fs.filter((f) => f.severity === 'blocking');
  const rest = fs.filter((f) => f.severity === 'advisory');
  return [`## Second opinion`, '', `From: ${review.model}`, would.length ? `Would not merge yet: **${would.length} concern${would.length === 1 ? '' : 's'}**` : 'Would merge.',
    ...(would.length ? ['', ...would.map((f) => `- ${f.text}`)] : []),
    ...(rest.length ? ['', '### Also noted', '', ...rest.map((f) => `- ${f.text}`)] : []),
    ...(reply || would.length ? ['', `## Builder's reply`, '', reply || '(none recorded)'] : [])].join('\n');
};

/** PR body/comment section for a failure gate overridden by the human: the note, every finding of the latest review, and advisories from earlier rounds. */
const overrideMarkdown = (g: Gate, review: NodeRun | undefined, earlier: Finding[]) => {
  const findings = [...findingsOf(review?.output).map((f) => `- [${f.severity}] ${f.text}`),
    ...earlier.map((f) => `- [advisory, earlier round] ${f.text}`)];
  return ['## Overridden by the human', '', `Failure gate #${g.id} (${g.node}) was overridden; the tested commit went straight to this PR.`, '',
    `Note: ${g.note ?? '(none)'}`, '',
    `### Latest review${review ? ` (${review.model}, verdict **${parse(review.output).verdict}**)` : ''}`, '',
    ...(findings.length ? findings : ['- no findings'])].join('\n');
};

/** Drives one `change` run until it is terminal or waiting on an open gate. Re-entrant: state lives in the store. */
export const runChange = (ctx: ChangeContext) => runLoop(ctx, nextStep);

/** Drives one `external` run (D-124): human gate → collect → pr and on as in `change`. */
export const runExternal = (ctx: ChangeContext) => runLoop(ctx, nextExternalStep);

async function runLoop(ctx: ChangeContext, next: (i: StepInput) => Step): Promise<void> {
  const { store, config, paths, forge, worktrees: wt, runId } = ctx;
  const k = runKit(ctx);
  const { halt, run, item, setItem, setRun, resume, close, begin, end, atomic, session } = k;
  const reviewFindings = (rows: NodeRun[]) => rows.filter((n) => n.node === 'review').flatMap((n) => findingsOf(n.output).map((f) => `[${f.severity}] ${f.text}`));
  const writeRetro = () => {
    const rows = store.listNodeRuns(runId);
    const touches = parse(lastRow(rows, 'merge')?.output).touches_factory === true;
    if (touches) console.log(RESTART_HINT);
    k.writeRetro(Math.max(1, buildIteration(rows)), reviewFindings(rows), touches ? RESTART_HINT : '');
  };
  // Repo-relative factory package dir ('' = the repo root); null when it lives outside the repo (nothing in a diff can touch it).
  const pkgRel = relative(paths.root, paths.packageDir);
  const pkgDir = pkgRel === '..' || pkgRel.startsWith('..' + sep) || isAbsolute(pkgRel) ? null : pkgRel.split(sep).join('/');
  // `git diff --quiet` exits 1 when the diff scoped to the literal package path is non-empty; no path parsing, so odd dir names are safe.
  const touchesPackage = (cwd: string): boolean => {
    if (pkgDir === null) return false;
    try {
      git(cwd, ['diff', '--quiet', 'origin/main...HEAD', ...(pkgDir === '' ? [] : ['--', `:(literal)${pkgDir}`])]);
      return false;
    } catch (e) {
      if (e instanceof GitError && e.status === 1) return true;
      throw e;
    }
  };
  const common = (i: WorkItem, cwd: string) => ({
    item_id: i.id, title: i.title, body: i.body,
    spec: i.spec_path ? readFileSync(join(cwd, i.spec_path), 'utf8') : '',
    spec_path: i.spec_path ?? '', test_cmd: i.test_cmd ?? config.defaultTestCmd, architecture_doc: config.architectureDoc,
  });
  async function exec(s: Step, r: Run, rows: NodeRun[], gates: Gate[]): Promise<void> {
    const w = r.worktree!;
    const it = buildIteration(rows);
    // A decided merge gate's row completes before the next step: the merge, or a Request changes round's build (or the cost gate before it).
    const decided = lastRow(rows, 'merge_gate');
    if ((s.kind === 'merge' || s.kind === 'build' || s.kind === 'open_cost_gate' || s.kind === 'open_human_gate') && decided?.status === 'running') close(decided, 'completed');
    const gated = s.kind === 'collect' ? lastRow(rows, 'human_gate') : undefined; // an approved human gate's row completes when its files are collected
    if (gated?.status === 'running') close(gated, 'completed');
    switch (s.kind) {
      case 'build': {
        resume();
        const i = item();
        const model = config.roles.executor[i.tier ?? 'standard'];
        begin('build', s.iteration, s.row, model);
        const prev = (node: string) => rows.findLast((n) => n.iteration === s.iteration - 1 && n.node === node);
        const failure = [prev('build'), prev('test')].find((n) => n?.status === 'failed');
        const failureOutput = failure?.node === 'test' ? testText(failure.output) : failure?.output ?? '';
        // D-162: the whole opinion, both severities, in the reviewer's words; the builder decides what to do with it.
        // D-119: after a Request changes the builder gets the human's note and every finding of the latest completed review instead; nothing is answered.
        const requested = prev('merge_gate') !== undefined;
        const opinion = requested ? [] : findingsOf(prev('review')?.output);
        const latestReview = requested ? rows.findLast((n) => n.node === 'review' && n.status === 'completed') : undefined;
        // D-160: the answer continues the session that wrote the code. Not after an interruption (the row's own session is the one to inspect), a model change, or a lost file.
        const before = prev('build');
        const continued = opinion.length > 0 && !s.row && before?.status === 'completed' && before.model === model && before.session_file && existsSync(before.session_file)
          ? { file: before.session_file, costUsd: parse(before.output).session_cost_usd ?? before.cost_usd } : undefined;
        const prompt = buildExecutorPrompt({
          ...common(i, w), human_notes: humanNotes(store.listItemGates(i.id), store.listRuns({ item_id: i.id }), runId), failure_output: failureOutput, sibling_outputs: siblingOutputs(store, w, i), artifacts_dir: k.stage(), output_dir: artifactDir(i), interrupted: s.resume === true,
          opinion: opinion.map((f) => `- ${f.severity === 'blocking' ? 'Would not merge until this is dealt with: ' : ''}${f.text}`).join('\n'),
          review_findings: latestReview ? reviewFindings([latestReview]).map((f) => `- ${f}`).join('\n') : '',
          spent: r.cost_usd.toFixed(2), cap: String(config.caps.itemCostUsd[i.tier ?? 'standard']),
        });
        const o = await session(i, 'build', prompt, model, w, { resume: continued });
        wt.commitAll(w, `factory: #${i.id} ${i.title}`);
        const ok = o.status === 'completed' && wt.commitsAhead(w, 'origin/main') > 0;
        // On success the head is recorded so an interrupted review can recover its pre-review SHA.
        const output = ok ? JSON.stringify({ head_sha: wt.headSha(w), session_cost_usd: o.sessionCostUsd, ...(continued && { resumed: true }), ...(opinion.length && { reply: o.finalText.trim().slice(0, 8000) }) })
          : o.status === 'completed' ? 'no commits ahead of origin/main'
          : o.status === 'error' || o.status === 'crashed' ? `${o.status}: ${o.error}` : o.status;
        end(ok ? 'completed' : 'failed', { output });
        return;
      }
      case 'test': {
        const i = item();
        begin('test', s.iteration, s.row);
        const head_sha = wt.headSha(w); // sampled before the command: the SHA the result is about
        const t = await runTest(i.test_cmd ?? config.defaultTestCmd, w);
        halt();
        end(t.code === 0 ? 'completed' : 'failed', { output: JSON.stringify({ exit: t.code, head_sha, tail: t.tail }) });
        return;
      }
      case 'review': {
        resume(); // a cost gate may have left the item blocked and the run paused before this review
        const i = item();
        const build = lastRow(rows, 'build', s.iteration)!;
        const family = (build.model ?? '').split('/')[0];
        const model = config.roles.reviewer[family];
        begin('review', s.iteration, s.row, model); // recorded before the lookup can throw
        if (!model) throw new Error(`no reviewer mapped for model family '${family}'`);
        // The engine overwrites an interrupted row's output, so a re-run falls back to the build's recorded head.
        const pre = s.row ? parse(s.row.output).pre_sha ?? parse(build.output).head_sha ?? wt.headSha(w) : wt.headSha(w);
        store.updateNodeRun(k.cur!.id, { output: JSON.stringify({ pre_sha: pre }) });
        let reverted = s.row ? k.contain(w, pre) : false;
        const prompt = buildReviewerPrompt({
          ...common(i, w), diff: git(w, ['diff', 'origin/main...HEAD'], { maxBuffer: 256 << 20 }) /* node's 1 MiB default fails a large diff */,
          test_output: testText(lastRow(rows, 'test', s.iteration)?.output ?? null), human_notes: humanNotes(store.listItemGates(i.id), store.listRuns({ item_id: i.id }), runId),
          sibling_outputs: siblingOutputs(store, w, i),
        });
        const o = await session(i, 'review', prompt, model, w);
        // No opinion is not a reason to hold the work: the human is told there was none.
        const v: Verdict = o.status === 'completed' ? parseVerdict(o.finalText) : { verdict: 'approve', findings: [{ severity: 'advisory', text: `${NO_OPINION} (reviewer session ${o.status})` }] };
        if (k.contain(w, pre)) reverted = true;
        if (reverted) v.findings.push({ severity: 'advisory', text: REVERTED });
        end('completed', { output: JSON.stringify({ pre_sha: pre, ...v }) });
        return;
      }
      case 'pr': {
        const i = item();
        const ov = s.override;
        if (ov) resume(); // the failure gate left the item blocked and the run paused
        begin('pr', s.iteration, s.row);
        const cmd = i.test_cmd ?? config.defaultTestCmd;
        const tail = testText(lastRow(rows, 'test', ov ? undefined : s.iteration)?.output ?? null).split('\n').slice(1).slice(-20).join('\n');
        const review = lastRow(rows, 'review');
        const collect = r.template === 'external' ? lastRow(rows, 'collect', s.iteration) : undefined;
        const md = collect ? humanMarkdown(collect) : ov ? overrideMarkdown(ov.gate, review,
          rows.filter((n) => n.node === 'review' && n.status === 'completed' && n.id !== review?.id).flatMap((n) => findingsOf(n.output)).filter((f) => f.severity === 'advisory'))
          : opinionMarkdown(review!, rows);
        // D-119: a later round (Request changes) pushes to the same branch and PR, and records the request beside its opinion.
        // The pushed and recorded head is the tested one (the collected one for `external`), never whatever the checkout points at.
        const head = ov?.sha ?? parse((collect ?? lastRow(rows, 'test', s.iteration))?.output).head_sha ?? wt.headSha(w);
        if (r.pr_number !== null) { // a PR merged or closed on GitHub must not take a new round's head as if it were still under review
          const { state } = await forge.prState(r.pr_number);
          halt();
          if (state !== 'OPEN') throw new Error(`PR #${r.pr_number} is ${state}; a new round needs it open`);
        }
        await forge.pushBranch(w, r.branch!, head);
        halt();
        let n = r.pr_number;
        if (n === null) {
          const body = [i.body, ...(i.spec_path ? [`Spec: ${i.spec_path}`] : []), ...(collect ? [] : [`## Tests\n\n\`${cmd}\`: exit 0\n\n\`\`\`\n${tail}\n\`\`\``]), md].join('\n\n');
          const pr = await forge.openPr({ branch: r.branch!, title: `#${i.id} ${i.title}`, body });
          n = pr.number;
          // Written before the stop check: losing the number would open a duplicate PR on re-run.
          store.updateRun(runId, { pr_number: pr.number, pr_url: pr.url, head_sha: head });
          halt();
        } else store.updateRun(runId, { head_sha: head }); // the SHA the next merge gate diffs and pins its merge to
        const asked = r.pr_number === null ? undefined : latest(gates.filter((g) => g.decision === 'changes'));
        if (ov) {
          const oid = (await forge.prState(n)).headRefOid;
          halt();
          if (oid !== ov.sha) throw new Error(`PR #${n} head ${oid} is not the tested SHA ${ov.sha}`);
        }
        await forge.commentPr(n, asked ? `## Changes requested by the human\n\n${asked.note}\n\n${md}` : md);
        halt();
        end('completed', { output: run().pr_url });
        return;
      }
      case 'open_merge_gate': {
        const i = item();
        k.cur = s.row ?? begin('merge_gate', s.iteration);
        // The reviewable diff is itself an artifact: written to the staging dir as `changes.diff` (replacing anything the agent left there), and also handed to ingest from memory, which stores it first so it always fits the gate caps and survives an unwritable or unlistable staging dir.
        // The marker counts toward the 2 MiB cap; the cut falls on a line boundary.
        // Against the PR head SHA the merge gate approves (r.head_sha, the SHA mergePr is pinned to), not the checkout's HEAD.
        const { data, truncated } = await gitBytes(w, ['diff', '--no-color', '--no-ext-diff', `origin/main...${r.head_sha ?? 'HEAD'}`], MAX_DIFF);
        halt();
        const diff = truncated ? cutDiff(data) : data;
        try { k.writeStaged('changes.diff', diff); } catch (e) { console.error(`factory: run ${runId}: staging changes.diff failed: ${errorMessage(e)}`); }
        const last = latest(gates);
        const gate = k.attach(r.template === 'external'
          ? `${MERGE} — a human put the files in; no model reviewed them.\n\n${humanMarkdown(lastRow(rows, 'collect', s.iteration))}`
          : last?.decision === 'override'
          ? `${MERGE} — tests pass, but the failure gate was overridden by the human; unresolved review findings are listed on it.\n\nOverride note: ${last.note ?? '(none)'}`
          : `${MERGE} — tests pass, the second opinion has no veto; it and the builder's reply follow.\n\n${opinionMarkdown(lastRow(rows, 'review')!, rows)}`, { generated: { name: 'changes.diff', data: diff } });
        atomic(() => {
          store.openGate({
            run_id: runId, node: 'merge_gate', kind: 'merge',
            question: `Merge PR #${r.pr_number} (${r.pr_url}) for #${i.id} ${i.title}?`,
            ...gate,
          });
          setRun('running', 'paused');
        });
        k.cur = undefined; // stays running until the gate is decided
        return;
      }
      case 'open_cost_gate': {
        // An interrupted/failed review row has no verdict; the last completed one holds the findings.
        const latestReview = rows.findLast((n) => n.node === 'review' && n.status === 'completed');
        const findings = reviewFindings(rows.filter((n) => n === latestReview));
        k.openCostGate(s, findings.length ? findings.join('\n') : `no review findings — inspect worktree ${w}`);
        return;
      }
      case 'open_failure_gate': {
        const i = item();
        // Why: the latest review's findings, the test's exit line plus output tail, or the build's error.
        const last = lastRow(rows, s.node)!;
        const test = testText(last.output).split('\n');
        const why = s.node === 'review' ? reviewFindings([last])
          : s.node === 'test' ? [test[0], ...test.slice(1).slice(-20)]
          : [last.output ?? ''];
        atomic(() => {
          setItem('active', 'blocked');
          store.openGate({
            run_id: runId, node: s.node, kind: 'failure',
            question: `#${i.id} ${i.title}: ${s.node === 'review' ? 'review requested changes' : `${s.node} failed`} ${s.count} times (budget ${s.limit}).`,
            ...k.attach(`${GATE_ACTIONS[s.node === 'review' ? 'review_budget' : 'build_budget'].stop!.label} — latest ${s.node} ${s.node === 'review' ? 'findings' : 'output'}:\n${why.join('\n') || '(none recorded)'}\n\ninspect worktree ${w}`),
          });
          setRun('running', 'paused');
        });
        return;
      }
      case 'wait': {
        if (['failure', 'human'].includes(latest(gates)!.kind)) setItem('active', 'blocked');
        setRun('running', 'paused');
        return;
      }
      case 'open_human_gate': {
        resume(); // a refused collect or a merge gate's Request changes left the run paused
        const i = item();
        const prev = lastRow(rows, 'collect', s.iteration - 1);
        const why = s.iteration === 1 ? '' : prev?.status === 'failed' ? `\n\nThe previous attempt was refused: ${parse(prev.output).tail}`
          : `\n\nChanges requested at the merge gate: ${latest(gates)?.note ?? '(no note)'}`;
        k.cur = s.row ?? begin('human_gate', s.iteration);
        atomic(() => {
          setItem('active', 'blocked');
          store.openGate({
            run_id: runId, node: 'human_gate', kind: 'human', recommendation: i.body,
            question: `Human step for #${i.id} ${i.title}: put the results in ${w}/${artifactDir(i)}/, then approve${why}`,
          });
          setRun('running', 'paused');
        });
        k.cur = undefined; // stays running until the gate is decided
        return;
      }
      case 'collect': {
        resume();
        const i = item();
        begin('collect', s.iteration, s.row);
        const dir = artifactDir(i);
        wt.commitAll(w, `factory: #${i.id} ${i.title}`);
        const names = git(w, ['diff', '--name-only', '--no-renames', '-z', 'origin/main...HEAD']).split('\0').filter(Boolean);
        const inside = names.filter((n) => n.startsWith(`${dir}/`));
        const outside = names.filter((n) => !n.startsWith(`${dir}/`));
        const problems = [...(inside.length ? [] : [`no files in ${dir}/`]), ...(outside.length ? [`changes outside ${dir}/: ${outside.join(', ')}`] : [])];
        end(problems.length ? 'failed' : 'completed', { output: JSON.stringify({ exit: problems.length ? 1 : 0, head_sha: wt.headSha(w), tail: (problems.length ? problems : inside).join('\n') }) });
        return;
      }
      case 'reject': { // Cancel item at a human gate
        if (r.pr_number !== null) { await k.stop(latest(gates)!, writeRetro); return; } // a Request changes round: the open PR is closed by the stop rule
        const hg = rows.findLast((n) => n.node === 'human_gate');
        if (hg?.status === 'running') k.cur = hg;
        halt();
        atomic(() => {
          if (hg?.status === 'running') end('failed');
          setRun(run().status, 'cancelled');
          const { status } = item();
          if (status !== 'done' && status !== 'cancelled') setItem(status, 'ready');
          writeRetro();
        });
        // D-52: after the outcome is committed, best-effort.
        try { k.unstage(); wt.removeWorktree(paths.root, w, { deleteBranch: r.branch }); } catch (e) { console.error(`factory: run ${runId}: cleanup failed: ${errorMessage(e)}`); }
        return;
      }
      case 'revive':
        store.transitionNodeRun(s.row.id, 'failed', 'running');
        return;
      case 'merge': {
        resume();
        const n = r.pr_number!;
        begin('merge', s.iteration, s.row);
        const touches = existsSync(w) && touchesPackage(w);
        const pr = await forge.prState(n);
        halt();
        // Already merged counts only if the approved head is what was merged (e.g. a re-run after mergePr), not an earlier round's head merged on GitHub.
        if (pr.state === 'MERGED' && pr.headRefOid !== r.head_sha) throw new Error(`PR #${n} was merged at ${pr.headRefOid}, not the approved head ${r.head_sha}`);
        if (pr.state !== 'MERGED') {
          // D-119: the note goes on the PR first. A re-run after an interruption may post it twice; accepted (D-145).
          const note = latest(gates)!.note;
          if (note) {
            await forge.commentPr(n, `Merge approved by the human: ${note}`);
            halt();
          }
          await forge.mergePr(n, r.head_sha!);
        }
        halt();
        await forge.syncMain();
        halt();
        end('completed', { output: JSON.stringify({ touches_factory: touches }) });
        return; // finalize is derived next; it cleans up after everything that can fail the run has committed
      }
      case 'finalize': {
        const i = item();
        atomic(() => {
          setItem('active', 'done');
          setRun('running', 'completed');
          writeRetro();
        });
        await ctx.committer.flush(`merged #${i.id}`);
        // Destructive cleanup last, each step only if not stopped: the run is already terminal.
        halt();
        await forge.deleteRemoteBranch(r.branch!);
        halt();
        k.unstage();
        if (existsSync(w)) wt.removeWorktree(paths.root, w, { deleteBranch: r.branch });
        return;
      }
      case 'stop': // D-119 Cancel item on a merge, failure or cost gate
        await k.stop(latest(gates)!, writeRetro);
        return;
      case 'retro':
        atomic(writeRetro);
        return;
      case 'done':
        return;
    }
  }

  await drive(ctx, k, { next, exec, findings: reviewFindings });
}
