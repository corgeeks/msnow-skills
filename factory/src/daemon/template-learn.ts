import { randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';
import { symlinked } from './artifacts.ts';
import { git } from './git.ts';
import { renderLearnDigest } from './learn.ts';
import { buildChallengerPrompt, buildLearnerPrompt } from './prompts.ts';
import { costGate, drive, errorMessage, latest, runKit, type StepInput } from './run-kit.ts';
import { INTERRUPTED, type ChangeContext } from './template-change.ts';
import { NotFoundError, type Store } from './store.ts';
import { PROJECT_KEY, isCostGate, type Gate, type NodeRun, type Run } from '../shared/types.ts';

export const KINDS = ['process', 'prompt', 'convention', 'template', 'preference', 'project'] as const;
export const AUDIENCES = ['team', 'me'] as const;
export const CONFIDENCES = ['low', 'medium', 'high'] as const;
export const EVIDENCE_KINDS = ['run', 'item', 'gate', 'source'] as const;

export interface Evidence { kind: (typeof EVIDENCE_KINDS)[number]; ref: string; quote?: string }
/** D-132: a suggested project; created, with its unassigned `item_ids` assigned, only when the gate approves. */
export interface ProjectProposal { key: string; name: string; description?: string; item_ids: number[] }
export interface LearnProposal {
  title: string; kind: (typeof KINDS)[number]; audience: (typeof AUDIENCES)[number]; targets: string[]; change: string;
  evidence: Evidence[]; confidence: (typeof CONFIDENCES)[number]; unknowns: string[];
  /** Exactly when `kind` is `project`. */
  project?: ProjectProposal;
}
export interface Learn { summary: string; proposals: LearnProposal[] }
/** Where a proposal goes by default (`routeOf`), and after the human's note (`resolveRoutes`). */
export type Route = 'committed' | 'personal' | 'ask' | 'skip';
export type Resolved = 'committed' | 'personal' | 'skip';

export const VERDICTS = ['support', 'weaken', 'refute'] as const;
export interface ChallengeVerdict {
  n: number; verdict: (typeof VERDICTS)[number]; reasons: string[]; missing_evidence: string[]; confidence: (typeof CONFIDENCES)[number];
}
export interface Challenge { verdicts: ChallengeVerdict[] }

export const PERSONAL_FILE = '.factory/learnings.local.md';

export type Step =
  | { kind: 'propose'; row?: NodeRun; iteration?: number } // `iteration` > 1: proposals regenerated because the recorded ones lack provenance (D-131)
  | { kind: 'open_learn_gate'; row?: NodeRun }
  | { kind: 'challenge'; row?: NodeRun }
  | { kind: 'open_cost_gate'; node: 'propose' | 'challenge'; spent: number; cap: number }
  | { kind: 'revive'; row: NodeRun } // interrupted learn_gate row: back to running, then re-derive
  | { kind: 'wait' | 'approve' | 'reject' | 'stop' | 'retro' | 'done' };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const oneOf = <T extends string>(xs: readonly T[], v: unknown): v is T => (xs as readonly unknown[]).includes(v);
const isHttp = (s: string) => {
  try { return ['http:', 'https:'].includes(new URL(s).protocol); } catch { return false; }
};

/** Why `t` is not a repo-relative target outside `.factory/`; undefined if it is one. */
function targetError(t: string): string | undefined {
  if (!t.trim()) return 'is empty';
  if (t.includes('\0')) return 'contains a NUL byte';
  if (posix.isAbsolute(t) || win32.isAbsolute(t)) return 'is absolute';
  if (/^[a-z]:/i.test(t)) return 'is drive-relative';
  const parts = t.split(/[\\/]+/);
  if (parts.includes('..')) return 'contains ..';
  if (parts.find((p) => p !== '' && p !== '.') === '.factory') return 'is under .factory/';
}

/** The last fenced `json` block of `text`, else its outermost braces, parsed as one JSON object. Throws `<label>: …` otherwise. */
function jsonObject(text: string, label: string): Record<string, unknown> {
  const fenced = [...text.matchAll(/^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gim)].at(-1)?.[1];
  let j: unknown;
  try { j = JSON.parse(fenced ?? text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch { throw new Error(`${label}: no parseable JSON object`); }
  if (!isObj(j)) throw new Error(`${label}: not a JSON object`);
  return j;
}

/** Pure: validates the learner's final text: one JSON object (the last fenced `json` block, else the outermost braces). Throws on anything invalid. */
export function parseLearn(text: string): Learn {
  const o = jsonObject(text, 'learn');
  const bad = (msg: string): never => { throw new Error(`learn: ${msg}`); };
  if (typeof o.summary !== 'string') bad('summary must be a string');
  if (!Array.isArray(o.proposals) || o.proposals.length === 0) bad('proposals must be a non-empty array');
  const proposals = (o.proposals as unknown[]).map((p, i): LearnProposal => {
    const at = `proposal ${i + 1}`;
    if (!isObj(p)) return bad(`${at} is not an object`);
    if (!nonEmpty(p.title)) bad(`${at}: title must be a non-empty string`);
    if (!nonEmpty(p.change)) bad(`${at}: change must be a non-empty string`);
    if (!oneOf(KINDS, p.kind)) bad(`${at}: unknown kind ${JSON.stringify(p.kind)}`);
    const isProject = p.kind === 'project';
    if (!isProject && !oneOf(AUDIENCES, p.audience)) bad(`${at}: unknown audience ${JSON.stringify(p.audience)}`);
    if (!oneOf(CONFIDENCES, p.confidence)) bad(`${at}: unknown confidence ${JSON.stringify(p.confidence)}`);
    if (!Array.isArray(p.unknowns) || !p.unknowns.every((u) => typeof u === 'string')) bad(`${at}: unknowns must be an array of strings`);
    if (isProject && p.targets === undefined) p.targets = [];
    if (!Array.isArray(p.targets) || !p.targets.every((t) => typeof t === 'string')) bad(`${at}: targets must be an array of strings`);
    for (const t of p.targets as string[]) {
      const e = targetError(t);
      if (e) bad(`${at}: target ${JSON.stringify(t)} ${e}`);
    }
    if (!Array.isArray(p.evidence) || p.evidence.length === 0) bad(`${at}: evidence must be a non-empty array`);
    const evidence = (p.evidence as unknown[]).map((e, k): Evidence => {
      const ev = `${at} evidence ${k + 1}`;
      if (!isObj(e)) return bad(`${ev} is not an object`);
      if (!oneOf(EVIDENCE_KINDS, e.kind)) bad(`${ev}: unknown kind ${JSON.stringify(e.kind)}`);
      if (!nonEmpty(e.ref)) bad(`${ev}: ref must be a non-empty string`);
      if (e.quote !== undefined && typeof e.quote !== 'string') bad(`${ev}: quote must be a string`);
      const ref = (e.ref as string).trim();
      if (e.kind === 'source' && !isHttp(ref)) bad(`${ev}: source ref must be an http(s) URL`);
      return { kind: e.kind as Evidence['kind'], ref, ...(e.quote !== undefined && { quote: e.quote as string }) };
    });
    let project: ProjectProposal | undefined;
    if (isProject) {
      const pr = isObj(p.project) ? p.project : bad(`${at}: project must be an object`);
      if (typeof pr.key !== 'string' || !PROJECT_KEY.test(pr.key)) bad(`${at}: project key must match ${PROJECT_KEY.source}`);
      if (!nonEmpty(pr.name)) bad(`${at}: project name must be a non-empty string`);
      if (pr.description !== undefined && typeof pr.description !== 'string') bad(`${at}: project description must be a string`);
      if (!Array.isArray(pr.item_ids) || pr.item_ids.length === 0 || !pr.item_ids.every((n) => Number.isInteger(n) && n > 0)) bad(`${at}: project item_ids must be a non-empty array of item ids`);
      project = {
        key: pr.key as string, name: (pr.name as string).trim(), ...(pr.description !== undefined && { description: pr.description as string }),
        item_ids: [...new Set(pr.item_ids as number[])],
      };
    } // a `project` field on another kind is ignored, as before D-132
    return {
      title: (p.title as string).trim(), kind: p.kind as LearnProposal['kind'], audience: isProject ? 'team' : p.audience as LearnProposal['audience'],
      targets: [...new Set(p.targets as string[])], change: p.change as string, evidence,
      confidence: p.confidence as LearnProposal['confidence'], unknowns: p.unknowns as string[],
      ...(project && { project }),
    };
  });
  const keys = proposals.flatMap((p) => (p.project ? [p.project.key] : []));
  if (new Set(keys).size < keys.length) bad('two proposals suggest the same project key');
  return { summary: o.summary as string, proposals };
}

const LEVEL = { low: 0, medium: 1, high: 2 };
/** The lower of the proposer's and the challenger's confidence. */
export const effectiveConfidence = (p: LearnProposal, v?: ChallengeVerdict): ChallengeVerdict['confidence'] =>
  v && LEVEL[v.confidence] < LEVEL[p.confidence] ? v.confidence : p.confidence;

/** Pure: the default route (D-130a, D-131): a `refute` skips first; otherwise a low effective confidence asks; else the audience and targets decide. */
export function routeOf(p: LearnProposal, v?: ChallengeVerdict): Route {
  if (v?.verdict === 'refute') return 'skip';
  if (effectiveConfidence(p, v) === 'low') return 'ask';
  if (p.project) return 'committed'; // D-132
  if (p.audience === 'me') return 'personal';
  return p.targets.length ? 'committed' : 'ask';
}

/** Pure: validates the challenger's final text: exactly one verdict per proposal number 1..`count`. Throws on anything invalid. */
export function parseChallenge(text: string, count: number): Challenge {
  const o = jsonObject(text, 'challenge');
  const bad = (msg: string): never => { throw new Error(`challenge: ${msg}`); };
  if (!Array.isArray(o.verdicts)) bad('verdicts must be an array');
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
  const seen = new Map<number, ChallengeVerdict>();
  (o.verdicts as unknown[]).forEach((v, i) => {
    const at = `verdict ${i + 1}`;
    if (!isObj(v)) return bad(`${at} is not an object`);
    const n = v.n;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > count) bad(`${at}: n must be a proposal number 1-${count}`);
    if (seen.has(n as number)) bad(`${at}: duplicate verdict for proposal ${n}`);
    if (!oneOf(VERDICTS, v.verdict)) bad(`${at}: unknown verdict ${JSON.stringify(v.verdict)}`);
    if (!strings(v.reasons)) bad(`${at}: reasons must be an array of strings`);
    if (!strings(v.missing_evidence)) bad(`${at}: missing_evidence must be an array of strings`);
    if (!oneOf(CONFIDENCES, v.confidence)) bad(`${at}: unknown confidence ${JSON.stringify(v.confidence)}`);
    seen.set(n as number, { n: n as number, verdict: v.verdict as ChallengeVerdict['verdict'], reasons: v.reasons as string[], missing_evidence: v.missing_evidence as string[], confidence: v.confidence as ChallengeVerdict['confidence'] });
  });
  const missing = Array.from({ length: count }, (_, i) => i + 1).filter((n) => !seen.has(n));
  if (missing.length) bad(`missing verdict for proposal ${missing.join(', ')}`);
  return { verdicts: [...seen.values()].sort((a, b) => a.n - b.n) };
}

/** A note that cannot approve a learn gate; `code` is the API error code. */
export class RouteError extends Error {
  readonly code: 'unresolved_route' | 'project_exists' | 'bad_request';
  constructor(message: string, code: RouteError['code'] = 'bad_request') { super(message); this.code = code; }
}

/** Pure: each proposal's final route: `routeOf` with its challenge verdict, overridden by note lines `route <n> committed|personal|skip` (case-insensitive; the last line for a number wins; other lines are free text). Throws RouteError on a bad number, an unresolved `ask`, or `committed` without targets. */
export function resolveRoutes(ps: LearnProposal[], note: string | null, ch: Challenge): Resolved[] {
  const out: (Route | Resolved)[] = ps.map((p, i) => routeOf(p, ch.verdicts[i]));
  for (const line of (note ?? '').split(/\r?\n/)) {
    const m = /^\s*route\s+#?(\S+)\s+(committed|personal|skip)\s*$/i.exec(line);
    if (!m) continue;
    const n = Number(m[1]);
    if (!/^\d+$/.test(m[1]) || n < 1 || n > ps.length) throw new RouteError(`route ${m[1]}: there is no proposal ${m[1]} (1-${ps.length})`);
    out[n - 1] = m[2].toLowerCase() as Resolved;
  }
  const nums = (pred: (r: Route | Resolved, i: number) => boolean) => out.flatMap((r, i) => (pred(r, i) ? [i + 1] : []));
  const ask = nums((r) => r === 'ask');
  if (ask.length) throw new RouteError(`unresolved route for proposal ${ask.join(', ')}: add a note line \`route <n> committed|personal|skip\``, 'unresolved_route');
  const personalProject = nums((r, i) => r === 'personal' && !!ps[i].project);
  if (personalProject.length) throw new RouteError(`proposal ${personalProject.join(', ')} is a project: route it committed or skip`);
  const bare = nums((r, i) => r === 'committed' && ps[i].targets.length === 0 && !ps[i].project);
  if (bare.length) throw new RouteError(`proposal ${bare.join(', ')} has no targets and cannot be committed`);
  return out as Resolved[];
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const evidenceLine = (e: Evidence, known: (kind: 'run' | 'item' | 'gate', id: number) => boolean) => {
  const id = /^#?(\d+)$/.exec(e.ref)?.[1];
  const missing = e.kind !== 'source' && !(id && known(e.kind, Number(id)));
  return `- ${e.kind} ${e.ref}${missing ? ' (not found)' : ''}${e.quote ? `: "${oneLine(e.quote)}"` : ''}`;
};

const FOOTER = '---\n\nRoutes: `committed` creates a ready `change` child that applies the change to its targets (a `project` proposal instead creates the project and assigns the listed items that have no project yet); `personal` appends it to '
  + `\`${PERSONAL_FILE}\` (gitignored); \`ask\` must be resolved before you approve. A proposal the challenger refuted defaults to \`skip\`; any other proposal with a low confidence on either side defaults to \`ask\`. To set a route, add a note line per proposal: `
  + '`route <n> committed|personal|skip` (case-insensitive); other note lines are free text. Reject writes nothing.';

const projectLines = (pr: ProjectProposal, titleOf: (id: number) => string | undefined) => [
  `Project: \`${pr.key}\` ${oneLine(pr.name)}${pr.description ? `: ${oneLine(pr.description)}` : ''}`,
  ['Items:', ...pr.item_ids.map((id) => { const t = titleOf(id); return `- #${id} ${t === undefined ? '(not found)' : oneLine(t)}`; })].join('\n'),
].join('\n\n');

/** Pure: Markdown for the learn gate. `known` says whether a run/item/gate id exists; other refs are marked `(not found)`. `ch` holds one verdict per proposal. `titleOf` gives an item's title (project proposals list their items). */
export function learnMarkdown(l: Learn, ch: Challenge, known: (kind: 'run' | 'item' | 'gate', id: number) => boolean, titleOf: (id: number) => string | undefined = () => undefined): string {
  const indent = (s: string, w: number) => s.split('\n').map((x) => (x ? `${' '.repeat(w)}${x}` : x)).join('\n');
  return [l.summary, ...l.proposals.map((p, i) => {
    const v = ch.verdicts[i];
    const list = (xs: string[]) => (xs.length ? xs.map(oneLine).join('; ') : 'none');
    const body = [
      `Unknowns: ${p.unknowns.length ? p.unknowns.map(oneLine).join('; ') : 'none stated'}`,
      p.project ? projectLines(p.project, titleOf) : `Targets: ${p.targets.length ? p.targets.map((t) => `\`${t}\``).join(', ') : 'none'}`,
      p.change,
      ['Evidence:', ...p.evidence.map((e) => evidenceLine(e, known))].join('\n'),
      [
        `Challenge: **${v.verdict}**`,
        `Reasons: ${list(v.reasons)}`,
        `Missing evidence: ${list(v.missing_evidence)}`,
        `Confidence: proposer ${p.confidence}, challenger ${v.confidence}${p.confidence === v.confidence ? '' : ` — **differs** (effective: ${effectiveConfidence(p, v)})`}`,
      ].join('\n'),
    ].join('\n\n');
    return `${i + 1}. **${p.title}** (route: ${routeOf(p, v)}, confidence: ${p.confidence}, kind: ${p.kind}, audience: ${p.audience})\n\n${indent(body, `${i + 1}. `.length)}`;
  }), FOOTER].join('\n\n');
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '') || 'learning';

/** Pure: the body of the `change` child for a committed proposal. */
export function childBody(p: LearnProposal, architectureDoc: string | null): string {
  const record = architectureDoc
    ? `record the decision as a new D-NN entry in \`${architectureDoc}\``
    : `record the decision in a new \`docs/adr/NNNN-${slug(p.title)}.md\` (NNNN: the next free number)`;
  const targets = p.targets.map((t) => `\`${t}\``).join(', ');
  return [
    `**Do:** Apply this change to ${targets}, and ${record}, citing the evidence below.`, p.change,
    ['Evidence:', '', ...p.evidence.map((e) => `- ${e.kind} ${e.ref}${e.quote ? `: "${oneLine(e.quote)}"` : ''}`)].join('\n'),
    `**Out of scope:** files outside the targets (${targets}) and the decision record.`,
    '**Done when:** the default test command passes.',
  ].join('\n\n');
}

const marker = (gateId: number, n: number, end = false) => `<!-- ${end ? '/' : ''}factory-learning gate=${gateId} n=${n} -->`;

/**
 * Adds approved personal proposals (`n` 1-based) to `<root>/.factory/learnings.local.md`, each block between a start and an end marker.
 * A block that is already complete (start marker line, later end marker line) is skipped, so a relaunch does not duplicate one.
 * The file is never written in place: the new content goes to a temp file beside it, which then replaces it by rename. A crash therefore
 * leaves the old file or the new one, never a partial block, and a hard link to another (possibly tracked) file is broken instead of written through.
 * Nothing already in the file is removed. Throws if git does not ignore the file, or if it or `.factory` is a symlink or not a regular file.
 */
export function appendPersonal(root: string, gateId: number, items: { n: number; p: LearnProposal }[]): void {
  if (!items.length) return;
  try { git(root, ['check-ignore', '-q', PERSONAL_FILE]); } catch {
    throw new Error(`${PERSONAL_FILE} is not ignored by git; refusing to write personal learnings where they could be committed`);
  }
  const dir = join(root, '.factory');
  const file = join(root, PERSONAL_FILE);
  mkdirSync(dir, { recursive: true });
  const l = symlinked(dir, file);
  if (l) throw new Error(`${l} is a symlink; refusing to write personal learnings through it`);
  let have = Buffer.alloc(0), mode = 0o600;
  try {
    // O_NOFOLLOW: a symlink swapped in after the check fails the open instead of redirecting the read.
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new Error(`${PERSONAL_FILE} is not a regular file`);
      mode = st.mode & 0o777;
      have = readFileSync(fd);
    } finally { closeSync(fd); }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const text = have.toString();
  const complete = (n: number) => {
    const at = `\n${text}`.indexOf(`\n${marker(gateId, n)}\n`);
    return at >= 0 && text.indexOf(`\n${marker(gateId, n, true)}\n`, at) >= 0;
  };
  const blocks = items.filter(({ n }) => !complete(n)).map(({ n, p }) =>
    `${marker(gateId, n)}\n## ${oneLine(p.title)}\n\n${p.change.trim()}\n\nEvidence: ${p.evidence.map((e) => `${e.kind} ${e.ref}`).join('; ')}\n${marker(gateId, n, true)}\n`);
  if (!blocks.length) return;
  const sep = text === '' || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  // The temp name matches the `*.local.*` ignore rule too. `wx`: never reuse a file someone else put there.
  const tmp = join(dir, `learnings.local.${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(tmp, 'wx', mode);
  try {
    try {
      writeFileSync(fd, Buffer.concat([have, Buffer.from(sep + blocks.join('\n'))])); // writes every byte or throws
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Pure: the next step for a learn run, derived only from persisted rows. A session is replaced by a cost gate once the item's spend reaches its cap. */
export function nextStep(i: StepInput): Step {
  const s = derive(i);
  return s.kind === 'propose' || s.kind === 'challenge' ? costGate(i, s.kind) ?? s : s;
}

const digested = (n: NodeRun) => {
  try { return typeof JSON.parse(n.output ?? '').digest === 'string'; } catch { return false; }
};

function derive({ run, nodeRuns, gates, retro }: StepInput): Step {
  const terminal = run.status === 'completed' || run.status === 'cancelled' || run.status === 'failed';
  const last = latest(gates);
  if (last && isCostGate(last) && last.decision === 'reject') return terminal ? { kind: retro ? 'done' : 'retro' } : { kind: 'stop' };
  const lgGate = latest(gates.filter((x) => x.node === 'learn_gate'));
  // D-131: a learn_gate row from before the challenge existed, with no gate yet, is revived only once the challenge has completed; until then it must not run beside it.
  const gateless = !lgGate && !nodeRuns.some((n) => n.node === 'challenge' && n.status === 'completed');
  const interrupted = nodeRuns.find((n) => n.status === 'failed' && n.output === INTERRUPTED && !(n.node === 'learn_gate' && gateless));
  if (interrupted) return interrupted.node === 'learn_gate' ? { kind: 'revive', row: interrupted } : { kind: interrupted.node === 'challenge' ? 'challenge' : 'propose', row: interrupted };
  if (terminal) return { kind: retro ? 'done' : 'retro' };
  if (last && last.closed_at === null) return { kind: 'wait' };
  const lg = nodeRuns.findLast((n) => n.node === 'learn_gate');
  // D-131: a learn gate opened before the challenge existed (it has a gate row) keeps its routing; none opens without a completed challenge.
  if (lg) {
    if (lgGate) return { kind: lgGate.decision === 'approve' ? 'approve' : 'reject' };
    if (nodeRuns.some((n) => n.node === 'challenge' && n.status === 'completed')) return { kind: 'open_learn_gate', row: lg.status === 'running' ? lg : undefined };
  }
  const p = nodeRuns.findLast((n) => n.node === 'propose');
  if (!p) return { kind: 'propose' };
  if (p.status !== 'completed') throw new Error(`no next step (propose ${p.status})`);
  const c = nodeRuns.findLast((n) => n.node === 'challenge');
  // D-131: proposals from before the challenge existed carry no digest, and their recorded model may not be the one that wrote them: regenerate rather than challenge on guessed provenance.
  if (!c) return digested(p) ? { kind: 'challenge' } : { kind: 'propose', iteration: p.iteration + 1 };
  if (c.status === 'completed') return { kind: 'open_learn_gate' };
  throw new Error(`no next step (challenge ${c.status})`);
}

/** The run's completed proposal (with the `digest` the learner saw, and `reverted` if the session touched the worktree). */
export const learnOf = (rows: NodeRun[]): Learn & { reverted?: boolean; digest?: string } => JSON.parse(rows.findLast((n) => n.node === 'propose' && n.status === 'completed')!.output!);

/** The run's completed challenge (with `reverted` if the session touched the worktree); none for a learn gate opened before the challenge existed. */
export const challengeOf = (rows: NodeRun[]): Challenge & { reverted?: boolean } => {
  const c = rows.findLast((n) => n.node === 'challenge' && n.status === 'completed');
  return c ? JSON.parse(c.output!) : { verdicts: [] };
};

/** Whether a run, item or gate id exists in the store. */
export const knownIn = (store: Store) => (kind: 'run' | 'item' | 'gate', id: number): boolean => {
  try {
    if (kind === 'run') store.getRun(id); else if (kind === 'item') store.getItem(id); else store.getGate(id);
    return true;
  } catch (e) {
    if (e instanceof NotFoundError) return false;
    throw e;
  }
};

const itemIn = (store: Store, id: number) => {
  try { return store.getItem(id); } catch (e) { if (e instanceof NotFoundError) return undefined; throw e; }
};
const titleIn = (store: Store) => (id: number): string | undefined => itemIn(store, id)?.title;

/** Before an approve closes the gate: a `committed` project proposal whose key already names a project is 400 `project_exists`. */
export function checkProjects(store: Store, ps: LearnProposal[], routes: Resolved[]): void {
  const have = new Set(store.listProjects().map((x) => x.key));
  const dup = ps.flatMap((p, n) => (routes[n] === 'committed' && p.project && have.has(p.project.key) ? [p.project.key] : []));
  if (dup.length) throw new RouteError(`project ${dup.join(', ')} already exists`, 'project_exists');
}

/** Creates the project and assigns each listed item that has no project yet, through `updateItem` (so `project_seq` follows D-63). Returns the retro note line; call inside the outcome transaction. */
function applyProject(store: Store, pr: ProjectProposal): string {
  // A key taken after the gate closed (the pre-check cannot see it): skip it, so the run still ends (D-132).
  if (store.listProjects().some((x) => x.key === pr.key)) return `project ${pr.key}: skipped, the key already exists; nothing assigned`;
  store.createProject({ key: pr.key, name: pr.name, description: pr.description });
  const assigned: string[] = [];
  const skipped: string[] = [];
  for (const id of pr.item_ids) {
    const i = itemIn(store, id);
    if (!i) skipped.push(`#${id} (not found)`);
    else if (i.project_key !== null) skipped.push(`#${id} (already in ${i.project_key})`);
    else { store.updateItem(id, { project_key: pr.key }); assigned.push(`#${id}`); }
  }
  return `project ${pr.key}: assigned ${assigned.join(', ') || 'none'}${skipped.length ? `; skipped ${skipped.join(', ')}` : ''}`;
}

/** Drives one `learn` run: learner session → learn gate → personal learnings and `change` children on approve. Re-entrant: state lives in the store. */
export async function runLearn(ctx: ChangeContext): Promise<void> {
  const { store, config, paths, worktrees: wt, runId } = ctx;
  const k = runKit(ctx);
  // After the terminal transaction, best-effort (D-52): a failing removal is logged, never loses the decision.
  const cleanup = (r: Run) => {
    try { k.unstage(); wt.removeWorktree(paths.root, r.worktree!, { deleteBranch: r.branch }); }
    catch (e) { console.error(`factory: run ${runId}: learn cleanup failed: ${errorMessage(e)}`); }
  };

  async function exec(s: Step, r: Run, rows: NodeRun[], gates: Gate[]): Promise<void> {
    const w = r.worktree!;
    switch (s.kind) {
      case 'propose': {
        k.resume(); // a cost gate may have left the item blocked and the run paused
        const i = k.item();
        const model = config.roles.executor.heavy;
        k.begin('propose', s.iteration ?? 1, s.row, model);
        const pre = r.head_sha ?? wt.headSha(w);
        if (r.head_sha === null) store.updateRun(runId, { head_sha: pre });
        store.updateNodeRun(k.cur!.id, { model, output: JSON.stringify({ pre_sha: pre }) }); // a revived row records the model actually used
        let reverted = s.row ? k.contain(w, pre) : false;
        if (!s.row && (s.iteration ?? 1) > 1) { // D-131: a regeneration must not show the superseded attempt's staged artifacts at the gate
          k.unstage();
          if (lstatSync(k.stagingDir, { throwIfNoEntry: false })) throw new Error(`could not clear the staging dir of the superseded proposals: ${k.stagingDir}`);
        }
        const digest = renderLearnDigest(store, { limit: 30 });
        const prompt = buildLearnerPrompt({
          item_id: i.id, title: i.title,
          question: i.body.trim() || 'No specific question: review the runs below generally for recurring failures, rework, cost and what the human said at gates.',
          architecture_doc: config.architectureDoc, digest, artifacts_dir: k.stage(),
        });
        const o = await k.session(i, 'propose', prompt, model, w);
        if (k.contain(w, pre)) reverted = true;
        if (o.status !== 'completed') throw new Error(`learner session ${o.status}${o.error ? `: ${o.error}` : ''}`);
        const l = { ...parseLearn(o.finalText), digest }; // the challenger reads the same evidence window
        k.end('completed', { output: JSON.stringify(reverted ? { ...l, reverted } : l) });
        return;
      }
      case 'challenge': {
        k.resume(); // a cost gate may have left the item blocked and the run paused
        const i = k.item();
        const l = learnOf(rows);
        // D-131: the family of the recorded proposer picks the reviewer (not today's executor.heavy); a same-family reviewer never launches.
        const family = (rows.findLast((n) => n.node === 'propose' && n.status === 'completed')!.model ?? '').split('/')[0];
        const model = config.roles.reviewer[family];
        k.begin('challenge', 1, s.row, model); // recorded before the lookup can throw
        if (!model) throw new Error(`no reviewer mapped for model family '${family}'`);
        if (model.split('/')[0] === family) throw new Error(`reviewer ${model} is of the proposer's family '${family}'`);
        if (s.row) store.updateNodeRun(k.cur!.id, { model });
        const pre = r.head_sha ?? wt.headSha(w);
        let reverted = s.row ? k.contain(w, pre) : false;
        const prompt = buildChallengerPrompt({
          item_id: i.id, title: i.title, architecture_doc: config.architectureDoc, digest: l.digest!,
          proposals: JSON.stringify(l.proposals.map((p, n) => ({ n: n + 1, ...p })), null, 2),
        });
        const o = await k.session(i, 'challenge', prompt, model, w);
        if (k.contain(w, pre)) reverted = true;
        if (o.status !== 'completed') throw new Error(`challenger session ${o.status}${o.error ? `: ${o.error}` : ''}`);
        const c = parseChallenge(o.finalText, l.proposals.length);
        k.end('completed', { output: JSON.stringify(reverted ? { ...c, reverted } : c) });
        return;
      }
      case 'open_learn_gate': {
        const i = k.item();
        const l = learnOf(rows);
        const c = challengeOf(rows);
        k.cur = s.row ?? k.begin('learn_gate', 1);
        k.atomic(() => {
          k.setItem('active', 'blocked');
          store.openGate({
            run_id: runId, node: 'learn_gate', kind: 'learn',
            question: `Apply learnings for #${i.id} ${i.title} (${l.proposals.length} proposals)?`,
            ...k.attach(learnMarkdown(l, c, knownIn(store), titleIn(store))
              + (l.reverted ? '\n\nNote: the learner modified the worktree; its changes were reverted.' : '')
              + (c.reverted ? '\n\nNote: the challenger modified the worktree; its changes were reverted.' : ''), { markdown: true }),
          });
          k.setRun('running', 'paused');
        });
        k.cur = undefined; // stays running until the gate is decided
        return;
      }
      case 'open_cost_gate':
        k.openCostGate(s, s.node === 'propose' ? `no proposals yet — inspect worktree \`${w}\`` : `proposals are ready; the challenge has not run — inspect worktree \`${w}\``);
        return;
      case 'wait':
        k.setItem('active', 'blocked');
        k.setRun('running', 'paused');
        return;
      case 'revive':
        store.transitionNodeRun(s.row.id, 'failed', 'running');
        return;
      case 'approve': {
        const i = k.item();
        const l = learnOf(rows);
        const c = challengeOf(rows);
        const g = latest(gates.filter((x) => x.node === 'learn_gate'))!;
        const lg = rows.findLast((n) => n.node === 'learn_gate');
        if (lg?.status === 'running') k.cur = lg; // an error below fails this node
        const routes = resolveRoutes(l.proposals, g.note, c);
        const picked = (route: Resolved) => l.proposals.flatMap((p, n) => (routes[n] === route ? [{ n: n + 1, p }] : []));
        k.halt();
        // Before the outcome: a relaunch after a crash here skips the blocks already written (marker per gate and proposal).
        appendPersonal(paths.root, g.id, picked('personal'));
        k.halt(); // a stop before the outcome commits leaves the run paused behind its closed gate, so recovery relaunches it
        const committed = picked('committed');
        const children = committed.filter(({ p }) => !p.project); // D-132: a project proposal creates no child item
        k.atomic(() => {
          if (lg?.status === 'running') k.end('completed');
          const notes = committed.flatMap(({ p }) => (p.project ? [applyProject(store, p.project)] : []));
          if (children.length) {
            store.createItemsBatch(children.map(({ n, p }) => ({
              ref: String(n), type: 'learning', title: `Learn: ${p.title}`, body: childBody(p, config.architectureDoc),
              tier: 'standard', template: 'change', status: 'ready',
            })), i.id);
          }
          k.setItem('blocked', children.length ? 'ready' : 'done');
          k.setRun('paused', 'completed');
          k.writeRetro(1, [], notes.join('\n'));
        });
        cleanup(r);
        return;
      }
      case 'reject': {
        const lg = rows.findLast((n) => n.node === 'learn_gate');
        if (lg?.status === 'running') k.cur = lg;
        k.halt();
        k.atomic(() => {
          if (lg?.status === 'running') k.end('failed');
          k.setRun('paused', 'cancelled');
          k.setItem('blocked', 'ready');
          k.writeRetro(1, []);
        });
        cleanup(r);
        return;
      }
      case 'stop': // D-119 Cancel item on a cost gate
        await k.stop(latest(gates)!, () => k.writeRetro(1, []));
        return;
      case 'retro':
        k.atomic(() => k.writeRetro(1, []));
        return;
      case 'done':
        return;
    }
  }

  await drive(ctx, k, { next: nextStep, exec, findings: () => [] });
}
