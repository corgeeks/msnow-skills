import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createForge } from './forge.ts';
import { createQueue, DAEMON_COMMIT_FLAGS, git } from './git.ts';
import { makeRepos } from '../../test/fixtures/git-repos.ts';

const fakeGh = join(import.meta.dirname, '../../test/fakes/fake-gh.ts');

function setup(baseBranch?: string) {
  const r = makeRepos();
  const statePath = join(r.dir, 'gh-state.json');
  process.env.FAKE_GH_REMOTE = r.origin;
  process.env.FAKE_GH_STATE = statePath;
  const forge = createForge({ root: r.root, mainWorktree: r.mainWorktree, queue: createQueue(), ghCommand: [process.execPath, fakeGh], baseBranch });
  const ghState = () => JSON.parse(readFileSync(statePath, 'utf8'));
  return { ...r, statePath, forge, ghState, [Symbol.dispose]: () => rmSync(r.dir, { recursive: true, force: true }) };
}

// Pushes a branch `factory/1-1` with one new file from a linked worktree; returns its SHA.
function makeBranch(s: ReturnType<typeof setup>, file = 'feature.txt') {
  const wt = join(s.dir, 'wt');
  git(s.root, ['worktree', 'add', '-b', 'factory/1-1', wt, 'origin/main']);
  writeFileSync(join(wt, file), 'hello\n');
  git(wt, ['add', file]);
  git(wt, [...DAEMON_COMMIT_FLAGS, 'commit', '-m', 'feature']);
  return { wt, sha: git(wt, ['rev-parse', 'HEAD']) };
}

test('ensureMainWorktree creates, re-syncs, and follows origin without touching root', async () => {
  using s = setup();
  const rootSnap = () => [git(s.root, ['rev-parse', 'HEAD']), git(s.root, ['symbolic-ref', 'HEAD']), git(s.root, ['status', '--porcelain'])];
  const before = rootSnap();
  await s.forge.ensureMainWorktree();
  assert.equal(git(s.mainWorktree, ['rev-parse', 'HEAD']), git(s.root, ['rev-parse', 'origin/main']));
  assert.throws(() => git(s.mainWorktree, ['symbolic-ref', '-q', 'HEAD']));
  await s.forge.ensureMainWorktree();

  const other = join(s.dir, 'other');
  git(s.dir, ['clone', s.origin, other]);
  writeFileSync(join(other, 'new.txt'), 'x\n');
  git(other, ['add', '.']);
  git(other, [...DAEMON_COMMIT_FLAGS, 'commit', '-m', 'new']);
  git(other, ['push', 'origin', 'main']);
  await s.forge.ensureMainWorktree();
  assert.equal(git(s.mainWorktree, ['rev-parse', 'HEAD']), git(other, ['rev-parse', 'HEAD']));
  assert.deepEqual(rootSnap(), before);
});

test('a slow checkout of the main worktree does not block the event loop (D-185a)', async () => {
  using s = setup();
  const hooks = join(s.dir, 'hooks');
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\nsleep 1\n', { mode: 0o755 }); // stands in for a large checkout
  git(s.root, ['config', 'core.hooksPath', hooks]);
  let last = performance.now(), gap = 0;
  const timer = setInterval(() => { const t = performance.now(); gap = Math.max(gap, t - last); last = t; }, 10);
  const from = performance.now();
  await s.forge.ensureMainWorktree();
  gap = Math.max(gap, performance.now() - last);
  clearInterval(timer);
  assert.ok(performance.now() - from > 1000, 'the hook did not run');
  assert.ok(gap < 700, `blocked for ${Math.round(gap)} ms`);
});

