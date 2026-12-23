import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from './db.ts';
import { createBus } from './bus.ts';
import { createStore, type Store } from './store.ts';
import { runSession, type SessionOptions } from './omp.ts';
import * as worktrees from './worktrees.ts';
import { DEFAULT_CONFIG } from '../shared/config.ts';
import { makeRepos } from '../../test/fixtures/git-repos.ts';
import { renderLearnDigest } from './learn.ts';
import { challengeOf, childBody, effectiveConfidence, learnMarkdown, nextStep, parseChallenge, parseLearn, resolveRoutes, routeOf, type Challenge, type ChallengeVerdict, type LearnProposal } from './template-learn.ts';
import { INTERRUPTED, type ChangeContext } from './template-change.ts';
import { RUNNERS } from './engine.ts';
import type { Forge } from './forge.ts';
import type { Gate, NodeRun, Run } from '../shared/types.ts';

const prop = (o: object = {}) => ({
  title: 't', kind: 'convention', audience: 'team', targets: ['docs/x.md'], change: 'do x',
  evidence: [{ kind: 'run', ref: '1' }], confidence: 'high', unknowns: [], ...o,
});
const out = (proposals: unknown[], summary = 's') => '```json\n' + JSON.stringify({ summary, proposals }) + '\n```';
const verdict = (n: number, o: object = {}) => ({ n, verdict: 'support', reasons: ['ok'], missing_evidence: [], confidence: 'high', ...o }) as ChallengeVerdict;
const chOut = (verdicts: unknown[]) => '```json\n' + JSON.stringify({ verdicts }) + '\n```';
/** A challenge that supports every proposal at the proposer's own confidence: routes stay as the proposer's alone would set them. */
const support = (ps: LearnProposal[]): Challenge => ({ verdicts: ps.map((p, i) => verdict(i + 1, { confidence: p.confidence })) });
const resolve = (ps: LearnProposal[], note: string | null) => resolveRoutes(ps, note, support(ps));

// ── parseLearn ──

test('parseLearn: a valid output is normalized from the last fenced block', () => {
  const l = parseLearn(`notes\n\`\`\`json\n{}\n\`\`\`\n${out([prop({ title: ' a ', targets: ['./src/a.ts', './src/a.ts'], evidence: [{ kind: 'source', ref: ' https://x.example/p ', quote: 'q' }], extra: 1 })])}`);
  assert.deepEqual(l, {
    summary: 's',
    proposals: [{ title: 'a', kind: 'convention', audience: 'team', targets: ['./src/a.ts'], change: 'do x', evidence: [{ kind: 'source', ref: 'https://x.example/p', quote: 'q' }], confidence: 'high', unknowns: [] }],
  });
  assert.equal(parseLearn(`here: ${JSON.stringify({ summary: '', proposals: [prop({ audience: 'me', targets: [] })] })}`).proposals.length, 1); // unfenced
});

test('parseLearn: rejects each rule', () => {
  const rejects: [unknown[], RegExp][] = [
    [[], /proposals must be a non-empty array/],
    [[prop({ title: ' ' })], /title must be a non-empty string/],
    [[prop({ change: '' })], /change must be a non-empty string/],
    [[prop({ evidence: [] })], /evidence must be a non-empty array/],
    [[prop({ evidence: undefined })], /evidence must be a non-empty array/],
    [[prop({ kind: 'vibe' })], /unknown kind/],
    [[prop({ audience: 'everyone' })], /unknown audience/],
    [[prop({ confidence: 'sure' })], /unknown confidence/],
    [[prop({ unknowns: undefined })], /unknowns must be an array/],
    [[prop({ unknowns: [1] })], /unknowns must be an array/],
    [[prop({ targets: '/etc/passwd' })], /targets must be an array/],
    [[prop({ targets: ['/etc/passwd'] })], /is absolute/],
    [[prop({ targets: ['C:\\x.md'] })], /is absolute/],
    [[prop({ targets: ['C:notes.md'] })], /is drive-relative/],
    [[prop({ targets: ['docs/a\0.md'] })], /contains a NUL byte/],
    [[prop({ targets: ['docs/../../x'] })], /contains \.\./],
    [[prop({ targets: ['.factory/config.json'] })], /under \.factory/],
    [[prop({ targets: ['./.factory/learnings.local.md'] })], /under \.factory/],
    [[prop({ targets: [''] })], /is empty/],
    [[prop({ evidence: [{ kind: 'vibe', ref: '1' }] })], /evidence 1: unknown kind/],
    [[prop({ evidence: [{ kind: 'run', ref: '' }] })], /ref must be a non-empty string/],
    [[prop({ evidence: [{ kind: 'run', ref: '1', quote: 2 }] })], /quote must be a string/],
    [[prop({ evidence: [{ kind: 'source', ref: 'file:///etc/passwd' }] })], /http\(s\) URL/],
    [[prop({ evidence: [{ kind: 'source', ref: 'not a url' }] })], /http\(s\) URL/],
    [[prop(), 'x'], /proposal 2 is not an object/],
  ];
  for (const [ps, re] of rejects) assert.throws(() => parseLearn(out(ps)), re, JSON.stringify(ps));
  assert.throws(() => parseLearn('```json\n{"proposals":[]}\n```'), /summary must be a string/);
  assert.throws(() => parseLearn('```json\n[1]\n```'), /not a JSON object/);
  assert.throws(() => parseLearn('nothing here'), /no parseable JSON/);
});

test('parseLearn ignores a project field on a non-project kind', () => {
  const l = parseLearn(out([prop({ project: proj() })]));
  assert.equal(l.proposals[0].project, undefined);
});

const proj = (o: object = {}) => ({ key: 'ABC', name: 'Alpha', item_ids: [3, 4, 5], ...o });
const projectProp = (o: object = {}) => ({
  title: 'Alpha project', kind: 'project', change: 'these share a scope', evidence: [{ kind: 'item', ref: '3' }], confidence: 'high', unknowns: [],
  project: proj(), ...o,
});

