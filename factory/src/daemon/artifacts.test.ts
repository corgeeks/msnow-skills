import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { prTitle, ingest, MAX_FILE, MAX_FILES, slug, artifactDir, findArtifactDir, listArtifactFiles, priorOutputs, outputDir, storeFromCommit, storedOutputs, storedFile, RESEARCH, DECISION, DESIGN } from './artifacts.ts';
import { git } from './git.ts';
import { openDb } from './db.ts';
import { createBus } from './bus.ts';
import { createStore } from './store.ts';

const dirs = (t: TestContext) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-art-'));
  t.after(() => rmSync(root, { recursive: true, force: true })); // runs even when an assertion fails
  const staging = join(root, 'runs', '1');
  mkdirSync(staging, { recursive: true });
  return { root, staging, blobs: join(root, 'blobs') };
};

test('allowlist maps extensions to MIME types; other extensions are skipped', (t) => {
  const d = dirs(t);
  const mime: Record<string, string> = {
    'a.png': 'image/png', 'a.jpg': 'image/jpeg', 'a.jpeg': 'image/jpeg', 'a.gif': 'image/gif', 'a.webp': 'image/webp', 'a.svg': 'image/svg+xml',
    'a.mp4': 'video/mp4', 'a.webm': 'video/webm', 'a.html': 'text/html', 'a.md': 'text/markdown', 'a.mmd': 'text/vnd.mermaid',
    'a.diff': 'text/x-diff', 'a.patch': 'text/x-diff', 'a.txt': 'text/plain', 'UP.PNG': 'image/png',
  };
  for (const n of [...Object.keys(mime), 'a.exe', 'a.js', 'noext']) writeFileSync(join(d.staging, n), n);
  const r = ingest(d.staging, d.blobs);
  assert.deepEqual(Object.fromEntries(r.files.map((f) => [f.name, f.mime])), mime);
  assert.deepEqual(r.skipped.map((s) => [s.name, s.reason]), [['a.exe', 'unsupported type'], ['a.js', 'unsupported type'], ['noext', 'unsupported type']]);
});

test('name rule: leading alnum, [A-Za-z0-9._-], at most 100 chars', (t) => {
  const d = dirs(t);
  const ok = `${'a'.repeat(96)}.png`; // 100 chars
  const bad = ['.hidden.png', '-dash.png', 'sp ace.png', 'üml.png', `${'a'.repeat(97)}.png`];
  for (const n of [ok, ...bad]) writeFileSync(join(d.staging, n), 'x');
  const r = ingest(d.staging, d.blobs);
  assert.deepEqual(r.files.map((f) => f.name), [ok]);
  assert.deepEqual(r.skipped.map((s) => s.name).sort(), [...bad].sort());
  assert.ok(r.skipped.every((s) => s.reason === 'invalid name'));
});

test('symlinks (to files and dirs) and directories are skipped, never followed', (t) => {
  const d = dirs(t);
  const secret = join(d.root, 'secret.txt');
  writeFileSync(secret, 'secret');
  symlinkSync(secret, join(d.staging, 'link.txt'));
  symlinkSync(d.root, join(d.staging, 'dirlink.png'));
  mkdirSync(join(d.staging, 'sub.png'));
  writeFileSync(join(d.staging, 'sub.png', 'inner.png'), 'x');
  const r = ingest(d.staging, d.blobs);
  assert.deepEqual(r.files, []);
  assert.deepEqual(r.skipped.map((s) => [s.name, s.reason]), [['dirlink.png', 'not a regular file'], ['link.txt', 'not a regular file'], ['sub.png', 'not a regular file']]);
  assert.equal(existsSync(d.blobs), false);
});

test('per-file cap: exactly 20 MiB passes, one byte more is skipped', (t) => {
  const d = dirs(t);
  writeFileSync(join(d.staging, 'ok.mp4'), Buffer.alloc(MAX_FILE));
  writeFileSync(join(d.staging, 'big.mp4'), Buffer.alloc(MAX_FILE + 1));
  const r = ingest(d.staging, d.blobs);
  assert.deepEqual(r.files.map((f) => [f.name, f.size]), [['ok.mp4', MAX_FILE]]);
  assert.deepEqual(r.skipped, [{ name: 'big.mp4', reason: 'over 20 MiB' }]);
});

