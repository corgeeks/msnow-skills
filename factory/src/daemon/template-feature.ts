import { CONVENTIONAL_HEADER, fence, oneLine, prTitle } from './artifacts.ts';
import { drive, errorMessage, latest, runKit, STOP, type StepInput } from './run-kit.ts';
import { INTERRUPTED, type ChangeContext } from './template-change.ts';
import type { Forge, MergeMethod, PrState } from './forge.ts';
import type { Store } from './store.ts';
import type { Gate, NodeRun, Run, WorkItem } from '../shared/types.ts';

// D-196: the `feature` loop. A plan item whose feature branch the factory created (D-195) ends here once every child is closed: one PR per repository
// from the branch into its base, a feature gate, then Merge (each PR, with the method the repository allows) or Close. No session, no worktree.
// D-197: a base that moved on with a conflict ends the run with a bring-in child instead; once that child is done, roll-up starts the run again.

export type Step =
  | { kind: 'feature_pr'; row?: NodeRun }
  | { kind: 'open_feature_gate'; iteration: number; row?: NodeRun }
  | { kind: 'feature_merge'; iteration: number; row?: NodeRun }
  | { kind: 'bring_in'; repositories: string[] }
  | { kind: 'empty' | 'close' | 'finalize' | 'wait' | 'retro' | 'done' };

/** One PR of the feature: the repository it is in, its number and URL, and the branch it merges into. */
export interface FeaturePr { repository: string; number: number; url: string; base: string }
/**
 * A `feature_pr` row's output: the PRs opened so far (in repository-name order); `why` there are none. A `feature_pr` or `feature_merge` row's
 * `conflicts` (D-197): the repositories whose base moved on and conflicts with the branch, so no PR was opened or merged.
 */
interface PrOut { prs: FeaturePr[]; why?: string; conflicts?: string[] }
/** A `feature_gate` row's output: per repository, the head the gate showed (what Merge is pinned to) and the method it named. */
interface GateOut { heads: Record<string, string>; methods: Record<string, MergeMethod> }
/** What `work_items.feature_branch` holds (D-195). `from`: the branch it was cut from and its PRs target, null for each repository's base; absent before D-196. */
interface FeatureBranch { branch: string; repositories: string[]; from?: string | null }

const parse = <T>(s: string | null | undefined, empty: T): T => { try { return JSON.parse(s ?? '') ?? empty; } catch { return empty; } };
const lastRow = (rows: NodeRun[], node: string) => rows.findLast((n) => n.node === node);

/** The factory-created feature branch a plan item still lands on (D-195), or undefined: none, or the person has since set another base (`factory base`). */
export function createdFeatureBranch(i: WorkItem): FeatureBranch | undefined {
  const fb = parse<FeatureBranch | null>(i.feature_branch, null);
  return fb && fb.branch === i.base_branch && fb.repositories.length ? fb : undefined;
}

/** D-197: the title of the change that brings `base` into the feature branch `branch`. */
export const bringInTitle = (base: string, branch: string) => `chore: bring ${base} into ${branch}`;

/**
 * D-197: the feature branch a `change` item lands as a bring-in on: the base of its run (`runBase`) when that is the branch the factory created for
 * its parent, and the item is titled as a bring-in into it; else undefined. Such a change is never squashed: a squash does not record the merge of
 * the base, so the feature PR would conflict again.
 */
export function bringsInto(store: Store, i: WorkItem, runBase: string | null): string | undefined {
  if (i.parent_id === null || runBase === null || !i.title.startsWith('chore: bring ') || !i.title.endsWith(` into ${runBase}`)) return undefined;
  return createdFeatureBranch(store.getItem(i.parent_id))?.branch === runBase ? runBase : undefined;
}

const bringInBody = (base: string, branch: string) => `\`${base}\` moved on since the feature branch \`${branch}\` was cut, and the feature's pull request into it conflicts with it (D-197).

Merge \`origin/${base}\` into the branch in your worktree (\`git merge origin/${base}\`), resolve every conflict so that both sides keep working, and commit the merge. Do not rebase, squash or cherry-pick: the merge commit is what makes the feature pull request mergeable, and it lands on \`${branch}\` as it is.

## Done when

- \`git merge-base --is-ancestor origin/${base} HEAD\` succeeds and no conflict marker is left.
- The default test command passes.`;

