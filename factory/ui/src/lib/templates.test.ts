import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasNodeLabels, nodeLabelOf, TEMPLATE_GRAPHS, templateGraph } from './templates.ts';

test('a research run ends at the research gate; one that opened a PR before D-179 keeps the change graph', () => {
  assert.equal(templateGraph('research'), TEMPLATE_GRAPHS.research);
  assert.deepEqual(templateGraph('research', [{ node: 'build' }, { node: 'pr' }])?.nodes.map((n) => n.id), TEMPLATE_GRAPHS.change.nodes.map((n) => n.id));
  assert.deepEqual(templateGraph('research', [{ node: 'pr' }])?.edges, TEMPLATE_GRAPHS.change.edges);
  assert.equal(templateGraph('change', [{ node: 'pr' }]), TEMPLATE_GRAPHS.change);
});

test('a research run labels build as research and test as document; the other nodes keep their names', () => {
  assert.equal(nodeLabelOf('research', 'build'), 'research');
  assert.equal(nodeLabelOf('research', 'test'), 'document');
  assert.equal(nodeLabelOf('research', 'review'), 'review');
  assert.equal(nodeLabelOf('research', 'research_gate'), 'research_gate');
  assert.deepEqual(templateGraph('research')?.nodes.map((n) => n.label), ['research', 'document', 'review', 'research_gate', 'accept', 'retro']);
  assert.deepEqual(templateGraph('research', [{ node: 'pr' }])?.nodes.map((n) => n.label), ['research', 'document', 'review', 'pr', 'merge_gate', 'merge', 'retro']);
});

test('a change run and an unknown template or node keep the stored names', () => {
  assert.equal(nodeLabelOf('change', 'build'), 'build');
  assert.equal(nodeLabelOf('change', 'test'), 'test');
  assert.equal(nodeLabelOf('nope', 'build'), 'build');
  assert.equal(nodeLabelOf('research', 'unknown_node'), 'unknown_node');
});

test('the change graph labels each node with its stored name, edges included', () => {
  assert.deepEqual(templateGraph('change')?.nodes, ['build', 'test', 'review', 'pr', 'merge_gate', 'merge', 'retro'].map((id) => ({ id, label: id })));
  assert.deepEqual(templateGraph('change')?.edges, [
    { from: 'build', to: 'test' }, { from: 'test', to: 'review' }, { from: 'review', to: 'pr' },
    { from: 'pr', to: 'merge_gate' }, { from: 'merge_gate', to: 'merge' }, { from: 'merge', to: 'retro' },
    { from: 'test', to: 'build', back: true }, { from: 'review', to: 'build', back: true },
  ]);
});

test('only research relabels nodes; a missing template or an inherited name keeps the stored name', () => {
  assert.equal(hasNodeLabels('research'), true);
  assert.equal(hasNodeLabels('change'), false);
  assert.equal(hasNodeLabels('toString'), false);
  assert.equal(nodeLabelOf('research', 'toString'), 'toString');
  assert.equal(nodeLabelOf(undefined, 'build'), 'build');
});