test('per-gate caps: 50 files, then 100 MiB total', (t) => {
  const many = dirs(t);
  for (let i = 0; i < MAX_FILES + 2; i++) writeFileSync(join(many.staging, `f${String(i).padStart(2, '0')}.txt`), String(i));
  const r = ingest(many.staging, many.blobs);
  assert.equal(r.files.length, MAX_FILES);
  assert.deepEqual(r.skipped, [{ name: 'f50.txt', reason: 'over 50 files' }, { name: 'f51.txt', reason: 'over 50 files' }]);

  const big = dirs(t);
  for (let i = 0; i < 6; i++) writeFileSync(join(big.staging, `v${i}.mp4`, ), Buffer.alloc(MAX_FILE, i)); // 6 × 20 MiB: the sixth crosses 100 MiB
  const b = ingest(big.staging, big.blobs);
  assert.deepEqual(b.files.map((f) => f.name), ['v0.mp4', 'v1.mp4', 'v2.mp4', 'v3.mp4', 'v4.mp4']);
  assert.deepEqual(b.skipped, [{ name: 'v5.mp4', reason: 'over 100 MiB total' }]);
});

test('identical content dedupes to one blob named by its sha256; the blob holds the bytes', (t) => {
  const d = dirs(t);
  writeFileSync(join(d.staging, 'a.txt'), 'same');
  writeFileSync(join(d.staging, 'b.md'), 'same');
  const sha = createHash('sha256').update('same').digest('hex');
  const r = ingest(d.staging, d.blobs);
  assert.deepEqual(r.files.map((f) => [f.name, f.sha256, f.size]), [['a.txt', sha, 4], ['b.md', sha, 4]]);
  assert.deepEqual(readdirSync(d.blobs), [sha]);
  assert.deepEqual(ingest(d.staging, d.blobs).files.length, 2); // re-ingest leaves the one blob (no tmp leftovers)
  assert.deepEqual(readdirSync(d.blobs), [sha]);
});

test('a missing staging dir yields nothing and creates no blob dir', (t) => {
  const d = dirs(t);
  assert.deepEqual(ingest(join(d.root, 'nope'), d.blobs), { files: [], skipped: [] });
  assert.equal(existsSync(d.blobs), false);
});

test('a symlinked staging dir is refused, never followed', (t) => {
  const d = dirs(t);
  const outside = join(d.root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'secret');
  const link = join(d.root, 'runs', '2');
  symlinkSync(outside, link);
  assert.deepEqual(ingest(link, d.blobs), { files: [], skipped: [{ name: '(staging dir)', reason: 'not a directory' }] });
  assert.equal(existsSync(d.blobs), false);
});

test('`generated` is stored first, ahead of the caps; a staged file of that name is ignored', (t) => {
  const d = dirs(t);
  for (let i = 0; i < MAX_FILES; i++) writeFileSync(join(d.staging, `a${String(i).padStart(2, '0')}.txt`), String(i));
  writeFileSync(join(d.staging, 'changes.diff'), 'planted');
  const r = ingest(d.staging, d.blobs, { name: 'changes.diff', data: Buffer.from('diff') });
  assert.equal(r.files.length, MAX_FILES);
  assert.deepEqual(r.files[0], { name: 'changes.diff', mime: 'text/x-diff', size: 4, sha256: createHash('sha256').update('diff').digest('hex') });
  assert.deepEqual(r.skipped, [{ name: 'a49.txt', reason: 'over 50 files' }]);

  const big = dirs(t);
  for (let i = 0; i < 5; i++) writeFileSync(join(big.staging, `a${i}.mp4`), Buffer.alloc(MAX_FILE, i));
  const b = ingest(big.staging, big.blobs, { name: 'changes.diff', data: Buffer.alloc(MAX_FILE, 9) });
  assert.deepEqual(b.files.map((f) => f.name), ['changes.diff', 'a0.mp4', 'a1.mp4', 'a2.mp4', 'a3.mp4']);
  assert.deepEqual(b.skipped, [{ name: 'a4.mp4', reason: 'over 100 MiB total' }]);
});

test('several `generated` files are stored in order under the staged-file rules; one that breaks a rule is skipped', (t) => {
  const d = dirs(t);
  writeFileSync(join(d.staging, 'option-1.svg'), 'planted');
  writeFileSync(join(d.staging, 'shot.png'), 'png');
  const r = ingest(d.staging, d.blobs, [
    { name: 'option-1.svg', data: Buffer.from('<svg/>') }, { name: 'option-2.html', data: Buffer.from('<p>2</p>') },
    { name: 'notes.exe', data: Buffer.from('x') }, { name: 'a b.txt', data: Buffer.from('x') }, { name: 'big.mp4', data: null },
  ]);
  assert.deepEqual(r.files.map((f) => [f.name, f.mime, f.size]), [['option-1.svg', 'image/svg+xml', 6], ['option-2.html', 'text/html', 8], ['shot.png', 'image/png', 3]]);
  assert.deepEqual(r.skipped, [{ name: 'notes.exe', reason: 'unsupported type' }, { name: 'a b.txt', reason: 'invalid name' }, { name: 'big.mp4', reason: 'over 20 MiB' }]);
  assert.equal(readFileSync(join(d.blobs, r.files[0].sha256), 'utf8'), '<svg/>');
});

