import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GateView } from './api.ts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { codeHref, fileResolver, gateDocument, imageOf, linkHref, linkOf, outputsView } from './gate-document.ts';

const gate = (document?: GateView['document']): GateView => ({
  id: 9, run_id: 1, node: 'research_gate', kind: 'research', question: 'q', recommendation: 'Accept — …', opened_at: 't', closed_at: null,
  decision: null, note: null, pr_number: null, pr_url: null, artifacts: [], ...(document && { document }),
});
const doc = {
  dir: 'docs/factory/artifacts/5-survey', head_sha: 'abc', readme: '# Survey',
  files: [{ path: 'harness.sh', size: 10 }, { path: 'raw/a b.csv', size: 20 }, { path: 'raw/notes.md', size: 3 }, { path: 'notes.md', size: 4 }],
};

test('a research gate card shows the README, and every other file linked to the gate\'s file route', () => {
  const d = gateDocument(gate(doc))!;
  assert.equal(d.title, 'docs/factory/artifacts/5-survey/README.md');
  assert.equal(d.readme, '# Survey');
  assert.equal(d.readmeUrl, '/api/gates/9/files/README.md');
  assert.deepEqual(d.files.map((f) => [f.path, f.size, f.url]), [
    ['harness.sh', 10, '/api/gates/9/files/harness.sh'], ['raw/a b.csv', 20, '/api/gates/9/files/raw/a%20b.csv'],
    ['raw/notes.md', 3, '/api/gates/9/files/raw/notes.md'], ['notes.md', 4, '/api/gates/9/files/notes.md'],
  ]);
});

test('another gate, or a research gate whose commit is gone, has no document section', () => {
  assert.equal(gateDocument(gate()), undefined);
  assert.equal(gateDocument({ ...gate(), kind: 'merge' }), undefined);
});

test('the README\'s relative links and code spans reach the folder\'s files; a name two files share links only by path', () => {
  const { links } = gateDocument(gate(doc))!;
  assert.equal(linkHref('harness.sh', links), '/api/gates/9/files/harness.sh');
  assert.equal(linkHref('./raw/a%20b.csv', links), '/api/gates/9/files/raw/a%20b.csv');
  assert.equal(linkHref('a%20b.csv', links), '/api/gates/9/files/raw/a%20b.csv'); // a unique bare name
  assert.equal(linkHref('raw/notes.md', links), '/api/gates/9/files/raw/notes.md');
  assert.equal(linkHref('notes.md', links), '/api/gates/9/files/notes.md'); // the path wins over the other file's bare name
  for (const href of ['https://example.test/x', 'missing.txt', '%E0%A4%A']) assert.equal(linkHref(href, links), href);
  assert.equal(linkHref('harness.sh', undefined), 'harness.sh');
  assert.equal(codeHref('docs/factory/artifacts/5-survey/harness.sh', links), '/api/gates/9/files/harness.sh');
  assert.equal(codeHref('raw/notes.md', links), '/api/gates/9/files/raw/notes.md');
  assert.equal(codeHref('npm test', links), undefined);
});

const kept = outputsView({
  readme: '', base: '/api/items/7/outputs/',
  files: [{ path: 'README.md' }, { path: 'shot.png' }, { path: 'raw/a b·c.csv' }, { path: 'a#b?.png' }],
});
const render = (md: string, v = kept) => renderToStaticMarkup(createElement(ReactMarkdown, { components: { img: imageOf(v.resolve), a: linkOf(v.links, v.resolve) } }, md));

test('an outputs README\'s relative image renders an <img> of the item\'s outputs route', () => {
  assert.equal(render('![x](shot.png)'), '<p><img src="/api/items/7/outputs/shot.png" alt="x" loading="lazy" class="max-w-full"/></p>');
  assert.match(render('![x](./raw/../shot.png)'), /^<p><span>!\[x\]\(\.\/raw\/\.\.\/shot\.png\)<\/span><\/p>$/); // `..` is refused
});

test('an image that is not under the outputs route shows as its source text and does not load', () => {
  for (const src of ['https://example.test/x.png', '//example.test/x.png', '/api/items/8/outputs/x.png', 'data:image/png;base64,AAAA', 'javascript:alert(1)']) {
    const h = render(`![x](<${src}>)`);
    assert.doesNotMatch(h, /<img/);
    assert.match(h, /<span>/);
  }
});

test('a file name with spaces and a middle dot is linked encoded, from a link in the README or the file list', () => {
  assert.equal(kept.files.find((f) => f.path === 'raw/a b·c.csv')!.url, '/api/items/7/outputs/raw/a%20b%C2%B7c.csv');
  assert.equal(kept.files.find((f) => f.path === 'a#b?.png')!.url, '/api/items/7/outputs/a%23b%3F.png');
  assert.match(render('[d](<raw/a b·c.csv>)'), /href="\/api\/items\/7\/outputs\/raw\/a%20b%C2%B7c\.csv"/);
  assert.match(render('[d](raw/a%20b%C2%B7c.csv)'), /href="\/api\/items\/7\/outputs\/raw\/a%20b%C2%B7c\.csv"/);
  assert.match(render('[d](a%23b%3F.png)'), /href="\/api\/items\/7\/outputs\/a%23b%3F\.png"/);
  assert.match(render('[d](gone/missing.html)'), /href="\/api\/items\/7\/outputs\/gone\/missing\.html"/); // a path outside the listing still gets a URL under the route; whether the file exists is the daemon's answer
});

test('a link keeps its fragment and query; a file named __proto__ is linked', () => {
  assert.match(render('[d](mock.html#overview)'), /href="\/api\/items\/7\/outputs\/mock\.html#overview"/);
  assert.equal(fileResolver('/b/')('a b.html?x=1#y z'), '/b/a%20b.html?x=1#y z');
  const v = outputsView({ readme: null, files: [{ path: '__proto__' }], base: '/b/' });
  assert.equal(v.files[0].url, '/b/__proto__');
  assert.equal(linkHref('__proto__', v.links), '/b/__proto__');
});

test('README.md is not listed when it is shown; fileResolver refuses what is not a relative path inside the folder', () => {
  assert.deepEqual(kept.files.map((f) => f.path), ['shot.png', 'raw/a b·c.csv', 'a#b?.png']);
  assert.deepEqual(outputsView({ readme: null, files: [{ path: 'README.md' }], base: '/b/' }).files.map((f) => f.path), ['README.md']);
  const r = fileResolver('/b/');
  for (const ref of ['', '#x', '?x', '/x', '\\x', 'a:b', '../x', 'a/../../x', '%2e%2e/x', '%E0%A4%A', './']) assert.equal(r(ref), undefined, ref);
});
