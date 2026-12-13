import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasNodeLabels, nodeLabel } from './node-labels.ts';

test('a research run shows build as research and test as document; other names and templates keep theirs', () => {
  assert.equal(nodeLabel('research', 'build'), 'research');
  assert.equal(nodeLabel('research', 'test'), 'document');
  assert.equal(nodeLabel('research', 'review'), 'review');
  assert.equal(nodeLabel('change', 'build'), 'build');
  assert.equal(nodeLabel(null, 'build'), 'build');
});

test('inherited object keys are not labels: a node or template named toString keeps its name', () => {
  assert.equal(nodeLabel('research', 'toString'), 'toString');
  assert.equal(nodeLabel('toString', 'build'), 'build');
  assert.equal(hasNodeLabels('constructor'), false);
});