test('`generated` survives a missing, unreadable or unwritable staging dir', { skip: process.getuid?.() === 0 }, (t) => {
  const d = dirs(t);
  const gen = { name: 'changes.diff', data: Buffer.from('diff') };
  rmSync(d.staging, { recursive: true });
  assert.deepEqual(ingest(d.staging, d.blobs, gen).files.map((f) => f.name), ['changes.diff']);
  for (const mode of [0, 0o555]) { // unlistable; listable but not writable
    mkdirSync(d.staging);
    writeFileSync(join(d.staging, 'a.txt'), 'a');
    chmodSync(d.staging, mode);
    try {
      const r = ingest(d.staging, d.blobs, gen);
      assert.deepEqual(r.files.map((f) => f.name), mode ? ['changes.diff', 'a.txt'] : ['changes.diff']);
      assert.deepEqual(r.skipped, mode ? [] : [{ name: '(staging dir)', reason: 'unreadable: EACCES' }]);
    } finally { chmodSync(d.staging, 0o755); }
    rmSync(d.staging, { recursive: true });
  }
});

test('an existing blob is reused only if it reads back identical; bad entries are replaced, a directory is skipped and kept', { skip: process.getuid?.() === 0 }, (t) => {
  const d = dirs(t);
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const names = ['dir', 'link', 'short', 'altered', 'locked', 'good'];
  for (const n of names) writeFileSync(join(d.staging, `${n}.txt`), n.padEnd(8, '.'));
  const bytes = (n: string) => n.padEnd(8, '.');
  mkdirSync(d.blobs);
  mkdirSync(join(d.blobs, sha(bytes('dir'))));
  writeFileSync(join(d.blobs, sha(bytes('dir')), 'keep'), 'keep');
  writeFileSync(join(d.root, 'outside'), bytes('link'));
  symlinkSync(join(d.root, 'outside'), join(d.blobs, sha(bytes('link')))); // a symlink to a file that exists
  writeFileSync(join(d.blobs, sha(bytes('short'))), 'sho'); // truncated
  writeFileSync(join(d.blobs, sha(bytes('altered'))), 'XXXXXXXX'); // same size, other bytes
  writeFileSync(join(d.blobs, sha(bytes('locked'))), bytes('locked'));
  chmodSync(join(d.blobs, sha(bytes('locked'))), 0); // regular but unreadable
  writeFileSync(join(d.blobs, sha(bytes('good'))), bytes('good'));
  const r = ingest(d.staging, d.blobs);
  assert.deepEqual(r.files.map((f) => f.name), ['altered.txt', 'good.txt', 'link.txt', 'locked.txt', 'short.txt']);
  assert.deepEqual(r.skipped, [{ name: 'dir.txt', reason: 'blob path is a directory' }]);
  for (const n of ['altered', 'good', 'link', 'locked', 'short']) {
    assert.ok(lstatSync(join(d.blobs, sha(bytes(n)))).isFile());
    assert.equal(readFileSync(join(d.blobs, sha(bytes(n))), 'utf8'), bytes(n));
  }
  assert.equal(readFileSync(join(d.root, 'outside'), 'utf8'), bytes('link')); // not written through
  assert.equal(readFileSync(join(d.blobs, sha(bytes('dir')), 'keep'), 'utf8'), 'keep'); // untouched
  assert.deepEqual(readdirSync(d.blobs).filter((n) => n.endsWith('.tmp')), []);
});

test('an unreadable staged file is skipped and the others are still ingested', { skip: process.getuid?.() === 0 }, (t) => {
  const d = dirs(t);
  writeFileSync(join(d.staging, 'a.txt'), 'a');
  writeFileSync(join(d.staging, 'b.txt'), 'b');
  writeFileSync(join(d.staging, 'c.txt'), 'c');
  chmodSync(join(d.staging, 'b.txt'), 0);
  const r = ingest(d.staging, d.blobs);
  assert.deepEqual(r.files.map((f) => f.name), ['a.txt', 'c.txt']);
  assert.deepEqual(r.skipped, [{ name: 'b.txt', reason: 'unreadable: EACCES' }]);
});

