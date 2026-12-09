import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExecutorPrompt, buildPlannerPrompt, buildReviewerPrompt, parseAnswers, parseVerdict, render, NO_VERDICT_FINDING, type ExecutorVars } from './prompts.ts';

const exec: ExecutorVars = {
  item_id: 7, title: 'Do thing', body: 'item body', spec: 'SPEC TEXT', spec_path: 'docs/prd/x/specs/a.md',
  prd_path: 'docs/prd/x/PRD.md', test_cmd: 'npm test', iteration: 1, failure_output: '', review_findings: '',
  human_notes: '', resume: false, architecture_doc: 'docs/factory/architecture.md', artifacts_dir: '/tmp/art',
};

test('executor: no conditional sections when empty', () => {
  const out = buildExecutorPrompt(exec);
  assert.ok(!out.includes('{{'));
  assert.ok(!out.includes('## Resume') && !out.includes('## Rework'));
  assert.ok(out.includes('SPEC TEXT') && out.includes('docs/prd/x/PRD.md') && out.includes('npm test'));
  assert.ok(out.includes('do not update task status or write logs'));
  for (const s of ['status_script', 'log.md', 'update-task-status', 'Output Format']) assert.ok(!out.includes(s), s);
});

test('executor: architecture doc sync rule', () => {
  const out = buildExecutorPrompt(exec);
  assert.ok(out.includes('If your change alters behavior, interfaces, data model, or decisions described in docs/factory/architecture.md, update the relevant section in the same change.'));
  assert.ok(out.includes('Add a new decision-log entry named `D-7` when you make a design decision; if you make several, use `D-7a`, `D-7b`, and so on.'));
});

test('executor: decision-log id is the item id', () => {
  const out = buildExecutorPrompt({ ...exec, item_id: 101 });
  assert.ok(out.includes('named `D-101`'));
  assert.ok(!out.includes('D-NN'));
});

test('executor: resume and failure sections', () => {
  const out = buildExecutorPrompt({ ...exec, resume: true, failure_output: 'BOOM 42', review_findings: '- fix x', human_notes: '- (failure gate, approve) try y' });
  assert.ok(out.includes('A previous session was interrupted'));
  assert.ok(out.includes('BOOM 42') && out.includes('- fix x') && out.includes('try y'));
  assert.ok(out.includes('one line per finding or instruction'));
  assert.ok(out.includes('**Done when** is your stopping condition') && out.includes('do not widen scope'));
  assert.ok(out.includes('is not implemented, even when the work is in the same component or the item\'s general scope; answer it in the commit message instead.'));
  assert.ok(out.includes('against the item\'s accepted **Do** / **Done when** requirements') && out.includes('**Acceptance Criteria** count as Done when'));
  assert.ok(out.includes('remove or narrow the offending change rather than adding work to the item'));
  assert.ok(out.includes('This scope filter applies to reviewer findings only: never use it to skip a human instruction.') && out.includes('unless a later human instruction reverses it, in which case say so in the commit message'));
  assert.ok(!out.includes('fix any blocking defect'));
  assert.ok(!buildExecutorPrompt(exec).includes('one line per finding or instruction'));
  assert.ok(buildExecutorPrompt(exec).includes('**Done when** is your stopping condition. Once every **Do** item is done'));
  assert.ok(!out.includes('{{'));
});

test('values inserted literally', () => {
  assert.ok(buildExecutorPrompt({ ...exec, body: 'see {{title}}' }).includes('see {{title}}'));
});

test('unknown var throws', () => {
  assert.throws(() => render('{{nope}}', {}), /nope/);
  assert.throws(() => render('{{#nope}}x{{/nope}}', {}), /nope/);
});

test('executor rework: architecture-doc correction is not scope expansion', () => {
  const base = { item_id: 1, title: 't', body: 'b', spec: '', spec_path: '', prd_path: '', human_notes: '', resume: false, failure_output: '', review_findings: 'F', artifacts_dir: '/tmp/art', test_cmd: 'npm test', iteration: 1 };
  assert.ok(buildExecutorPrompt({ ...base, architecture_doc: 'docs/a.md' }).includes('Correcting a statement in docs/a.md that your diff made false is part of the required change, not scope expansion'));
  assert.ok(!buildExecutorPrompt({ ...base, architecture_doc: null }).includes('made false'));
});

