import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { git, gitBlob, gitBytes, GitError, gitSigningOffEnv } from './git.ts';
import { artifactDir, CONVENTIONAL_HEADER, fence, MAX_FILE, oneLine, outputDir, priorOutputs, prTitle, storeFromCommit, storeFromFolder, symlinked, type ArtifactProfile } from './artifacts.ts';
import { asFinding, buildExecutorPrompt, buildReviewerPrompt, parseVerdict, render, templateBrief, type Finding, type Verdict } from './prompts.ts';
import { testText } from './retro.ts';
import { costGate, drive, errorMessage, humanNotes, latest, runKit, type StepInput } from './run-kit.ts';
import type { Store } from './store.ts';
import type { Bus } from './bus.ts';
import type { Forge } from './forge.ts';
import { bringsInto } from './template-feature.ts';
import type { runSession } from './omp.ts';
import type * as Worktrees from './worktrees.ts';
import { GATE_ACTIONS, gateClass } from '../shared/gate-actions.ts';
import { isCostGate, type Config, type Gate, type NodeRun, type Run, type WorkItem } from '../shared/types.ts';

export interface ChangeContext {
  runId: number; stopped: () => boolean;
  store: Store; bus: Bus; config: Config; paths: { root: string; packageDir: string; sessionsDir: string; artifactsDir: string; stateDir: string };
  runSession: typeof runSession;
  worktrees: Pick<typeof Worktrees, 'commitAll' | 'commitsAhead' | 'headSha' | 'isClean' | 'resetHard' | 'removeWorktree'>;
  forge: Forge;
  /** D-195: the forge of a registered repository, undefined while it is not served (a plan creates its feature branch in each repository its children land in). */
  forgeOf: (repositoryId: number) => Forge | undefined;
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
  | { kind: 'test' | 'review' | 'merge' | 'open_merge_gate' | 'open_accept_gate' | 'accept'; iteration: number; row?: NodeRun } // D-179, D-193: accept_gate and accept end a research, decision or design round
  | { kind: 'open_failure_gate'; node: 'build' | 'test' | 'review'; count: number; limit: number } // `review`: only gates opened before D-162
  | { kind: 'open_cost_gate'; node: 'build' | 'review' | 'options'; spent: number; cap: number }
  | { kind: 'options' | 'open_decision_gate'; row?: NodeRun } // D-122 options phase
  | { kind: 'revive'; row: NodeRun } // interrupted merge_gate or decision_gate row: back to running, then re-derive
  | { kind: 'open_human_gate' | 'collect'; iteration: number; row?: NodeRun } // D-124, D-194 external
  | { kind: 'wait' | 'finalize' | 'stop' | 'retro' | 'done' | 'reject' }; // reject: a rejected decision or human gate

type Out = { main_sha?: string; pre_sha?: string; kept?: string; rules?: string; head_sha?: string; dir?: string; verdict?: string; findings?: (string | Finding)[]; touches_factory?: boolean; resumed?: boolean; session_cost_usd?: number; reply?: string; tail?: string; accept_check?: boolean };
const MERGE = GATE_ACTIONS.merge.forward!.label;
const ACCEPT = GATE_ACTIONS.accept.forward!.label;
/** D-193: a decision run that opened its PR before D-193 may still change the decision log its old brief asked for. */
const LEGACY_DECISION_LOG = 'docs/factory/architecture.md';
/** D-193: the node of an Accept gate; `research_gate` before D-193. */
const isAcceptGate = (node: string) => node === 'accept_gate' || node === 'research_gate';
const lastAcceptGate = (rows: NodeRun[], iteration?: number) => rows.findLast((n) => isAcceptGate(n.node) && (iteration === undefined || n.iteration === iteration));
/** Waits between attempts of a merge that failed for a reason other than a conflict (a forge error); tests shorten it. */
export const MERGE_RETRY = { delaysMs: [5_000, 20_000] };
/** A merge row that ended because the base branch (`origin/main` by default) moved and the PR conflicts with it: the SHA of that main. */
const movedMain = (merge: NodeRun | undefined): string | undefined => (merge?.status === 'failed' ? parse(merge.output).main_sha : undefined);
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
/** D-179: the commit and folder an Accept gate at `iteration` shows and its Accept keeps (D-191): those the round's passing test checked (a test row from before D-179 names no folder: the item's). */
export function checkedFolder(rows: NodeRun[], iteration: number, item: WorkItem): { head_sha?: string; dir: string } {
  const t = parse(lastRow(rows, 'test', iteration)?.output);
  return { head_sha: t.head_sha, dir: t.dir ?? artifactDir(item) };
}
const buildIteration = (rows: NodeRun[]) => Math.max(0, ...rows.filter((n) => n.node === 'build' || n.node === 'human_gate').map((n) => n.iteration)); // a round: a build, or an `external` run's human gate

/** Override context while the latest gate is an overridden failure gate; the tested SHA must still be recorded. */
function overrideOf(rows: NodeRun[], gates: Gate[]): { sha: string; gate: Gate } | undefined {
  const gate = latest(gates);
  if (gate?.kind !== 'failure' || gate.decision !== 'override') return undefined;
  const sha = testedSha(rows);
  if (!sha) throw new Error(`gate ${gate.id} overridden but the latest test did not pass`);
  return { sha, gate };
}

/** Pure: the next step for a run, derived only from persisted rows. A profile with `options` runs its options phase first (D-122). A build, review or options session is replaced by a cost gate once the item's spend reaches its cap. */
export function nextStep(i: StepInput, profile?: ArtifactProfile): Step {
  const s = (profile?.options && optionsStep(i)) || derive(i, profile);
  return s.kind === 'build' || s.kind === 'review' || s.kind === 'options' ? costGate(i, s.kind) ?? s : s;
}

/**
 * D-122: the options phase ahead of the change loop: an options draft, then a decision gate. Undefined once that gate is approved
 * (the loop starts at build 1), and wherever `derive` already decides: a terminal run, a rejected cost gate, another node's interruption, an open gate.
 */
function optionsStep({ run, nodeRuns, gates }: StepInput): Step | undefined {
  if (run.status === 'completed' || run.status === 'cancelled' || run.status === 'failed') return undefined;
  const last = latest(gates);
  if (last && isCostGate(last) && last.decision === 'reject') return undefined;
  const interrupted = nodeRuns.find((n) => n.status === 'failed' && n.output === INTERRUPTED);
  if (interrupted?.node === 'options') return last && last.closed_at === null ? { kind: 'wait' } : { kind: 'options', row: interrupted }; // e.g. a cost gate opened on it
  if (interrupted?.node === 'decision_gate') return { kind: 'revive', row: interrupted };
  if (interrupted || (last && last.closed_at === null)) return undefined;
  const g = latest(gates.filter((x) => x.node === 'decision_gate'));
  if (g) return g.decision === 'approve' ? undefined : { kind: 'reject' };
  const dg = lastRow(nodeRuns, 'decision_gate');
  if (dg) return { kind: 'open_decision_gate', row: dg.status === 'running' ? dg : undefined };
  const o = lastRow(nodeRuns, 'options');
  if (!o) return { kind: 'options' };
  if (o.status === 'completed') return { kind: 'open_decision_gate' };
  throw new Error(`no next step (options ${o.status})`);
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

function derive(i: StepInput, profile?: ArtifactProfile): Step {
  const { run, nodeRuns, gates, retro } = i;
  const terminal = run.status === 'completed' || run.status === 'cancelled' || run.status === 'failed';
  // A rejected cost gate ends the run even if recovery left an interrupted node behind: retrying it would only reopen the gate.
  const last = latest(gates);
  if (last && isCostGate(last) && last.decision === 'reject') return terminal ? { kind: retro ? 'done' : 'retro' } : { kind: 'stop' };
  const interrupted = nodeRuns.find((n) => n.status === 'failed' && n.output === INTERRUPTED);
  if (interrupted) {
    const { node, iteration } = interrupted;
    if (node === 'merge_gate' || isAcceptGate(node)) return { kind: 'revive', row: interrupted };
    if (node === 'build') return { kind: 'build', iteration, row: interrupted, resume: true };
    if (node === 'pr') return { kind: 'pr', iteration, row: interrupted, override: overrideOf(nodeRuns, gates) };
    return { kind: node as 'test', iteration, row: interrupted };
  }
  if (terminal) return { kind: retro ? 'done' : 'retro' };
  const gate = latest(gates);
  if (gate && gate.closed_at === null) return { kind: 'wait' };
  if (nodeRuns.some((n) => (n.node === 'merge' || n.node === 'accept') && n.status === 'completed')) return { kind: 'finalize' };
  const it = buildIteration(nodeRuns);
  // D-119 Request changes starts a new round at the next build iteration: `pr` and `merge_gate` rows of earlier rounds are history.
  const mg = lastRow(nodeRuns, 'merge_gate', it);
  if (mg) return afterMergeGate(nodeRuns, gates, mg, { kind: 'build', iteration: it + 1 });
  // D-179, D-193: a research, decision or design round ends at its Accept gate; Revise starts the next round as Request changes does.
  const rg = lastAcceptGate(nodeRuns, it);
  if (rg) {
    const g = rowGate(nodeRuns, gates, rg.node);
    if (!g) return { kind: 'open_accept_gate', iteration: it, row: rg.status === 'running' ? rg : undefined };
    return g.decision === 'approve' ? { kind: 'accept', iteration: it } : g.decision === 'changes' ? { kind: 'build', iteration: it + 1 } : { kind: 'stop' };
  }
  if (lastRow(nodeRuns, 'pr', it)?.status === 'completed') return { kind: 'open_merge_gate', iteration: it };
  const override = overrideOf(nodeRuns, gates);
  if (override) return { kind: 'pr', iteration: it, override };
  const review = lastRow(nodeRuns, 'review', it);
  const verdict = review?.status === 'completed' ? parse(review.output).verdict : undefined;
  const test = lastRow(nodeRuns, 'test', it);
  // D-179, D-193: where the change loop opens its PR, an artifact run opens its Accept gate; a run that opened a PR before (D-179, D-193) keeps the PR flow.
  // D-193: a passing test that did not check the folder for Accept (a decision or design round tested for its PR before D-193) is run again first;
  // if it fails, the round goes back to the builder as any failed test does.
  const end: Step = !profile?.keepOnAccept || nodeRuns.some((n) => n.node === 'pr') ? { kind: 'pr', iteration: it }
    : parse(test?.output).accept_check ? { kind: 'open_accept_gate', iteration: it } : { kind: 'test', iteration: it, row: test }; // a passed pre-D-193 test runs again on its own row
  if (verdict === 'approve' && test?.status !== 'failed') return end;
  if (gate?.kind === 'failure' && gate.decision === 'reject') return { kind: 'stop' };

  if (it === 0) return { kind: 'build', iteration: 1 };
  const build = lastRow(nodeRuns, 'build', it)!;
  if (build.status === 'completed' && !test) return { kind: 'test', iteration: it };
  if (test?.status === 'completed' && (!review || review.status === 'failed')) {
    // D-162: one second opinion per round. Once it is given, the builder's answer goes to the human, not back to the reviewer.
    // D-119: a round ends at a merge gate (Request changes), or at a review-budget failure gate sent back (Rework): reviews started before it opened are history.
    const reworked = gates.filter((g) => g.kind === 'failure' && g.node === 'review' && g.decision === 'approve' && !isCostGate(g));
    const round = Math.max(lastRow(nodeRuns, 'merge_gate')?.iteration ?? 0, lastAcceptGate(nodeRuns)?.iteration ?? 0, ...nodeRuns
      .filter((n) => n.node === 'review' && n.started_at !== null && reworked.some((g) => n.started_at! <= g.opened_at)).map((n) => n.iteration));
    const opined = nodeRuns.some((n) => n.node === 'review' && n.status === 'completed' && n.iteration > round && n.iteration < it);
    return opined ? end : { kind: 'review', iteration: it };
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

/** The gate of the latest `node` row: one gate per row, opened after it, so the row's gate exists once the counts match. */
function rowGate(rows: NodeRun[], gates: Gate[], node: string): Gate | undefined {
  const own = gates.filter((x) => x.node === node);
  return own.length === rows.filter((n) => n.node === node).length ? latest(own) : undefined;
}

/** What follows the latest merge_gate row `mg`: its gate is opened once, after the row. `changes` is the step Request changes starts. */
function afterMergeGate(rows: NodeRun[], gates: Gate[], mg: NodeRun, changes: Step): Step {
  const g = rowGate(rows, gates, 'merge_gate');
  if (!g) return { kind: 'open_merge_gate', iteration: mg.iteration, row: mg.status === 'running' ? mg : undefined };
  // An approved merge that conflicted with a moved main is not a failed run: it starts the round Request changes would, to bring main in.
  if (g.decision === 'approve') return movedMain(lastRow(rows, 'merge', mg.iteration)) ? changes : { kind: 'merge', iteration: mg.iteration };
  return g.decision === 'changes' ? changes : { kind: 'stop' };
}

/**
 * D-124, D-194. Pure: the next step for an `external` run. Iteration n is one human gate and its collect; a refused collect starts n + 1.
 * A passing collect keeps the folder (its output names it, `kept`) and the run finishes; a run that opened a PR before D-194 (its collect
 * committed, no `kept`) goes on to the PR and merge gate, whose Request changes starts n + 1.
 */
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
  if (collect) return collect.status !== 'completed' ? { kind: 'open_human_gate', iteration: it + 1 } : parse(collect.output).kept ? { kind: 'finalize' }
    // a collect that committed before D-194 with no pr row yet: collected again, into the store, never published
    : nodeRuns.some((n) => n.node === 'pr') ? { kind: 'pr', iteration: it } : { kind: 'collect', iteration: it, row: collect };
  const hg = lastRow(nodeRuns, 'human_gate', it)!;
  const g = rowGate(nodeRuns, gates, 'human_gate');
  if (!g) return { kind: 'open_human_gate', iteration: it, row: hg.status === 'running' ? hg : undefined };
  return g.decision === 'approve' ? { kind: 'collect', iteration: it } : { kind: 'reject' };
}

const ASK = 'put the results in ';
const ASK_END = '/, then approve';
/**
 * D-194: the folder a run's human gates ask for, `join(root, rel)`: item `id`'s kept folder `<state>/outputs/<id>/` (root `<state>/outputs`), or,
 * when the run's first human gate was opened before D-194, the folder in worktree `w` its question named (root `w`), read back from the question
 * so that a later title edit never moves it. Only the question's closing instruction counts (a first gate's question ends with it), so a title
 * that quotes a worktree path never names the folder, and a `rel` that could leave `w` is ignored. No symlink may stand in `rel`.
 */
export const humanFolder = (gates: Gate[], w: string, id: number, stateDir: string): { root: string; rel: string } => {
  const q = gates.find((g) => g.node === 'human_gate')?.question ?? '';
  const at = q.lastIndexOf(ASK);
  const rel = w && at >= 0 && q.startsWith(`${ASK}${w}/`, at) && q.endsWith(ASK_END) ? q.slice(at + ASK.length + w.length + 1, -ASK_END.length) : '';
  if (rel && rel.split('/').every((p) => p !== '' && p !== '.' && p !== '..')) return { root: w, rel };
  return { root: dirname(outputDir(stateDir, id)), rel: String(id) };
};

const MAX_LISTED = 50;
/**
 * D-194: what a person put in folder `rel` under `root`, checked in place: at least one regular file, and none that the kept folder could not
 * show or keep (a symlink, a FIFO or other special file, a nested repository, a file over MAX_FILE). Any file name is allowed. `files` are relative to the folder.
 */
export function checkFolder(root: string, rel: string): { reasons: string[]; files: string[] } {
  const abs = join(root, rel);
  const parts = rel.split('/');
  const link = symlinked(root, ...parts.map((_, i) => join(root, ...parts.slice(0, i + 1))));
  if (link) return { reasons: [`${link} is a symlink`], files: [] };
  const files: string[] = [];
  const odd: string[] = [];
  const walk = (sub: string) => {
    let entries;
    try { entries = readdirSync(join(abs, sub), { withFileTypes: true }); } catch (e) {
      if (sub || (e as NodeJS.ErrnoException).code !== 'ENOENT') odd.push(`${JSON.stringify(sub || '.')} cannot be read: ${(e as NodeJS.ErrnoException).code ?? 'error'}`);
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = sub ? `${sub}/${e.name}` : e.name;
      if (e.name === '.git') odd.push(`${JSON.stringify(sub || '.')} is a repository`);
      else if (e.isDirectory()) walk(p);
      else if (e.isSymbolicLink()) odd.push(`${JSON.stringify(p)} is a symlink`);
      else if (!e.isFile()) odd.push(`${JSON.stringify(p)} is not a regular file`);
      else if (statSync(join(abs, p)).size > MAX_FILE) odd.push(`${JSON.stringify(p)} is over ${MAX_FILE >> 20} MiB`);
      else files.push(p);
    }
  };
  walk('');
  const reasons = [...(files.length ? [] : [`no files in ${abs}/`]), ...odd.slice(0, MAX_LISTED)];
  return { reasons, files: [...files.slice(0, MAX_LISTED), ...(files.length > MAX_LISTED ? [`and ${files.length - MAX_LISTED} more`] : [])] };
}

/**
 * D-124: what a human put in the worktree of a run that opened a PR before D-194, judged on the exact tree that would be committed (`tree`) against the branch point:
 * at least one regular file in `dir/` (a symlink, a nested repository or a deletion is not a delivered file) and no change outside it.
 * Paths come from NUL-separated output, never trimmed.
 */
function collectCheck(w: string, tree: string, dir: string, baseRef: string): { reasons: string[]; files: string[] } {
  const raw = { raw: true, maxBuffer: 64 << 20 };
  const base = git(w, ['merge-base', baseRef, 'HEAD']);
  const outside = git(w, ['diff-tree', '-r', '-z', '--no-renames', '--name-only', base, tree], raw).split('\0').filter((f) => f && !f.startsWith(`${dir}/`));
  const entries = git(w, ['ls-tree', '-r', '-z', tree, '--', `${dir}/`], raw).split('\0').filter(Boolean)
    .map((e) => /^(\d+) \w+ [0-9a-f]+\t([\s\S]*)$/.exec(e)!);
  const regular = entries.filter((m) => m[1] === '100644' || m[1] === '100755').map((m) => m[2]);
  const odd = entries.filter((m) => m[1] !== '100644' && m[1] !== '100755').map((m) => m[2]);
  const reasons = [
    ...(regular.length ? [] : [`no files in ${dir}/`]),
    ...odd.slice(0, MAX_LISTED).map((f) => `${JSON.stringify(f)} is not a regular file`),
    ...(outside.length ? [`changes outside ${dir}/: ${outside.slice(0, MAX_LISTED).map((f) => JSON.stringify(f)).join(', ')}${outside.length > MAX_LISTED ? `, and ${outside.length - MAX_LISTED} more` : ''}`] : []),
  ];
  return { reasons, files: [...regular.slice(0, MAX_LISTED), ...(regular.length > MAX_LISTED ? [`and ${regular.length - MAX_LISTED} more`] : [])] };
}

/**
 * D-193: the queued `change` item that commits accepted item `i`'s folder to the repository at `dir`, its artifact folder: a sibling (same parent)
 * that depends on `i`, routed as `i` is (its repository and base branch, which a child takes from its parent unless it sets its own; a root item's
 * follow-up is a root item in its project). Its body names `kept`, the accepted item's kept folder (absolute), which nothing replaces once `i` is done.
 * A `decision` also gets an entry in the architecture doc's decision log, when one is configured.
 */
export function addToRepoItem(i: WorkItem, template: string /* research, decision or design (the profile's brief), or `files` (external) */, dir: string, kept: string, architectureDoc: string | null) {
  const what = CONVENTIONAL_HEADER.exec(i.title)?.[2] ?? i.title;
  return {
    title: `docs: add ${what} (#${i.id}) to the repository`, template: 'change' as const, status: 'queued' as const, parent_id: i.parent_id, depends_on: [i.id],
    repository_id: i.repository_id, base_branch: i.base_branch,
    ...(i.parent_id === null && { project_key: i.project_key }),
    body: [`Copy the folder \`${kept}/\`, item #${i.id}'s accepted ${template}, to \`${dir}/\`, unchanged and with all its files.`,
      ...(template === 'decision' && architectureDoc ? [`Add an entry to the decision log in \`${architectureDoc}\` that summarises the decision and links \`${dir}/README.md\`.`] : [])].join('\n\n'),
  };
}

/** PR body and merge-gate section of an `external` run: the files its collect recorded, in place of a review. */
const humanMarkdown = (collect: NodeRun | undefined) =>
  ['## Files', '', ...(parse(collect?.output).tail ?? '').split('\n').filter(Boolean).map((f) => `- ${oneLine(f)}`), '', 'Human-performed step; no model review'].join('\n');

/** Drives one `change` run until it is terminal or waiting on an open gate. Re-entrant: state lives in the store. An artifact template (D-121) is this loop with a `profile`: its deliverable is the committed `artifactDir(item)`, checked in place of the default test command; a profile with `options` first drafts options and waits on a decision gate (D-122). */
export const runChange = (ctx: ChangeContext, profile?: ArtifactProfile) => runLoop(ctx, profile, (i) => nextStep(i, profile));

/** D-124, D-194: an `external` run: a human gate and a collect that keeps the folder; a run that opened a PR before D-194 goes on with the `change` steps from pr. */
export const runExternal = (ctx: ChangeContext) => runLoop(ctx, undefined, nextExternalStep, true);

async function runLoop(ctx: ChangeContext, profile: ArtifactProfile | undefined, next: (i: StepInput) => Step, external = false): Promise<void> {
  const { store, config, paths, forge, worktrees: wt, runId } = ctx;
  // What the run's branch is compared with and merged into: the base it was cut from (an item's own, D-174b), else the repository's.
  const baseBranch = store.getRun(runId).base_branch ?? config.git.baseBranch;
  const baseRef = `origin/${baseBranch}`;
  const k = runKit(ctx);
  const { halt, run, item, setItem, setRun, resume, close, begin, end, atomic, session } = k;
  const reviewFindings = (rows: NodeRun[]) => rows.filter((n) => n.node === 'review').flatMap((n) => findingsOf(n.output).map((f) => `[${f.severity}] ${f.text}`));
  const writeRetro = (notes = '') => {
    const rows = store.listNodeRuns(runId);
    const touches = parse(lastRow(rows, 'merge')?.output).touches_factory === true;
    if (touches) console.log(RESTART_HINT);
    k.writeRetro(Math.max(1, buildIteration(rows)), reviewFindings(rows), touches ? RESTART_HINT : notes);
  };
  // Repo-relative factory package dir ('' = the repo root); null when it lives outside the repo (nothing in a diff can touch it).
  const pkgRel = relative(paths.root, paths.packageDir);
  const pkgDir = pkgRel === '..' || pkgRel.startsWith('..' + sep) || isAbsolute(pkgRel) ? null : pkgRel.split(sep).join('/');
  // `git diff --quiet` exits 1 when the diff scoped to the literal package path is non-empty; no path parsing, so odd dir names are safe.
  const touchesPackage = (cwd: string): boolean => {
    if (pkgDir === null) return false;
    try {
      git(cwd, ['diff', '--quiet', `${baseRef}...HEAD`, ...(pkgDir === '' ? [] : ['--', `:(literal)${pkgDir}`])]);
      return false;
    } catch (e) {
      if (e instanceof GitError && e.status === 1) return true;
      throw e;
    }
  };
  // D-122: the folder is pinned by a completed options node (a rename while the decision gate is open must not move it), with the draft commit the human decided on.
  const art = (i: WorkItem) => {
    const o = parse(lastRow(store.listNodeRuns(runId), 'options')?.output);
    return { artifact_dir: o.dir ?? artifactDir(i), draft_sha: o.head_sha ?? '' };
  };
  // What the test node runs, as the prompts and the PR name it.
  const testCmd = (i: WorkItem) => !profile ? i.test_cmd ?? config.defaultTestCmd
    : `artifact check of ${art(i).artifact_dir}/${i.test_cmd ? `, then ${i.test_cmd}` : ''}`;
  // D-121: an artifact check over the commit `head` (never the worktree: an ignored or uncommitted file is not in the PR); the reasons it fails, [] if it passes.
  const raw = { raw: true, maxBuffer: 64 << 20 };
  const readAt = (w: string, head: string) => (f: string) => { // a regular-file blob (mode 100644/100755) at head, else undefined
    const m = /^100\d{3} blob ([0-9a-f]+)\t/.exec(git(w, ['ls-tree', '-z', head, '--', f], raw));
    return m ? git(w, ['cat-file', 'blob', m[1]], raw) : undefined;
  };
  const reasonsAt = (check: ArtifactProfile['checkArtifact'], i: WorkItem, w: string, head: string, allowed: string[] = []): string[] => {
    const changed = git(w, ['diff', '--name-only', '--no-renames', '-z', `${baseRef}...${head}`], raw).split('\0').filter(Boolean);
    return check(changed.filter((f) => !allowed.includes(f)), readAt(w, head), art(i).artifact_dir);
  };
  // The test node of an artifact template: the check, then the item's own test_cmd if set; same result shape as runTest.
  // D-179: Accept keeps the whole folder, so every entry must be one the Accept gate can show: a regular file within MAX_FILE.
  const unshowable = (w: string, head: string, dir: string): string[] =>
    git(w, ['ls-tree', '-r', '-l', '-z', head, '--', `:(literal)${dir}/`], raw).split('\0').filter(Boolean).flatMap((e) => {
      const m = /^(\d+) \w+ [0-9a-f]+ +(-|\d+)\t([\s\S]*)$/.exec(e)!;
      if (m[1] !== '100644' && m[1] !== '100755') return [`${JSON.stringify(m[3])} is not a regular file; the Accept gate cannot show it`];
      return Number(m[2]) > MAX_FILE ? [`${JSON.stringify(m[3])} is over ${MAX_FILE >> 20} MiB; the Accept gate cannot show it`] : [];
    }).slice(0, MAX_LISTED);
  const checkArtifact = async (p: ArtifactProfile, i: WorkItem, w: string, head: string, legacyPr: boolean): Promise<{ code: number | string; tail: string }> => {
    const reasons = [...reasonsAt(p.checkArtifact, i, w, head, legacyPr && p.brief === 'decision' ? [LEGACY_DECISION_LOG] : []), ...(p.keepOnAccept && !legacyPr ? unshowable(w, head, art(i).artifact_dir) : [])];
    if (reasons.length) return { code: 1, tail: reasons.join('\n') };
    return i.test_cmd ? runTest(i.test_cmd, w) : { code: 0, tail: `artifact check of ${art(i).artifact_dir}/ passed` };
  };
  const common = (i: WorkItem, cwd: string) => ({
    item_id: i.id, title: i.title, body: i.body,
    spec: i.spec_path ? readFileSync(join(cwd, i.spec_path), 'utf8') : '',
    spec_path: i.spec_path ?? '', test_cmd: testCmd(i), architecture_doc: config.architectureDoc, base_ref: baseRef,
  });
  async function exec(s: Step, r: Run, rows: NodeRun[], gates: Gate[]): Promise<void> {
    const w = r.worktree!;
    const it = buildIteration(rows);
    // A decided merge or decision gate's row completes before the next step: the merge, or the build of a Request changes round or after a decision (or the cost gate before it).
    const decided = rows.findLast((n) => (n.node === 'merge_gate' || n.node === 'decision_gate' || isAcceptGate(n.node) || (s.kind === 'collect' && n.node === 'human_gate')) && n.status === 'running');
    if ((s.kind === 'merge' || s.kind === 'accept' || s.kind === 'build' || s.kind === 'open_cost_gate' || s.kind === 'collect' || s.kind === 'open_human_gate') && decided) close(decided, 'completed');
    switch (s.kind) {
      case 'options': { // D-122: the options draft; anything but a completed session whose committed draft passes the check fails the run (D-41)
        resume(); // a cost gate may have left the item blocked and the run paused
        const i = item();
        const model = config.roles.executor[i.tier ?? 'standard'];
        begin('options', 1, s.row, model);
        const dir = artifactDir(i); // pinned for the rest of the run by this node's output
        const prompt = buildExecutorPrompt({
          ...common(i, w), human_notes: humanNotes(store.listItemGates(i.id), store.listRuns({ item_id: i.id }), runId), failure_output: '', main_moved: '', sibling_outputs: priorOutputs(store, paths.stateDir, w, i),
          artifacts_dir: k.stage(), output_dir: dir, interrupted: s.row !== undefined, output: templateBrief(profile!.options!.brief, { artifact_dir: dir }), opinion: '', review_findings: '',
          spent: r.cost_usd.toFixed(2), cap: String(config.caps.itemCostUsd[i.tier ?? 'standard']),
        });
        const o = await session(i, 'build', prompt, model, w);
        wt.commitAll(w, `factory: #${i.id} ${i.title} (options)`);
        if (o.status !== 'completed') throw new Error(`options session ${o.status}${o.error ? `: ${o.error}` : ''}`);
        const head_sha = wt.headSha(w);
        const reasons = reasonsAt(profile!.options!.check, i, w, head_sha);
        if (reasons.length) throw new Error(`options check failed: ${reasons.join('; ')}`);
        end('completed', { output: JSON.stringify({ head_sha, dir }) });
        return;
      }
      case 'open_decision_gate': {
        const i = item();
        k.cur = s.row ?? begin('decision_gate', 1);
        // The validated draft commit, never the worktree: an ignored or edited file is not what the build is told the human chose from.
        const { artifact_dir: dir, draft_sha } = art(i);
        const gate = profile!.options!.gate;
        const blobs = git(w, ['ls-tree', '-z', draft_sha, '--', `${dir}/`], raw).split('\0').filter(Boolean) // regular files directly in dir
          .flatMap((e) => { const m = /^100\d{3} blob ([0-9a-f]+)\t(.*)$/.exec(e); return m ? [{ sha: m[1], name: m[2].slice(dir.length + 1) }] : []; });
        const files = blobs.map((b) => b.name);
        const rec = gate.recommendation(readAt(w, draft_sha)(`${dir}/README.md`) ?? '', files, dir);
        // The draft's files beside the README become gate artifacts, so the gate can show and serve them (the README is the recommendation).
        const generated = blobs.filter((b) => b.name !== 'README.md').map((b) => ({ name: b.name, data: gitBlob(w, b.sha, MAX_FILE) ?? null }));
        atomic(() => {
          setItem('active', 'blocked');
          store.openGate({ run_id: runId, node: 'decision_gate', kind: gate.kind, question: gate.question(i.id, i.title), ...k.attach(rec, { markdown: true, generated }) });
          setRun('running', 'paused');
        });
        k.cur = undefined; // stays running until the gate is decided
        return;
      }
      case 'reject': { // D-122, D-124 Cancel item on a decision or human gate: this attempt ends, the item goes back to ready
        const g = latest(gates)!;
        const dg = lastRow(rows, g.node);
        if (dg?.status === 'running') k.cur = dg; // an unexpected error below fails this node too
        // D-194: a human gate's folder in the state directory outlives the attempt; the retro says where.
        const folder = external ? humanFolder(gates, w, r.item_id, paths.stateDir) : undefined;
        // A gate from before D-194 names a worktree folder, which cleanup removes: its files are copied into the store first, when they all pass and
        // the store has no folder for the item yet. Otherwise nothing is overwritten or dropped: the worktree stays, and the retro names its folder.
        const legacy = folder && folder.root === w ? join(w, folder.rel) : undefined;
        const legacyHasFiles = legacy !== undefined && (() => { try { return readdirSync(legacy).length > 0; } catch { return false; } })();
        const storeFree = !existsSync(outputDir(paths.stateDir, r.item_id));
        const keepWorktree = legacyHasFiles && (checkFolder(w, folder!.rel).reasons.length > 0 || !storeFree);
        const keptAt = !folder ? undefined : !legacy ? join(folder.root, folder.rel) : keepWorktree ? legacy
          : legacyHasFiles ? storeFromFolder(paths.stateDir, legacy, r.item_id) : undefined;
        const keptNote = keptAt ? `The files are kept in ${keptAt}/ for a later attempt of the item.` : '';
        // After a merge gate's Request changes (external) a PR exists: it is closed first, as the stop rule does.
        if (r.pr_number !== null && (await forge.prState(r.pr_number)).state === 'OPEN') {
          halt();
          await forge.closePr(r.pr_number, g.note ?? undefined);
        }
        halt(); // a stop before the outcome commits leaves the run paused behind its closed gate, so recovery relaunches it
        atomic(() => {
          if (dg?.status === 'running') end('failed');
          setRun('paused', 'cancelled');
          const { status } = item(); // left alone if already closed elsewhere
          if (status !== 'done' && status !== 'cancelled') setItem('blocked', 'ready');
          writeRetro(keptNote);
        });
        // D-52: best-effort after the outcome.
        halt();
        try { if (r.branch && rows.some((n) => n.node === 'pr')) await forge.deleteRemoteBranch(r.branch); }
        catch (e) { console.error(`factory: run ${runId}: remote branch cleanup failed: ${errorMessage(e)}`); }
        halt();
        try { k.unstage(); if (!keepWorktree) wt.removeWorktree(paths.root, w, { deleteBranch: r.branch }); }
        catch (e) { console.error(`factory: run ${runId}: cleanup failed: ${errorMessage(e)}`); }
        return;
      }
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
        // A round that only brings a moved main in answers nothing: no request was made and the opinion was already answered.
        const moved = movedMain(prev('merge'));
        const requested = !moved && rows.some((n) => n.iteration === s.iteration - 1 && (n.node === 'merge_gate' || isAcceptGate(n.node)));
        const opinion = requested || moved ? [] : findingsOf(prev('review')?.output);
        const latestReview = requested ? rows.findLast((n) => n.node === 'review' && n.status === 'completed') : undefined;
        // D-160: the answer continues the session that wrote the code. Not after an interruption (the row's own session is the one to inspect), a model change, or a lost file.
        const before = prev('build');
        const continued = opinion.length > 0 && !s.row && before?.status === 'completed' && before.model === model && before.session_file && existsSync(before.session_file)
          ? { file: before.session_file, costUsd: parse(before.output).session_cost_usd ?? before.cost_usd } : undefined;
        const prompt = buildExecutorPrompt({
          ...common(i, w), human_notes: humanNotes(store.listItemGates(i.id), store.listRuns({ item_id: i.id }), runId), failure_output: failureOutput, main_moved: moved ?? '', sibling_outputs: priorOutputs(store, paths.stateDir, w, i), artifacts_dir: k.stage(), output_dir: art(i).artifact_dir, interrupted: s.resume === true,
          output: profile ? templateBrief(profile.brief, art(i)) : '',
          opinion: opinion.map((f) => `- ${f.severity === 'blocking' ? 'Would not merge until this is dealt with: ' : ''}${f.text}`).join('\n'),
          review_findings: latestReview ? reviewFindings([latestReview]).map((f) => `- ${f}`).join('\n') : '',
          spent: r.cost_usd.toFixed(2), cap: String(config.caps.itemCostUsd[i.tier ?? 'standard']),
        });
        const o = await session(i, 'build', prompt, model, w, { resume: continued });
        wt.commitAll(w, `factory: #${i.id} ${i.title}`);
        const ok = o.status === 'completed' && wt.commitsAhead(w, baseRef) > 0;
        // On success the head is recorded so an interrupted review can recover its pre-review SHA.
        const output = ok ? JSON.stringify({ head_sha: wt.headSha(w), session_cost_usd: o.sessionCostUsd, ...(continued && { resumed: true }), ...(opinion.length && { reply: o.finalText.trim().slice(0, 8000) }) })
          : o.status === 'completed' ? `no commits ahead of ${baseRef}`
          : o.status === 'error' || o.status === 'crashed' ? `${o.status}: ${o.error}` : o.status;
        end(ok ? 'completed' : 'failed', { output });
        return;
      }
      case 'test': {
        const i = item();
        if (s.row?.status === 'completed') k.cur = store.transitionNodeRun(s.row.id, 'completed', 'running'); // D-193: the Accept check, again on the row that passed before D-193
        else begin('test', s.iteration, s.row);
        const head_sha = wt.headSha(w); // sampled before the command: the SHA the result is about
        const legacyPr = rows.some((n) => n.node === 'pr');
        const t = profile ? await checkArtifact(profile, i, w, head_sha, legacyPr) : await runTest(i.test_cmd ?? config.defaultTestCmd, w);
        halt();
        // An artifact run also records the folder it checked (D-179: what an Accept gate shows and Accept keeps), and whether it checked it for Accept (D-193).
        end(t.code === 0 ? 'completed' : 'failed', { output: JSON.stringify({ exit: t.code, head_sha, ...(profile && { dir: art(i).artifact_dir }), ...(profile?.keepOnAccept && !legacyPr && { accept_check: true }), tail: t.tail }) });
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
          ...common(i, w), diff: git(w, ['diff', `${baseRef}...HEAD`], { maxBuffer: 256 << 20 }) /* node's 1 MiB default fails a large diff */,
          test_output: testText(lastRow(rows, 'test', s.iteration)?.output ?? null), human_notes: humanNotes(store.listItemGates(i.id), store.listRuns({ item_id: i.id }), runId),
          sibling_outputs: priorOutputs(store, paths.stateDir, w, i), focus: profile ? render(profile.reviewFocus, art(i)) : '',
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
        const cmd = testCmd(i);
        const tail = testText(lastRow(rows, 'test', ov ? undefined : s.iteration)?.output ?? null).split('\n').slice(1).slice(-20).join('\n');
        const review = lastRow(rows, 'review');
        const collect = external ? lastRow(rows, 'collect', s.iteration) : undefined; // D-124: the human's files in place of a review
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
          const pr = await forge.openPr({ branch: r.branch!, title: prTitle(i.id, i.title), body, base: baseBranch });
          n = pr.number;
          // Written before the stop check: losing the number would open a duplicate PR on re-run.
          store.updateRun(runId, { pr_number: pr.number, pr_url: pr.url, head_sha: head });
          halt();
        } else store.updateRun(runId, { head_sha: head }); // the SHA the next merge gate diffs and pins its merge to
        const asked = r.pr_number === null ? undefined : latest(gates.filter((g) => g.decision === 'changes'));
        // A round started by a conflicting merge (after any request): the PR says why its head changed after the approval.
        const conflicted = rows.findLast((n) => n.node === 'merge' && movedMain(n));
        const moved = conflicted && (!asked || (asked.closed_at ?? '') < (conflicted.ended_at ?? '')) ? movedMain(conflicted) : undefined;
        if (ov) {
          const oid = (await forge.prState(n)).headRefOid;
          halt();
          if (oid !== ov.sha) throw new Error(`PR #${n} head ${oid} is not the tested SHA ${ov.sha}`);
        }
        await forge.commentPr(n, moved ? `## Updated onto ${baseBranch}\n\nThe approved head no longer merged cleanly: \`${baseRef}\` had moved to ${moved}. This round brings it in.\n\n${md}`
          : asked ? `## Changes requested by the human\n\n${asked.note}\n\n${md}` : md);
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
        const { data, truncated } = await gitBytes(w, ['diff', '--no-color', '--no-ext-diff', `${baseRef}...${r.head_sha ?? 'HEAD'}`], MAX_DIFF);
        halt();
        const diff = truncated ? cutDiff(data) : data;
        try { k.writeStaged('changes.diff', diff); } catch (e) { console.error(`factory: run ${runId}: staging changes.diff failed: ${errorMessage(e)}`); }
        const last = latest(gates);
        const gate = k.attach(external
          ? `${MERGE} — a human put the files in; no model reviewed them.\n\n${humanMarkdown(lastRow(rows, 'collect', s.iteration))}`
          : last?.decision === 'override'
          ? `${MERGE} — tests pass, but the failure gate was overridden by the human; unresolved review findings are listed on it.\n\nOverride note: ${last.note ?? '(none)'}`
          : `${MERGE} — tests pass, the second opinion has no veto; it and the builder's reply follow.\n\n${opinionMarkdown(lastRow(rows, 'review')!, rows)}`, { markdown: true, generated: { name: 'changes.diff', data: diff } });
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
      case 'open_accept_gate': { // D-179, D-193: the folder is read from the tested head the row records; nothing is pushed
        const i = item();
        const row = k.cur = s.row ?? begin('accept_gate', s.iteration);
        const { node } = row; // a revived row from before D-193 is a research_gate: its gate keeps that node and kind
        // The test row pins the commit and folder: a rename while the gate is open must not move them.
        const { head_sha, dir } = checkedFolder(rows, s.iteration, i);
        if (!head_sha) throw new Error(`test ${s.iteration} recorded no head`);
        const gate = k.attach(`${ACCEPT} — the document passes its check, the second opinion has no veto; it and the builder's reply follow.\n\n${opinionMarkdown(lastRow(rows, 'review')!, rows)}`, { markdown: true });
        atomic(() => {
          store.updateRun(runId, { head_sha });
          store.openGate({
            run_id: runId, node, kind: node === 'research_gate' ? 'research' : 'accept',
            question: `Accept the ${profile!.brief} for #${i.id} ${i.title}? Accept keeps \`${dir}/\` in the factory (${outputDir(paths.stateDir, i.id)}); nothing is committed.`,
            ...gate,
          });
          setRun('running', 'paused');
        });
        k.cur = undefined; // stays running until the gate is decided
        return;
      }
      case 'accept': { // D-191: the folder the Accept gate showed, as it is at that head, into the state directory's outputs; nothing is committed
        resume();
        const i = item();
        begin('accept', s.iteration, s.row);
        const { head_sha, dir } = checkedFolder(rows, s.iteration, i);
        const kept = storeFromCommit(paths.stateDir, paths.root, head_sha!, dir, i.id);
        halt();
        end('completed', { output: JSON.stringify({ head_sha, dir, kept }) });
        return; // finalize is derived next, as after a merge
      }
      case 'open_cost_gate': {
        // An interrupted/failed review row has no verdict; the last completed one holds the findings.
        const latestReview = rows.findLast((n) => n.node === 'review' && n.status === 'completed');
        const findings = reviewFindings(rows.filter((n) => n === latestReview));
        k.openCostGate(s, findings.length ? findings.map((f) => `- ${f}`).join('\n') : `no review findings — inspect worktree \`${w}\``);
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
            // Markdown, as every gate's recommendation is: findings as a list, raw output fenced so nothing in it is read as formatting.
            ...k.attach(`${GATE_ACTIONS[s.node === 'review' ? 'review_budget' : 'build_budget'].stop!.label} — latest ${s.node} ${s.node === 'review' ? 'findings' : 'output'}:\n\n${
              s.node === 'review' ? why.map((f) => `- ${f}`).join('\n') || '(none recorded)' : fence(why.join('\n') || '(none recorded)')}\n\ninspect worktree \`${w}\``, { markdown: true }),
          });
          setRun('running', 'paused');
        });
        return;
      }
      case 'wait': {
        const { kind } = latest(gates)!;
        if (kind !== 'merge' && kind !== 'research' && kind !== 'accept') setItem('active', 'blocked'); // failure, cost and decision gates block the item
        setRun('running', 'paused');
        return;
      }
      case 'open_human_gate': { // D-124, D-194
        resume(); // a refused collect or a merge gate's Request changes left the run paused
        const i = item();
        const prev = lastRow(rows, 'collect', s.iteration - 1);
        const moved = movedMain(lastRow(rows, 'merge', s.iteration - 1));
        const why = s.iteration === 1 ? '' : moved ? `\n\nThe approved files no longer merge: ${baseRef} moved to ${moved} and the pull request conflicts with it. Bring origin/main into the branch in that worktree and resolve the conflicts first.`
          : prev?.status === 'failed' ? `\n\nThe previous attempt was refused: ${parse(prev.output).tail}`
          : `\n\nChanges requested at the merge gate: ${latest(gates)?.note ?? '(no note)'}`;
        k.cur = s.row ?? begin('human_gate', s.iteration);
        const { root, rel } = humanFolder(gates, w, i.id, paths.stateDir);
        const folder = join(root, rel);
        // An earlier attempt's folder and its files stay. Nothing is created through a symlink or over a file of that name: collect refuses those, with the reasons, at the gate.
        if (!symlinked(root, ...rel.split('/').map((_, n, p) => join(root, ...p.slice(0, n + 1))))) {
          try { mkdirSync(folder, { recursive: true }); } catch (e) { if (!['EEXIST', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e; }
        }
        atomic(() => {
          setItem('active', 'blocked');
          store.openGate({
            run_id: runId, node: 'human_gate', kind: 'human', recommendation: i.body,
            question: `Human step for #${i.id} ${i.title}: ${ASK}${folder}${ASK_END}${why}`,
          });
          setRun('running', 'paused');
        });
        k.cur = undefined; // stays running until the gate is decided
        return;
      }
      case 'collect': {
        resume();
        const i = item();
        // A collect that committed before D-194 with no pr row yet runs again on its own row, now into the store.
        if (s.row?.status === 'completed') k.cur = store.transitionNodeRun(s.row.id, 'completed', 'running');
        else begin('collect', s.iteration, s.row);
        const { root, rel } = humanFolder(gates, w, i.id, paths.stateDir);
        if (!rows.some((n) => n.node === 'pr')) { // D-194: the folder is checked in place and kept; a worktree folder (a gate from before D-194) is copied into the state directory
          const { reasons, files } = checkFolder(root, rel);
          const kept = reasons.length ? undefined : root === w ? storeFromFolder(paths.stateDir, join(root, rel), i.id) : join(root, rel);
          end(kept ? 'completed' : 'failed', { output: JSON.stringify({ exit: kept ? 0 : 1, ...(kept && { kept }), tail: (kept ? files : reasons).join('\n') }) });
          return;
        }
        // D-124, a run that opened a PR before D-194: commit only a tree that passed the check, so a refused attempt never enters the branch's history
        const dir = rel;
        git(w, ['add', '-A']);
        const tree = git(w, ['write-tree']);
        const { reasons, files } = collectCheck(w, tree, dir, baseRef);
        if (reasons.length) git(w, ['reset', '-q']); // unstage; the files stay for the human to correct
        else {
          wt.commitAll(w, `factory: #${i.id} ${i.title}`);
          if (git(w, ['rev-parse', 'HEAD^{tree}']) !== tree) throw new Error('the worktree changed while it was collected');
        }
        end(reasons.length ? 'failed' : 'completed', { output: JSON.stringify({ exit: reasons.length ? 1 : 0, head_sha: wt.headSha(w), tail: (reasons.length ? reasons : files).join('\n') }) });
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
          // D-197: a bring-in lands as a merge commit, or, where the repository allows none, by a fast-forward push of the approved head to the
          // feature branch the factory created (GitHub then marks the PR merged). Never a squash: it would not record that the base was merged.
          const into = bringsInto(store, item(), r.base_branch);
          const land = async () => {
            if (into === undefined) await forge.mergePr(n, r.head_sha!);
            else if ((await forge.mergeMethods()).includes('merge')) await forge.mergePr(n, r.head_sha!, { method: 'merge' });
            else {
              // The push bypasses GitHub: only the open PR the gate approved, still at that head and into that branch, lands.
              const st = await forge.prState(n);
              if (st.state !== 'OPEN' || st.headRefOid !== r.head_sha || st.baseRefName !== into) throw new Error(`PR #${n} is ${st.state} at ${st.headRefOid} into ${st.baseRefName}, not the approved head into ${into}`);
              await forge.fastForward(r.head_sha!, into);
            }
          };
          // A forge error is retried (it may be transient, and the merge may have happened anyway). A conflict with a moved main is not
          // retried and does not fail the run: the row records that main, and the next step is a new round on the same branch and PR.
          for (let attempt = 0; ; attempt++) {
            try { await land(); break; } catch (e) {
              halt();
              const now = await forge.prState(n).catch(() => undefined);
              halt();
              if (now?.state === 'MERGED' && now.headRefOid === r.head_sha) break;
              if (now?.state === 'OPEN' && now.mergeable === 'CONFLICTING') {
                await forge.syncMain(); // the worktree's base ref is now the one the branch must take in
                halt();
                end('failed', { output: JSON.stringify({ error: errorMessage(e), main_sha: git(w, ['rev-parse', baseRef]) }) });
                return;
              }
              if (attempt >= MERGE_RETRY.delaysMs.length) throw e;
              await sleep(MERGE_RETRY.delaysMs[attempt]);
              halt();
            }
          }
        }
        halt();
        await forge.syncMain();
        halt();
        end('completed', { output: JSON.stringify({ touches_factory: touches }) });
        return; // finalize is derived next; it cleans up after everything that can fail the run has committed
      }
      case 'finalize': {
        // D-193, D-194: Accept, or a human gate's forward, with Add to the repository queues the change that commits the kept folder, in the outcome's transaction.
        const accepted = rows.some((n) => n.node === 'accept' && n.status === 'completed') ? gates.findLast((g) => gateClass(g) === 'accept') : undefined;
        const accept = parse(lastRow(rows, 'accept')?.output);
        const collected = parse(lastRow(rows, 'collect')?.output).kept;
        atomic(() => {
          setItem('active', 'done');
          setRun('running', 'completed');
          if (accepted?.add_to_repo) store.createItem(addToRepoItem(item(), profile!.brief, accept.dir!, accept.kept!, config.architectureDoc));
          if (collected !== undefined && gates.findLast((g) => g.node === 'human_gate')?.add_to_repo === 1) {
            store.createItem(addToRepoItem(item(), 'files', artifactDir(item()), collected, config.architectureDoc));
          }
          writeRetro();
        });
        // Destructive cleanup last, each step only if not stopped: the run is already terminal.
        halt();
        if (rows.some((n) => n.node === 'pr')) await forge.deleteRemoteBranch(r.branch!); // an Accept run never pushed its branch (D-179, D-193)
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