test('a symlinked runs or blobs dir is refused; outside targets are untouched', (t) => {
  const d = dirs(t);
  const outside = join(d.root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(d.staging, 'a.txt'), 'a');
  // blobs -> outside
  symlinkSync(outside, d.blobs);
  assert.deepEqual(ingest(d.staging, d.blobs), { files: [], skipped: [{ name: 'blobs', reason: 'symlinked store directory' }] });
  assert.deepEqual(readdirSync(outside), []);
  // runs -> a copy of the staging tree outside
  const real = join(d.root, 'real');
  mkdirSync(join(real, '1'), { recursive: true });
  writeFileSync(join(real, '1', 'a.txt'), 'a');
  rmSync(join(d.root, 'runs'), { recursive: true });
  symlinkSync(real, join(d.root, 'runs'));
  assert.deepEqual(ingest(join(d.root, 'runs', '1'), join(d.root, 'blobs2')), { files: [], skipped: [{ name: 'runs', reason: 'symlinked store directory' }] });
  assert.equal(existsSync(join(d.root, 'blobs2')), false);
  // runs -> a dir that lacks the run dir: still reported, not "nothing staged"
  rmSync(join(d.root, 'runs'));
  mkdirSync(join(d.root, 'empty'));
  symlinkSync(join(d.root, 'empty'), join(d.root, 'runs'));
  assert.deepEqual(ingest(join(d.root, 'runs', '2'), join(d.root, 'blobs2')), { files: [], skipped: [{ name: 'runs', reason: 'symlinked store directory' }] });
});

test('a symlinked store root is refused; outside targets are untouched', (t) => {
  const d = dirs(t);
  const outside = join(d.root, 'outside');
  mkdirSync(join(outside, 'runs', '1'), { recursive: true });
  writeFileSync(join(outside, 'runs', '1', 'a.txt'), 'a');
  const store = join(d.root, 'store');
  symlinkSync(outside, store);
  assert.deepEqual(ingest(join(store, 'runs', '1'), join(store, 'blobs')), { files: [], skipped: [{ name: 'store', reason: 'symlinked store directory' }] });
  assert.deepEqual(readdirSync(outside), ['runs']);
});

test('a staging dir that cannot be listed is reported, not thrown; one that vanished yields nothing', { skip: process.getuid?.() === 0 }, (t) => {
  const d = dirs(t);
  writeFileSync(join(d.staging, 'a.txt'), 'a');
  chmodSync(d.staging, 0);
  try { assert.deepEqual(ingest(d.staging, d.blobs), { files: [], skipped: [{ name: '(staging dir)', reason: 'unreadable: EACCES' }] }); }
  finally { chmodSync(d.staging, 0o755); } // so the root's cleanup can delete it, even when the assertion fails
  rmSync(d.staging, { recursive: true, force: true });
  assert.deepEqual(ingest(d.staging, d.blobs), { files: [], skipped: [] });
});

test('an unsearchable store root is reported, not thrown', { skip: process.getuid?.() === 0 }, (t) => {
  const d = dirs(t);
  writeFileSync(join(d.staging, 'a.txt'), 'a');
  chmodSync(d.root, 0);
  try { assert.deepEqual(ingest(d.staging, d.blobs, { name: 'changes.diff', data: Buffer.from('x') }), { files: [], skipped: [{ name: '(artifact store)', reason: 'unreadable: EACCES' }] }); }
  finally { chmodSync(d.root, 0o755); }
});

test('RESEARCH.checkArtifact: a missing README, a missing heading, a file outside the folder each fail with a reason; a valid folder passes', () => {
  const dir = 'docs/factory/artifacts/7-q';
  const valid = '# Q\n\n## Question\nq\n## Findings\nf `a.ts:1`\n## Options and implications\n## Confidence and unknowns\r\n## Recommendation  \n';
  const check = (files: Record<string, string>, changed = Object.keys(files)) => RESEARCH.checkArtifact(changed, (p) => files[p], dir);
  assert.deepEqual(check({ [`${dir}/README.md`]: valid, [`${dir}/data/x.csv`]: '1' }), []);
  assert.deepEqual(check({ [`${dir}/notes.md`]: 'n' }), [`${dir}/README.md is missing or not a regular file`]);
  assert.deepEqual(check({ [`${dir}/README.md`]: valid.replace('## Findings', '### Findings') }), [`${dir}/README.md has no \`## Findings\` heading`]);
  // a heading quoted in a code fence is not a heading; one after the fence closes is
  const fenced = valid.replace('## Findings\n', '````md\n## Findings\n```\n````\n');
  assert.deepEqual(check({ [`${dir}/README.md`]: fenced }), [`${dir}/README.md has no \`## Findings\` heading`]);
  assert.deepEqual(check({ [`${dir}/README.md`]: `~~~\nx\n~~~\n   ${valid}` }), []);
  assert.deepEqual(check({ [`${dir}/README.md`]: valid, 'factory/x.ts': '', [`${dir}-other/a.md`]: '' }), [`factory/x.ts is outside ${dir}/`, `${dir}-other/a.md is outside ${dir}/`]);
});

