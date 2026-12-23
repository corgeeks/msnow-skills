import { CONVENTIONAL_HEADER, fence, priorOutputs } from './artifacts.ts';
import { loadRepoConfig } from '../shared/config.ts';
import { resolvePaths } from './paths.ts';
import { buildPlannerPrompt } from './prompts.ts';
import { costGate, drive, actionLabel, errorMessage, humanNotes, latest, runKit, type StepInput } from './run-kit.ts';
import { INTERRUPTED, type ChangeContext } from './template-change.ts';
import type { ItemPatch, Store } from './store.ts';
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

/** D-195: the feature branch proposed for plan item `id`: `feature/<id>-<slug>`, the slug being the title's description (after a `type(scope)!:` prefix) in lowercase `[a-z0-9-]`, cut at a word boundary within 40 characters. */
export function featureBranch(id: number, title: string): string {
  const s = (CONVENTIONAL_HEADER.exec(title)?.[2] ?? title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const dash = s.lastIndexOf('-', 40);
  const cut = s.length <= 40 ? s : s.slice(0, dash > 0 ? dash : 40);
  return cut ? `feature/${id}-${cut}` : `feature/${id}`;
}

/** What a `plan_gate` row records (D-195): the branch proposed when the gate opened (null: none), and per branch the repositories the factory created it in. */
interface GateOut { proposed?: string | null; created?: Record<string, string[]> }
const gateOut = (row: NodeRun | undefined): GateOut => { try { return JSON.parse(row?.output ?? '') ?? {}; } catch { return {}; } };

/**
 * D-195: where Create children lands when the gate names no branch: the item's own or inherited branch when it is not `repoBase`, else the branch
 * proposed when the gate opened (null: each repository's base branch). Undefined for a gate opened before D-195, which proposed none.
 */
export function defaultLanding(store: Store, itemId: number, rows: NodeRun[], repoBase: string): string | null | undefined {
  const out = gateOut(rows.findLast((n) => n.node === 'plan_gate'));
  if (!('proposed' in out)) return undefined;
  const set = store.baseBranchOf(itemId);
  return set !== null && set !== repoBase ? set : out.proposed ?? null;
}

/** The repositories a plan's children land in: a child's own, else the item's. */
const landsIn = (i: WorkItem, plan: Plan) => [...new Set(plan.children.map((c) => c.repo ?? i.repository).filter((r) => r !== null))];

const planOf = (rows: NodeRun[]): Plan & { reverted?: boolean } => JSON.parse(rows.findLast((n) => n.node === 'plan' && n.status === 'completed')!.output!);
/** A gate note as a blockquote, so a heading in it (e.g. `## Done when`) is never a root-level marker of the child body (D-85). */
const quote = (note: string) => note.split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');

/** Drives one `plan` run: planner session → plan gate → children on approve. Re-entrant: state lives in the store. */
export async function runPlan(ctx: ChangeContext): Promise<void> {
  const { store, config, paths, worktrees: wt, runId } = ctx;
  /** The plan gate's last paragraph (D-195): the branch the children merge into, the repositories it is in or will be created in, and how to choose otherwise. */
  const landing = (i: WorkItem, plan: Plan, proposed: string | null): string => {
    const names = landsIn(i, plan);
    const repos = names.map((r) => `\`${r}\``).join(', ');
    const inRepos = repos ? ` in ${repos}` : '';
    // A child lands on its own repository's base branch (D-185), which need not be the planner repository's.
    const baseOf = (name: string): string | undefined => {
      if (name === i.repository) return config.git.baseBranch;
      try { const p = resolvePaths(store.getRepositoryByName(name).path); return loadRepoConfig(p.configFile, p.localConfig).git.baseBranch; } catch { return undefined; }
    };
    const bases = names.map((r) => ({ r, b: baseOf(r) }));
    const distinct = [...new Set(bases.map((x) => x.b))];
    const per = bases.map(({ r, b }) => `${b ? `\`${b}\`` : 'its base branch'} in \`${r}\``).join(', ');
    const base = distinct.length > 1 ? `each repository's base branch (${per})` : `\`${distinct[0] ?? config.git.baseBranch}\`${inRepos}`;
    const set = store.baseBranchOf(i.id);
    const inherited = set !== null && set !== config.git.baseBranch ? set : null;
    const choose = `To choose otherwise, give Create children another branch (\`factory forward <gate-id> --branch <name>\`; one missing is created${inherited ? ` from \`${inherited}\`` : ''} and pushed in each of these repositories) or the base branch (\`--base\`); the gate card has both.`;
    const n = plan.children.length;
    if (inherited) return `**Where this lands:** the children are built from \`origin/${inherited}\`, the branch this item already has, and merged into it${inRepos}; no branch is created. Merging it into ${base} is yours to do when the feature is ready. ${choose}`;
    if (proposed) return `**Where this lands:** Create children first creates the feature branch \`${proposed}\`${inRepos} from ${distinct.length > 1 ? base : `\`origin/${distinct[0] ?? config.git.baseBranch}\``} and pushes it (one already there is used as it is). The ${n} children are built from it and merged into it; once every child is closed, the factory opens a pull request from it into ${distinct.length > 1 ? 'each base branch' : `\`${distinct[0] ?? config.git.baseBranch}\``} behind a feature gate and merges only on your Merge (a branch that was already there is yours to merge). ${choose}`;
    return `**Where this lands:** ${n > 1 ? 'each child merges' : 'the child merges'} into ${base}${n > 1 ? ' on its own' : ''}. ${choose}`;
  };
  /**
   * D-195: Create children's landing as the item fields to set. A new branch is first created on origin, through each repository's git queue, in
   * every repository a child lands in where it is missing: from the item's own or inherited branch, else from that repository's base. Undefined
   * when that fails: the gate is then opened again with the reason, and nothing else changes.
   */
  const land = async (i: WorkItem, plan: Plan, gate: Gate, rows: NodeRun[], gates: Gate[]): Promise<ItemPatch | undefined> => {
    const set = store.baseBranchOf(i.id);
    const inherited = set !== null && set !== config.git.baseBranch ? set : null;
    const dflt = defaultLanding(store, i.id, rows, config.git.baseBranch);
    if (dflt === undefined) return {}; // a gate opened before D-195: today's landing, whatever branch the decision names
    const target = gate.branch === null || gate.branch === undefined ? dflt : gate.branch || null;
    if (target === inherited) return {};
    if (target === null) return inherited ? { base_branch: config.git.baseBranch } : {};
    const pg = rows.findLast((n) => n.node === 'plan_gate')!;
    const out = gateOut(pg);
    const created = new Set(out.created?.[target]);
    try {
      for (const name of landsIn(i, plan)) {
        const forge = ctx.forgeOf(store.getRepositoryByName(name).id);
        if (!forge) throw new Error(`repository ${name} is not served`);
        if (!(await forge.createBranch(target, inherited ?? undefined))) continue;
        created.add(name);
        // Kept before the outcome commits: after a restart the branch is on origin, and still the factory's.
        store.updateNodeRun(pg.id, { output: JSON.stringify({ ...out, created: { ...out.created, [target]: [...created] } }) });
      }
    } catch (e) {
      const why = errorMessage(e);
      console.error(`factory: run ${runId}: creating ${target} failed: ${why}`);
      const first = gates.find((g) => g.node === 'plan_gate')!; // the plan as first shown, with its files
      const artifacts = store.listGates({ run_id: runId }).find((g) => g.id === first.id)?.artifacts.map(({ name, mime, size, sha256 }) => ({ name, mime, size, sha256 }));
      k.atomic(() => store.openGate({
        run_id: runId, node: 'plan_gate', kind: 'plan', question: first.question, artifacts,
        recommendation: `**Creating \`${target}\` failed**, so no child was created; decide again.${created.size ? ` It was already created in ${[...created].map((r) => `\`${r}\``).join(', ')} and stays there.` : ''}\n\n${fence(why)}\n\n${first.recommendation ?? ''}`,
      }));
      return undefined;
    }
    // `from`: what it was cut from (null: each repository's base), the branch its feature PRs target (D-196).
    return { base_branch: target, feature_branch: created.size ? JSON.stringify({ branch: target, repositories: [...created], from: inherited }) : null };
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
      // D-195: two or more children on the repository's base branch get a feature branch of their own unless the human chooses otherwise.
      case 'open_plan_gate': {
        const i = k.item();
        const plan = planOf(rows);
        const set = store.baseBranchOf(i.id);
        const proposed = plan.children.length >= 2 && (set === null || set === config.git.baseBranch) ? featureBranch(i.id, i.title) : null;
        k.cur = s.row ?? k.begin('plan_gate', 1);
        k.atomic(() => {
          store.updateNodeRun(k.cur!.id, { output: JSON.stringify({ proposed }) });
          k.setItem('active', 'blocked');
          store.openGate({
            run_id: runId, node: 'plan_gate', kind: 'plan',
            question: `Plan for #${i.id} ${i.title}: ${plan.children.length} children.`,
            ...k.attach(planMarkdown(plan, i.repository) + (plan.reverted ? '\n\nNote: the planner modified the worktree; its changes were reverted.' : '') + `\n\n${landing(i, plan, proposed)}`, { markdown: true }),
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
        const gate = latest(gates.filter((x) => x.node === 'plan_gate'))!;
        const note = gate.note?.trim();
        const pg = rows.findLast((n) => n.node === 'plan_gate');
        if (pg?.status === 'running') k.cur = pg; // an unexpected error below fails this node too
        k.halt(); // a stop before the outcome commits leaves the run paused behind its closed gate, so recovery relaunches it
        const branch = await land(i, plan, gate, rows, gates);
        if (!branch) return; // the gate is open again
        k.halt();
        k.atomic(() => {
          if (pg?.status === 'running') k.end('completed');
          if (Object.keys(branch).length) store.updateItem(i.id, branch); // children inherit it (D-174b)
          store.createItemsBatch(plan.children.map((c, n) => ({
            ref: String(n), title: c.title, body: note ? `## Note from the plan gate\n\n${quote(note)}\n\n${c.body}` : c.body,
            tier: c.tier, template: c.template, test_cmd: c.test_cmd ?? null, repository_id: c.repo === undefined ? null : store.getRepositoryByName(c.repo).id,
            depends_on_refs: c.depends_on.map(String), status: 'ready',
          })), i.id);
          k.setItem('blocked', 'ready'); // now a container: roll-up takes over
          k.setRun('paused', 'completed');
          k.writeRetro(1, []);
        });
        cleanup(r); // no PR: the worktree only held the planner's read-only session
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
