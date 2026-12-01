import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitBody } from './done-when.ts';

test('splits at an ATX, Setext or bold Done when marker', () => {
  assert.deepEqual(splitBody('Intro\n\n## Done when\n\n- a'), ['Intro\n\n', '## Done when\n\n- a']);
  assert.deepEqual(splitBody('Intro\n\nDone when\n---\n- a'), ['Intro\n\n', 'Done when\n---\n- a']);
  assert.deepEqual(splitBody('Intro\n\n**Done when:** it works'), ['Intro\n\n', '**Done when:** it works']);
});

test('no marker, wrong depth or extra heading text does not split', () => {
  for (const b of ['Just text', '# Done when\n\nx', '### Done when\n\nx', '## Done when##\n\nx', '## Done when ready\n\nx', '**Done when ready**']) {
    assert.deepEqual(splitBody(b), [b, ''], b);
  }
});

test('a Done when inside a fenced block does not split; the real marker after it does', () => {
  const body = 'Example:\n\n```md\n## Done when\n**Done when:** x\n```\n\n## Done when\n\n- real';
  const [d, c] = splitBody(body);
  assert.ok(d.includes('```md\n## Done when'));
  assert.equal(c, '## Done when\n\n- real');
  assert.deepEqual(splitBody('```md\n## Done when\n```\n'), ['```md\n## Done when\n```\n', '']);
});

test('link reference definitions after the marker are kept in both halves', () => {
  const [d, c] = splitBody('Read the [design][ui].\n\n## Done when\n\nSee [spec][s].\n\n[ui]: /items/2\n[s]: /spec\n');
  assert.match(d, /^Read the \[design\]\[ui\]\.\n\n\[ui\]: \/items\/2\n\[s\]: \/spec\n$/);
  assert.match(c, /\[ui\]: \/items\/2/);
  assert.match(c, /^## Done when/);
});
