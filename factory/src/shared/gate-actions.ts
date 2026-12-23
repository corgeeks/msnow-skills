// The Gate actions contract (D-119, architecture.md section 5): pure, so the UI can import it.
import { isCostGate, type Direction, type Gate, type GateDecision } from './types.ts';

export type { Direction };
export type GateClass = 'merge' | 'merge_external' | 'accept' | 'review_budget' | 'build_budget' | 'cost' | 'plan' | 'learn' | 'decision' | 'design' | 'human' | 'feature';
/** `consequence` and `note` are the table cell's effect on the normal path and where the note goes; live values come from `consequenceOf`. */
export interface GateAction { decision: GateDecision; noteRequired: boolean; label: string; consequence: string; note: string }

/** The row of the Gate actions table a gate takes; undefined for a gate outside it (an unknown kind, or a failure gate on another node). */
export function gateClass(g: Gate, template?: string): GateClass | undefined {
  if (g.kind === 'merge') return template === 'external' ? 'merge_external' : 'merge'; // D-124: Request changes there asks for another human step, not a build
  if (g.kind === 'plan' || g.kind === 'learn' || g.kind === 'decision' || g.kind === 'design' || g.kind === 'human' || g.kind === 'feature') return g.kind;
  if (g.kind === 'accept' || g.kind === 'research') return 'accept'; // D-193: `research` is the kind of an Accept gate opened before D-193
  if (g.kind !== 'failure') return undefined;
  if (isCostGate(g)) return 'cost';
  if (g.node === 'review') return 'review_budget';
  if (g.node === 'build' || g.node === 'test') return 'build_budget';
}

const act = (label: string, decision: GateDecision, consequence: string, note: string, noteRequired = false): GateAction =>
  ({ decision, noteRequired, label, consequence, note });

const CANCEL = 'Cancel item';
const PR_NOTE = 'The PR close comment if a PR was open; kept on the gate record and in the brief.';
const STOP_ALL = act(CANCEL, 'reject', 'Closes the PR if one is open and ends the item: run and item cancelled, retro. Remote branch if pushed, staged artifacts, worktree and local branch are removed.', PR_NOTE);
const KEPT = 'Branch, worktree and anything already pushed are kept; item active, run resumes.';

