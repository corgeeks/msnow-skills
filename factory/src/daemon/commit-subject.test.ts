import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DAEMON_COMMIT_FLAGS } from './git.ts';
import { prTitle } from './artifacts.ts';

// The repository's commit-msg hook and pull request title check (prek.toml, .github/workflows/commit-subject.yml).
const script = join(import.meta.dirname, '../../../.github/scripts/check-commit-subject.mjs');
const check = (title: string) => spawnSync(process.execPath, [script, '--pr-title'], { env: { ...process.env, PR_TITLE: title }, encoding: 'utf8' });

test('the subject check accepts Conventional Commit subjects and what Git, the daemon and the bots write', () => {
  for (const ok of [
    'feat(factory): move an item', 'fix: a typo', 'feat(factory)!: drop the key', 'docs(readme): release steps',
    prTitle(170, 'feat(factory): move an item'),
    'factory: state (#1 done)', "Merge branch 'main' into x", 'Revert "feat: x"', 'fixup! feat: x',
    'chore(deps): update dependency lucide-react to v1.91.0 (#117)', 'chore(main): release factory 0.1.0',
  ]) assert.equal(check(ok).status, 0, ok);
});

test('the subject check rejects other subjects and says how to write one', () => {
  for (const bad of ['#174 Software-factory skill', prTitle(170, 'Move an existing item'), 'Gate text renders as Markdown', 'feat:no space', 'Feat: capital', 'feat(factory) : space', 'unknown: type', '']) {
    const r = check(bad);
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /not a Conventional Commit subject[\s\S]*feat\(factory\): /);
  }
});

test('the subject check reads the first non-comment line of a commit message file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'subject-'));
  try {
    const f = join(dir, 'MSG');
    writeFileSync(f, '# a comment\n\nfix(factory): retry\n\nNot a subject: body text\n');
    assert.equal(spawnSync(process.execPath, [script, f]).status, 0);
    writeFileSync(f, 'Retry the merge\n\nfix(factory): this is the body\n');
    assert.equal(spawnSync(process.execPath, [script, f]).status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a daemon commit does not run the repository hooks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hooks-'));
  try {
    const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    g('init', '-q');
    writeFileSync(join(dir, '.git/hooks/commit-msg'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(dir, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(dir, 'a'), 'a\n');
    g('add', 'a');
    assert.throws(() => g('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'x'));
    g(...DAEMON_COMMIT_FLAGS, 'commit', '-m', 'factory: state');
    assert.equal(g('log', '-1', '--format=%s').trim(), 'factory: state');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