/** The method the factory merges with: a merge commit if the repository allows one, else a squash, else a rebase. */
export function pickMethod(allowed: MergeMethod[]): MergeMethod {
  const m = (['merge', 'squash', 'rebase'] as const).find((x) => allowed.includes(x));
  if (!m) throw new Error('the repository allows no merge method');
  return m;
}

const breaking = (title: string) => CONVENTIONAL_HEADER.exec(title)?.[1].endsWith('!') ?? false;

/** The feature PR's title: the plan item's title as a Conventional Commit header (`feat` when it has no type), made breaking (`!`) when a done child is. */
export function featureTitle(i: Pick<WorkItem, 'id' | 'title'>, done: Pick<WorkItem, 'title'>[]): string {
  const m = CONVENTIONAL_HEADER.exec(i.title);
  const type = m?.[1] ?? 'feat';
  return `${done.some((c) => breaking(c.title)) && !type.endsWith('!') ? `${type}!` : type}: #${i.id} ${m?.[2] ?? i.title}`;
}

/**
 * A squash commit's body: each done child's Conventional subject (as its own squash on the feature branch reads, `(#n)` naming its PR), one per
 * paragraph at the bottom, the form release-please reads as one change each ("What if my PR contains multiple fixes or features?" in its README).
 * A child whose title is not a Conventional Commit header has no subject to list.
 */
