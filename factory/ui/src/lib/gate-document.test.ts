import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GateView } from './api.ts';
import { codeHref, gateDocument, gateFileUrl, linkHref } from './gate-document.ts';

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

test('gateFileUrl encodes each segment and keeps the slashes', () => {
  assert.equal(gateFileUrl(3, 'a/b#?c/d e.txt'), '/api/gates/3/files/a/b%23%3Fc/d%20e.txt');
});
