import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { splitBody } from './done-when.ts';

const html = (md: string) => renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, md));
const hrefs = (md: string) => [...html(md).matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((m) => [m[2], m[1]]);

test('splits at an ATX or Setext depth-2 Done when heading, any case', () => {
  assert.deepEqual(splitBody('Intro\n\n## Done when\n\n- a'), ['Intro\n\n', '## Done when\n\n- a']);
  assert.deepEqual(splitBody('Intro\n\nDone when\n---\n- a'), ['Intro\n\n', 'Done when\n---\n- a']);
  assert.deepEqual(splitBody('Intro\n\n## DONE WHEN\n\n- a'), ['Intro\n\n', '## DONE WHEN\n\n- a']);
});

test('no heading, wrong depth, extra text or a bold line does not split', () => {
  const bodies = ['Just text', '# Done when\n\nx', '### Done when\n\nx', '## Done when##\n\nx', '## Done when ready\n\nx',
    '**Done when:** x', '**Done when ready**', '> ## Done when\n\nx'];
  for (const b of bodies) assert.deepEqual(splitBody(b), [b, ''], b);
});

test('a bold Done when before the real heading stays in the description', () => {
  const [d, c] = splitBody('Do x.\n\n**Done when:** see below\n\n## Done when\n\n- real');
  assert.match(d, /\*\*Done when:\*\* see below/);
  assert.equal(c, '## Done when\n\n- real');
});

test('a fenced Done when example does not split; the real heading after it does', () => {
  const [d, c] = splitBody('Example:\n\n```md\n## Done when\n```\n\n## Done when\n\n- real');
  assert.ok(d.includes('```md\n## Done when'));
  assert.equal(c, '## Done when\n\n- real');
  const body = '```md\n## Done when\n```\n';
  assert.deepEqual(splitBody(body), [body, '']);
});

test('reference links defined after the marker render in the description', () => {
  const [d, c] = splitBody('Read the [design][ui].\n\n## Done when\n\nSee [spec][s].\n\n[ui]: /items/2\n[s]: /spec "The spec"\n');
  assert.deepEqual(hrefs(d), [['design', '/items/2']]);
  assert.deepEqual(hrefs(c), [['spec', '/spec']]);
});

test('multiline definitions inside a blockquote after the heading still resolve', () => {
  const [d] = splitBody('See [a][x].\n\n## Done when\n\n> [x]:\n>   /deep\n>   "T"\n');
  assert.deepEqual(hrefs(d), [['a', '/deep']]);
});

test('the first definition of a label wins in both halves', () => {
  const [d, c] = splitBody('See [a][x].\n\n[x]: /first\n\n## Done when\n\nAlso [b][x].\n\n[x]: /second\n');
  assert.deepEqual(hrefs(d), [['a', '/first']]);
  assert.deepEqual(hrefs(c), [['b', '/first']]);
  const [d2, c2] = splitBody('See [a][x].\n\n## Done when\n\n[x]: /late\n\nAlso [b][x].\n\n[x]: /later\n');
  assert.deepEqual(hrefs(d2), [['a', '/late']]);
  assert.deepEqual(hrefs(c2), [['b', '/late']]);
});
