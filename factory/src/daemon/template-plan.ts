import { priorOutputs } from './artifacts.ts';
import { loadRepoConfig } from '../shared/config.ts';
import { resolvePaths } from './paths.ts';
import { buildPlannerPrompt } from './prompts.ts';
import { costGate, drive, actionLabel, errorMessage, humanNotes, latest, runKit, type StepInput } from './run-kit.ts';
import { INTERRUPTED, type ChangeContext } from './template-change.ts';
import type { Store } from './store.ts';
import { TIERS, isCostGate, type Gate, type NodeRun, type Run, type Tier, type WorkItem } from '../shared/types.ts';

/** The templates a planner may give its children; `learn` items are added by hand. */
const PLAN_TEMPLATES = ['change', 'plan', 'research', 'decision', 'design', 'external'] as const;
/** `repo`: a registered repository's name (D-175); absent, the child lands in the parent's repository. */
export interface PlanChild { title: string; body: string; tier: Tier; template: (typeof PLAN_TEMPLATES)[number]; test_cmd?: string; depends_on: number[]; repo?: string }
export interface Plan { summary: string; children: PlanChild[] }

export type Step =
  | { kind: 'plan'; row?: NodeRun }
  | { kind: 'open_plan_gate'; row?: NodeRun }
  | { kind: 'open_cost_gate'; node: 'plan'; spent: number; cap: number }
  | { kind: 'revive'; row: NodeRun } // interrupted plan_gate row: back to running, then re-derive
  | { kind: 'wait' | 'approve' | 'changes' | 'reject' | 'stop' | 'retro' | 'done' };

/** Pure: validates the planner's final text. It must hold one JSON plan (the last fenced `json` block, else the outermost braces); a child's `repo` must be one of `repos`, the registered names. Throws on anything invalid. */
export function parsePlan(text: string, repos: readonly string[] = []): Plan {
  const fenced = [...text.matchAll(/^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gim)].at(-1)?.[1];
  let j: unknown;
  try { j = JSON.parse(fenced ?? text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); } catch { throw new Error('plan: no parseable JSON object'); }
  const bad = (msg: string): never => { throw new Error(`plan: ${msg}`); };
  const o = (typeof j === 'object' && j !== null && !Array.isArray(j) ? j : bad('not a JSON object')) as Record<string, unknown>;
  if (typeof o.summary !== 'string') bad('summary must be a string');
  if (!Array.isArray(o.children) || o.children.length === 0) bad('children must be a non-empty array');
  const raw = o.children as Record<string, unknown>[];
  const n = raw.length;
  const children = raw.map((c, i): PlanChild => {
    const at = `child ${i}`;
    if (typeof c !== 'object' || c === null) bad(`${at} is not an object`);
    if (typeof c.title !== 'string' || !c.title.trim()) bad(`${at}: title must be a non-empty string`);
    if (typeof c.body !== 'string' || !c.body.trim()) bad(`${at}: body must be a non-empty string`);
    if (!(TIERS as readonly unknown[]).includes(c.tier)) bad(`${at}: unknown tier ${JSON.stringify(c.tier)}`);
    if (!(PLAN_TEMPLATES as readonly unknown[]).includes(c.template)) bad(`${at}: unknown template ${JSON.stringify(c.template)}`);
    if (c.test_cmd !== undefined && (typeof c.test_cmd !== 'string' || !c.test_cmd.trim())) bad(`${at}: test_cmd must be a non-empty string`);
    if (c.repo !== undefined && !repos.includes(c.repo as string)) bad(`${at}: unknown repository ${JSON.stringify(c.repo)}`);
    const deps = c.depends_on;
    if (!Array.isArray(deps)) bad(`${at}: depends_on must be an array`);
    for (const d of deps as unknown[]) {
      if (!Number.isInteger(d) || (d as number) < 0 || (d as number) >= n) bad(`${at}: depends_on index ${JSON.stringify(d)} out of range`);
      if (d === i) bad(`${at} depends on itself`);
    }
    return {
      title: (c.title as string).trim(), body: c.body as string, tier: c.tier as Tier, template: c.template as PlanChild['template'],
      ...(c.test_cmd !== undefined && { test_cmd: c.test_cmd as string }), depends_on: [...new Set(deps as number[])],
      ...(c.repo !== undefined && { repo: c.repo as string }),
    };
  });
  // Cycle check: depth-first, 1 = on the current path, 2 = finished.
  const state: number[] = new Array(n).fill(0);
  const visit = (i: number): void => {
    if (state[i] === 2) return;
    if (state[i] === 1) bad(`dependency cycle through child ${i}`);
    state[i] = 1;
    for (const d of children[i].depends_on) visit(d);
    state[i] = 2;
  };
  for (let i = 0; i < n; i++) visit(i);
  return { summary: o.summary as string, children };
}

