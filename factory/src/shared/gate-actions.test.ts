import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GATE_ACTIONS, consequenceOf, gateClass, takenAction, type GateClass } from './gate-actions.ts';
import type { Gate, GateDecision } from './types.ts';

const gate = (kind: string, node: string, question = 'q?', decision: GateDecision | null = null): Gate => ({
  id: 1, run_id: 1, node, kind, question, recommendation: null, opened_at: 't', closed_at: decision ? 't' : null, decision, note: null,
});
const COST_Q = 'Item #1 has spent $3.5 (cap $3). Continue?';
const gates: Record<GateClass, Gate> = {
  merge: gate('merge', 'merge_gate'), review_budget: gate('failure', 'review'), build_budget: gate('failure', 'build'),
  cost: gate('failure', 'build', COST_Q), plan: gate('plan', 'plan_gate'), learn: gate('learn', 'learn_gate'), decision: gate('decision', 'decision_gate'), design: gate('design', 'decision_gate'), human: gate('human', 'human_gate'), merge_external: gate('merge', 'merge_gate'),
  accept: gate('accept', 'accept_gate'), feature: gate('feature', 'feature_gate'),
};

test('each class has exactly its directions, labels and stored decisions', () => {
  const rows = (c: GateClass) => Object.entries(GATE_ACTIONS[c]).map(([d, a]) => [d, a.label, a.decision, a.noteRequired]);
  assert.deepEqual(rows('merge'), [['forward', 'Merge', 'approve', false], ['back', 'Request changes', 'changes', true], ['stop', 'Cancel item', 'reject', false]]);
  assert.deepEqual(rows('review_budget'), [['forward', 'Open PR as-is', 'override', false], ['back', 'Rework', 'approve', false], ['stop', 'Cancel item', 'reject', false]]);
  assert.deepEqual(rows('build_budget'), [['back', 'Rework', 'approve', false], ['stop', 'Cancel item', 'reject', false]]);
  assert.deepEqual(rows('cost'), [['forward', 'Keep spending', 'approve', false], ['stop', 'Cancel item', 'reject', false]]);
  assert.deepEqual(rows('plan'), [['forward', 'Create children', 'approve', false], ['back', 'Re-plan', 'changes', true], ['stop', 'Cancel item', 'reject', false]]);
  assert.deepEqual(rows('learn'), [['forward', 'Apply proposals', 'approve', false], ['stop', 'Cancel item', 'reject', false]]);
  assert.deepEqual(rows('decision'), [['forward', 'Decide', 'approve', false], ['stop', 'Cancel item', 'reject', false]]);
  assert.deepEqual(rows('design'), [['forward', 'Choose', 'approve', false], ['stop', 'Cancel item', 'reject', false]]);
  assert.deepEqual(rows('human'), [['forward', 'Collect files', 'approve', false], ['stop', 'Cancel item', 'reject', false]]);
  assert.deepEqual(rows('merge_external'), [['forward', 'Merge', 'approve', false], ['back', 'Request changes', 'changes', true], ['stop', 'Cancel item', 'reject', false]]);
  assert.deepEqual(rows('accept'), [['forward', 'Accept', 'approve', false], ['back', 'Revise', 'changes', true], ['stop', 'Discard', 'reject', false]]);
  assert.deepEqual(rows('feature'), [['forward', 'Merge', 'approve', false], ['stop', 'Close', 'reject', false]]); // D-196: no back
  for (const row of Object.values(GATE_ACTIONS)) for (const a of Object.values(row)) assert.ok(a.consequence && a.note);
});

test('gateClass: a test node is a build budget, a cost gate on any node is a cost gate, a learn gate is its own class', () => {
  assert.equal(gateClass(gate('failure', 'test')), 'build_budget');
  assert.equal(gateClass(gate('failure', 'review', COST_Q)), 'cost');
  assert.equal(gateClass(gate('learn', 'learn_gate')), 'learn');
  assert.equal(gateClass(gate('failure', 'other')), undefined);
  assert.equal(gateClass(gate('research', 'research_gate')), 'accept'); // D-193: an Accept gate opened before D-193
});

test('takenAction maps each stored decision back to its direction and label, per class', () => {
  for (const [cls, g] of Object.entries(gates) as [GateClass, Gate][]) {
    for (const [direction, a] of Object.entries(GATE_ACTIONS[cls])) {
      assert.deepEqual(takenAction({ ...g, decision: a.decision, closed_at: 't' }), { direction, label: a.label }, `${cls} ${direction}`);
    }
  }
  assert.equal(takenAction({ ...gates.build_budget, decision: 'override', closed_at: 't' }), undefined); // not in its row
  assert.equal(takenAction({ ...gates.cost, decision: 'changes', closed_at: 't' }), undefined);
  assert.equal(takenAction(gates.merge), undefined); // open
});

test('Rework and Request changes consequences carry the attempts left; Keep spending carries spend and cap', () => {
  assert.match(consequenceOf('build_budget', 'back', { attempts: 3 }), /3 build\/test attempts allowed after this\.$/);
  assert.match(consequenceOf('review_budget', 'back', { attempts: 1 }), /1 build\/test attempt allowed after this\.$/);
  assert.match(consequenceOf('merge', 'back', { attempts: 0 }), /0 build\/test attempts allowed after this\.$/);
  assert.match(consequenceOf('accept', 'back', { attempts: 2 }), /2 build\/test attempts allowed after this\.$/);
  assert.match(consequenceOf('cost', 'forward', { spend: 3.5, cap: 6.5 }), /Spent \$3\.5 so far; the cap after approval is \$6\.5\.$/);
  assert.doesNotMatch(consequenceOf('merge', 'forward', { attempts: 3, spend: 1, cap: 2 }), /attempt|Spent/); // live values only where they apply
  assert.doesNotMatch(consequenceOf('cost', 'stop', { spend: 1, cap: 2 }), /Spent/);
});
