import { test } from 'node:test';
import assert from 'node:assert/strict';
import { featureTitle, pickMethod, squashBody } from './template-feature.ts';

test('a breaking child makes the feature title breaking; a title without a type becomes feat (D-196)', () => {
  const plan = { id: 7, title: 'feat(x): the big thing' };
  assert.equal(featureTitle(plan, [{ title: 'feat: one' }]), 'feat(x): #7 the big thing');
  assert.equal(featureTitle(plan, [{ title: 'feat: one' }, { title: 'fix(y)!: two' }]), 'feat(x)!: #7 the big thing');
  assert.equal(featureTitle({ id: 7, title: 'feat(x)!: the big thing' }, [{ title: 'fix!: two' }]), 'feat(x)!: #7 the big thing');
  assert.equal(featureTitle({ id: 7, title: 'The big thing' }, [{ title: 'fix!: two' }]), 'feat!: #7 The big thing');
});

test('a squash body ends in each done child\'s Conventional subject, one paragraph each, as release-please reads them (D-196)', () => {
  const body = squashBody('feature/7-x', [
    { item: { id: 8, title: 'feat: one' }, pr: 1 },
    { item: { id: 9, title: 'not conventional' }, pr: 2 },
    { item: { id: 10, title: 'fix(y)!: two' }, pr: null },
  ]);
  assert.equal(body, 'Merges the feature branch feature/7-x.\n\nfeat: #8 one (#1)\n\nfix(y)!: #10 two');
});

test('the merge method: a merge commit if allowed, else a squash, else a rebase; none allowed throws (D-196)', () => {
  assert.equal(pickMethod(['squash', 'merge', 'rebase']), 'merge');
  assert.equal(pickMethod(['rebase', 'squash']), 'squash');
  assert.equal(pickMethod(['rebase']), 'rebase');
  assert.throws(() => pickMethod([]), /allows no merge method/);
});
