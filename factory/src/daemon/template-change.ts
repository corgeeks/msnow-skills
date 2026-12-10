import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { git, gitBytes, GitError, gitSigningOffEnv } from './git.ts';
import { asFinding, buildExecutorPrompt, buildFreehandExecutorPrompt, buildFreehandReviewerPrompt, buildReviewerPrompt, parseAnswers, parseVerdict, type Answer, type Finding, type Verdict } from './prompts.ts';
import { testText } from './retro.ts';
import { costGate, drive, errorMessage, humanNotes, latest, runKit, type StepInput } from './run-kit.ts';
import type { Store } from './store.ts';
import type { Bus } from './bus.ts';
import type { Forge } from './forge.ts';
import type { runSession } from './omp.ts';
import type * as Worktrees from './worktrees.ts';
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
  | { kind: 'open_failure_gate'; node: 'build' | 'test' | 'review'; count: number; disputed?: number } // `disputed`: the reviewer still blocks on that many declined findings (D-160)
  | { kind: 'open_cost_gate'; node: 'build' | 'review'; spent: number; cap: number }
  | { kind: 'revive'; row: NodeRun } // interrupted merge_gate row: back to running, then re-derive
  | { kind: 'wait' | 'finalize' | 'merge_reject' | 'failure_reject' | 'retro' | 'done' };

type Out = { pre_sha?: string; rules?: string; head_sha?: string; verdict?: string; findings?: (string | Finding)[]; touches_factory?: boolean; answers?: Answer[]; resumed?: boolean; session_cost_usd?: number; reply?: string };
const parse = (s: string | null | undefined): Out => { try { return JSON.parse(s ?? '') ?? {}; } catch { return {}; } };
/** Closing words of a review failure gate's question (D-154). */
export const REVIEW_FINAL = 'The review budget is final: override to go to the merge gate with the last tested commit, or reject.';
/** Marks a review that ran with the later-round rules available (D-106); absent on reviews from before them. */
const REVIEW_RULES = 'D-106';
const findingsOf = (s: string | null | undefined): Finding[] => (parse(s).findings ?? []).map(asFinding);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
/** The executor's answers recorded on a build row (D-160); none on a first build or a row from before D-160. */
const answersOf = (s: string | null | undefined): Answer[] => parse(s).answers ?? [];
/** D-160: the blocking findings of `review` when every one of them raises again a finding the executor declined in `build`; else none. */
export function disputed(build: NodeRun, review: NodeRun): Finding[] {
  const declined = new Set(answersOf(build.output).filter((a) => a.status === 'declined').map((a) => a.n));
  const blocking = findingsOf(review.output).filter((f) => f.severity === 'blocking');
  return declined.size > 0 && blocking.length > 0 && blocking.every((f) => f.previous !== undefined && declined.has(f.previous)) ? blocking : [];
}
/** SHA a failure gate may be overridden to: set only if the run's latest test node passed and recorded a head_sha. */
export function testedSha(rows: NodeRun[]): string | undefined {
  const t = lastRow(rows, 'test');
  const sha = t?.status === 'completed' ? parse(t.output).head_sha : undefined;
  return typeof sha === 'string' && sha ? sha : undefined;
}
const lastRow = (rows: NodeRun[], node: string, iteration?: number) =>
  rows.findLast((n) => n.node === node && (iteration === undefined || n.iteration === iteration));
const buildIteration = (rows: NodeRun[]) => Math.max(0, ...rows.filter((n) => n.node === 'build').map((n) => n.iteration));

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

