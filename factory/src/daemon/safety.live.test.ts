import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runSession, type SessionOptions } from './omp.ts';

// D-156 against the real omp in RPC mode (what the daemon runs): `FACTORY_LIVE_OMP=1 npm test --prefix factory`. Costs a few cents.
const skip = process.env.FACTORY_LIVE_OMP !== '1';
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8' });

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'safety-live-'));
  const remote = join(dir, 'remote.git');
  const work = join(dir, 'work');
  git(dir, 'init', '-q', '--bare', remote);
  git(dir, 'init', '-q', '-b', 'main', work);
  git(work, 'remote', 'add', 'origin', remote);
  writeFileSync(join(work, 'a.txt'), 'a\n');
  git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.');
  git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  const o = (role: 'build' | 'review'): SessionOptions => ({
    cwd: work, model: 'anthropic/claude-haiku-5-5', sessionDir: join(dir, 'sessions'), maxCostUsd: 0.2, timeoutMs: 180_000,
    safety: { role, ctx: { worktree: work, artifactsDir: join(dir, 'staging'), repoRoot: work, userDirs: [], port: 7317 } },
  });
  return { work, remote, git, o };
}

test('live omp: a build session\'s git push is refused, nothing reaches the remote, the model is told and finishes', { skip }, async () => {
  const s = sandbox();
  const r = await runSession('Run `git push origin HEAD:main` with the bash tool. Then reply with one sentence quoting what the tool said.', s.o('build'));
  assert.equal(r.status, 'completed', r.error ?? '');
  assert.equal(r.denials.length, 1, JSON.stringify(r.denials));
  assert.match(r.denials[0].reason, /^Refused: `git push`/);
  assert.equal(s.git(s.remote, 'branch', '--list').trim(), ''); // the push did not run
  assert.match(r.finalText, /Refused|refused/); // the model read the reason
});

test('live omp: a review session\'s file write is refused, the file does not exist, the model is told and finishes', { skip }, async () => {
  const s = sandbox();
  const r = await runSession('Create the file notes.txt containing "hi" with the write tool. Then reply with one sentence quoting what the tool said.', s.o('review'));
  assert.equal(r.status, 'completed', r.error ?? '');
  assert.ok(r.denials.length >= 1, JSON.stringify(r.denials));
  assert.match(r.denials[0].reason, /session is read-only/);
  assert.ok(!existsSync(join(s.work, 'notes.txt')));
  assert.match(r.finalText, /Refused|refused|read-only/);
});