const DRAFT = '# Use X\n\nStatus: Proposed\n\n## Context\nc `a.ts:1`\n## Options\n### Option 1: X\npros, cons\n### Option 2: Y\npros, cons\n## Recommendation\nX\n';
const FINAL = DRAFT.replace('Status: Proposed', 'Status: Accepted').replace('## Recommendation\nX\n', '## Decision\nOption 1: X.\n## Consequences\nc\n');

test('DECISION.options.check: a draft passes with two `### Option N: <name>` headings outside code; fewer or a missing README fail', () => {
  const dir = 'docs/factory/artifacts/7-d';
  const check = (readme?: string) => DECISION.options!.check([], (p) => p === `${dir}/README.md` ? readme : undefined, dir);
  assert.deepEqual(check(DRAFT), []);
  assert.deepEqual(check(undefined), [`${dir}/README.md is missing or not a regular file`]);
  assert.deepEqual(check(DRAFT.replace('### Option 2: Y', '### Option two')), [`${dir}/README.md has 1 \`### Option N: <name>\` heading, at least 2 are needed`]);
  assert.deepEqual(check(DRAFT.replace('### Option 2: Y\n', '```\n### Option 2: Y\n```\n')), [`${dir}/README.md has 1 \`### Option N: <name>\` heading, at least 2 are needed`]);
});

test('DECISION.checkArtifact: a draft fails on status, Decision and Consequences; the accepted record passes, in its folder only (D-193)', () => {
  const dir = 'docs/factory/artifacts/7-d';
  const check = (files: Record<string, string>, changed = Object.keys(files)) => DECISION.checkArtifact(changed, (p) => files[p], dir);
  assert.deepEqual(check({ [`${dir}/README.md`]: DRAFT }), [
    `${dir}/README.md has no \`Status: Accepted\` line`, `${dir}/README.md has no \`## Decision\` heading`, `${dir}/README.md has no \`## Consequences\` heading`,
  ]);
  assert.deepEqual(check({ [`${dir}/README.md`]: FINAL }), []);
  assert.deepEqual(check({ [`${dir}/README.md`]: FINAL, 'docs/factory/architecture.md': '' }), [`docs/factory/architecture.md is outside ${dir}/`]);
  assert.deepEqual(check({ [`${dir}/README.md`]: FINAL.replace('Status: Accepted', '    Status: Accepted'), 'docs/factory/x.md': '' }),
    [`${dir}/README.md has no \`Status: Accepted\` line`, `docs/factory/x.md is outside ${dir}/`]);
  assert.deepEqual(check({ [`${dir}/README.md`]: FINAL.replace('## Options\n', '') }), [`${dir}/README.md has no \`## Options\` heading`]);
});

const D_README = '# UI\n\n### Option 1: Tabs\nx\n### Option 2: List\ny\n## Recommendation\n1\n';
const D_FINAL = '# UI\n\n## Chosen design\nx\n## Routes and components\nx\n## States\nx\n## Accessibility\nx\n';

test('DESIGN.options.check: two options each with a wireframe pass; one option, a missing wireframe or a README fail', () => {
  const dir = 'docs/factory/artifacts/7-d';
  const check = (files: Record<string, string>) => DESIGN.options!.check(Object.keys(files), (p) => files[p], dir);
  const two = { [`${dir}/README.md`]: D_README, [`${dir}/option-1.svg`]: '<svg/>', [`${dir}/option-2.md`]: '```mermaid\ngraph TD\n```' };
  assert.deepEqual(check(two), []);
  assert.deepEqual(check({ ...two, [`${dir}/option-2.md`]: undefined as never, [`${dir}/option-2.html`]: '<p>' }), []);
  assert.deepEqual(check({ [`${dir}/option-1.svg`]: '<svg/>' }), [`${dir}/README.md is missing or not a regular file`]);
  assert.deepEqual(check({ ...two, [`${dir}/README.md`]: D_README.replace('### Option 2: List', '### Option two') }),
    [`${dir}/README.md has 1 distinct \`### Option N: <name>\` heading, at least 2 are needed`, `${dir}/option-2.* has no \`### Option 2\` heading`]);
  const { [`${dir}/option-2.md`]: _, ...one } = two;
  assert.deepEqual(check(one), [`${dir}/option-2.svg, option-2.html or option-2.md is missing for \`### Option 2\``]);
  assert.deepEqual(check({ [`${dir}/README.md`]: D_README.replace('### Option 2: List', ''), [`${dir}/option-1.svg`]: '<svg/>' }),
    [`${dir}/README.md has 1 distinct \`### Option N: <name>\` heading, at least 2 are needed`]);
  // two headings sharing a number resolve to one wireframe file: that is one option
  assert.deepEqual(check({ ...two, [`${dir}/README.md`]: D_README.replace('### Option 2: List', '### Option 1: List'), [`${dir}/option-2.md`]: undefined as never }),
    [`${dir}/README.md has 1 distinct \`### Option N: <name>\` heading, at least 2 are needed`, `${dir}/README.md repeats an option number`]);
  assert.deepEqual(check({ ...two, [`${dir}/option-2.svg`]: '<svg/>' }), [`${dir}/option-2 has more than one wireframe file`]);
  assert.deepEqual(check({ ...two, [`${dir}/option-3.svg`]: '<svg/>' }), [`${dir}/option-3.* has no \`### Option 3\` heading`]);
});