export function squashBody(branch: string, done: { item: Pick<WorkItem, 'id' | 'title'>; pr: number | null }[]): string {
  const subjects = done.filter((c) => CONVENTIONAL_HEADER.test(c.item.title)).map((c) => `${prTitle(c.item.id, c.item.title)}${c.pr === null ? '' : ` (#${c.pr})`}`);
  return [`Merges the feature branch ${branch}.`, ...subjects].join('\n\n');
}

/** The gate of the latest `node` row: one gate per row, opened with it, so the row's gate exists once the counts match. */
function rowGate(rows: NodeRun[], gates: Gate[], node: string): Gate | undefined {
  const own = gates.filter((x) => x.node === node);
  return own.length === rows.filter((n) => n.node === node).length ? latest(own) : undefined;
}

/** Pure: the next step for a `feature` run, derived only from persisted rows. */
export function nextStep({ run, nodeRuns, gates, retro }: StepInput): Step {
  if (run.status === 'completed' || run.status === 'cancelled' || run.status === 'failed') return { kind: retro ? 'done' : 'retro' };
  const interrupted = nodeRuns.find((n) => n.status === 'failed' && n.output === INTERRUPTED);
  if (interrupted?.node === 'feature_pr') return { kind: 'feature_pr', row: interrupted };
  if (interrupted?.node === 'feature_gate') return { kind: 'open_feature_gate', iteration: interrupted.iteration, row: interrupted };
  if (interrupted?.node === 'feature_merge') return { kind: 'feature_merge', iteration: interrupted.iteration, row: interrupted };
  const open = latest(gates);
  if (open && open.closed_at === null) return { kind: 'wait' };
  const pr = lastRow(nodeRuns, 'feature_pr');
  if (!pr) return { kind: 'feature_pr' };
  const opened = parse<PrOut>(pr.output, { prs: [] });
  if (opened.conflicts?.length) return { kind: 'bring_in', repositories: opened.conflicts };
  if (!opened.prs.length) return { kind: 'empty' };
  const fg = lastRow(nodeRuns, 'feature_gate');
  if (!fg) return { kind: 'open_feature_gate', iteration: 1 };
  const g = rowGate(nodeRuns, gates, 'feature_gate');
  if (!g) throw new Error(`no gate for feature_gate ${fg.iteration}`);
  if (g.decision !== 'approve') return { kind: 'close' };
  const merge = nodeRuns.findLast((n) => n.node === 'feature_merge' && n.iteration === fg.iteration);
  const conflicts = parse<PrOut>(merge?.output, { prs: [] }).conflicts;
  if (merge?.status === 'completed') return conflicts?.length ? { kind: 'bring_in', repositories: conflicts } : { kind: 'finalize' };
  if (merge?.status === 'failed') return { kind: 'open_feature_gate', iteration: fg.iteration + 1 }; // the gate opens again with the reason
  return { kind: 'feature_merge', iteration: fg.iteration };
}

/** Drives one `feature` run (D-196): feature PRs → feature gate → Merge or Close. Re-entrant: state lives in the store. */
export async function runFeature(ctx: ChangeContext): Promise<void> {
  const { store, config } = ctx;
  const k = runKit(ctx);
  const forgeOf = (name: string): Forge => ctx.forgeOf(store.getRepositoryByName(name).id) ?? (() => { throw new Error(`repository ${name} is not served`); })();
  const branchOf = (i: WorkItem): FeatureBranch => {
    const fb = createdFeatureBranch(i);
    if (!fb) throw new Error(`item #${i.id} has no feature branch the factory created`);
    return fb;
  };
  // The branch it was cut from, and merges back into: recorded at creation; for a branch recorded before D-196, the one a nested plan inherited.
  const baseOf = (fb: FeatureBranch, forge: Forge): string => {
    if (fb.from !== undefined) return fb.from ?? forge.baseBranch;
    const i = k.item();
    const b = i.parent_id === null ? null : store.baseBranchOf(i.parent_id);
    return b !== null && b !== config.git.baseBranch ? b : forge.baseBranch;
  };
  const children = (i: WorkItem) => {
    const kids = store.getChildren(i.id);
    return { done: kids.filter((c) => c.status === 'done'), cancelled: kids.filter((c) => c.status === 'cancelled') };
  };
  /** The PR a done child merged with, if any (the latest completed run of the child that opened one). */
  const childPr = (c: WorkItem) => store.listRuns({ item_id: c.id }).findLast((r) => r.status === 'completed' && r.pr_number !== null) ?? null;
  const list = (items: WorkItem[]) => items.map((c) => {
    const r = childPr(c);
    return `- #${c.id} ${oneLine(c.title)}${c.repository ? ` (\`${c.repository}\`)` : ''}${r?.pr_url ? `: ${r.pr_url}` : ''}`;
  }).join('\n') || '- none';
  const childrenMarkdown = (i: WorkItem) => {
    const { done, cancelled } = children(i);
    return `### Done children\n\n${list(done)}\n\n### Cancelled children\n\n${cancelled.length ? `${list(cancelled)}\n\nThese were not built; the feature lands without them.` : '- none'}`;
  };
  const prsOf = (rows: NodeRun[]) => parse<PrOut>(lastRow(rows, 'feature_pr')?.output, { prs: [] }).prs;
  /**
   * Deletes the remote branch, returning the repositories where it is kept because it holds commits nothing merged: one with a PR whose branch
   * moved past the head that merged, one without a PR whose branch has commits ahead now (both pushed while the gate waited).
   */
  const deleteBranches = async (fb: FeatureBranch, landed: Record<string, string>): Promise<string[]> => {
    const kept: string[] = [];
    for (const name of fb.repositories) {
      const forge = forgeOf(name);
      const gone = landed[name] ? await forge.deleteRemoteBranch(fb.branch, landed[name])
        : !await forge.commitsAhead(fb.branch, baseOf(fb, forge)) && await forge.deleteRemoteBranch(fb.branch);
      k.halt();
      if (!gone) kept.push(name);
    }
    return kept;
  };
  const keptNote = (kept: string[]) => kept.length
    ? ` It was kept in ${kept.map((n) => `\`${n}\``).join(', ')}, where it holds commits no merged pull request does.` : '';

  async function exec(s: Step, r: Run, rows: NodeRun[], gates: Gate[]): Promise<void> {
    switch (s.kind) {
      case 'feature_pr': {
        const i = k.item();
        const fb = branchOf(i);
        k.begin('feature_pr', 1, s.row);
        const { done } = children(i);
        const prs: FeaturePr[] = [];
        let why: string | undefined;
        if (!done.length) why = 'every child was cancelled';
        else {
          // D-197: before any PR, a base that moved on with a conflict: a bring-in child takes it in first. One that moved without one needs nothing.
          const ahead: string[] = [];
          const conflicts: string[] = [];
          for (const name of [...fb.repositories].sort()) {
            const forge = forgeOf(name);
            const base = baseOf(fb, forge);
            if (!await forge.commitsAhead(fb.branch, base)) { k.halt(); continue; }
            ahead.push(name);
            if (await forge.conflicts(fb.branch, base)) conflicts.push(name);
            k.halt();
          }
          if (conflicts.length) {
            k.end('completed', { output: JSON.stringify({ prs, conflicts }) });
            return;
          }
          const title = featureTitle(i, done);
          const body = `The feature branch \`${fb.branch}\` of #${i.id} ${oneLine(i.title)}, opened by the factory once every child was closed (D-196).\n\n${childrenMarkdown(i)}`;
          for (const name of ahead) {
            const forge = forgeOf(name);
            const base = baseOf(fb, forge);
            // Found by its head branch first: a run interrupted after `gh pr create` must not open a second one.
            const pr = await forge.findPr(fb.branch, base) ?? await forge.openPr({ branch: fb.branch, base, title, body });
            k.halt();
            prs.push({ repository: name, number: pr.number, url: pr.url, base });
            store.updateNodeRun(k.cur!.id, { output: JSON.stringify({ prs }) });
          }
          if (!prs.length) why = `nothing on \`${fb.branch}\` is ahead of its base in ${fb.repositories.map((n) => `\`${n}\``).join(', ')}`;
        }
        k.end('completed', { output: JSON.stringify({ prs, ...(why && { why }) }) });
        return;
      }
      case 'open_feature_gate': {
        const i = k.item();
        const fb = branchOf(i);
        const prs = prsOf(rows);
        k.cur = s.row ? store.transitionNodeRun(s.row.id, 'failed', 'running') : k.begin('feature_gate', s.iteration);
        const out: GateOut = { heads: {}, methods: {} };
        const lines: string[] = [];
        for (const p of prs) {
          const forge = forgeOf(p.repository);
          const st = await forge.prState(p.number);
          const allowed = await forge.mergeMethods();
          k.halt();
          out.heads[p.repository] = st.headRefOid;
          let how: string;
          try {
            out.methods[p.repository] = pickMethod(allowed);
            how = `Merge will use a **${{ merge: 'merge commit', squash: 'squash', rebase: 'rebase' }[out.methods[p.repository]]}** (allowed: ${allowed.join(', ')}).`;
          } catch (e) { how = `**${errorMessage(e)}**: Merge will fail here.`; }
          const checks = st.checkRuns.length ? st.checkRuns.map((c) => `${oneLine(c.name)}: ${c.status}`).join(', ') : 'none reported';
          const retargeted = st.baseRefName !== p.base ? ` (**retargeted from \`${p.base}\` on GitHub; Merge will fail here**)` : '';
          lines.push(st.state === 'OPEN'
            ? `- \`${p.repository}\`: [PR #${p.number}](${p.url}) into \`${st.baseRefName}\`${retargeted} at \`${st.headRefOid.slice(0, 12)}\`. Mergeable: ${st.mergeable} (${st.mergeStateStatus}). Checks: ${checks}. ${how}`
            : `- \`${p.repository}\`: [PR #${p.number}](${p.url}) into \`${p.base}\` is already ${st.state === 'MERGED' ? 'merged' : '**closed** on GitHub; Merge will fail here'}.`);
        }
        const failed = s.iteration > 1 ? rows.findLast((n) => n.node === 'feature_merge' && n.iteration === s.iteration - 1) : undefined;
        const reason = failed ? `**The last Merge failed**; the pull requests merged before it stay merged, and Merge again skips them.\n\n${fence(parse<{ error?: string }>(failed.output, {}).error ?? '(no reason recorded)')}\n\n` : '';
        k.atomic(() => {
          store.updateNodeRun(k.cur!.id, { output: JSON.stringify(out) });
          store.openGate({
            run_id: ctx.runId, node: 'feature_gate', kind: 'feature',
            question: `Merge the feature branch \`${fb.branch}\` of #${i.id} ${i.title}: ${prs.length} pull request${prs.length === 1 ? '' : 's'}?`,
            recommendation: `${reason}Every child of this plan is closed. Merge lands the feature branch through ${prs.length === 1 ? 'this pull request' : 'these pull requests'}; Close closes ${prs.length === 1 ? 'it' : 'them'} and keeps the branch.\n\n${lines.join('\n')}\n\n${childrenMarkdown(i)}`,
          });
          k.end('completed'); // the output keeps what the gate showed; the open gate is what the run waits on
          k.setRun('running', 'paused');
        });
        return;
      }
      case 'wait':
        k.setRun('running', 'paused');
        return;
      case 'feature_merge': {
        k.resume();
        const i = k.item();
        const fb = branchOf(i);
        const gate = latest(gates.filter((g) => g.node === 'feature_gate'))!;
        const shown = parse<GateOut>(rows.findLast((n) => n.node === 'feature_gate' && n.iteration === s.iteration)?.output, { heads: {}, methods: {} });
        k.begin('feature_merge', s.iteration, s.row);
        const { done } = children(i);
        let kept: string[] = [];
        const landed: Record<string, string> = {}; // per repository, the head that merged: the branch is deleted only while still there
        try {
          const prs = [...prsOf(rows)].sort((a, b) => a.repository.localeCompare(b.repository));
          const states = new Map<string, PrState>();
          for (const p of prs) {
            states.set(p.repository, await forgeOf(p.repository).prState(p.number));
            k.halt();
          }
          // D-197: a PR its base moved on under with a conflict is not merged, nor is any other: a bring-in child takes the base in first.
          const conflicts = prs.filter((p) => states.get(p.repository)!.state === 'OPEN' && states.get(p.repository)!.mergeable === 'CONFLICTING').map((p) => p.repository);
          if (conflicts.length) {
            k.end('completed', { output: JSON.stringify({ conflicts }) });
            return;
          }
          for (const p of prs) {
            const forge = forgeOf(p.repository);
            const st = states.get(p.repository)!;
            if (st.state === 'MERGED') { landed[p.repository] = st.headRefOid; continue; } // merged by the owner on GitHub, or before an interruption
            if (st.state !== 'OPEN') throw new Error(`PR #${p.number} in ${p.repository} is ${st.state}`);
            // Pinning the head does not pin the base: a PR retargeted on GitHub is not what the gate showed.
            if (st.baseRefName !== p.base) throw new Error(`PR #${p.number} in ${p.repository} now targets ${st.baseRefName}, not ${p.base}: it was retargeted on GitHub`);
            const head = shown.heads[p.repository];
            if (!head) throw new Error(`the gate recorded no head for PR #${p.number} in ${p.repository}`);
            const method = pickMethod(await forge.mergeMethods()); // read again: the setting may have changed since the gate opened
            k.halt();
            // Never a method the owner did not see: a change fails this Merge and the gate opens again naming the new one.
            if (method !== shown.methods[p.repository]) throw new Error(`the merge methods ${p.repository} allows changed since the gate opened: it named ${shown.methods[p.repository] ?? 'none'}, now ${method}`);
            if (gate.note) { await forge.commentPr(p.number, `Merge approved by the human: ${gate.note}`); k.halt(); }
            const mine = done.filter((c) => c.repository === p.repository).map((c) => ({ item: c, pr: childPr(c)?.pr_number ?? null }));
            const body = method === 'squash' ? squashBody(fb.branch, mine) : method === 'merge' ? `Merges the feature branch ${fb.branch}.` : undefined;
            await forge.mergePr(p.number, head, { method, body });
            landed[p.repository] = head;
            k.halt();
          }
          kept = await deleteBranches(fb, landed);
        } catch (e) {
          if (e === STOP || ctx.stopped()) throw e;
          k.end('failed', { output: JSON.stringify({ error: errorMessage(e) }) });
          return;
        }
        k.end('completed', { output: JSON.stringify({ kept }) });
        return;
      }
      case 'finalize': {
        const prs = prsOf(rows);
        const kept = parse<{ kept?: string[] }>(lastRow(rows, 'feature_merge')?.output, {}).kept ?? [];
        k.atomic(() => {
          k.setItem(k.item().status, 'done');
          k.setRun('running', 'completed');
          k.writeRetro(1, [], `Merged ${prs.map((p) => `PR #${p.number} (${p.repository})`).join(', ')}; the feature branch \`${branchOf(k.item()).branch}\` was deleted.${keptNote(kept)}`);
        });
        return;
      }
      case 'bring_in': { // D-197: one queued change child per conflicting repository, under the plan item; the run ends, and roll-up starts the next
        const i = k.item();
        const fb = branchOf(i);
        const kids = s.repositories.map((name) => ({ id: store.getRepositoryByName(name).id, name, base: baseOf(fb, forgeOf(name)) }));
        const merging = rows.some((n) => n.node === 'feature_merge');
        k.atomic(() => {
          const made = kids.map((c) => store.createItem({
            parent_id: i.id, repository_id: c.id, template: 'change', status: 'queued', tier: 'standard', title: bringInTitle(c.base, fb.branch), body: bringInBody(c.base, fb.branch),
          }));
          k.setRun(r.status, 'completed');
          k.writeRetro(1, [], `${merging ? 'Merge did not land: ' : ''}the base moved on and conflicts with \`${fb.branch}\` in ${kids.map((c) => `\`${c.name}\` (\`${c.base}\`)`).join(', ')}. Queued ${made.map((m) => `#${m.id}`).join(', ')} to bring it in; the feature run starts again once every child is closed.`);
        });
        return;
      }
      case 'empty': { // no PR: the branch is deleted and the item is done
        const i = k.item();
        const fb = branchOf(i);
        const kept = await deleteBranches(fb, {});
        k.atomic(() => {
          k.setItem(i.status, 'done');
          k.setRun('running', 'completed');
          k.writeRetro(1, [], `No pull request: ${parse<PrOut>(lastRow(rows, 'feature_pr')?.output, { prs: [] }).why ?? 'nothing to merge'}. The feature branch \`${fb.branch}\` was deleted.${keptNote(kept)}`);
        });
        return;
      }
      case 'close': {
        // The owner's Close is final: a PR that cannot be closed is named in the retro, never a failed run (whose next run would open PRs again).
        const gate = latest(gates)!;
        const open: string[] = [];
        for (const p of prsOf(rows)) {
          try {
            const forge = forgeOf(p.repository);
            if ((await forge.prState(p.number)).state === 'OPEN') await forge.closePr(p.number, gate.note ?? undefined);
          } catch (e) {
            if (e === STOP || ctx.stopped()) throw e;
            open.push(`[PR #${p.number}](${p.url}) in \`${p.repository}\` (${oneLine(errorMessage(e))})`);
          }
          k.halt();
        }
        k.atomic(() => {
          k.setRun(r.status, 'cancelled');
          const i = k.item();
          if (i.status !== 'done' && i.status !== 'cancelled') store.transitionItem(i.id, i.status, 'cancelled');
          k.writeRetro(1, [], `Closed; the feature branch \`${branchOf(i).branch}\` is kept.${open.length ? ` Could not close ${open.join(', ')}: close it on GitHub.` : ''}`);
        });
        return;
      }
      case 'retro':
        k.atomic(() => k.writeRetro(1, []));
        return;
      case 'done':
        return;
    }
  }

  await drive(ctx, k, { next: nextStep, exec, findings: () => [] });
}

/** Whether item `id` waits on a `feature` run that is not yet terminal. */
export const featureRunning = (store: Store, id: number) => store.listRuns({ item_id: id }).some((r) => r.template === 'feature' && ['pending', 'running', 'paused'].includes(r.status));