test('ensureMainWorktree replaces a directory there that is not a worktree of this checkout, without touching its owner', async () => {
  using s = setup();
  const other = join(s.dir, 'other');
  git(s.dir, ['clone', s.origin, other]);
  git(other, ['worktree', 'add', '--detach', s.mainWorktree, 'HEAD']); // a removed repository's main worktree, same name
  const common = (cwd: string) => realpathSync(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  await s.forge.ensureMainWorktree();
  assert.equal(common(s.mainWorktree), common(s.root));
  assert.equal(git(other, ['status', '--porcelain']), '');
  rmSync(s.mainWorktree, { recursive: true });
  mkdirSync(s.mainWorktree);
  writeFileSync(join(s.mainWorktree, 'stray.txt'), 'x\n'); // a plain directory
  await s.forge.ensureMainWorktree();
  assert.equal(common(s.mainWorktree), common(s.root));
  assert.equal(existsSync(join(s.mainWorktree, 'stray.txt')), false);
});

test('syncMain discards dirty and untracked files', async () => {
  using s = setup();
  await s.forge.ensureMainWorktree();
  writeFileSync(join(s.mainWorktree, 'README.md'), 'dirty\n');
  writeFileSync(join(s.mainWorktree, 'junk.txt'), 'junk\n');
  await s.forge.syncMain();
  assert.equal(readFileSync(join(s.mainWorktree, 'README.md'), 'utf8'), '# test\n');
  assert.equal(existsSync(join(s.mainWorktree, 'junk.txt')), false);
});

test('branch flow: push, open, comment, view, merge, sync', async () => {
  using s = setup();
  await s.forge.ensureMainWorktree();
  const { wt, sha } = makeBranch(s);
  await s.forge.pushBranch(wt, 'factory/1-1');
  const pr = await s.forge.openPr({ branch: 'factory/1-1', title: 'Feature', body: 'body text' });
  assert.deepEqual(pr, { number: 1, url: 'https://github.com/fake/repo/pull/1' });
  await s.forge.commentPr(1, 'a comment');
  assert.deepEqual(s.ghState().prs['1'].comments, ['a comment']);
  assert.deepEqual(await s.forge.prState(1), { number: 1, state: 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', headRefOid: sha, checks: 0 });

  await assert.rejects(s.forge.mergePr(1, '0'.repeat(40)), /head commit mismatch/);
  assert.equal((await s.forge.prState(1)).state, 'OPEN');
  await s.forge.mergePr(1, sha);
  assert.equal((await s.forge.prState(1)).state, 'MERGED');
  await s.forge.syncMain();
  assert.equal(git(s.mainWorktree, ['log', '-1', '--format=%s']), 'Feature (#1)'); // the squash subject is the PR title, whatever the branch's commits say
  assert.equal(readFileSync(join(s.mainWorktree, 'feature.txt'), 'utf8'), 'hello\n');
});

test('prState retries while mergeable is UNKNOWN', async () => {
  using s = setup();
  const { wt } = makeBranch(s);
  await s.forge.pushBranch(wt, 'factory/1-1');
  await s.forge.openPr({ branch: 'factory/1-1', title: 'T', body: 'b' });
  const st = s.ghState();
  st.prs['1'].unknownViews = 1;
  writeFileSync(s.statePath, JSON.stringify(st));
  const t0 = Date.now();
  assert.equal((await s.forge.prState(1)).mergeable, 'MERGEABLE');
  assert.ok(Date.now() - t0 >= 1900);
});

test('closePr records CLOSED; deleteRemoteBranch is idempotent', async () => {
  using s = setup();
  const { wt } = makeBranch(s);
  await s.forge.pushBranch(wt, 'factory/1-1');
  await s.forge.openPr({ branch: 'factory/1-1', title: 'T', body: 'b' });
  await s.forge.closePr(1, 'nope');
  assert.equal((await s.forge.prState(1)).state, 'CLOSED');
  assert.deepEqual(s.ghState().prs['1'].comments, ['nope']);

  await s.forge.deleteRemoteBranch('factory/1-1');
  assert.equal(git(s.root, ['ls-remote', 'origin', 'refs/heads/factory/1-1']), '');
  await s.forge.deleteRemoteBranch('factory/1-1');
});

test('syncMain waits for a job already holding the queue', async () => {
  const r = makeRepos();
  try {
    const queue = createQueue();
    const forge = createForge({ root: r.root, mainWorktree: r.mainWorktree, queue });
    await forge.ensureMainWorktree();
    const order: string[] = [];
    let release!: () => void;
    const held = queue.run(() => new Promise<void>((res) => { release = () => { order.push('job'); res(); }; }));
    const sync = forge.syncMain().then(() => order.push('sync'));
    await new Promise((res) => setTimeout(res, 50));
    assert.deepEqual(order, []);
    release();
    await Promise.all([held, sync]);
    assert.deepEqual(order, ['job', 'sync']);
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
});

test('a base branch other than main: the main worktree tracks it, the PR targets it and the merge lands on it', async () => {
  using s = setup('feat/big');
  git(s.root, ['push', 'origin', 'main:refs/heads/feat/big']);
  const other = join(s.dir, 'other');
  git(s.dir, ['clone', '-b', 'feat/big', s.origin, other]);
  writeFileSync(join(other, 'big.txt'), 'only on the feature branch\n');
  git(other, ['add', '.']);
  git(other, [...DAEMON_COMMIT_FLAGS, 'commit', '-m', 'big']);
  git(other, ['push', 'origin', 'feat/big']);
  const main = git(s.root, ['rev-parse', 'origin/main']);

  await s.forge.ensureMainWorktree();
  assert.equal(readFileSync(join(s.mainWorktree, 'big.txt'), 'utf8'), 'only on the feature branch\n');
  const wt = join(s.dir, 'wt');
  git(s.root, ['worktree', 'add', '-b', 'factory/1-1', wt, 'origin/feat/big']);
  writeFileSync(join(wt, 'feature.txt'), 'hello\n');
  git(wt, ['add', 'feature.txt']);
  git(wt, [...DAEMON_COMMIT_FLAGS, 'commit', '-m', 'feature']);
  await s.forge.pushBranch(wt, 'factory/1-1');
  await s.forge.openPr({ branch: 'factory/1-1', title: 'feat: x', body: 'b' });
  assert.equal(s.ghState().prs['1'].base, 'feat/big');
  await s.forge.mergePr(1, git(wt, ['rev-parse', 'HEAD']));
  await s.forge.syncMain();
  assert.equal(readFileSync(join(s.mainWorktree, 'feature.txt'), 'utf8'), 'hello\n');
  assert.equal(git(s.mainWorktree, ['log', '-1', '--format=%s']), 'feat: x (#1)');
  assert.equal(git(s.root, ['rev-parse', 'origin/main']), main); // main is untouched
});

/** A pre-push hook that pushes a foreign commit to origin/main first, once or on every push: the factory's push is then non-fast-forward. */
function racingHook(s: ReturnType<typeof setup>, everyTime: boolean) {
  const marker = join(s.dir, 'hook-ran');
  writeFileSync(join(s.root, '.git', 'hooks', 'pre-push'), `#!/bin/sh
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX
${everyTime ? '' : `[ -e '${marker}' ] && exit 0\n`}touch '${marker}'
d=$(mktemp -d)
git clone -q '${s.origin}' "$d/c" && cd "$d/c" &&
  git -c user.name=x -c user.email=x@localhost -c commit.gpgsign=false commit -q --allow-empty -m "foreign $$" &&
  git push -q origin HEAD:main
rm -rf "$d"
exit 0
`, { mode: 0o755 });
}

test('commitDir (D-179) commits the folder as it is at the sha, all files and nothing else, retrying a non-fast-forward push once', async () => {
  using s = setup();
  await s.forge.ensureMainWorktree();
  const { wt } = makeBranch(s, 'outside.txt');
  const dir = 'docs/a';
  for (const [p, c] of [['README.md', '# r\n'], ['raw/x.csv', '1\n']]) {
    mkdirSync(dirname(join(wt, dir, p)), { recursive: true });
    writeFileSync(join(wt, dir, p), c);
  }
  git(wt, ['add', '.']);
  git(wt, [...DAEMON_COMMIT_FLAGS, 'commit', '-m', 'doc']);
  const sha = git(wt, ['rev-parse', 'HEAD']);
  racingHook(s, false);
  await s.forge.commitDir(sha, dir, 'Survey (#7)');
  git(s.root, ['fetch', '-q', 'origin']);
  assert.deepEqual(git(s.root, ['log', '-2', '--format=%s', 'origin/main']).split('\n').map((x) => x.replace(/\d+$/, '')), ['Survey (#7)', 'foreign ']);
  assert.equal(git(s.root, ['diff', '--name-only', 'origin/main~1', 'origin/main']), `${dir}/README.md\n${dir}/raw/x.csv`);
  assert.equal(git(s.root, ['rev-parse', `origin/main:${dir}`]), git(s.root, [`rev-parse`, `${sha}:${dir}`]));
  assert.equal(git(s.mainWorktree, ['rev-parse', 'HEAD']), git(s.root, ['rev-parse', 'origin/main']));
  const tip = git(s.root, ['rev-parse', 'origin/main']);
  await s.forge.commitDir(sha, dir, 'Survey (#7)'); // a re-run after the push commits nothing
  git(s.root, ['fetch', '-q', 'origin']);
  assert.equal(git(s.root, ['rev-parse', 'origin/main']), tip);
});

test('commitDir (D-179) gives up after the second non-fast-forward', async () => {
  using s = setup();
  await s.forge.ensureMainWorktree();
  const { sha } = makeBranch(s, 'b.md');
  racingHook(s, true);
  await assert.rejects(s.forge.commitDir(sha, 'b.md', 'B (#8)'), /rejected|fetch first|non-fast-forward/);
  git(s.root, ['fetch', '-q', 'origin']);
  assert.ok(!git(s.root, ['log', '--format=%s', 'origin/main']).includes('B (#8)'));
});

test('commitDir (D-179) refuses to replace a folder someone else changed on the base since the run forked', async () => {
  using s = setup();
  await s.forge.ensureMainWorktree();
  const { sha } = makeBranch(s, 'c.md');
  const other = join(s.dir, 'other');
  git(s.dir, ['clone', s.origin, other]);
  writeFileSync(join(other, 'c.md'), 'theirs\n');
  git(other, ['add', '.']);
  git(other, [...DAEMON_COMMIT_FLAGS, 'commit', '-m', 'theirs']);
  git(other, ['push', 'origin', 'main']);
  await assert.rejects(s.forge.commitDir(sha, 'c.md', 'C (#9)'), /changed on main since the run forked/);
  git(s.root, ['fetch', '-q', 'origin']);
  assert.equal(git(s.root, ['show', 'origin/main:c.md']), 'theirs');
});