test('DESIGN.options.gate: the question names the item; the recommendation is the README then the wireframe paths only', () => {
  const g = DESIGN.options!.gate;
  assert.equal(g.kind, 'design');
  assert.equal(g.question(7, 'Settings page'), 'Choose a design for #7 Settings page');
  assert.equal(g.recommendation('# R\n', ['README.md', 'option-2.svg', 'notes.txt', 'option-1.html'], 'd'), '# R\n\n\n## Wireframes\n\n- `d/option-1.html`\n- `d/option-2.svg`');
});

test('DESIGN.checkArtifact: the final folder needs the four headings and a wireframe, and nothing changes outside it', () => {
  const dir = 'docs/factory/artifacts/7-d';
  const check = (files: Record<string, string>, changed = Object.keys(files)) => DESIGN.checkArtifact(changed, (p) => files[p], dir);
  const ok = { [`${dir}/README.md`]: D_FINAL, [`${dir}/wireframe.svg`]: '<svg/>', [`${dir}/option-1.svg`]: '<svg/>' };
  assert.deepEqual(check(ok), []);
  assert.deepEqual(check({ ...ok, [`${dir}/wireframe.svg`]: undefined as never, [`${dir}/wireframe.md`]: 'm' }), []);
  assert.deepEqual(check({ [`${dir}/README.md`]: D_FINAL, [`${dir}/option-1.svg`]: '<svg/>' }), [`${dir}/wireframe.svg, wireframe.html or wireframe.md is missing or not a regular file`]);
  assert.deepEqual(check({ ...ok, [`${dir}/README.md`]: D_FINAL.replace('## States\nx\n', '') }), [`${dir}/README.md has no \`## States\` heading`]);
  assert.deepEqual(check(ok, [...Object.keys(ok), 'src/a.ts']), [`src/a.ts is outside ${dir}/`]);
});

test('slug: punctuation collapses, unicode is dropped, at most 40 chars with no trailing dash', () => {
  assert.equal(slug('Hello, World! -- v2'), 'hello-world-v2');
  assert.equal(slug('  Ünïcode café 日本'), 'n-code-caf');
  assert.equal(slug('a'.repeat(39) + ' b'), 'a'.repeat(39));
  assert.equal(slug('x'.repeat(60)), 'x'.repeat(40));
  assert.equal(artifactDir({ id: 7, title: 'Survey: API' }), 'docs/factory/artifacts/7-survey-api');
});

test('findArtifactDir matches by id prefix after a title change; 1- does not match 10-', (t) => {
  const { root } = dirs(t);
  mkdirSync(join(root, 'docs/factory/artifacts/10-other'), { recursive: true });
  mkdirSync(join(root, 'docs/factory/artifacts/1-old-title'), { recursive: true });
  assert.equal(findArtifactDir(root, 1), 'docs/factory/artifacts/1-old-title');
  assert.equal(findArtifactDir(root, 2), undefined);
  assert.equal(findArtifactDir(join(root, 'nope'), 1), undefined);
});

test('listArtifactFiles: recursive, sorted, capped at 50', (t) => {
  const { root } = dirs(t);
  const d = join(root, 'a');
  mkdirSync(join(d, 'sub'), { recursive: true });
  writeFileSync(join(d, 'z.md'), ''); writeFileSync(join(d, 'sub', 'b.md'), '');
  assert.deepEqual(listArtifactFiles(root, 'a'), ['sub/b.md', 'z.md']);
  for (let n = 0; n < 60; n++) writeFileSync(join(d, `f${String(n).padStart(2, '0')}`), '');
  assert.equal(listArtifactFiles(root, 'a').length, 50);
});

