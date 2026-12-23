import { test } from 'node:test';
import assert from 'node:assert/strict';
import { humanNotes } from './run-kit.ts';
import { ITEM_TEMPLATES, type Gate } from '../shared/types.ts';
import { buildExecutorPrompt, buildPlannerPrompt, buildReviewerPrompt, parseVerdict, render, NO_VERDICT_FINDING, type ExecutorVars, type ReviewerVars } from './prompts.ts';

const exec: ExecutorVars = {
  item_id: 7, title: 'Do thing', body: 'item body', spec: 'SPEC TEXT', spec_path: 'docs/prd/x/specs/a.md', test_cmd: 'npm test', base_ref: 'origin/main',
  interrupted: false, human_notes: '', failure_output: '', main_moved: '', opinion: '', review_findings: '', sibling_outputs: '', architecture_doc: 'docs/factory/architecture.md', artifacts_dir: '/tmp/art', output_dir: 'docs/factory/artifacts/7-do-thing', spent: '1.25', cap: '8', output: '',
};
const rev: ReviewerVars = { item_id: 1, title: 't', body: 'b', spec: 's', spec_path: 'p', test_cmd: 'npm test', base_ref: 'origin/main', diff: 'DIFF', test_output: 'ok', human_notes: '', sibling_outputs: '', architecture_doc: 'docs/factory/architecture.md', focus: '' };
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

