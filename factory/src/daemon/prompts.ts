import { readFileSync } from 'node:fs';

/** base_ref: the remote-tracking ref the branch was cut from and merges into (`origin/main` unless `git.baseBranch` is set); opinion: the second opinion's findings, '' before there is one; review_findings: after a Request changes, every finding of the latest completed review, else ''; spent/cap: the item's cost meter in dollars; interrupted: an earlier session on this build was cut off; main_moved: after an approved merge that conflicted, the `origin/main` SHA the branch must take in, else ''; output: an artifact template's brief (`templateBrief`), '' for `change`. */
export interface ExecutorVars {
  item_id: number; title: string; body: string; spec: string; spec_path: string; test_cmd: string; base_ref: string; interrupted: boolean;
  human_notes: string; failure_output: string; main_moved: string; opinion: string; review_findings: string; sibling_outputs: string; architecture_doc: string | null; artifacts_dir: string; output_dir: string; spent: string; cap: string; output: string;
}
/** focus: an artifact template's review focus, '' for `change`. */
export interface ReviewerVars {
  item_id: number; title: string; body: string; spec: string; spec_path: string; test_cmd: string; base_ref: string;
  diff: string; test_output: string; human_notes: string; sibling_outputs: string; architecture_doc: string | null; focus: string;
}
/**
 * ancestors: rendered ancestor titles/bodies, root first; human_notes: closed gates' notes across all of the item's runs;
 * repositories: the registered repositories as `- name: path` lines, '' if none; repository: the item's own repository's name, '' if none;
 * sibling_outputs: `siblingOutputs`, '' if none; previous_*: the latest earlier proposal (markdown, its attempt, its gate decision and note); '' on a first plan.
 */
export interface PlannerVars {
  item_id: number; title: string; body: string; ancestors: string; human_notes: string; sibling_outputs: string; architecture_doc: string | null;
  previous_proposal: string; previous_attempt: number; previous_decision: string; artifacts_dir: string;
  repositories: string; repository: string;
}
/** question: the item body (or a general-review instruction); digest: `renderLearnDigest` of the recent terminal runs. */
export interface LearnerVars {
  item_id: number; title: string; question: string; architecture_doc: string | null; digest: string; artifacts_dir: string;
}
/** proposals: the parsed proposals as numbered JSON; digest: the same `renderLearnDigest` window the learner saw. */
export interface ChallengerVars {
  item_id: number; title: string; architecture_doc: string | null; digest: string; proposals: string;
}
export interface Finding { severity: 'blocking' | 'advisory'; text: string }
export interface Verdict { verdict: 'approve' | 'changes'; findings: Finding[] }
export const NO_VERDICT_FINDING: Finding = { severity: 'blocking', text: 'reviewer returned no parseable verdict' };
/** Plain strings (verdicts written before severities existed) count as blocking. */
export const asFinding = (f: string | Finding): Finding => typeof f === 'string' ? { severity: 'blocking', text: f } : f;

const load = (name: string) => readFileSync(new URL(`./prompts/${name}.md`, import.meta.url), 'utf8');
const EXECUTOR = load('executor');
const REVIEWER = load('reviewer');
const PLANNER = load('planner');
const LEARNER = load('learner');
const CHALLENGER = load('challenger');

type Vars = Record<string, string | number | boolean>;

export function render(tpl: string, vars: Vars): string {
  const val = (k: string) => {
    if (!(k in vars)) throw new Error(`unknown template var {{${k}}}`);
    return vars[k];
  };
  // Sections first (repeat for nesting; template-only, before values exist), then one substitution pass so values never re-expand.
  const section = /\{\{#(\w+)\}\}\n?([\s\S]*?)\{\{\/\1\}\}\n?/g;
  let out = tpl;
  while (section.test(out)) {
    section.lastIndex = 0;
    out = out.replace(section, (_, k: string, inner: string) => {
      const v = val(k);
      return v === true || (typeof v === 'string' && v !== '') ? inner : '';
    });
  }
  return out.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(val(k)));
}

export const buildExecutorPrompt = (v: ExecutorVars): string => render(EXECUTOR, { ...v, architecture_doc: v.architecture_doc ?? '' });
export const buildPlannerPrompt = (v: PlannerVars): string => render(PLANNER, { ...v, architecture_doc: v.architecture_doc ?? '' });
export const buildLearnerPrompt = (v: LearnerVars): string => render(LEARNER, { ...v, architecture_doc: v.architecture_doc ?? '' });
export const buildChallengerPrompt = (v: ChallengerVars): string => render(CHALLENGER, { ...v, architecture_doc: v.architecture_doc ?? '' });
export const buildReviewerPrompt = (v: ReviewerVars): string => render(REVIEWER, { ...v, architecture_doc: v.architecture_doc ?? '' });
/** An artifact template's executor brief, `prompts/templates/<name>.md`, rendered with the item's artifact folder (`artifact_dir`) and, for `decision`, the draft commit (`draft_sha`). */
export const templateBrief = (name: string, vars: { artifact_dir: string; draft_sha?: string }): string => render(load(`templates/${name}`), vars);

export function parseVerdict(finalText: string): Verdict {
  const blocks = [...finalText.matchAll(/^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gim)];
  const last = blocks.at(-1);
  try {
    const j = JSON.parse(last![1]);
    const raw = j.findings === undefined && j.verdict === 'approve' ? [] : j.findings;
    const valid = (f: unknown): f is string | Finding => typeof f === 'string'
      || (typeof f === 'object' && f !== null && 'text' in f && typeof f.text === 'string' && 'severity' in f && (f.severity === 'blocking' || f.severity === 'advisory'));
    if ((j.verdict === 'approve' || j.verdict === 'changes') && Array.isArray(raw) && raw.every(valid)) {
      const findings: Finding[] = raw.map((f: string | Finding) => { const { severity, text } = asFinding(f); return { severity, text }; });
      // The findings decide: any blocking finding means `changes` (even if the reviewer said `approve`); none means `approve`.
      return { verdict: findings.some((f) => f.severity === 'blocking') ? 'changes' : 'approve', findings };
    }
  } catch {}
  return { verdict: 'changes', findings: [NO_VERDICT_FINDING] };
}
