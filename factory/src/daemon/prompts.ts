import { readFileSync } from 'node:fs';

export interface ExecutorVars {
  item_id: number; title: string; body: string; spec: string; spec_path: string; prd_path: string;
  test_cmd: string; iteration: number; failure_output: string; review_findings: string;
  human_notes: string; resume: boolean; architecture_doc: string | null; artifacts_dir: string;
}
export interface ReviewerVars {
  item_id: number; title: string; body: string; spec: string; spec_path: string;
  test_cmd: string; diff: string; test_output: string; human_notes: string; architecture_doc: string | null;
  previous_findings: string; rework_diff: string; executor_answers: string;
}
/** D-162: the `freehand` builder. opinion: the second opinion's findings, '' before there is one; spent/cap: the item's cost meter in dollars. */
export interface FreehandExecutorVars {
  item_id: number; title: string; body: string; spec: string; spec_path: string; test_cmd: string;
  human_notes: string; failure_output: string; opinion: string; architecture_doc: string | null; artifacts_dir: string; spent: string; cap: string;
}
export interface FreehandReviewerVars {
  item_id: number; title: string; body: string; spec: string; spec_path: string; test_cmd: string;
  diff: string; test_output: string; human_notes: string; architecture_doc: string | null;
}
/**
 * ancestors: rendered ancestor titles/bodies, root first; human_notes: closed gates' notes across all of the item's runs;
 * previous_*: the latest earlier proposal (markdown, its attempt, its gate decision and note); '' on a first plan.
 */
export interface PlannerVars {
  item_id: number; title: string; body: string; ancestors: string; human_notes: string; architecture_doc: string | null;
  previous_proposal: string; previous_attempt: number; previous_decision: string; artifacts_dir: string;
}
/** question: the item body (or a general-review instruction); digest: `renderLearnDigest` of the recent terminal runs. */
export interface LearnerVars {
  item_id: number; title: string; question: string; architecture_doc: string | null; digest: string; artifacts_dir: string;
}
/** proposals: the parsed proposals as numbered JSON; digest: the same `renderLearnDigest` window the learner saw. */
export interface ChallengerVars {
  item_id: number; title: string; architecture_doc: string | null; digest: string; proposals: string;
}
/** `previous`: the number of the finding of the previous review round that this one raises again (D-160). */
export interface Finding { severity: 'blocking' | 'advisory'; text: string; previous?: number }
/** The executor's answer to one numbered reviewer finding (D-160). */
export interface Answer { n: number; status: 'fixed' | 'declined'; reason: string }
export interface Verdict { verdict: 'approve' | 'changes'; findings: Finding[] }
export const NO_VERDICT_FINDING: Finding = { severity: 'blocking', text: 'reviewer returned no parseable verdict' };
/** Plain strings (verdicts written before severities existed) count as blocking. */
export const asFinding = (f: string | Finding): Finding => typeof f === 'string' ? { severity: 'blocking', text: f } : f;

const load = (name: string) => readFileSync(new URL(`./prompts/${name}.md`, import.meta.url), 'utf8');
const EXECUTOR = load('executor');
const REVIEWER = load('reviewer');
const PLANNER = load('planner');
const EXECUTOR_FREEHAND = load('executor-freehand');
const REVIEWER_FREEHAND = load('reviewer-freehand');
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

export const buildFreehandExecutorPrompt = (v: FreehandExecutorVars): string => render(EXECUTOR_FREEHAND, { ...v, architecture_doc: v.architecture_doc ?? '' });
export const buildFreehandReviewerPrompt = (v: FreehandReviewerVars): string => render(REVIEWER_FREEHAND, { ...v, architecture_doc: v.architecture_doc ?? '' });
export const buildExecutorPrompt = (v: ExecutorVars): string => render(EXECUTOR, { ...v, architecture_doc: v.architecture_doc ?? '' });
export const buildPlannerPrompt = (v: PlannerVars): string => render(PLANNER, { ...v, architecture_doc: v.architecture_doc ?? '' });
export const buildLearnerPrompt = (v: LearnerVars): string => render(LEARNER, { ...v, architecture_doc: v.architecture_doc ?? '' });
export const buildChallengerPrompt = (v: ChallengerVars): string => render(CHALLENGER, { ...v, architecture_doc: v.architecture_doc ?? '' });
export const buildReviewerPrompt = (v: ReviewerVars): string => render(REVIEWER, { ...v, architecture_doc: v.architecture_doc ?? '' });

export function parseVerdict(finalText: string): Verdict {
  const blocks = [...finalText.matchAll(/^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gim)];
  const last = blocks.at(-1);
  try {
    const j = JSON.parse(last![1]);
    const raw = j.findings === undefined && j.verdict === 'approve' ? [] : j.findings;
    const valid = (f: unknown): f is string | Finding => typeof f === 'string'
      || (typeof f === 'object' && f !== null && 'text' in f && typeof f.text === 'string' && 'severity' in f && (f.severity === 'blocking' || f.severity === 'advisory'));
    if ((j.verdict === 'approve' || j.verdict === 'changes') && Array.isArray(raw) && raw.every(valid)) {
      const findings: Finding[] = raw.map((f: string | Finding) => {
        const { severity, text, previous } = asFinding(f);
        return { severity, text, ...(Number.isInteger(previous) && previous! > 0 && { previous }) };
      });
      // The findings decide: any blocking finding means `changes` (even if the reviewer said `approve`); none means `approve`.
      return { verdict: findings.some((f) => f.severity === 'blocking') ? 'changes' : 'approve', findings };
    }
  } catch {}
  return { verdict: 'changes', findings: [NO_VERDICT_FINDING] };
}

/** Pure: the executor's answers to the reviewer findings, from the last fenced `json` block of its final text. Lenient: no block, or an entry that is not `{n, status, reason}`, gives no answer for it (an unanswered finding counts as not declined). */
export function parseAnswers(finalText: string): Answer[] {
  const last = [...finalText.matchAll(/^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gim)].at(-1);
  try {
    const j = JSON.parse(last![1]);
    if (!Array.isArray(j.answers)) return [];
    const seen = new Set<number>();
    return j.answers.flatMap((a: unknown): Answer[] => {
      if (typeof a !== 'object' || a === null) return [];
      const { n, status, reason } = a as Record<string, unknown>;
      if (!Number.isInteger(n) || (n as number) < 1 || seen.has(n as number) || (status !== 'fixed' && status !== 'declined')) return [];
      // A decline needs a reason the reviewer can rebut; without one it is not a decline.
      if (status === 'declined' && (typeof reason !== 'string' || !reason.trim())) return [];
      seen.add(n as number);
      return [{ n: n as number, status, reason: typeof reason === 'string' ? reason.trim() : '' }];
    });
  } catch { return []; }
}