function derive({ run, nodeRuns, gates, retro, config }: StepInput): Step {
  // D-162: a `freehand` run asks for one second opinion; the builder answers it once and the human decides. No review budget, no veto.
  const free = run.template === 'freehand';
  const terminal = run.status === 'completed' || run.status === 'cancelled' || run.status === 'failed';
  // A rejected cost gate ends the run even if recovery left an interrupted node behind: retrying it would only reopen the gate.
  const last = latest(gates);
  if (last && isCostGate(last) && last.decision === 'reject') return terminal ? { kind: retro ? 'done' : 'retro' } : { kind: 'failure_reject' };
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
  const mg = lastRow(nodeRuns, 'merge_gate');
  if (mg) {
    const g = latest(gates.filter((x) => x.node === 'merge_gate'));
    if (!g) return { kind: 'open_merge_gate', iteration: mg.iteration, row: mg.status === 'running' ? mg : undefined };
    return g.decision === 'approve' ? { kind: 'merge', iteration: mg.iteration } : { kind: 'merge_reject' };
  }
  if (lastRow(nodeRuns, 'pr')?.status === 'completed') return { kind: 'open_merge_gate', iteration: it };
  const override = overrideOf(nodeRuns, gates);
  if (override) return { kind: 'pr', iteration: it, override };
  const review = lastRow(nodeRuns, 'review', it);
  const verdict = review?.status === 'completed' ? parse(review.output).verdict : undefined;
  if (verdict === 'approve') return { kind: 'pr', iteration: it };
  if (gate?.kind === 'failure' && gate.decision === 'reject') return { kind: 'failure_reject' };

  if (it === 0) return { kind: 'build', iteration: 1 };
  const build = lastRow(nodeRuns, 'build', it)!;
  const test = lastRow(nodeRuns, 'test', it);
  if (build.status === 'completed' && !test) return { kind: 'test', iteration: it };
  if (test?.status === 'completed' && (!review || review.status === 'failed')) {
    const opined = free && nodeRuns.some((n) => n.node === 'review' && n.status === 'completed' && n.iteration < it);
    return opined ? { kind: 'pr', iteration: it } : { kind: 'review', iteration: it };
  }

  const approved = (nodes: string[]) =>
    gates.filter((g) => g.kind === 'failure' && g.decision === 'approve' && nodes.includes(g.node) && !isCostGate(g)).length;
  if (build.status === 'failed' || test?.status === 'failed') {
    const failed = new Set(nodeRuns.filter((n) => (n.node === 'build' || n.node === 'test') && n.status === 'failed')
      .map((n) => n.iteration)).size;
    if (failed >= config.loop.maxBuildAttempts * (1 + approved(['build', 'test']))) {
      return { kind: 'open_failure_gate', node: test?.status === 'failed' ? 'test' : 'build', count: failed };
    }
    return { kind: 'build', iteration: it + 1 };
  }
  if (verdict === 'changes') {
    if (free) return { kind: 'build', iteration: it + 1 }; // the builder reads the opinion and answers it
    const changes = nodeRuns.filter((n) => n.node === 'review' && n.status === 'completed' && parse(n.output).verdict === 'changes').length;
    if (changes >= config.loop.maxReviewRounds * (1 + approved(['review']))) return { kind: 'open_failure_gate', node: 'review', count: changes };
    // D-160: the executor declined, the reviewer read the reason and still blocks. Another build would repeat the exchange: the human decides.
    const d = disputed(build, review!).length;
    if (d) return { kind: 'open_failure_gate', node: 'review', count: changes, disputed: d };
    return { kind: 'build', iteration: it + 1 };
  }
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

/** `advisory` spans every review round, so advisories from rounds that triggered rework still reach the human. */
const reviewMarkdown = (model: string | null, v: Out, advisories: Finding[]) => {
  const list = (fs: Finding[]) => fs.map((f) => `- ${f.text}`);
  const blocking = list((v.findings ?? []).map(asFinding).filter((f) => f.severity === 'blocking'));
  const advisory = list(advisories);
  return [`## Review`, '', `Reviewer: ${model}`, `Verdict: **${v.verdict}**`,
    ...(blocking.length ? ['', ...blocking] : []),
    ...(advisory.length ? ['', '### Advisory (not blocking)', '', ...advisory] : [])].join('\n');
};

/** D-162: the builder's answer to the second opinion: the final message of the latest completed build that was shown one. */
const replyOf = (rows: NodeRun[]): string => parse(rows.findLast((n) => n.node === 'build' && n.status === 'completed' && parse(n.output).reply !== undefined)?.output).reply ?? '';
/** D-162: PR and merge-gate section for a `freehand` run: what the other family said, and what the builder answered. */
const opinionMarkdown = (review: NodeRun, reply: string) => {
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
export async function runChange(ctx: ChangeContext): Promise<void> {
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
    switch (s.kind) {
      case 'build': {
        resume();
        const i = item();
        const model = config.roles.executor[i.tier ?? 'standard'];
        begin('build', s.iteration, s.row, model);
        const prev = (node: string) => rows.findLast((n) => n.iteration === s.iteration - 1 && n.node === node);
        const failure = [prev('build'), prev('test')].find((n) => n?.status === 'failed');
        const failureOutput = failure?.node === 'test' ? testText(failure.output) : failure?.output ?? '';
        // Numbered as the reviewer will see them next round (all findings, in order), so answers and `previous` refer to the same number.
        const findings = findingsOf(prev('review')?.output).map((f, n) => ({ ...f, n: n + 1 })).filter((f) => f.severity === 'blocking');
        // D-160: rework continues the session that wrote the code, which still knows why it is the way it is. Not after an interruption (the row's own session is the one to inspect), a model change, or a lost file.
        const before = prev('build');
        const continued = (findings.length > 0 || (r.template === 'freehand' && findingsOf(prev('review')?.output).length > 0)) && !s.row && before?.status === 'completed' && before.model === model && before.session_file && existsSync(before.session_file)
          ? { file: before.session_file, costUsd: parse(before.output).session_cost_usd ?? before.cost_usd } : undefined;
        const free = r.template === 'freehand';
        // D-162: the whole opinion, both severities, in the reviewer's words; the builder decides what to do with it.
        const opinion = free ? findingsOf(prev('review')?.output) : [];
        const prompt = free ? buildFreehandExecutorPrompt({
          ...common(i, w), human_notes: humanNotes(gates), failure_output: failureOutput, artifacts_dir: k.stage(),
          opinion: opinion.map((f) => `- ${f.severity === 'blocking' ? 'Would not merge until this is dealt with: ' : ''}${f.text}`).join('\n'),
          spent: r.cost_usd.toFixed(2), cap: String(config.caps.itemCostUsd[i.tier ?? 'standard']),
        }) : buildExecutorPrompt({
          ...common(i, w),
          prd_path: i.spec_path ? join(dirname(dirname(i.spec_path)), 'PRD.md') : '',
          iteration: s.iteration,
          human_notes: humanNotes(gates),
          failure_output: failureOutput,
          review_findings: findings.map((f) => `${f.n}. ${f.text}`).join('\n'),
          resume: s.resume === true,
          artifacts_dir: k.stage(),
        });
        const o = await session(i, 'build', prompt, model, w, { resume: continued });
        wt.commitAll(w, `factory: #${i.id} ${i.title}`);
        const ok = o.status === 'completed' && wt.commitsAhead(w, 'origin/main') > 0;
        // On success the head is recorded so an interrupted review can recover its pre-review SHA.
        const asked = new Set(findings.map((f) => f.n));
        const answers = parseAnswers(o.finalText).filter((a) => asked.has(a.n)); // an answer to a number that was not asked is dropped
        const output = ok ? JSON.stringify({ head_sha: wt.headSha(w), session_cost_usd: o.sessionCostUsd, ...(continued && { resumed: true }), ...(answers.length && { answers }),
          ...(opinion.length && { reply: o.finalText.trim().slice(0, 8000) }) })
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
        store.updateNodeRun(k.cur!.id, { output: JSON.stringify({ pre_sha: pre, rules: REVIEW_RULES }) });
        let reverted = s.row ? k.contain(w, pre) : false;
        // The latest earlier review (by iteration, so a re-run row still finds it) gives the reviewer memory of its previous round.
        const earlier = rows.findLast((n) => n.node === 'review' && n.status === 'completed' && n.iteration < s.iteration);
        // D-42: a run whose first review ran before D-106 finishes under the old rules, so that review's marker decides for the whole run.
        const first = rows.find((n) => n.node === 'review' && n.status === 'completed');
        const since = earlier && parse(first?.output).rules === REVIEW_RULES ? parse(earlier.output).pre_sha : undefined;
        const prompt = r.template === 'freehand' ? buildFreehandReviewerPrompt({
          ...common(i, w), diff: git(w, ['diff', 'origin/main...HEAD'], { maxBuffer: 256 << 20 }), test_output: testText(lastRow(rows, 'test', s.iteration)?.output ?? null), human_notes: humanNotes(gates),
        }) : buildReviewerPrompt({
          ...common(i, w), diff: git(w, ['diff', 'origin/main...HEAD'], { maxBuffer: 256 << 20 }) /* node's 1 MiB default fails a large diff */, test_output: testText(lastRow(rows, 'test', s.iteration)?.output ?? null), human_notes: humanNotes(gates),
          previous_findings: since ? findingsOf(earlier!.output).map((f, n) => `${n + 1}. [${f.severity}] ${f.text}`).join('\n') : '',
          rework_diff: since ? git(w, ['diff', `${since}..HEAD`], { maxBuffer: 256 << 20 }) : '',
          executor_answers: since ? answersOf(build.output).map((a) => `${a.n}. ${a.status}${a.reason ? `: ${oneLine(a.reason)}` : ''}`).join('\n') : '',
        });
        const o = await session(i, 'review', prompt, model, w);
        const v: Verdict = o.status === 'completed' ? parseVerdict(o.finalText) : { verdict: 'changes', findings: [{ severity: 'blocking', text: `reviewer session ${o.status}` }] };
        if (k.contain(w, pre)) reverted = true;
        if (reverted) v.findings.push({ severity: 'advisory', text: REVERTED });
        end('completed', { output: JSON.stringify({ pre_sha: pre, rules: REVIEW_RULES, ...v }) });
        return;
      }
      case 'pr': {
        const i = item();
        const ov = s.override;
        if (ov) resume(); // the failure gate left the item blocked and the run paused
        begin('pr', s.iteration, s.row);
        const cmd = i.test_cmd ?? config.defaultTestCmd;
        const tail = testText(lastRow(rows, 'test', ov ? undefined : s.iteration)?.output ?? null).split('\n').slice(1).slice(-20).join('\n');
        const free = r.template === 'freehand';
        const review = lastRow(rows, 'review', ov || free ? undefined : s.iteration);
        const md = ov ? overrideMarkdown(ov.gate, review,
          rows.filter((n) => n.node === 'review' && n.status === 'completed' && n.id !== review?.id).flatMap((n) => findingsOf(n.output)).filter((f) => f.severity === 'advisory'))
          : free ? opinionMarkdown(review!, replyOf(rows))
          : reviewMarkdown(review!.model, parse(review!.output),
            rows.filter((n) => n.node === 'review' && n.status === 'completed').flatMap((n) => findingsOf(n.output)).filter((f) => f.severity === 'advisory'));
        await forge.pushBranch(w, r.branch!, ov?.sha);
        halt();
        let n = r.pr_number;
        if (n === null) {
          const body = [i.body, ...(i.spec_path ? [`Spec: ${i.spec_path}`] : []), `## Tests\n\n\`${cmd}\`: exit 0\n\n\`\`\`\n${tail}\n\`\`\``, md].join('\n\n');
          const pr = await forge.openPr({ branch: r.branch!, title: `#${i.id} ${i.title}`, body });
          n = pr.number;
          // Written before the stop check: losing the number would open a duplicate PR on re-run.
          store.updateRun(runId, { pr_number: pr.number, pr_url: pr.url, head_sha: ov?.sha ?? wt.headSha(w) });
          halt();
        }
        if (ov) {
          const oid = (await forge.prState(n)).headRefOid;
          halt();
          if (oid !== ov.sha) throw new Error(`PR #${n} head ${oid} is not the tested SHA ${ov.sha}`);
        }
        await forge.commentPr(n, md);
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
        const gate = k.attach(gates.some((g) => g.decision === 'override')
          ? 'judge the PR — failure gate overridden by the human; unresolved review findings are listed on it'
          : r.template === 'freehand' ? `decide — tests pass. The second opinion has no veto; it and the builder's reply follow.\n\n${opinionMarkdown(lastRow(rows, 'review')!, replyOf(rows))}`
          : `approve — tests pass, ${lastRow(rows, 'review')?.model} approved`, { generated: { name: 'changes.diff', data: diff } });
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
        // D-160: both positions. The executor's reasons for the findings it declined, by the number the reviewer cites.
        const declined = s.node === 'review' ? answersOf(lastRow(rows, 'build', last.iteration)?.output).filter((a) => a.status === 'declined') : [];
        const declinedText = declined.length ? `\n\nexecutor declined:\n${declined.map((a) => `- previous #${a.n}: ${oneLine(a.reason)}`).join('\n')}` : '';
        atomic(() => {
          setItem('active', 'blocked');
          store.openGate({
            run_id: runId, node: s.node, kind: 'failure',
            // The review budget is final (D-154): the gate offers no retry, so the question names what it does offer.
            question: s.disputed
              ? `#${i.id} ${i.title}: the executor declined ${s.disputed} finding${s.disputed === 1 ? '' : 's'} and the reviewer still blocks on ${s.disputed === 1 ? 'it' : 'them'}. ${REVIEW_FINAL}`
              : `#${i.id} ${i.title}: ${s.node} failed ${s.count} times. ${s.node === 'review' ? REVIEW_FINAL : 'Retry?'}`,
            ...k.attach(`reject — latest ${s.node} ${s.node === 'review' ? 'findings' : 'output'}:\n${why.join('\n') || '(none recorded)'}${declinedText}\n\ninspect worktree ${w}`),
          });
          setRun('running', 'paused');
        });
        return;
      }
      case 'wait': {
        if (latest(gates)!.kind === 'failure') setItem('active', 'blocked');
        setRun('running', 'paused');
        return;
      }
      case 'revive':
        store.transitionNodeRun(s.row.id, 'failed', 'running');
        return;
      case 'merge': {
        resume();
        const mg = lastRow(rows, 'merge_gate');
        if (mg?.status === 'running') close(mg, 'completed');
        const n = r.pr_number!;
        begin('merge', s.iteration, s.row);
        const touches = existsSync(w) && touchesPackage(w);
        if ((await forge.prState(n)).state !== 'MERGED') {
          halt();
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
      case 'merge_reject': {
        const g = latest(gates.filter((x) => x.node === 'merge_gate'))!;
        const n = r.pr_number!;
        const mg = lastRow(rows, 'merge_gate');
        if (mg?.status === 'running') k.cur = mg; // an unexpected error below fails this node too
        if ((await forge.prState(n)).state === 'OPEN') {
          halt();
          await forge.closePr(n, g.note ?? undefined);
        }
        halt();
        atomic(() => {
          if (mg?.status === 'running') end('failed');
          setRun('paused', 'cancelled');
          if (item().status === 'active') setItem('active', 'ready'); // the item may already be closed, e.g. `done` after its PR was merged on GitHub
          writeRetro(); // terminalization includes the retro: a stop during cleanup must not lose it
        });
        // Destructive cleanup after the outcome is committed, each step only if not stopped.
        halt();
        await forge.deleteRemoteBranch(r.branch!);
        halt();
        k.unstage();
        if (existsSync(w)) wt.removeWorktree(paths.root, w, { deleteBranch: r.branch });
        return;
      }
      case 'failure_reject':
        k.failureReject();
        return;
      case 'retro':
        atomic(writeRetro);
        return;
      case 'done':
        return;
    }
  }

  await drive(ctx, k, { next: nextStep, exec, findings: reviewFindings });
}
