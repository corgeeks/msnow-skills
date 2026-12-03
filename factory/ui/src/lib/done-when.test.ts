import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkDoneWhen, rehypeFootnotesLast } from './done-when.ts';

const html = (md: string) => renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkDoneWhen], rehypePlugins: [rehypeFootnotesLast] }, md));
/** [description html, criteria html]; criteria is '' when the placeholder stands in for a missing marker. */
const split = (md: string): [string, string] => {
  const h = html(md);
  const d = /<div data-part="description"[^>]*>([\s\S]*?)<\/div>/.exec(h)![1];
  const c = /<section data-part="criteria"[^>]*>([\s\S]*)<\/section>\n?$/.exec(h)![1];
  return [d, c.includes('No acceptance criteria stated') ? '' : c];
};
const hrefs = (h: string) => [...h.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((m) => [m[2], m[1]]);

test('planner-style bold Done when starts the section', () => {
  const [d, c] = split('**Do:** x\n\n**Done when:** y\n\n- z');
  assert.match(d, /Do:/);
  assert.doesNotMatch(d, /Done when/);
  assert.match(c, /Done when:<\/strong> y/);
  assert.match(c, /<li>z<\/li>/);
});

test('a depth-2 Done when heading (any case) starts the section', () => {
  for (const md of ['Intro\n\n## Done when\n\n- a', 'Intro\n\nDONE WHEN\n---\n- a']) {
    const [d, c] = split(md);
    assert.match(d, /Intro/);
    assert.match(c, /<h2>/i);
    assert.match(c, /<li>a<\/li>/);
  }
});

test('no marker, wrong depth, extra text or a code example: no criteria', () => {
  const bodies = ['Just text', '# Done when\n\nx', '### Done when\n\nx', '## Done when ready\n\nx', '**Done when ready**',
    '```md\n## Done when\n```\n', 'Example:\n\n    **Done when:** x\n'];
  for (const b of bodies) {
    const [d, c] = split(b);
    assert.equal(c, '', b);
    assert.doesNotMatch(d, /No acceptance criteria stated/, b);
    assert.match(html(b), /No acceptance criteria stated/);
  }
});

test('a fenced example before the real marker does not split', () => {
  const [d, c] = split('Example:\n\n```md\n## Done when\n```\n\n## Done when\n\n- real');
  assert.match(d, /## Done when/);
  assert.match(c, /<li>real<\/li>/);
});

test('markers nested in lists, quotes or footnotes are not boundaries', () => {
  const md = 'Intro[^n]\n\n- a\n\n  ## Done when\n\n> **Done when:** quoted\n\nMore description.\n\n## Done when\n\n- real\n\n[^n]: **Done when:** note\n';
  const [d, c] = split(md);
  assert.match(d, /Intro/);
  assert.match(d, /quoted/);
  assert.match(d, /More description/);
  assert.match(c, /<li>real<\/li>/);
  assert.doesNotMatch(c, /More description/);
});

test('a reference link and a footnote defined after the marker resolve on both sides', () => {
  const md = 'See [ui][u] and a note[^n].\n\n**Done when:** read [spec][s] and[^n].\n\n[u]: /items/2\n[s]: /spec "The spec"\n[^n]: The note.\n';
  const out = html(md);
  const [d, c] = split(md);
  assert.deepEqual(hrefs(d).filter(([t]) => t === 'ui'), [['ui', '/items/2']]);
  assert.deepEqual(hrefs(c).filter(([t]) => t === 'spec'), [['spec', '/spec']]);
  assert.match(d, /href="#user-content-fn-n"/);
  assert.match(c, /href="#user-content-fn-n"/);
  assert.equal(out.match(/id="user-content-fn-n"/g)?.length, 1);
  assert.doesNotMatch(out, /\[\^n\]/);
});

test('footnote definitions render inside the criteria part, after its content', () => {
  const [d, c] = split('Body[^n].\n\n## Done when\n\n- a\n\n[^n]: The note.\n');
  assert.doesNotMatch(d, /footnotes/);
  assert.match(c, /<li>a<\/li>[\s\S]*class="footnotes"/);
  assert.match(c, /The note\./);
});

test('without a marker, footnotes stay in the description, not under the placeholder', () => {
  const [d, c] = split('Body[^n].\n\n[^n]: The note.\n');
  assert.equal(c, '');
  assert.match(d, /class="footnotes"/);
});

test('definition escapes and spaced footnote labels survive the plugin', () => {
  assert.deepEqual(hrefs(split('[a][x]\n\n## Done when\n\nz\n\n[x]: /a&amp;copy;\n')[0]), [['a', '/a&amp;copy;']]);
  assert.deepEqual(hrefs(split('[the link][^my link]\n\n## Done when\n\nz\n\n[^my link]: /destination\n')[0]), [['the link', '/destination']]);
});