/** Markdown for the plan gate: the summary, then each child with tier, template, repository (its own, else `parentRepo`), deps (1-based, as listed), and full body. */
export function planMarkdown(p: Plan, parentRepo: string | null = null): string {
  const indent = (s: string, w: number) => s.split('\n').map((l) => (l ? `${' '.repeat(w)}${l}` : l)).join('\n');
  return [p.summary, ...p.children.map((c, i) => {
    const deps = c.depends_on.length ? c.depends_on.map((d) => d + 1).join(', ') : 'none';
    const test = c.test_cmd ? `, test: \`${c.test_cmd}\`` : '';
    const repo = c.repo ?? parentRepo;
    return `${i + 1}. **${c.title}** (tier: ${c.tier}, template: ${c.template}${repo ? `, repository: ${repo}` : ''}, depends on: ${deps}${test})\n\n${indent(c.body, `${i + 1}. `.length)}`;
  })].join('\n\n');
}

/** Pure: the next step for a plan run, derived only from persisted rows. The plan session is replaced by a cost gate once the item's spend reaches its cap. */
export function nextStep(i: StepInput): Step {
  const s = derive(i);
  return s.kind === 'plan' ? costGate(i, 'plan') ?? s : s;
}

function derive({ run, nodeRuns, gates, retro }: StepInput): Step {
  const terminal = run.status === 'completed' || run.status === 'cancelled' || run.status === 'failed';
  const last = latest(gates);
  if (last && isCostGate(last) && last.decision === 'reject') return terminal ? { kind: retro ? 'done' : 'retro' } : { kind: 'stop' };
  const interrupted = nodeRuns.find((n) => n.status === 'failed' && n.output === INTERRUPTED);
  if (interrupted) return interrupted.node === 'plan_gate' ? { kind: 'revive', row: interrupted } : { kind: 'plan', row: interrupted };
  if (terminal) return { kind: retro ? 'done' : 'retro' };
  if (last && last.closed_at === null) return { kind: 'wait' };
  const pg = nodeRuns.findLast((n) => n.node === 'plan_gate');
  if (pg) {
    const g = latest(gates.filter((x) => x.node === 'plan_gate'));
    if (!g) return { kind: 'open_plan_gate', row: pg.status === 'running' ? pg : undefined };
    return { kind: g.decision === 'approve' || g.decision === 'changes' ? g.decision : 'reject' };
  }
  const plan = nodeRuns.findLast((n) => n.node === 'plan');
  if (!plan) return { kind: 'plan' };
  if (plan.status === 'completed') return { kind: 'open_plan_gate' };
  throw new Error(`no next step (plan ${plan.status})`);
}

export interface Proposal { run: Run; markdown: string; gate: Gate | undefined }

/** The item's most recent completed plan proposal from a run before `beforeRunId` (default: any run), with that run's last plan-gate decision. Only one, to bound prompt/brief size. */
export function lastProposal(store: Store, itemId: number, beforeRunId = Infinity): Proposal | undefined {
  for (const run of store.listRuns({ item_id: itemId }).filter((r) => r.id < beforeRunId).reverse()) {
    const rows = store.listNodeRuns(run.id);
    const p = rows.findLast((n) => n.node === 'plan' && n.status === 'completed');
    if (p) return { run, markdown: planMarkdown(JSON.parse(p.output!), store.getItem(itemId).repository), gate: latest(store.listRunGates(run.id).filter((g) => g.node === 'plan_gate')) };
  }
}

const planOf = (rows: NodeRun[]): Plan & { reverted?: boolean } => JSON.parse(rows.findLast((n) => n.node === 'plan' && n.status === 'completed')!.output!);
/** A gate note as a blockquote, so a heading in it (e.g. `## Done when`) is never a root-level marker of the child body (D-85). */
const quote = (note: string) => note.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');

