import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEMPLATE_GRAPHS, templateGraph } from './templates.ts';

test('a research run ends at the research gate; one that opened a PR before D-179 keeps the change graph', () => {
  assert.equal(templateGraph('research'), TEMPLATE_GRAPHS.research);
  assert.equal(templateGraph('research', [{ node: 'build' }, { node: 'pr' }]), TEMPLATE_GRAPHS.change);
  assert.equal(templateGraph('change', [{ node: 'pr' }]), TEMPLATE_GRAPHS.change);
});