test('reviewer render', () => {
  const out = buildReviewerPrompt({ item_id: 1, title: 't', body: 'b', spec: 's', spec_path: 'p', test_cmd: 'npm test', diff: '+added line', test_output: 'ok', human_notes: '', previous_findings: '', rework_diff: '', executor_answers: '', architecture_doc: 'docs/factory/architecture.md' });
  assert.ok(out.includes('+added line'));
  assert.ok(out.includes('Do not modify, create, or delete any files, and do not commit. Changes you make will be reverted and reported.'));
  assert.ok(out.includes('{ "verdict": "approve" | "changes", "findings": [{ "severity": "blocking" | "advisory", "text": "..." }] }'));
  assert.ok(out.includes('Go through each **Do** item and each **Done when** criterion one at a time.') && out.includes('Record each as met or unmet, with evidence'));
  assert.ok(out.includes('`blocking` means exactly one of: a Do item is not done; a Done when (or Acceptance Criteria) criterion is unmet; the diff breaks existing behaviour or tests; the diff adds a security or data-loss defect on a path real use reaches.'));
  assert.ok(out.includes('treat each of those as a **Done when** criterion'));
  assert.ok(out.includes('robustness against inputs or environments the spec does not mention'));
  assert.ok(!out.includes('Check correctness') && !out.includes('every blocking problem'));
  assert.ok(out.includes('with text starting `Follow-up: `'));
  assert.ok(out.includes('A statement in docs/factory/architecture.md that this diff makes false'));
  assert.ok(out.includes('the branch being behind `origin/main`'));
  assert.ok(out.includes('Report every unmet criterion in this round, one finding per root cause'));
  assert.ok(out.includes('The diff itself makes a change that Out of scope forbids: that is `blocking`'));
  assert.ok(out.includes('the fix is to narrow or remove the offending change') && out.includes('A problem the diff did not cause'));
  assert.ok(out.includes('the diff exposes an unchanged helper on a real-use path') && out.includes('it exists with or without this diff'));
  assert.ok(!buildReviewerPrompt({ item_id: 1, title: 't', body: 'b', spec: 's', spec_path: 'p', test_cmd: 'npm test', diff: 'd', test_output: 'ok', human_notes: '', previous_findings: '', rework_diff: '', executor_answers: '', architecture_doc: null }).includes('that this diff makes false'));
  assert.ok(out.includes('Flag changes that make docs/factory/architecture.md inaccurate.'));
  assert.ok(!/\{\{\w/.test(out));
});

test('reviewer later rounds: a doc-only finding is advisory (D-154); the first round has no such rule', () => {
  const v = { item_id: 1, title: 't', body: 'b', spec: 's', spec_path: 'p', test_cmd: 'npm test', diff: 'd', test_output: 'ok', human_notes: '', architecture_doc: 'docs/a.md' };
  const later = buildReviewerPrompt({ ...v, previous_findings: '1. [blocking] fix a', rework_diff: '+x' , executor_answers: ''});
  assert.ok(later.includes('- (e) A finding that asks only for a change to documentation'));
  assert.ok(later.includes('list it again as `advisory` and cite its number'));
  assert.ok(!buildReviewerPrompt({ ...v, previous_findings: '', rework_diff: '' , executor_answers: ''}).includes('- (e) '));
});

test('architecture doc: configured path appears in all three prompts; null omits every reference', () => {
  const rev = { item_id: 1, title: 't', body: 'b', spec: 's', spec_path: 'p', test_cmd: 'npm test', diff: 'd', test_output: 'ok', human_notes: '', previous_findings: '', rework_diff: '' , executor_answers: ''};
  const plan = { item_id: 1, title: 't', body: 'b', ancestors: '', human_notes: '', previous_proposal: '', previous_attempt: 0, previous_decision: '', artifacts_dir: '/tmp/art' };
  const withDoc = [buildExecutorPrompt({ ...exec, architecture_doc: 'notes/arch.md' }), buildReviewerPrompt({ ...rev, architecture_doc: 'notes/arch.md' }), buildPlannerPrompt({ ...plan, architecture_doc: 'notes/arch.md' })];
  for (const out of withDoc) assert.ok(out.includes('notes/arch.md') && !out.includes('docs/factory/architecture.md') && !/\{\{/.test(out));
  const without = [buildExecutorPrompt({ ...exec, architecture_doc: null }), buildReviewerPrompt({ ...rev, architecture_doc: null }), buildPlannerPrompt({ ...plan, architecture_doc: null })];
  for (const out of without) assert.ok(!/architecture|decision-log|D-NN/i.test(out) && !/\{\{/.test(out));
  assert.ok(without[2].includes('1. Read the code this item touches. Ground the plan in what exists.'));
  assert.ok(!without[0].includes('**Docs:**') && without[0].includes('**Do not:**'));
});

const bad = { verdict: 'changes', findings: [NO_VERDICT_FINDING] };
const block = (s: string, lang = 'json') => '```' + lang + '\n' + s + '\n```';

const blocking = (text: string) => ({ severity: 'blocking', text });
const advisory = (text: string) => ({ severity: 'advisory', text });

test('parseVerdict', () => {
  assert.deepEqual(parseVerdict('ok\n' + block('{"verdict":"approve","findings":[]}')), { verdict: 'approve', findings: [] });
  assert.deepEqual(parseVerdict(block('{"verdict":"changes","findings":["a"]}') + '\n' + block('{"verdict":"approve"}') + '\nthanks!'), { verdict: 'approve', findings: [] });
  assert.deepEqual(parseVerdict('no block'), bad);
  assert.deepEqual(parseVerdict(block('{not json')), bad);
  assert.deepEqual(parseVerdict(block('{"verdict":"lgtm","findings":[]}')), bad);
  assert.deepEqual(parseVerdict(block('{"verdict":"changes"}')), bad);
  assert.deepEqual(parseVerdict(block('{"verdict":"approve","findings":[{"severity":"advisory","text":"nit"}]}', 'JSON  ')), { verdict: 'approve', findings: [advisory('nit')] });
  assert.deepEqual(parseVerdict(block('{"verdict":"approve","findings":[]}') + '\n' + block('const x = 1;', 'ts')), { verdict: 'approve', findings: [] });
});

test('parseVerdict severities', () => {
  const changes = (findings: unknown[]) => parseVerdict(block(JSON.stringify({ verdict: 'changes', findings })));
  assert.deepEqual(changes([blocking('a'), advisory('b')]), { verdict: 'changes', findings: [blocking('a'), advisory('b')] });
  // advisory-only `changes` is an approval
  assert.deepEqual(changes([advisory('b')]), { verdict: 'approve', findings: [advisory('b')] });
  // legacy plain strings count as blocking
  assert.deepEqual(changes(['a']), { verdict: 'changes', findings: [blocking('a')] });
  assert.deepEqual(changes(['a', advisory('b')]), { verdict: 'changes', findings: [blocking('a'), advisory('b')] });
  // a blocking finding overrides an `approve` verdict
  const approves = (findings: unknown[]) => parseVerdict(block(JSON.stringify({ verdict: 'approve', findings })));
  assert.deepEqual(approves([blocking('a')]), { verdict: 'changes', findings: [blocking('a')] });
  assert.deepEqual(approves(['a']), { verdict: 'changes', findings: [blocking('a')] });
  // unknown severity or missing text is unparseable
  assert.deepEqual(changes([{ severity: 'nit', text: 'a' }]), bad);
  assert.deepEqual(changes([{ severity: 'blocking' }]), bad);
});

test('parseAnswers (D-160): the last json block; lenient about what it cannot read', () => {
  const b = (j: string) => '```json\n' + j + '\n```';
  assert.deepEqual(parseAnswers('done\n' + b('{"answers":[{"n":1,"status":"fixed","reason":" in a.ts "},{"n":2,"status":"declined","reason":"out of scope"}]}')),
    [{ n: 1, status: 'fixed', reason: 'in a.ts' }, { n: 2, status: 'declined', reason: 'out of scope' }]);
  // a decline without a reason is no decline; a repeated, non-positive or unknown-status entry is dropped; `fixed` needs no reason
  assert.deepEqual(parseAnswers(b('{"answers":[{"n":1,"status":"declined"},{"n":2,"status":"declined","reason":" "},{"n":3,"status":"fixed"},{"n":3,"status":"declined","reason":"x"},{"n":0,"status":"fixed"},{"n":4,"status":"maybe"},"x",null]}')),
    [{ n: 3, status: 'fixed', reason: '' }]);
  for (const text of ['', 'no block', b('{"answers":"x"}'), b('{'), b('[]')]) assert.deepEqual(parseAnswers(text), []);
});

test('parseVerdict keeps a positive integer `previous` on a finding and drops anything else there', () => {
  const b = (j: string) => '```json\n' + j + '\n```';
  assert.deepEqual(parseVerdict(b('{"verdict":"changes","findings":[{"severity":"blocking","text":"a","previous":2},{"severity":"blocking","text":"b","previous":"2"},{"severity":"advisory","text":"c","previous":0}]}')).findings,
    [{ severity: 'blocking', text: 'a', previous: 2 }, { severity: 'blocking', text: 'b' }, { severity: 'advisory', text: 'c' }]);
});

test('executor prompt (D-160): the self-review step is in every build; the answer block only in rework', () => {
  const base: ExecutorVars = { item_id: 1, title: 't', body: 'b', spec: '', spec_path: '', prd_path: '', test_cmd: 'npm test', iteration: 1, failure_output: '', review_findings: '', human_notes: '', resume: false, architecture_doc: 'docs/a.md', artifacts_dir: '/a' };
  const first = buildExecutorPrompt(base);
  assert.match(first, /5\. \*\*Review your own diff\*\*[\s\S]*forbids;\n   - a statement in docs\/a\.md that the diff makes false[\s\S]*\n   For each new behaviour/);
  assert.ok(!first.includes('"answers"'));
  assert.match(buildExecutorPrompt({ ...base, architecture_doc: null }), /forbids;\n   For each new behaviour/);
  assert.match(buildExecutorPrompt({ ...base, iteration: 2, review_findings: '1. fix a' }), /\n1\. fix a\n[\s\S]*\{ "answers": \[/);
});