test('parseLearn: project proposals', () => {
  // audience is forced to team, targets default to none, item ids are deduplicated
  const [p] = parseLearn(out([projectProp({ audience: 'me', project: proj({ name: ' Alpha ', description: 'd', item_ids: [3, 3, 4] }) })])).proposals;
  assert.deepEqual([p.kind, p.audience, p.targets, p.project], ['project', 'team', [], { key: 'ABC', name: 'Alpha', description: 'd', item_ids: [3, 4] }]);
  const rejects: [unknown[], RegExp][] = [
    [[projectProp({ project: undefined })], /project must be an object/],
    [[projectProp({ project: proj({ key: 'abc' }) })], /project key must match/],
    [[projectProp({ project: proj({ key: 'A' }) })], /project key must match/],
    [[projectProp({ project: proj({ key: 'ABCDEFGHIJK' }) })], /project key must match/],
    [[projectProp({ project: proj({ key: '1AB' }) })], /project key must match/],
    [[projectProp({ project: proj({ name: ' ' }) })], /project name must be a non-empty string/],
    [[projectProp({ project: proj({ description: 1 }) })], /project description must be a string/],
    [[projectProp({ project: proj({ item_ids: [] }) })], /item_ids must be a non-empty array/],
    [[projectProp({ project: proj({ item_ids: undefined }) })], /item_ids must be a non-empty array/],
    [[projectProp({ project: proj({ item_ids: ['3'] }) })], /item_ids must be a non-empty array/],
    [[projectProp({ project: proj({ item_ids: [0] }) })], /item_ids must be a non-empty array/],
    [[projectProp({ project: proj({ item_ids: [1.5] }) })], /item_ids must be a non-empty array/],
    [[projectProp({ evidence: [] })], /evidence must be a non-empty array/],
    [[projectProp(), projectProp({ title: 'again' })], /same project key/],
  ];
  for (const [ps, re] of rejects) assert.throws(() => parseLearn(out(ps)), re, JSON.stringify(ps));
});

// ── routes ──

const P = (o: Partial<LearnProposal> = {}) => prop(o) as LearnProposal;

test('routeOf: low → ask; me → personal; team with targets → committed; else ask', () => {
  const rows: [Partial<LearnProposal>, string][] = [
    [{ confidence: 'low', audience: 'me' }, 'ask'],
    [{ confidence: 'low', audience: 'team' }, 'ask'],
    [{ confidence: 'medium', audience: 'me', targets: [] }, 'personal'],
    [{ confidence: 'high', audience: 'me' }, 'personal'],
    [{ confidence: 'high', audience: 'team' }, 'committed'],
    [{ confidence: 'medium', audience: 'team', targets: [] }, 'ask'],
  ];
  for (const [o, route] of rows) assert.equal(routeOf(P(o)), route, JSON.stringify(o));
  const project = (confidence: string) => parseLearn(out([projectProp({ confidence })])).proposals[0];
  assert.deepEqual([project('high'), project('medium'), project('low')].map((p) => routeOf(p)), ['committed', 'committed', 'ask']);
});

test('resolveRoutes: a project proposal commits without targets, may be skipped, never goes personal', () => {
  const ps = parseLearn(out([projectProp({ confidence: 'low' })])).proposals;
  assert.deepEqual(resolve(ps, 'route 1 committed'), ['committed']);
  assert.deepEqual(resolve(ps, 'route 1 skip'), ['skip']);
  assert.throws(() => resolve(ps, 'route 1 personal'), (e: Error & { code: string }) => e.code === 'bad_request' && /is a project/.test(e.message));
  assert.throws(() => resolve(ps, null), (e: Error & { code: string }) => e.code === 'unresolved_route');
  // D-131 before D-132: a refuted project is skipped by default, whatever its confidence
  const high = parseLearn(out([projectProp({})])).proposals;
  assert.deepEqual(resolveRoutes(high, null, support(high)), ['committed']);
  assert.deepEqual(resolveRoutes(high, null, { verdicts: [verdict(1, { verdict: 'refute' })] }), ['skip']);
});

test('resolveRoutes: note lines override, case-insensitive, last wins, other lines are free text; errors', () => {
  const ps = [P(), P({ audience: 'me' }), P({ confidence: 'low' }), P({ targets: [] })];
  assert.deepEqual(resolve(ps, 'looks good\n  ROUTE 3 Committed\nroute #4 personal\nroute 1 skip\nroute 1 personal\nroute 2 maybe'),
    ['personal', 'personal', 'committed', 'personal']);
  assert.throws(() => resolve(ps, null), (e: Error & { code: string }) => e.code === 'unresolved_route' && /proposal 3, 4/.test(e.message));
  assert.throws(() => resolve(ps, 'route 3 skip'), (e: Error & { code: string }) => e.code === 'unresolved_route' && /proposal 4\b/.test(e.message));
  assert.throws(() => resolve(ps, 'route 3 skip\nroute 4 committed'), (e: Error & { code: string }) => e.code === 'bad_request' && /proposal 4 has no targets/.test(e.message));
  for (const n of ['0', '5', 'x', '1.5']) {
    assert.throws(() => resolve(ps, `route ${n} skip\nroute 3 skip\nroute 4 skip`), (e: Error & { code: string }) => e.code === 'bad_request' && /no proposal/.test(e.message), n);
  }
  assert.deepEqual(resolve([P()], ''), ['committed']);
});

test('routeOf: refute → skip; the lower confidence decides ask; a refute outranks low', () => {
  const v = (kind: string, confidence: string) => verdict(1, { verdict: kind, confidence });
  assert.equal(routeOf(P(), v('refute', 'high')), 'skip');
  assert.equal(routeOf(P({ confidence: 'low' }), v('refute', 'low')), 'skip');
  assert.equal(routeOf(P({ audience: 'me' }), v('refute', 'high')), 'skip');
  assert.equal(routeOf(P(), v('weaken', 'low')), 'ask'); // challenger lower than proposer
  assert.equal(routeOf(P({ confidence: 'low' }), v('support', 'high')), 'ask'); // proposer lower than challenger
  assert.equal(routeOf(P({ audience: 'me' }), v('support', 'low')), 'ask');
  assert.equal(routeOf(P({ confidence: 'medium' }), v('weaken', 'high')), 'committed');
  assert.equal(routeOf(P({ audience: 'me' }), v('support', 'medium')), 'personal');
  assert.equal(effectiveConfidence(P({ confidence: 'high' }), v('support', 'medium')), 'medium');
  assert.equal(effectiveConfidence(P({ confidence: 'low' }), v('support', 'high')), 'low');
});

test('resolveRoutes: a refute skips by default, a route line overrides it; a downgrade to low turns committed into ask', () => {
  const ps = [P(), P(), P()];
  const ch: Challenge = { verdicts: [verdict(1, { verdict: 'refute' }), verdict(2, { confidence: 'low' }), verdict(3)] };
  assert.throws(() => resolveRoutes(ps, null, ch), (e: Error & { code: string }) => e.code === 'unresolved_route' && /proposal 2\b/.test(e.message));
  assert.deepEqual(resolveRoutes(ps, 'route 2 personal', ch), ['skip', 'personal', 'committed']);
  assert.deepEqual(resolveRoutes(ps, 'route 1 committed\nroute 2 skip', ch), ['committed', 'skip', 'committed']);
});