test('executor (D-162): the item, the facts and the meter; no process and no rules', () => {
  const out = buildExecutorPrompt(exec);
  assert.ok(!out.includes('{{'));
  for (const s of ['item body', 'SPEC TEXT', 'docs/prd/x/specs/a.md', '`npm test`', '/tmp/art', 'docs/factory/architecture.md', '`D-7`', 'cost $1.25 so far', 'passes $8']) assert.ok(out.includes(s), s);
  // what the old prompt prescribed is gone
  assert.doesNotMatch(out, /## Process|## Rules|\*\*Do:\*\*|\*\*Do not:\*\*|stopping condition|do not widen scope|Review your own diff|"answers"/);
  for (const s of ['The last attempt', 'second opinion on your work', 'latest second opinion', 'From the human', 'cut off']) assert.ok(!out.includes(s), s);
  // short: the fixed text, without the item and its spec
  assert.ok(words(buildExecutorPrompt({ ...exec, body: '', spec: '', spec_path: '' })) < 200);
});

test('executor: failure output, human notes, an interrupted session and the second opinion appear only when there are any', () => {
  const out = buildExecutorPrompt({ ...exec, failure_output: 'TypeError: x', human_notes: 'use tabs', interrupted: true, opinion: '- x is wrong' });
  assert.match(out, /## The last attempt did not pass\n\n```\nTypeError: x\n```/);
  assert.match(out, /## From the human\n\nuse tabs/);
  assert.ok(out.includes('An earlier session on it was cut off'));
  assert.match(out, /## A second opinion on your work[\s\S]*It has no veto: change what you judge should change, and leave the rest\.\n\n- x is wrong\n/);
});

test('values inserted literally', () => {
  assert.ok(buildExecutorPrompt({ ...exec, body: 'see {{title}}' }).includes('see {{title}}'));
});

test('unknown var throws', () => {
  assert.throws(() => render('{{nope}}', {}), /nope/);
  assert.throws(() => render('{{#nope}}x{{/nope}}', {}), /nope/);
});

test('reviewer (D-162): one opinion for the human, without a veto and without severity rules', () => {
  const out = buildReviewerPrompt(rev);
  assert.ok(!out.includes('{{'));
  for (const s of ['```diff\nDIFF\n```', '`npm test`', 'You have no veto', 'what you change is reverted', '"verdict": "approve" | "changes"']) assert.ok(out.includes(s), s);
  assert.doesNotMatch(out, /Rules for this round|Previous review round|Out of scope|Done when|\(a\)|\(f\)/);
  assert.ok(words(buildReviewerPrompt({ ...rev, body: '', spec: '', spec_path: '', diff: '', test_output: '' })) < 200);
});

test('architecture doc: configured path appears in all three prompts; null omits every reference', () => {
  const plan = { item_id: 1, title: 't', body: 'b', ancestors: '', human_notes: '', sibling_outputs: '', previous_proposal: '', previous_attempt: 0, previous_decision: '', artifacts_dir: '/tmp/art', repositories: '', repository: '' };
  const withDoc = [buildExecutorPrompt({ ...exec, architecture_doc: 'notes/arch.md' }), buildReviewerPrompt({ ...rev, architecture_doc: 'notes/arch.md' }), buildPlannerPrompt({ ...plan, architecture_doc: 'notes/arch.md' })];
  for (const out of withDoc) assert.ok(out.includes('notes/arch.md') && !out.includes('docs/factory/architecture.md') && !/\{\{/.test(out));
  const without = [buildExecutorPrompt({ ...exec, architecture_doc: null }), buildReviewerPrompt({ ...rev, architecture_doc: null }), buildPlannerPrompt({ ...plan, architecture_doc: null })];
  for (const out of without) assert.ok(!/architecture|decision log|D-NN|D-7/i.test(out) && !/\{\{/.test(out));
  assert.ok(without[2].includes('1. Read the code this item touches. Ground the plan in what exists.'));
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

test('executor: a note from a closed learn gate is tagged with its action label', () => {
  const g = { id: 1, run_id: 1, kind: 'learn', node: 'learn_gate', question: 'q', decision: 'reject', note: 'too vague', closed_at: 'x' } as Gate;
  assert.match(buildExecutorPrompt({ ...exec, human_notes: humanNotes([g]) }), /## From the human\n\n- \(learn gate, Cancel item\) too vague/);
});

test('## Finished outputs renders in the executor, reviewer and planner prompts only when non-empty, and says the files are read-only', () => {
  const sib = '- #3 Survey (template research)\n  outputs: /s/outputs/3/ — README.md';
  const plan = { item_id: 1, title: 't', body: 'b', ancestors: '', human_notes: '', architecture_doc: null, previous_proposal: '', previous_attempt: 0, previous_decision: '', artifacts_dir: '/a', repositories: '', repository: '' };
  for (const build of [(v: string) => buildExecutorPrompt({ ...exec, sibling_outputs: v }), (v: string) => buildReviewerPrompt({ ...rev, sibling_outputs: v }), (v: string) => buildPlannerPrompt({ ...plan, sibling_outputs: v })]) {
    assert.match(build(sib), /\n## Finished outputs\n\nThese finished items come before this one: its done siblings and the items it depends on\.[^\n]*you may read these files but not write them\.[^\n]*\n\n- #3 Survey \(template research\)\n  outputs: \/s\/outputs\/3\/ — README\.md\n/);
    assert.doesNotMatch(build(''), /\n## Finished outputs\n/);
  }
  assert.match(buildPlannerPrompt({ ...plan, sibling_outputs: sib }), /existing outputs gets its path/);
  assert.match(buildPlannerPrompt({ ...plan, sibling_outputs: '' }), /must list it/); // the depends_on rule is not conditional
  assert.match(buildExecutorPrompt(exec), /committed instead, in `docs\/factory\/artifacts\/7-do-thing\/`/);
});

test('planner prompt lists the registered repositories and says where a child without repo lands', () => {
  const v = { item_id: 1, title: 't', body: 'b', ancestors: '', human_notes: '', sibling_outputs: '', architecture_doc: null, previous_proposal: '', previous_attempt: 0, previous_decision: '', artifacts_dir: '/a' };
  const none = buildPlannerPrompt({ ...v, repositories: '', repository: '' });
  assert.doesNotMatch(none, /## Repositories/);
  const some = buildPlannerPrompt({ ...v, repositories: '- app: /w/app\n- lib: /w/lib', repository: 'app' });
  assert.match(some, /\n## Repositories\n\nEach child lands in one registered repository:\n\n- app: \/w\/app\n- lib: \/w\/lib\n\n/);
  assert.match(some, /A child without `repo` lands in this item's repository \(`app`\)\./);
  assert.match(buildPlannerPrompt({ ...v, repositories: '- lib: /w/lib', repository: '' }), /lands in this item's repository\./);
});

test('planner prompt lists every template, so a new one cannot be left out of the guidance', () => {
  const plan = buildPlannerPrompt({ item_id: 1, title: 't', body: 'b', ancestors: '', human_notes: '', sibling_outputs: '', architecture_doc: null, previous_proposal: '', previous_attempt: 0, previous_decision: '', artifacts_dir: '/a', repositories: '', repository: '' });
  for (const t of ITEM_TEMPLATES) assert.ok(plan.includes(`\n- \`${t}\`:`), t);
  assert.match(plan, /\n## Composing\n/);
});