test('priorOutputs (D-191): done siblings and done dependencies, deduplicated in id order, with PR and files; a stored folder by its absolute path, else the legacy committed one', (t) => {
  const { root } = dirs(t);
  const state = join(root, 'state');
  const db = openDb(join(root, 'f.db'));
  t.after(() => db.close());
  const store = createStore(db, createBus());
  const p = store.createItem({ title: 'p', body: '' });
  const q = store.createItem({ title: 'q', body: '' });
  const mk = (title: string, parent_id: number | null, status: 'done' | 'ready' = 'done', template?: 'research') => store.createItem({ title, body: '', parent_id, status, template });
  const a = mk('Survey API\n## Injected *x*', p.id);
  const b = mk('No output', p.id);
  const research = mk('Research', p.id, 'done', 'research');
  const self = mk('Me', p.id, 'ready');
  const pending = mk('Pending', p.id, 'ready');
  const other = mk('Other', q.id);
  const cousin = mk('Depended on', q.id); // another parent: listed only as a dependency
  store.addDep(self.id, cousin.id);
  store.addDep(self.id, a.id); // a sibling and a dependency: listed once
  store.addDep(self.id, pending.id); // not done: not listed
  let attempt = 0;
  const mkRun = (item_id: number, status: 'completed' | 'failed', pr_url: string) => {
    const r = store.createRun({ item_id, template: 'change', attempt: ++attempt });
    store.updateRun(r.id, { pr_url });
    store.transitionRun(r.id, 'pending', 'running'); store.transitionRun(r.id, 'running', status);
  };
  mkRun(a.id, 'failed', 'https://x/pr/1'); mkRun(a.id, 'completed', 'https://x/pr/2'); mkRun(a.id, 'failed', 'https://x/pr/3');
  const dir = join(root, 'docs/factory/artifacts', `${a.id}-renamed`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'decision.md'), ''); writeFileSync(join(dir, 'notes.md'), ''); writeFileSync(join(dir, 'a\nb.md'), '');
  mkdirSync(join(root, 'docs/factory/artifacts', `${other.id}-other`), { recursive: true });
  for (const [id, files] of [[research.id, ['README.md', 'raw/A · 2.png']], [cousin.id, ['README.md']]] as const) {
    for (const f of files) { mkdirSync(join(outputDir(state, id), f, '..'), { recursive: true }); writeFileSync(join(outputDir(state, id), f), ''); }
  }
  // a stored folder wins over a legacy one of the same item
  mkdirSync(join(root, 'docs/factory/artifacts', `${research.id}-legacy`), { recursive: true });
  const lines = [
    `- #${a.id} Survey API \\#\\# Injected \\*x\\* (template change) — PR https://x/pr/2`,
    `  outputs: docs/factory/artifacts/${a.id}-renamed/ — "a\\nb.md", decision.md, notes.md`,
    `- #${b.id} No output (template change)`,
    `- #${research.id} Research (template research)`,
    `  outputs: ${state}/outputs/${research.id}/ — README.md, "raw/A · 2.png"`,
    `- #${cousin.id} Depended on (template change)`,
    `  outputs: ${state}/outputs/${cousin.id}/ — README.md`,
  ];
  assert.equal(priorOutputs(store, state, root, self), lines.join('\n'));
  // an unrelated root item that only depends on the research item lists it too
  const unrelated = mk('Unrelated', null, 'ready');
  store.addDep(unrelated.id, research.id);
  assert.equal(priorOutputs(store, state, root, unrelated), lines.slice(3, 5).join('\n'));
  assert.equal(priorOutputs(store, state, root, p), '');
  assert.equal(priorOutputs(store, state, root, mk('Lone', mk('Parent', q.id, 'ready').id, 'ready')), '');
});

/** A clone with one commit holding folder `dir`: names with spaces and non-ASCII, a nested file, a symlink and a file outside it. */
function commitFolder(t: TestContext) {
  const { root } = dirs(t);
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'docs/x/raw'), { recursive: true });
  git(root, ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'docs/x/README.md'), '# R\n');
  writeFileSync(join(repo, 'docs/x/A · 2 repositories.png'), 'png');
  writeFileSync(join(repo, 'docs/x/raw/r.csv'), '1\n');
  chmodSync(join(repo, 'docs/x/raw/r.csv'), 0o755);
  writeFileSync(join(repo, 'outside.md'), 'no');
  symlinkSync('README.md', join(repo, 'docs/x/link.md'));
  git(repo, ['add', '-A']);
  git(repo, ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x']);
  return { root, repo, state: join(root, 'state'), sha: git(repo, ['rev-parse', 'HEAD']) };
}