test('parseChallenge: accepts one verdict per proposal, sorted by n; rejects each rule', () => {
  const r = verdict(2, { verdict: 'refute', reasons: ['r'], missing_evidence: ['m'], confidence: 'low' });
  assert.deepEqual(parseChallenge(`prose\n${chOut([r, verdict(1), { ...verdict(3), extra: 1 }])}`, 3), { verdicts: [verdict(1), r, verdict(3)] });
  assert.equal(parseChallenge(JSON.stringify({ verdicts: [verdict(1)] }), 1).verdicts.length, 1); // unfenced
  const rejects: [unknown[], number, RegExp][] = [
    [[], 1, /missing verdict for proposal 1/],
    [[verdict(1)], 2, /missing verdict for proposal 2/],
    [[verdict(1), verdict(1)], 2, /duplicate verdict for proposal 1/],
    [[verdict(1), verdict(3)], 2, /n must be a proposal number 1-2/],
    [[verdict(0)], 1, /n must be a proposal number/],
    [[{ ...verdict(1), n: 1.5 }], 1, /n must be a proposal number/],
    [[{ ...verdict(1), n: '1' }], 1, /n must be a proposal number/],
    [[verdict(1, { verdict: 'maybe' })], 1, /unknown verdict/],
    [[verdict(1, { reasons: 'because' })], 1, /reasons must be an array of strings/],
    [[verdict(1, { reasons: [1] })], 1, /reasons must be an array of strings/],
    [[verdict(1, { missing_evidence: undefined })], 1, /missing_evidence must be an array of strings/],
    [[verdict(1, { confidence: 'sure' })], 1, /unknown confidence/],
    [[1], 1, /verdict 1 is not an object/],
  ];
  for (const [vs, n, re] of rejects) assert.throws(() => parseChallenge(chOut(vs), n), re, JSON.stringify(vs));
  assert.throws(() => parseChallenge('```json\n{"verdicts":{}}\n```', 1), /verdicts must be an array/);
  assert.throws(() => parseChallenge('```json\n[1]\n```', 1), /challenge: not a JSON object/);
  assert.throws(() => parseChallenge('nothing here', 1), /challenge: no parseable JSON/);
});

// ── learnMarkdown ──