/** Class → direction → action; a missing direction has none. */
export const GATE_ACTIONS: Record<GateClass, Partial<Record<Direction, GateAction>>> = {
  merge: {
    forward: act('Merge', 'approve', 'Squash merge pinned to the run head, then retro. Item done; remote branch, worktree and local branch are removed.', 'A PR comment, posted before the merge.'),
    back: act('Request changes', 'changes', 'A new round on the same branch: build, test, a new second opinion (the builder answers a concern, then test again), then the PR updates and a new merge gate opens. PR, branch and worktree are kept; item stays active, run resumes.', 'Builder and reviewer prompts, and a PR comment recording the request.', true),
    stop: act(CANCEL, 'reject', 'Closes the PR and ends the item: run and item cancelled, retro. Remote branch, staged artifacts, worktree and local branch are removed.', 'The PR close comment; kept on the gate record and in the brief.'),
  },
  merge_external: { // a run that opened a PR before D-194
    forward: act('Merge', 'approve', 'Squash merge pinned to the run head, then retro. Item done; remote branch, worktree and local branch are removed.', 'A PR comment, posted before the merge.'),
    back: act('Request changes', 'changes', 'A new round on the same branch and PR: a new human gate asks for the corrected files (no build, test or model opinion), collect commits them, then the PR updates and a new merge gate opens. PR, branch and worktree are kept; item blocked while the human gate is open.', 'The new human gate\'s question, and a PR comment recording the request.', true),
    stop: act(CANCEL, 'reject', 'Closes the PR and ends the item: run and item cancelled, retro. Remote branch, staged artifacts, worktree and local branch are removed.', 'The PR close comment; kept on the gate record and in the brief.'),
  },
  accept: { // D-179, D-193: research, decision and design
    forward: act('Accept', 'approve', 'Keeps the run\'s artifact folder, unchanged and with all its files, in the factory\'s state directory (`outputs/<id>/`); nothing is committed or pushed and no PR is opened. Then retro. Item done; worktree and local branch are removed. With Add to the repository ticked, a queued `change` item follows: a sibling, depending on this one, that commits the folder to `docs/factory/artifacts/<id>-<slug>/` (for a decision, with a decision-log entry) through its own PR and merge gate.', 'Kept on the gate record and in the brief.'),
    back: act('Revise', 'changes', 'A new round on the same branch and worktree: build, the artifact check, a new second opinion (the builder answers a concern, then the check again), then a new Accept gate. Branch and worktree are kept; item stays active, run resumes.', 'Builder and reviewer prompts.', true),
    stop: act('Discard', 'reject', 'Ends the item: run and item cancelled, retro. Staged artifacts, worktree and local branch are removed; nothing was pushed.', 'Kept on the gate record and in the brief.'),
  },
  review_budget: {
    forward: act('Open PR as-is', 'override', 'Pushes the tested commit, opens the PR and a merge gate. Branch and worktree are kept; item active, run resumes.', 'The PR body and comment, the merge-gate recommendation, and later builder and reviewer prompts.'),
    back: act('Rework', 'approve', `Build (answering the last opinion), then test and one more second opinion. ${KEPT}`, 'Builder and reviewer prompts.'),
    stop: STOP_ALL,
  },
  build_budget: {
    back: act('Rework', 'approve', `Build again; the failing budget rises by one full budget. ${KEPT}`, 'Builder and reviewer prompts.'),
    stop: STOP_ALL,
  },
  cost: {
    forward: act('Keep spending', 'approve', 'The session that was about to run starts. Everything is kept; item active, run resumes. The cap becomes the spend at the gate plus the tier cap.', 'That session\'s prompt and later ones.'),
    stop: STOP_ALL,
  },
  plan: {
    forward: act('Create children', 'approve', 'The children land on the branch the gate names (by default a new feature branch for two or more children, else the base branch); a branch missing on origin is first created and pushed in each repository a child lands in, and if that fails the gate opens again. Children are created ready (not queued), then retro. Item becomes a ready container, run completed; worktree and local branch are removed.', 'Prepended to every child\'s body under a "Note from the plan gate" heading.'),
    back: act('Re-plan', 'changes', 'The next dispatch starts a new plan attempt. Run cancelled, item queued, retro; worktree and local branch are removed.', 'The new attempt\'s planner prompt, with the previous proposal.', true),
    stop: act(CANCEL, 'reject', 'Ends the item: run and item cancelled, retro. Staged artifacts, worktree and local branch are removed; no PR was opened.', 'Kept on the gate record and in the brief.'),
  },
  learn: {
    forward: act('Apply proposals', 'approve', 'Personal proposals are appended to the gitignored learnings file, committed ones become ready child items (a project proposal creates the project instead), skipped ones are dropped. Run completed, retro; item ready if it got children, else done. Worktree and local branch are removed.', 'The route lines (`route <n> committed|personal|skip`) are read from it; kept on the gate record and in the brief.'),
    stop: act(CANCEL, 'reject', 'Applies nothing: run cancelled, item back to ready, retro. Staged artifacts, worktree and local branch are removed; no PR was opened.', 'Kept on the gate record and in the brief.'),
  },
  decision: {
    forward: act('Decide', 'approve', 'The build writes the decision into the record (Status: Accepted, Decision, Consequences), then the check, a second opinion and an Accept gate. Branch and worktree are kept; item active, run resumes.', 'The build and review prompts: name the chosen option and any feedback. With no note, the draft\'s Recommendation stands.'),
    stop: act(CANCEL, 'reject', 'Ends this attempt: run cancelled, item back to ready, retro. Staged artifacts, worktree and local branch are removed; no PR was opened.', 'Kept on the gate record and in the brief, and in a later attempt\'s prompts.'),
  },
  design: {
    forward: act('Choose', 'approve', 'The build refines the chosen option into the final design (README with Chosen design, Routes and components, States, Accessibility, and a wireframe), then the check, a second opinion and an Accept gate. Branch, worktree and the option files are kept; item active, run resumes.', 'The build and review prompts: name the chosen option and any feedback. With no note, the draft\'s recommendation stands.'),
    stop: act(CANCEL, 'reject', 'Ends this attempt: run cancelled, item back to ready, retro. Staged artifacts, worktree and local branch are removed; no PR was opened.', 'Kept on the gate record and in the brief, and in a later attempt\'s prompts.'),
  },
  human: {
    forward: act('Collect files', 'approve', 'Checks the item\'s folder in the factory\'s state directory (`outputs/<id>/`) where it is: at least one file, and no symlink, special file, nested repository or file over 20 MiB. The folder is kept there; nothing is committed or pushed and no PR is opened. Then retro. Item done; worktree and local branch are removed. If the check fails, a new human gate names the reasons and the files stay.', 'Kept on the gate record and in the brief.'),
    stop: act(CANCEL, 'reject', 'Run cancelled, item back to ready, retro. The files are kept in the item\'s folder (`outputs/<id>/`) for a later attempt; staged artifacts, worktree and local branch are removed. A PR from an earlier round (before D-194) is closed.', 'Kept on the gate record and in the brief.'),
  },
  feature: { // D-196: a finished feature branch's pull requests
    forward: act('Merge', 'approve', 'Merges each open pull request into its base, in repository-name order, pinned to the head the gate shows, with the method the repository allows (a merge commit, else a squash whose body lists the children\'s subjects, else a rebase); one already merged is skipped. Then the feature branch is deleted in every repository the factory created it in, and retro. Item done, run completed. If a merge fails, the gate opens again with the reason.', 'A comment on each pull request, posted before its merge.'),
    stop: act('Close', 'reject', 'Closes every open pull request and ends the item: run and item cancelled, retro. The feature branches are kept.', 'The close comment on each pull request; kept on the gate record and in the brief.'),
  },
};

/** The direction and label a closed gate's stored decision took; undefined while open, or for a gate or decision outside the table. */
export function takenAction(g: Gate): { direction: Direction; label: string } | undefined {
  const cls = gateClass(g);
  if (!cls || !g.decision) return undefined;
  for (const [direction, a] of Object.entries(GATE_ACTIONS[cls]) as [Direction, GateAction][]) {
    if (a.decision === g.decision) return { direction, label: a.label };
  }
}

/** Live values from the engine's own helpers: build/test attempts allowed once the action is taken (Rework, Request changes); spend and the cap after approval (Keep spending). */
export interface GateLive { attempts?: number; spend?: number; cap?: number }
const usd = (n: number) => `$${Math.round(n * 1e6) / 1e6}`;

/** The action's static consequence, plus the live values that apply to it. */
export function consequenceOf(cls: GateClass, direction: Direction, live: GateLive = {}): string {
  const a = GATE_ACTIONS[cls][direction]!;
  let s = a.consequence;
  if (a.label === 'Rework' || a.label === 'Request changes' || a.label === 'Revise') {
    if (live.attempts !== undefined) s += ` ${live.attempts} build/test attempt${live.attempts === 1 ? '' : 's'} allowed after this.`;
  } else if (a.label === 'Keep spending' && live.spend !== undefined && live.cap !== undefined) {
    s += ` Spent ${usd(live.spend)} so far; the cap after approval is ${usd(live.cap)}.`;
  }
  return s;
}
