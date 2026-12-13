import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nodeLabelOf, templateGraph } from './templates.ts';

test('a research run labels build as research and test as document; the other nodes keep their names', () => {
  assert.equal(nodeLabelOf('research', 'build'), 'research');
  assert.equal(nodeLabelOf('research', 'test'), 'document');
  assert.equal(nodeLabelOf('research', 'review'), 'review');
  assert.equal(nodeLabelOf('research', 'merge_gate'), 'merge_gate');
  assert.deepEqual(templateGraph('research')?.nodes.map((n) => n.label), ['research', 'document', 'review', 'pr', 'merge_gate', 'merge', 'retro']);
});

test('the research graph has the change loop\'s edges and node ids, so the stored names still route', () => {
  assert.deepEqual(templateGraph('research')?.edges, templateGraph('change')?.edges);
  assert.deepEqual(templateGraph('research')?.nodes.map((n) => n.id), templateGraph('change')?.nodes.map((n) => n.id));
});

test('a change run and an unknown template or node keep the stored names', () => {
  assert.equal(nodeLabelOf('change', 'build'), 'build');
  assert.equal(nodeLabelOf('change', 'test'), 'test');
  assert.equal(nodeLabelOf('nope', 'build'), 'build');
  assert.equal(nodeLabelOf('research', 'unknown_node'), 'unknown_node');
});
