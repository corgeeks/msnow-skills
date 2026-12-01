import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ingest, MAX_FILE, MAX_FILES, publish } from './artifacts.ts';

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

test('`first` is ingested ahead of the caps: it fits even when 50 files sort before it', (t) => {
  const d = dirs(t);
  for (let i = 0; i < MAX_FILES; i++) writeFileSync(join(d.staging, `a${String(i).padStart(2, '0')}.txt`), String(i));
  writeFileSync(join(d.staging, 'changes.diff'), 'diff');
  const r = ingest(d.staging, d.blobs, 'changes.diff');
  assert.equal(r.files.length, MAX_FILES);
  assert.equal(r.files[0].name, 'changes.diff');
  assert.deepEqual(r.skipped, [{ name: 'a49.txt', reason: 'over 50 files' }]);

  const big = dirs(t);
  for (let i = 0; i < 5; i++) writeFileSync(join(big.staging, `a${i}.mp4`), Buffer.alloc(MAX_FILE, i));
  writeFileSync(join(big.staging, 'changes.diff'), Buffer.alloc(MAX_FILE, 9));
  const b = ingest(big.staging, big.blobs, 'changes.diff');
  assert.deepEqual(b.files.map((f) => f.name), ['changes.diff', 'a0.mp4', 'a1.mp4', 'a2.mp4', 'a3.mp4']);
  assert.deepEqual(b.skipped, [{ name: 'a4.mp4', reason: 'over 100 MiB total' }]);
});

test('publish replaces a symlink or hard link by rename and moves a directory aside; nothing is written through or deleted', (t) => {
  const d = dirs(t);
  const target = join(d.root, 'target.txt');
  writeFileSync(target, 'original');
  symlinkSync(target, join(d.staging, 'a.diff'));
  linkSync(target, join(d.staging, 'b.diff'));
  mkdirSync(join(d.staging, 'c.diff'));
  writeFileSync(join(d.staging, 'c.diff', 'x'), 'x');
  // a directory squatting on the old fixed temp name must not matter either
  mkdirSync(join(d.staging, '.c.diff.tmp'));
  writeFileSync(join(d.staging, '.c.diff.tmp', 'y'), 'y');
  for (const n of ['a.diff', 'b.diff', 'c.diff']) publish(d.staging, n, Buffer.from('new'));
  assert.equal(readFileSync(target, 'utf8'), 'original');
  const left = readdirSync(d.staging).sort();
  assert.deepEqual(left.filter((n) => !n.startsWith('.')), ['a.diff', 'b.diff', 'c.diff']);
  assert.ok(lstatSync(join(d.staging, 'c.diff')).isFile());
  const moved = left.find((n) => /^\.c\.diff\.[0-9a-f]+\.tmp\.dir$/.test(n))!;
  assert.equal(readFileSync(join(d.staging, moved, 'x'), 'utf8'), 'x');
  assert.equal(readFileSync(join(d.staging, '.c.diff.tmp', 'y'), 'utf8'), 'y');
  assert.equal(left.filter((n) => n.endsWith('.tmp') && n !== '.c.diff.tmp').length, 0);
  assert.deepEqual(ingest(d.staging, d.blobs).files.map((f) => [f.name, f.size]), [['a.diff', 3], ['b.diff', 3], ['c.diff', 3]]);
});

test('an existing hash path that is not a regular blob is replaced, never reused', (t) => {
  const d = dirs(t);
  writeFileSync(join(d.staging, 'a.txt'), 'same');
  writeFileSync(join(d.staging, 'b.txt'), 'other');
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  mkdirSync(d.blobs);
  mkdirSync(join(d.blobs, sha('same'))); // a directory squatting on the hash
  const outside = join(d.root, 'outside');
  writeFileSync(outside, 'other');
  symlinkSync(outside, join(d.blobs, sha('other'))); // a symlink to a file that exists
  const r = ingest(d.staging, d.blobs);
  assert.equal(r.files.length, 2);
  for (const s of ['same', 'other']) {
    assert.ok(lstatSync(join(d.blobs, sha(s))).isFile());
    assert.equal(readFileSync(join(d.blobs, sha(s)), 'utf8'), s);
  }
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