/** Drives one `plan` run: planner session → plan gate → children on approve. Re-entrant: state lives in the store. */
export async function runPlan(ctx: ChangeContext): Promise<void> {
  const { store, config, paths, worktrees: wt, runId } = ctx;
  /** The plan gate's last paragraph: where the children merge (branch and repositories), and how to change the branch before approving. */
  const landing = (i: WorkItem, plan: Plan): string => {
    const itemId = i.id, children = plan.children.length;
    const names = [...new Set(plan.children.map((c) => c.repo ?? i.repository).filter((r) => r !== null))];
    const repos = names.map((r) => `\`${r}\``).join(', ');
    // A child lands on its own repository's base branch (D-185), which need not be the planner repository's.
    const baseOf = (name: string): string | undefined => {
      if (name === i.repository) return config.git.baseBranch;
      try { const p = resolvePaths(store.getRepositoryByName(name).path); return loadRepoConfig(p.configFile, p.localConfig).git.baseBranch; } catch { return undefined; }
    };
    const bases = names.map((r) => ({ r, b: baseOf(r) }));
    const distinct = [...new Set(bases.map((x) => x.b))];
    const set = store.baseBranchOf(itemId);
    if (distinct.length > 1) {
      const per = bases.map(({ r, b }) => `${b ? `\`${b}\`` : 'its base branch'} in \`${r}\``).join(', ');
      if (set) return `**Where this lands:** the children are built from \`origin/${set}\` and merged into \`${set}\` in ${repos}. Merging \`${set}\` into each repository's base branch (${per}) is yours to do when the feature is ready. \`factory base ${itemId} --none\` before you approve sends each child to its repository's base branch instead.`;
      return `**Where this lands:** each child merges into its repository's base branch (${per}) on its own${children > 1 ? `, so those branches hold a part-built feature until the last of the ${children} is in` : ''}. To keep them together on a feature branch, create and push the branch in each repository, then run \`factory base ${itemId} --branch <name>\` before you approve; you merge that branch yourself when the feature is ready.`;
    }
    const baseBranch = distinct[0] ?? config.git.baseBranch;
    const inRepos = repos ? ` in ${repos}` : '';
    if (set && set !== baseBranch) return `**Where this lands:** the children are built from \`origin/${set}\` and merged into \`${set}\`${inRepos}. Merging \`${set}\` into \`${baseBranch}\` is yours to do when the feature is ready. \`factory base ${itemId} --none\` before you approve sends them to \`${baseBranch}\` instead.`;
    return `**Where this lands:** each child merges into \`${baseBranch}\`${inRepos} on its own${children > 1 ? `, so \`${baseBranch}\` holds a part-built feature until the last of the ${children} is in` : ''}. To keep them together on a feature branch, create and push the branch, then run \`factory base ${itemId} --branch <name>\` before you approve; you merge that branch yourself when the feature is ready.`;
  };
  const k = runKit(ctx);
  // Runs AFTER the terminal transaction, best-effort: the human's decision is already recorded, so a failing
  // removal is logged and the worktree/branch leak (cosmetic) rather than failing the run and losing the decision.
  const cleanup = (r: Run) => {
    try { k.unstage(); wt.removeWorktree(paths.root, r.worktree!, { deleteBranch: r.branch }); }
    catch (e) { console.error(`factory: run ${runId}: plan cleanup failed: ${errorMessage(e)}`); }
  };

  async function exec(s: Step, r: Run, rows: NodeRun[], gates: Gate[]): Promise<void> {
    const w = r.worktree!;
    switch (s.kind) {
      case 'plan': {
        k.resume(); // a cost gate may have left the item blocked and the run paused
        const i = k.item();
        const model = config.roles.executor.heavy;
        k.begin('plan', 1, s.row, model);
        // Kept on the run as well: restart recovery overwrites an interrupted row's output.
        const pre = r.head_sha ?? wt.headSha(w);
        if (r.head_sha === null) store.updateRun(runId, { head_sha: pre });
        store.updateNodeRun(k.cur!.id, { output: JSON.stringify({ pre_sha: pre }) });
        let reverted = s.row ? k.contain(w, pre) : false;
        const ancestors: string[] = [];
        const seen = new Set([i.id]);
        for (let id = i.parent_id; id !== null;) {
          if (seen.has(id)) throw new Error(`ancestor cycle at item #${id}`);
          seen.add(id);
          const a = store.getItem(id);
          ancestors.unshift(`### #${a.id} ${a.title}\n\n${a.body}`);
          id = a.parent_id;
        }
        const prev = lastProposal(store, i.id, r.id);
        const prompt = buildPlannerPrompt({
          item_id: i.id, title: i.title, body: i.body, ancestors: ancestors.join('\n\n'), human_notes: humanNotes(store.listItemGates(i.id)), sibling_outputs: priorOutputs(store, paths.stateDir, w, i), architecture_doc: config.architectureDoc,
          previous_proposal: prev?.markdown ?? '', previous_attempt: prev?.run.attempt ?? 0,
          previous_decision: prev?.gate?.decision ? `${actionLabel(prev.gate)}${prev.gate.note ? `: ${prev.gate.note}` : ''}` : 'no decision recorded',
          artifacts_dir: k.stage(),
          repositories: store.listRepositories().map((r) => `- ${r.name}: ${r.path}`).join('\n'), repository: i.repository ?? '',
        });
        const o = await k.session(i, 'plan', prompt, model, w);
        if (k.contain(w, pre)) reverted = true;
        if (o.status !== 'completed') throw new Error(`planner session ${o.status}${o.error ? `: ${o.error}` : ''}`);
        const plan = parsePlan(o.finalText, store.listRepositories().map((r) => r.name));
        k.end('completed', { output: JSON.stringify(reverted ? { ...plan, reverted } : plan) });
        return;
      }
      // Where the children will land, for the human to decide (D-174b): a suggestion and the command, never a step the factory takes.
      case 'open_plan_gate': {
        const i = k.item();
        const plan = planOf(rows);
        k.cur = s.row ?? k.begin('plan_gate', 1);
        k.atomic(() => {
          k.setItem('active', 'blocked');
          store.openGate({
            run_id: runId, node: 'plan_gate', kind: 'plan',
            question: `Plan for #${i.id} ${i.title}: ${plan.children.length} children.`,
            ...k.attach(planMarkdown(plan, i.repository) + (plan.reverted ? '\n\nNote: the planner modified the worktree; its changes were reverted.' : '') + `\n\n${landing(i, plan)}`, { markdown: true }),
          });
          k.setRun('running', 'paused');
        });
        k.cur = undefined; // stays running until the gate is decided
        return;
      }
      case 'open_cost_gate':
        k.openCostGate(s, `no plan yet — inspect worktree \`${w}\``);
        return;
      case 'wait':
        k.setItem('active', 'blocked'); // plan and cost gates both block the item
        k.setRun('running', 'paused');
        return;
      case 'revive':
        store.transitionNodeRun(s.row.id, 'failed', 'running');
        return;
      case 'approve': {
        const i = k.item();
        const plan = planOf(rows);
        const note = latest(gates.filter((x) => x.node === 'plan_gate'))!.note?.trim();
        const pg = rows.findLast((n) => n.node === 'plan_gate');
        if (pg?.status === 'running') k.cur = pg; // an unexpected error below fails this node too
        k.halt(); // a stop before the outcome commits leaves the run paused behind its closed gate, so recovery relaunches it
        k.atomic(() => {
          if (pg?.status === 'running') k.end('completed');
          store.createItemsBatch(plan.children.map((c, n) => ({
            ref: String(n), title: c.title, body: note ? `## Note from the plan gate\n\n${quote(note)}\n\n${c.body}` : c.body,
            tier: c.tier, template: c.template, test_cmd: c.test_cmd ?? null, repository_id: c.repo === undefined ? null : store.getRepositoryByName(c.repo).id,
            depends_on_refs: c.depends_on.map(String), status: 'ready',
          })), i.id);
          k.setItem('blocked', 'ready'); // now a container: roll-up takes over
          k.setRun('paused', 'completed');
          k.writeRetro(1, []);
        });
        cleanup(r); // no push, no PR: the worktree only held the planner's read-only session
        return;
      }
      case 'changes': // Re-plan: the next dispatch starts a new attempt
      case 'reject': { // Cancel item
        const pg = rows.findLast((n) => n.node === 'plan_gate');
        if (pg?.status === 'running') k.cur = pg;
        k.halt();
        k.atomic(() => {
          if (pg?.status === 'running') k.end('failed');
          k.setRun('paused', 'cancelled');
          const { status } = k.item(); // left alone if already closed, e.g. marked done by hand while the gate was open
          if (status !== 'done' && status !== 'cancelled') k.setItem('blocked', s.kind === 'changes' ? 'queued' : 'cancelled');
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