test('storeFromCommit (D-191): the folder as it is at the commit, regular files only, replacing an earlier attempt; a re-run after a crash ends the same', (t) => {
  const { repo, state, sha } = commitFolder(t);
  writeFileSync(join(repo, 'docs/x/README.md'), 'uncommitted\n'); // the commit, not the worktree
  const files = ['A · 2 repositories.png', 'README.md', 'raw/r.csv'];
  mkdirSync(join(outputDir(state, 7), 'old'), { recursive: true }); // an earlier attempt's folder
  writeFileSync(join(outputDir(state, 7), 'old', 'gone.md'), '');
  mkdirSync(join(state, 'outputs', '.tmp-7-dead'), { recursive: true }); // left by a crash
  mkdirSync(join(state, 'outputs', '.tmp-70-other'), { recursive: true }); // another item's
  assert.equal(storeFromCommit(state, repo, sha, 'docs/x', 7), outputDir(state, 7));
  assert.deepEqual(storedOutputs(state, 7), { dir: outputDir(state, 7), files, more: 0 });
  assert.equal(readFileSync(join(outputDir(state, 7), 'README.md'), 'utf8'), '# R\n');
  assert.deepEqual(readdirSync(join(state, 'outputs')).sort(), ['.tmp-70-other', '7']);
  storeFromCommit(state, repo, sha, 'docs/x', 7); // a re-run
  assert.deepEqual(storedOutputs(state, 7)!.files, files);
  assert.equal(lstatSync(join(outputDir(state, 7), 'raw/r.csv')).mode & 0o111, 0o111); // the executable bit is kept
  assert.equal(lstatSync(join(outputDir(state, 7), 'README.md')).mode & 0o111, 0);
  // a crash between moving the old folder aside and renaming the new one into place: the old folder is restored, even when the retry fails
  renameSync(outputDir(state, 7), join(state, 'outputs', '.old-7-crash'));
  assert.throws(() => storeFromCommit(state, repo, '0'.repeat(40), 'docs/x', 7));
  assert.deepEqual(storedOutputs(state, 7)!.files, files);
  assert.deepEqual(readdirSync(join(state, 'outputs')).sort(), ['.tmp-70-other', '7']);
  assert.equal(storedFile(state, 7, 'A · 2 repositories.png')!.toString(), 'png');
});

test('storedOutputs (D-191): a symlink or FIFO in the folder is neither listed nor served, a symlinked outputs or item folder is not followed, and the listing is capped', (t) => {
  const { root, repo, state, sha } = commitFolder(t);
  storeFromCommit(state, repo, sha, 'docs/x', 1);
  const d = outputDir(state, 1);
  symlinkSync(join(repo, 'outside.md'), join(d, 'leak.md'));
  symlinkSync(join(repo, 'docs'), join(d, 'leakdir'));
  execFileSync('mkfifo', [join(d, 'fifo')]);
  assert.deepEqual(storedOutputs(state, 1)!.files, ['A · 2 repositories.png', 'README.md', 'raw/r.csv']);
  for (const p of ['leak.md', 'leakdir/x/README.md', 'fifo', '../1/README.md', `${d}/README.md`]) assert.equal(storedFile(state, 1, p), undefined, p);
  symlinkSync(d, outputDir(state, 2)); // a symlinked item folder
  assert.equal(storedOutputs(state, 2), null);
  const other = join(root, 'other');
  mkdirSync(join(other, '3'), { recursive: true });
  writeFileSync(join(other, '3', 'secret.md'), '');
  const state2 = join(root, 'state2');
  mkdirSync(state2);
  symlinkSync(other, join(state2, 'outputs')); // a symlinked outputs root
  assert.equal(storedOutputs(state2, 3), null);
  assert.throws(() => storeFromCommit(state2, repo, sha, 'docs/x', 3), /is a symlink/);
  for (let n = 0; n < MAX_FILES + 5; n++) writeFileSync(join(d, `f${String(n).padStart(2, '0')}`), '');
  const s = storedOutputs(state, 1)!;
  assert.equal(s.files.length, MAX_FILES);
  assert.equal(s.more, 8);
});

test('prTitle: a Conventional Commit item title keeps its prefix, with the item id after it; any other title is `#id title`', () => {
  assert.equal(prTitle(170, 'feat(factory): move an item'), 'feat(factory): #170 move an item');
  assert.equal(prTitle(170, 'fix(factory)!: drop the key'), 'fix(factory)!: #170 drop the key');
  assert.equal(prTitle(170, 'docs: release steps'), 'docs: #170 release steps');
  assert.equal(prTitle(170, 'Move an existing item'), '#170 Move an existing item');
  assert.equal(prTitle(170, 'Design: Work Items page'), '#170 Design: Work Items page'); // a capitalised word is not a type
  assert.equal(prTitle(170, 'factory init: check prerequisites'), '#170 factory init: check prerequisites'); // a space before the colon is not a type
});