test('learnMarkdown: route, confidence, unknowns, targets, change, evidence, challenge; unknown refs are marked', () => {
  const l = {
    summary: 'SUM',
    proposals: [
      P({ title: 'one', unknowns: [], evidence: [{ kind: 'run', ref: '1' }, { kind: 'item', ref: '#9' }, { kind: 'gate', ref: 'abc' }, { kind: 'source', ref: 'https://x.example', quote: 'a\nb' }] }),
      P({ title: 'two', confidence: 'low', targets: [], unknowns: ['why', 'when'], change: 'line one\n\nline two' }),
      P({ title: 'three' }),
    ],
  };
  const ch: Challenge = { verdicts: [
    verdict(1, { verdict: 'weaken', reasons: ['one thing', 'another\nthing'], missing_evidence: ['run 4 retro'], confidence: 'medium' }),
    verdict(2, { confidence: 'low', reasons: [] }),
    verdict(3, { verdict: 'refute', reasons: ['contradicted by gate 5'] }),
  ] };
  const md = learnMarkdown(l, ch, (kind, id) => kind === 'run' && id === 1);
  assert.match(md, /^SUM\n\n1\. \*\*one\*\* \(route: committed, confidence: high, kind: convention, audience: team\)\n\n {3}Unknowns: none stated\n\n {3}Targets: `docs\/x\.md`\n\n {3}do x\n\n {3}Evidence:\n {3}- run 1\n {3}- item #9 \(not found\)\n {3}- gate abc \(not found\)\n {3}- source https:\/\/x\.example: "a b"\n\n {3}Challenge: \*\*weaken\*\*\n {3}Reasons: one thing; another thing\n {3}Missing evidence: run 4 retro\n {3}Confidence: proposer high, challenger medium — \*\*differs\*\* \(effective: medium\)\n/);
  assert.match(md, /2\. \*\*two\*\* \(route: ask, confidence: low[^\n]*\n\n {3}Unknowns: why; when\n\n {3}Targets: none\n\n {3}line one\n\n {3}line two\n[\s\S]*? {3}Reasons: none\n {3}Missing evidence: none\n {3}Confidence: proposer low, challenger low\n/);
  assert.match(md, /3\. \*\*three\*\* \(route: skip, confidence: high[^\n]*\n[\s\S]*Challenge: \*\*refute\*\*\n {3}Reasons: contradicted by gate 5\n/);
  assert.equal(md.match(/differs/g)!.length, 1); // only proposal 1's confidences differ
  assert.match(md, /---\n\nRoutes: [\s\S]*`route <n> committed\|personal\|skip`/);
});

test('learnMarkdown: a project proposal shows its key, name and items with titles', () => {
  const l = parseLearn(out([projectProp({ project: proj({ description: 'the a thing', item_ids: [3, 9] }) })]));
  const md = learnMarkdown(l, support(l.proposals), () => true, (id) => (id === 3 ? 'Fix\nlogin' : undefined));
  assert.match(md, /1\. \*\*Alpha project\*\* \(route: committed, confidence: high, kind: project, audience: team\)/);
  assert.match(md, / {3}Project: `ABC` Alpha: the a thing\n\n {3}Items:\n {3}- #3 Fix login\n {3}- #9 \(not found\)\n/);
  assert.doesNotMatch(md, /Targets:/);
});

test('childBody: without an architecture doc the decision goes to a new ADR', () => {
  assert.match(childBody(P({ title: 'Use Foo: always!' }), null), /record the decision in a new `docs\/adr\/NNNN-use-foo-always\.md` \(NNNN: the next free number\)/);
});

// ── nextStep ──

test('nextStep: propose → gate → decision; cost cap; interrupted rows', () => {
  const cfg = structuredClone(DEFAULT_CONFIG);
  const run = { id: 1, item_id: 1, status: 'running' } as Run;
  const nr = (id: number, node: string, status: NodeRun['status'], output: string | null = null) => ({ id, node, status, output, iteration: 1 }) as NodeRun;
  const gate = (id: number, node: string, kind: string, decision: Gate['decision'] = null, question = 'q') =>
    ({ id, node, kind, question, decision, closed_at: decision ? 'x' : null }) as Gate;
  const step = (nodeRuns: NodeRun[], gates: Gate[] = [], itemCost = 0, r = run) =>
    nextStep({ run: r, nodeRuns, gates, retro: false, config: cfg, itemCost, tier: null, approvedSpend: 0 });
  const done = nr(1, 'propose', 'completed', '{"digest":"d"}');
  const legacy = nr(1, 'propose', 'completed', '{}'); // from before the challenge existed: no digest
  const ch = nr(2, 'challenge', 'completed', '{}');
  assert.deepEqual(step([]), { kind: 'propose' });
  const cap = cfg.caps.itemCostUsd.standard;
  assert.deepEqual(step([], [], cap), { kind: 'open_cost_gate', node: 'propose', spent: cap, cap });
  assert.deepEqual(step([done]), { kind: 'challenge' });
  assert.deepEqual(step([done], [], cap), { kind: 'open_cost_gate', node: 'challenge', spent: cap, cap });
  const cg = gate(9, 'challenge', 'failure', 'approve', `Item #1 has spent $${cap} (cap $${cap}).`);
  assert.deepEqual(nextStep({ run, nodeRuns: [done], gates: [cg], retro: false, config: cfg, itemCost: cap, tier: null, approvedSpend: cap }), { kind: 'challenge' });
  assert.deepEqual(step([done, ch]), { kind: 'open_learn_gate' });
  assert.deepEqual(step([done, ch], [], cap), { kind: 'open_learn_gate' }); // the gate is not a session: no cost gate
  const lg = nr(3, 'learn_gate', 'running');
  assert.deepEqual(step([done, ch, lg]), { kind: 'open_learn_gate', row: lg });
  assert.deepEqual(step([done, ch, lg], [gate(3, 'learn_gate', 'learn')]), { kind: 'wait' });
  assert.deepEqual(step([done, ch, lg], [gate(3, 'learn_gate', 'learn', 'approve')]), { kind: 'approve' });
  assert.deepEqual(step([done, ch, lg], [gate(3, 'learn_gate', 'learn', 'reject')]), { kind: 'reject' });
  assert.deepEqual(step([done, ch, lg], [gate(3, 'learn_gate', 'learn', 'approve')], 0, { ...run, status: 'completed' }), { kind: 'retro' });
  // A learn gate opened before the challenge existed keeps its routing; a new one needs the challenge first.
  assert.deepEqual(step([done, lg], [gate(3, 'learn_gate', 'learn')]), { kind: 'wait' });
  assert.deepEqual(step([done, lg], [gate(3, 'learn_gate', 'learn', 'approve')]), { kind: 'approve' });
  assert.deepEqual(step([done, lg], [gate(3, 'learn_gate', 'learn', 'reject')]), { kind: 'reject' });
  // Proposals without recorded provenance are regenerated before they are challenged; an opened gate is not.
  assert.deepEqual(step([legacy]), { kind: 'propose', iteration: 2 });
  assert.deepEqual(step([legacy], [], cap), { kind: 'open_cost_gate', node: 'propose', spent: cap, cap });
  assert.deepEqual(step([legacy, lg], [gate(3, 'learn_gate', 'learn')]), { kind: 'wait' });
  assert.deepEqual(step([legacy, lg], [gate(3, 'learn_gate', 'learn', 'approve')]), { kind: 'approve' });
  const again = nr(4, 'propose', 'completed', '{"digest":"d"}');
  assert.deepEqual(step([legacy, again]), { kind: 'challenge' });
  const ip = nr(1, 'propose', 'failed', INTERRUPTED);
  assert.deepEqual(step([ip]), { kind: 'propose', row: ip });
  const ic = nr(2, 'challenge', 'failed', INTERRUPTED);
  assert.deepEqual(step([done, ic]), { kind: 'challenge', row: ic });
  const ig = nr(3, 'learn_gate', 'failed', INTERRUPTED);
  assert.deepEqual(step([done, ch, ig]), { kind: 'revive', row: ig });
  // An interrupted learn_gate row with no gate is not revived before the challenge has completed.
  assert.deepEqual(step([done, ig]), { kind: 'challenge' });
  assert.deepEqual(step([legacy, ig]), { kind: 'propose', iteration: 2 });
  assert.deepEqual(step([done, ic, nr(5, 'learn_gate', 'failed', INTERRUPTED)]), { kind: 'challenge', row: ic });
  assert.deepEqual(step([done, ig], [gate(3, 'learn_gate', 'learn')]), { kind: 'revive', row: ig }); // an opened gate is
  assert.deepEqual(step([ip], [gate(3, 'propose', 'failure', 'reject', 'Item #1 has spent $2 (cap $2).')]), { kind: 'stop' });
});

// ── renderLearnDigest ──

function terminalRun(store: Store, title: string, note: string) {
  const item = store.createItem({ title, tier: 'light' });
  const run = store.createRun({ item_id: item.id, template: 'change' });
  store.transitionRun(run.id, 'pending', 'running');
  const g = store.openGate({ run_id: run.id, node: 'merge_gate', kind: 'merge', question: 'q' });
  store.decideGate(g.id, 'reject', note);
  store.transitionRun(run.id, 'running', 'failed');
  store.recordRetro({ run_id: run.id, failures: ['test #1: exit 1'], findings: ['rename x'], rework_count: 2, cost_usd: 1.5, duration_s: 61, notes: '' });
  return { item, run, gate: g };
}

test('renderLearnDigest: the last `limit` terminal runs, newest first, with retro and gate notes; long fields truncated', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = createStore(db, createBus());
  assert.equal(renderLearnDigest(store, { limit: 2 }), '(no terminal runs yet)');
  terminalRun(store, 'oldest', 'n0');
  const a = terminalRun(store, 'middle', 'x'.repeat(2000));
  const b = terminalRun(store, 'newest', 'keep tests small');
  store.createRun({ item_id: b.item.id, template: 'change' }); // pending: not terminal
  const d = renderLearnDigest(store, { limit: 2 });
  assert.doesNotMatch(d.split('### Open items')[0], /oldest/);
  assert.ok(d.indexOf('newest') < d.indexOf('middle'));
  assert.match(d, new RegExp(`### run ${b.run.id}: item #${b.item.id} newest\n- template: change, tier: light, attempt: 1, status: failed\n- retro: rework 2, cost \\$1\\.50, duration 61s\n- failure: test #1: exit 1\n- finding: rename x\n- gate ${b.gate.id} \\(merge, node merge_gate\\): reject; note: keep tests small`));
  assert.match(d, new RegExp(`gate ${a.gate.id} [^\n]*: x{500}… \\[truncated\\]\n`));
});

test('renderLearnDigest: lists projects with counts and open items without a project', (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const store = createStore(db, createBus());
  assert.equal(renderLearnDigest(store, { limit: 5 }), '(no terminal runs yet)');
  store.createProject({ key: 'ABC', name: 'Alpha', description: 'the a thing' });
  store.createProject({ key: 'EMPTY', name: 'Empty' });
  const epic = store.createItem({ title: 'epic', type: 'epic' });
  const kid = store.createItem({ title: 'kid', parent_id: epic.id });
  const inP = store.createItem({ title: 'in project', project_key: 'ABC' });
  const closed = store.createItem({ title: 'closed' });
  store.transitionItem(closed.id, 'draft', 'cancelled');
  const d = renderLearnDigest(store, { limit: 5 });
  assert.match(d, /### Existing projects\n- ABC: Alpha — the a thing \(1 items: [a-z]+ 1\)\n- EMPTY: Empty \(0 items\)\n\n### Open items without a project\n/);
  assert.match(d, new RegExp(`- #${epic.id} \\[epic\\] epic\n- #${kid.id} \\[[a-z]+\\] kid \\(parent #${epic.id}\\)$`));
  assert.doesNotMatch(d, new RegExp(`#${inP.id} |#${closed.id} `));
  for (let n = 0; n < 205; n++) store.createItem({ title: `bulk ${n}` });
  const last = store.listItems().at(-1)!;
  assert.match(renderLearnDigest(store, { limit: 5 }), new RegExp(`- #${last.id} \\[[a-z]+\\] bulk 204$`));
});

// ── runLearn against a real store, worktree and fake-omp ──

const fakeOmp = join(import.meta.dirname, '../../test/fakes/fake-omp.ts');
const config = { ...structuredClone(DEFAULT_CONFIG), defaultTestCmd: 'true' };
const proposals = out([
  prop({ title: 'Keep tests small', targets: ['docs/testing.md'], evidence: [{ kind: 'run', ref: '1', quote: 'keep tests small' }, { kind: 'source', ref: 'https://martinfowler.com/x' }] }),
  prop({ title: 'I like terse notes', audience: 'me', targets: [], kind: 'preference', change: 'Write terse notes.' }),
  prop({ title: 'Maybe', confidence: 'low' }),
  prop({ title: 'Untargeted', targets: [], confidence: 'medium', change: 'Prefer x.' }),
], 'two things');

function setup(t: TestContext, text = proposals, ignore = true, challenge?: string) {
  const repos = makeRepos();
  if (ignore) appendFileSync(join(repos.root, '.git', 'info', 'exclude'), '.factory/*.local.*\n');
  const db = openDb(join(repos.dir, 'f.db'));
  const store = createStore(db, createBus());
  t.after(() => { db.close(); rmSync(repos.dir, { recursive: true, force: true }); });
  terminalRun(store, 'earlier', 'keep tests small');
  const item = store.createItem({ title: 'retro', body: 'Why so much rework?', template: 'learn', status: 'active' });
  const prompts: string[] = [];
  const models: string[] = [];
  let stopped = false;
  const wt = worktrees.createWorktree(repos.root, join(repos.dir, 'worktrees'), { itemId: item.id, attempt: 1, base: 'origin/main' });
  const run = store.createRun({ item_id: item.id, template: 'learn', attempt: 1 });
  store.updateRun(run.id, { branch: wt.branch, worktree: wt.path });
  store.transitionRun(run.id, 'pending', 'running');
  const ctx: ChangeContext = {
    runId: run.id, stopped: () => stopped, store, bus: createBus(), config,
    paths: { root: repos.root, packageDir: join(repos.root, 'factory'), sessionsDir: join(repos.dir, 'sessions'), artifactsDir: join(repos.dir, 'artifacts'), stateDir: join(repos.dir, 'state') },
    worktrees, forge: {} as Forge, forgeOf: () => undefined,
    runSession: (prompt: string, opts: SessionOptions) => {
      models.push(opts.model);
      prompts.push(prompt);
      const reply = prompt.startsWith('# Challenge the learner') ? challenge ?? chOut(support(parseLearn(text).proposals).verdicts) : text;
      return runSession(prompt, { ...opts, command: ['env', 'FAKE_OMP_SCENARIO=complete', `FAKE_OMP_TEXT=${reply}`, process.execPath, fakeOmp], graceMs: { ready: 2000, exit: 500, abort: 500 } });
    },
  };
  const personal = join(repos.root, '.factory', 'learnings.local.md');
  return {
    repos, store, item, wt, ctx, runId: run.id, prompts, models, personal, run: () => RUNNERS.learn(ctx), stop: (v: boolean) => { stopped = v; },
    gate: () => store.listGates({ run_id: run.id })[0],
    decide: (decision: 'approve' | 'reject', note?: string) => store.decideGate(store.listGates({ run_id: run.id, open: true })[0].id, decision, note),
  };
}

test('approve: committed children only, personal blocks appended once across a relaunch', async (t) => {
  const f = setup(t);
  await f.run();
  assert.match(f.prompts[0], /## Question\n\nWhy so much rework\?/);
  assert.match(f.prompts[0], /note: keep tests small/);
  assert.match(f.prompts[0], /docs\/factory\/architecture\.md/);
  assert.equal(f.store.getRun(f.runId).status, 'paused');
  assert.equal(f.store.getItem(f.item.id).status, 'blocked');
  const g = f.gate();
  assert.equal(g.kind, 'learn');
  assert.equal(g.question, `Apply learnings for #${f.item.id} retro (4 proposals)?`);
  assert.match(g.recommendation!, /^two things\n\n1\. \*\*Keep tests small\*\* \(route: committed/);
  assert.match(g.recommendation!, /- run 1: "keep tests small"\n/); // run 1 exists (the earlier run)
  assert.match(g.recommendation!, /3\. \*\*Maybe\*\* \(route: ask/);

  // A crash between the personal append and the outcome transaction: the stop leaves the run paused behind its closed gate.
  const batch = f.store.createItemsBatch;
  f.store.createItemsBatch = () => { f.stop(true); throw new Error('crash'); };
  f.decide('approve', 'thanks\nroute 3 skip\nroute 4 personal');
  await f.run();
  assert.equal(f.store.getRun(f.runId).status, 'paused');
  assert.equal(f.store.getChildren(f.item.id).length, 0);
  const once = readFileSync(f.personal, 'utf8');
  assert.equal(once.match(/<!-- factory-learning /g)!.length, 2);
  assert.match(once, new RegExp(`^<!-- factory-learning gate=${g.id} n=2 -->\n## I like terse notes\n\nWrite terse notes\\.\n\nEvidence: run 1\n<!-- /factory-learning gate=${g.id} n=2 -->\n\n<!-- factory-learning gate=${g.id} n=4 -->\n## Untargeted\n\nPrefer x\\.\n\nEvidence: run 1\n<!-- /factory-learning gate=${g.id} n=4 -->\n$`));
  // The file is the user's: a block they cut short and notes they added stay; the relaunch adds the missing block after them and nothing else.
  truncateSync(f.personal, once.indexOf('Prefer x'));
  appendFileSync(f.personal, 'my own note\n');
  const edited = readFileSync(f.personal, 'utf8');

  f.store.createItemsBatch = batch;
  f.stop(false);
  await f.run(); // relaunch, as recovery does for a paused run with a closed gate
  const again = readFileSync(f.personal, 'utf8');
  assert.equal(again, `${edited}\n${once.slice(once.indexOf(`<!-- factory-learning gate=${g.id} n=4 -->`))}`);
  assert.equal(again.split(`<!-- factory-learning gate=${g.id} n=2 -->`).length, 2); // the complete block is not written twice
  const kids = f.store.getChildren(f.item.id);
  assert.deepEqual(kids.map((k) => [k.title, k.status, k.template, k.tier, k.type]), [['Learn: Keep tests small', 'ready', 'change', 'standard', 'learning']]);
  assert.match(kids[0].body, /^\*\*Do:\*\* Apply this change to `docs\/testing\.md`, and record the decision as a new D-NN entry in `docs\/factory\/architecture\.md`, citing the evidence below\.\n\ndo x\n\nEvidence:\n\n- run 1: "keep tests small"\n- source https:\/\/martinfowler\.com\/x\n\n\*\*Out of scope:\*\* files outside the targets/);
  assert.match(kids[0].body, /\*\*Done when:\*\* the default test command passes\.$/);
  assert.deepEqual(f.store.getDeps(kids[0].id), []);
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.equal(f.store.getRun(f.runId).status, 'completed');
  assert.ok(f.store.getRetro(f.runId));
  assert.equal(f.store.listNodeRuns(f.runId).find((n) => n.node === 'learn_gate')!.status, 'completed');
  assert.ok(!existsSync(f.wt.path));
});

test('approve with no committed proposal: item done', async (t) => {
  const f = setup(t, out([prop({ audience: 'me', targets: [] })]));
  await f.run();
  f.decide('approve');
  await f.run();
  assert.equal(f.store.getItem(f.item.id).status, 'done');
  assert.equal(f.store.getRun(f.runId).status, 'completed');
  assert.equal(f.store.getChildren(f.item.id).length, 0);
  assert.match(readFileSync(f.personal, 'utf8'), /n=1 -->/);
});

test('reject writes nothing', async (t) => {
  const f = setup(t);
  await f.run();
  f.decide('reject', 'route 1 personal');
  await f.run();
  assert.equal(f.store.getRun(f.runId).status, 'cancelled');
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.ok(f.store.getRetro(f.runId));
  assert.equal(f.store.getChildren(f.item.id).length, 0);
  assert.equal(existsSync(f.personal), false);
  assert.ok(!existsSync(f.wt.path));
});

// Ids: 1 earlier run's item, 2 the learn item; items 3-6 are made by `projectFixture`.
const projectText = out([
  projectProp({ project: proj({ item_ids: [3, 4, 5, 99] }) }),
  projectProp({ title: 'Beta project', project: proj({ key: 'BETA', name: 'Beta', item_ids: [6, 3] }), evidence: [{ kind: 'item', ref: '6' }] }),
]);

function projectFixture(t: TestContext) {
  const f = setup(t, projectText);
  f.store.createProject({ key: 'OLD', name: 'Old' });
  f.store.createItem({ title: 'three' });
  f.store.createItem({ title: 'four', project_key: 'OLD' });
  f.store.createItem({ title: 'five' });
  f.store.createItem({ title: 'six' });
  return f;
}

test('approve: a project proposal creates the project and assigns only unassigned items, with per-project seqs; no child item', async (t) => {
  const f = projectFixture(t);
  await f.run();
  assert.match(f.gate().recommendation!, /Project: `ABC` Alpha\n\n {3}Items:\n {3}- #3 three\n {3}- #4 four\n {3}- #5 five\n {3}- #99 \(not found\)\n/);
  f.decide('approve');
  await f.run();
  const at = (id: number) => { const i = f.store.getItem(id); return [i.project_key, i.project_seq]; };
  assert.deepEqual([3, 4, 5, 6].map(at), [['ABC', 1], ['OLD', 1], ['ABC', 2], ['BETA', 1]]);
  assert.deepEqual(f.store.listProjects().map((p) => [p.key, p.name, p.last_seq]), [['ABC', 'Alpha', 2], ['BETA', 'Beta', 1], ['OLD', 'Old', 1]]);
  assert.equal(f.store.getChildren(f.item.id).length, 0);
  assert.equal(f.store.getItem(f.item.id).status, 'done');
  assert.equal(f.store.getRun(f.runId).status, 'completed');
  assert.equal(f.store.getRetro(f.runId)!.notes, 'project ABC: assigned #3, #5; skipped #4 (already in OLD), #99 (not found)\nproject BETA: assigned #6; skipped #3 (already in ABC)');
});

test('approve: a key taken after the gate closed is skipped; the run still completes', async (t) => {
  const f = projectFixture(t);
  await f.run();
  f.decide('approve', 'route 2 skip');
  f.store.createProject({ key: 'ABC', name: 'Late' });
  await f.run();
  assert.equal(f.store.getRun(f.runId).status, 'completed');
  assert.equal(f.store.getItem(f.item.id).status, 'done');
  assert.equal(f.store.getItem(3).project_key, null);
  assert.match(f.store.getRetro(f.runId)!.notes, /^project ABC: skipped, the key already exists/);
});

test('approve: a skipped project proposal creates nothing; reject creates nothing', async (t) => {
  const f = projectFixture(t);
  await f.run();
  f.decide('approve', 'route 1 skip\nroute 2 skip');
  await f.run();
  assert.deepEqual(f.store.listProjects().map((p) => p.key), ['OLD']);
  assert.equal(f.store.getItem(3).project_key, null);

  const g = projectFixture(t);
  await g.run();
  g.decide('reject');
  await g.run();
  assert.deepEqual(g.store.listProjects().map((p) => p.key), ['OLD']);
  assert.deepEqual([3, 5, 6].map((id) => g.store.getItem(id).project_key), [null, null, null]);
  assert.equal(g.store.getRun(g.runId).status, 'cancelled');
});

test('a personal file git does not ignore fails the node; nothing is written', async (t) => {
  const f = setup(t, proposals, false);
  await f.run();
  f.decide('approve', 'route 3 skip\nroute 4 skip');
  await f.run();
  assert.equal(f.store.getRun(f.runId).status, 'failed');
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.equal(f.store.listNodeRuns(f.runId).find((n) => n.node === 'learn_gate')!.status, 'failed');
  assert.match(f.store.getRetro(f.runId)!.notes, /^node learn_gate errored: \.factory\/learnings\.local\.md is not ignored by git/);
  assert.equal(existsSync(f.personal), false);
  assert.equal(f.store.getChildren(f.item.id).length, 0);
});

test('a symlinked personal file fails the node; its target is untouched', async (t) => {
  const f = setup(t);
  await f.run();
  mkdirSync(join(f.repos.root, '.factory'), { recursive: true });
  symlinkSync(join(f.repos.root, 'README.md'), f.personal);
  f.decide('approve', 'route 3 skip\nroute 4 skip');
  await f.run();
  assert.equal(f.store.getRun(f.runId).status, 'failed');
  assert.match(f.store.getRetro(f.runId)!.notes, /learnings\.local\.md is a symlink; refusing/);
  assert.equal(readFileSync(join(f.repos.root, 'README.md'), 'utf8'), '# test\n');
  assert.equal(f.store.getChildren(f.item.id).length, 0);
});

test('a personal file hard-linked to another file is replaced, not written through; other content and the mode survive', async (t) => {
  const f = setup(t);
  await f.run();
  mkdirSync(join(f.repos.root, '.factory'), { recursive: true });
  linkSync(join(f.repos.root, 'README.md'), f.personal);
  chmodSync(f.personal, 0o640);
  f.decide('approve', 'route 3 skip\nroute 4 skip');
  await f.run();
  assert.equal(f.store.getRun(f.runId).status, 'completed');
  assert.equal(readFileSync(join(f.repos.root, 'README.md'), 'utf8'), '# test\n');
  assert.match(readFileSync(f.personal, 'utf8'), /^# test\n\n<!-- factory-learning gate=\d+ n=2 -->\n/);
  assert.equal(statSync(f.personal).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(join(f.repos.root, '.factory')).filter((n) => n.endsWith('.tmp')), []);
});

test('an invalid output fails the run (D-41) without a gate', async (t) => {
  const f = setup(t, out([prop({ targets: ['.factory/x'] })]));
  await f.run();
  assert.equal(f.store.getRun(f.runId).status, 'failed');
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.match(f.store.getRetro(f.runId)!.notes, /^node propose errored: learn: proposal 1: target "\.factory\/x" is under \.factory\//);
  assert.equal(f.store.listGates({ run_id: f.runId }).length, 0);
});

test('the challenge runs after propose at the reviewer of another family, with the proposals, digest and architecture doc; the gate shows the verdicts', async (t) => {
  const f = setup(t, proposals, true, chOut([
    verdict(1, { verdict: 'weaken', reasons: ['thin'], missing_evidence: ['more runs'], confidence: 'medium' }),
    verdict(2), verdict(3, { confidence: 'low' }), verdict(4, { confidence: 'medium' }),
  ]));
  await f.run();
  const family = (m: string) => m.split('/')[0];
  assert.deepEqual(f.models, [config.roles.executor.heavy, config.roles.reviewer[family(config.roles.executor.heavy)]]);
  assert.notEqual(family(f.models[0]), family(f.models[1]));
  assert.match(f.prompts[1], /"n": 1,\n {4}"title": "Keep tests small"/);
  assert.match(f.prompts[1], /note: keep tests small/);
  assert.match(f.prompts[1], /docs\/factory\/architecture\.md/);
  assert.deepEqual(f.store.listNodeRuns(f.runId).map((n) => [n.node, n.status, n.model]),
    [['propose', 'completed', f.models[0]], ['challenge', 'completed', f.models[1]], ['learn_gate', 'running', null]]);
  assert.match(f.gate().recommendation!, /Challenge: \*\*weaken\*\*\n {3}Reasons: thin\n {3}Missing evidence: more runs\n {3}Confidence: proposer high, challenger medium — \*\*differs\*\*/);
  assert.match(f.gate().recommendation!, /1\. \*\*Keep tests small\*\* \(route: committed/);
});

test('a refuted proposal is skipped by default and a route line overrides; a downgrade to low asks', async (t) => {
  const two = out([prop({ title: 'Refuted' }), prop({ title: 'Downgraded' }), prop({ title: 'Fine' })]);
  const f = setup(t, two, true, chOut([verdict(1, { verdict: 'refute', reasons: ['contradicted'] }), verdict(2, { verdict: 'weaken', confidence: 'low' }), verdict(3)]));
  await f.run();
  assert.match(f.gate().recommendation!, /1\. \*\*Refuted\*\* \(route: skip,/);
  assert.match(f.gate().recommendation!, /2\. \*\*Downgraded\*\* \(route: ask, confidence: high,/);
  assert.match(f.gate().recommendation!, /3\. \*\*Fine\*\* \(route: committed,/);
  f.decide('approve', 'route 2 committed');
  await f.run();
  assert.deepEqual(f.store.getChildren(f.item.id).map((k) => k.title), ['Learn: Downgraded', 'Learn: Fine']);

  const g = setup(t, two, true, chOut([verdict(1, { verdict: 'refute' }), verdict(2), verdict(3)]));
  await g.run();
  g.decide('approve', 'route 1 committed');
  await g.run();
  assert.deepEqual(g.store.getChildren(g.item.id).map((k) => k.title), ['Learn: Refuted', 'Learn: Downgraded', 'Learn: Fine']);
});

test('an invalid challenge fails the run (D-41) before any gate', async (t) => {
  const f = setup(t, out([prop(), prop()]), true, chOut([verdict(1)]));
  await f.run();
  assert.equal(f.store.getRun(f.runId).status, 'failed');
  assert.equal(f.store.getItem(f.item.id).status, 'ready');
  assert.match(f.store.getRetro(f.runId)!.notes, /^node challenge errored: challenge: missing verdict for proposal 2/);
  assert.equal(f.store.listGates({ run_id: f.runId }).length, 0);
});

test('a learn gate opened before the challenge existed routes as before (no challenge row)', () => {
  const rows = [] as NodeRun[];
  assert.deepEqual(challengeOf(rows), { verdicts: [] });
  const ps = [prop(), prop({ confidence: 'low' }), prop({ audience: 'me', targets: [] })] as LearnProposal[];
  assert.deepEqual(resolveRoutes(ps, 'route 2 skip', challengeOf(rows)), ['committed', 'skip', 'personal']);
  assert.throws(() => resolveRoutes(ps, null, challengeOf(rows)), (e: Error & { code: string }) => e.code === 'unresolved_route');
});

/** A completed propose row by `model`, as an earlier daemon would have left it. */
function seedPropose(f: ReturnType<typeof setup>, model: string) {
  const row = f.store.createNodeRun({ run_id: f.runId, node: 'propose', iteration: 1, model });
  f.store.transitionNodeRun(row.id, 'pending', 'running');
  f.store.updateNodeRun(row.id, { output: JSON.stringify({ ...parseLearn(proposals), digest: 'SEEDED-DIGEST' }) });
  f.store.transitionNodeRun(row.id, 'running', 'completed');
}

test('the challenger is chosen from the persisted proposer, not the current heavy executor; it reads the digest the learner saw', async (t) => {
  const f = setup(t);
  seedPropose(f, 'anthropic/claude-opus-5-5');
  f.ctx.config = { ...config, roles: { ...config.roles, executor: { ...config.roles.executor, heavy: 'openai-codex/gpt-6.2-sol' } } };
  await f.run();
  assert.deepEqual(f.models, [config.roles.reviewer.anthropic]);
  assert.match(f.prompts[0], /SEEDED-DIGEST/);
  assert.doesNotMatch(f.prompts[0], /### run \d+: item #\d+ earlier/); // not re-rendered from the store
  assert.equal(f.store.listGates({ run_id: f.runId }).length, 1);
});

test('a same-family challenger is rejected before launch', async (t) => {
  const f = setup(t);
  seedPropose(f, 'anthropic/claude-opus-5-5');
  f.ctx.config = { ...config, roles: { ...config.roles, reviewer: { anthropic: 'anthropic/claude-sonnet-5-5' } } };
  await f.run();
  assert.deepEqual(f.models, []);
  assert.equal(f.store.getRun(f.runId).status, 'failed');
  assert.match(f.store.getRetro(f.runId)!.notes, /node challenge errored: reviewer anthropic\/claude-sonnet-5-5 is of the proposer's family 'anthropic'/);
  assert.equal(f.store.listGates({ run_id: f.runId }).length, 0);
});

/** A gate opened by an earlier daemon: legacy propose row (no digest), a running learn_gate row, no challenge row. */
function seedLegacy(f: ReturnType<typeof setup>, model = f.ctx.config.roles.executor.heavy) {
  const row = f.store.createNodeRun({ run_id: f.runId, node: 'propose', iteration: 1, model });
  f.store.transitionNodeRun(row.id, 'pending', 'running');
  f.store.updateNodeRun(row.id, { output: JSON.stringify(parseLearn(proposals)) });
  f.store.transitionNodeRun(row.id, 'running', 'completed');
  const lg = f.store.createNodeRun({ run_id: f.runId, node: 'learn_gate', iteration: 1 });
  f.store.transitionNodeRun(lg.id, 'pending', 'running');
  return lg;
}
const interrupt = (f: ReturnType<typeof setup>, id: number) => {
  f.store.updateNodeRun(id, { output: INTERRUPTED });
  f.store.transitionNodeRun(id, 'running', 'failed');
};

test('a pre-upgrade learn gate that was approved is applied on resume, without a challenge', async (t) => {
  const f = setup(t);
  seedLegacy(f);
  f.store.openGate({ run_id: f.runId, node: 'learn_gate', kind: 'learn', question: 'Apply learnings?' });
  f.store.transitionItem(f.item.id, 'active', 'blocked');
  f.store.transitionRun(f.runId, 'running', 'paused');
  f.decide('approve', 'route 3 skip\nroute 4 skip');
  await f.run();
  assert.deepEqual(f.models, []);
  assert.deepEqual(f.store.getChildren(f.item.id).map((k) => k.title), ['Learn: Keep tests small']);
  assert.equal(f.store.getRun(f.runId).status, 'completed');
  assert.match(readFileSync(f.personal, 'utf8'), /## I like terse notes/);
  assert.deepEqual(f.store.listNodeRuns(f.runId).map((n) => [n.node, n.status]), [['propose', 'completed'], ['learn_gate', 'completed'], ['retro', 'completed']]);
});

test('pre-upgrade proposals with no learn gate are regenerated, then challenged at the family of the regenerating model; the interrupted gate row is revived only afterwards', async (t) => {
  const f = setup(t);
  const lg = seedLegacy(f, 'openai-codex/gpt-6.2-sol'); // a recorded model that is not the current heavy executor
  interrupt(f, lg.id);
  const staged = join(f.ctx.paths.artifactsDir, 'runs', String(f.runId)); // what the superseded learner left for the gate
  mkdirSync(staged, { recursive: true });
  appendFileSync(join(staged, 'old-proposal.md'), '# superseded\n');
  await f.run();
  assert.deepEqual(f.gate().artifacts, []); // the new gate shows nothing of the superseded attempt
  assert.equal(existsSync(join(staged, 'old-proposal.md')), false);
  const family = (m: string) => m.split('/')[0];
  assert.deepEqual(f.models, [config.roles.executor.heavy, config.roles.reviewer[family(config.roles.executor.heavy)]]);
  assert.notEqual(family(f.models[0]), family(f.models[1]));
  assert.match(f.prompts[1], /### run \d+: item #\d+ earlier/); // the digest the regenerating learner saw
  assert.deepEqual(f.store.listNodeRuns(f.runId).map((n) => [n.node, n.iteration, n.status]),
    [['propose', 1, 'completed'], ['learn_gate', 1, 'running'], ['propose', 2, 'completed'], ['challenge', 1, 'completed']]);
  assert.equal(f.store.listGates({ run_id: f.runId }).length, 1);
  assert.match(f.gate().recommendation!, /Challenge: \*\*support\*\*/);
});

test('a challenge that fails leaves the pre-upgrade learn_gate row failed, not running', async (t) => {
  const f = setup(t, proposals, true, chOut([verdict(1)]));
  interrupt(f, seedLegacy(f).id);
  await f.run();
  assert.equal(f.store.getRun(f.runId).status, 'failed');
  assert.deepEqual(f.store.listNodeRuns(f.runId).filter((n) => n.status === 'running'), []);
  assert.deepEqual(f.store.listNodeRuns(f.runId).map((n) => [n.node, n.status]).slice(0, 4),
    [['propose', 'completed'], ['learn_gate', 'failed'], ['propose', 'completed'], ['challenge', 'failed']]);
  assert.equal(f.store.listGates({ run_id: f.runId }).length, 0);
});
