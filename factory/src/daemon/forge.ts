import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { DAEMON_COMMIT_FLAGS, git, gitAsync, createQueue, GitError, NON_FAST_FORWARD, REMOTE_TIMEOUT_MS, type Queue } from './git.ts';

export interface PrState { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; mergeable: string; mergeStateStatus: string; headRefOid: string; checks: number }

export type Forge = ReturnType<typeof createForge>;

export function createForge(o: { root: string; mainWorktree: string; queue: Queue; ghCommand?: string[]; baseBranch?: string }) {
  const cmd = o.ghCommand ?? ['gh'];
  const run = <T>(fn: () => T | Promise<T>) => o.queue.run(fn);

  // Remote calls run off the event loop with a bound, as `gitAsync` does: a slow forge stalls only this repository (D-185).
  const gh = (args: string[]): Promise<string> => new Promise((resolve, reject) => {
    const child = execFile(cmd[0], [...cmd.slice(1), ...args], { cwd: o.root, env: { ...process.env, GH_PROMPT_DISABLED: '1' }, encoding: 'utf8', timeout: REMOTE_TIMEOUT_MS }, (e, stdout, stderr) => {
      if (e) reject(new Error(`gh ${args.join(' ')} failed: ${e.killed ? `timed out after ${REMOTE_TIMEOUT_MS / 1000} s` : String(stderr).trim()}`));
      else resolve(stdout);
    });
    child.stdin?.end();
  });
  const withBody = async <T>(body: string, fn: (file: string) => Promise<T>): Promise<T> => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-gh-'));
    try {
      const file = join(dir, 'body.md');
      writeFileSync(file, body);
      return await fn(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const base = o.baseBranch ?? 'main'; // config.git.baseBranch: what `.factory/main` tracks and PRs target
  // Fetches have a queue of their own, so one can run while a main check, which may take minutes, holds the forge queue (D-46a).
  const fetches = createQueue();
  const fetchNow = async () => { await fetches.run(() => gitAsync(o.root, ['fetch', 'origin', '--prune'])); };
  const resetNow = async () => {
    await gitAsync(o.mainWorktree, ['reset', '--hard', `origin/${base}`], 0);
    await gitAsync(o.mainWorktree, ['clean', '-fd'], 0);
  };
  const syncNow = async () => { await fetchNow(); await resetNow(); };

  const viewOnce = async (n: number): Promise<PrState> => {
    const v = JSON.parse(await gh(['pr', 'view', String(n), '--json', 'number,state,mergeable,mergeStateStatus,headRefOid,statusCheckRollup']));
    return { number: v.number, state: v.state, mergeable: v.mergeable, mergeStateStatus: v.mergeStateStatus, headRefOid: v.headRefOid, checks: (v.statusCheckRollup ?? []).length };
  };
  const prState = async (n: number): Promise<PrState> => {
    let s = await viewOnce(n);
    for (let i = 0; i < 5 && s.mergeable === 'UNKNOWN'; i++) {
      await sleep(2000);
      s = await viewOnce(n);
    }
    return s;
  };

  return {
    ensureMainWorktree: () => run(async () => {
      await fetchNow();
      // A directory there that is not a worktree of this checkout (left by a removed repository of the same name) is replaced, never reset.
      if (existsSync(o.mainWorktree)) {
        const at = (cwd: string) => git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']).split('\n').map((p) => realpathSync(p));
        let mine = false;
        try {
          const [top, common] = at(o.mainWorktree);
          mine = top === realpathSync(o.mainWorktree) && common === at(o.root)[1];
        } catch { /* not a git worktree */ }
        if (!mine) await rm(o.mainWorktree, { recursive: true, force: true });
      }
      // Missing dir = not registered; `worktree prune` clears stale admin entries first.
      if (!existsSync(o.mainWorktree)) {
        git(o.root, ['worktree', 'prune']);
        await gitAsync(o.root, ['worktree', 'add', '--detach', o.mainWorktree, `origin/${base}`], 0);
      } else await resetNow();
    }),
    /** Unregisters and deletes the main worktree (the repository leaves the registry); a repository already gone from disk leaves only the directory to delete. */
    removeMainWorktree: () => run(async () => {
      try { await gitAsync(o.root, ['worktree', 'remove', '--force', o.mainWorktree], 0); } catch { await rm(o.mainWorktree, { recursive: true, force: true }); }
    }),
    fetch: () => run(fetchNow),
    syncMain: () => run(syncNow),
    /** Syncs `.factory/main`, then runs `fn` with its HEAD sha and path inside the queue, so no state commit or merge can move it meanwhile. `due` is asked inside the queue, right before the fetch; false skips the sync and `fn` (resolves undefined). */
    withMain: <T>(fn: (m: { sha: string; path: string }) => Promise<T>, due?: () => boolean) => run(async () => {
      if (due && !due()) return undefined;
      await syncNow();
      return fn({ sha: git(o.mainWorktree, ['rev-parse', 'HEAD']), path: o.mainWorktree });
    }),
    /** `sha` pushes exactly that commit to the branch (the override path); default pushes the branch tip. */
    pushBranch: (worktreePath: string, branch: string, sha?: string) => run(async () => {
      await gitAsync(worktreePath, ['push', '--force-with-lease', 'origin', sha ? `${sha}:refs/heads/${branch}` : branch]);
    }),
    /**
     * D-179: commits folder `dir` exactly as it is in commit `sha` (every file in it, nothing outside it) onto `origin/<branch>` from `.factory/main`,
     * with `subject`, and pushes it. A non-fast-forward push is retried once from a fresh fetch, as state commits are. Nothing is committed when the
     * branch already holds that folder (a re-run after the push). `.factory/main` is back on `origin/<base>` afterwards.
     */
    commitDir: (sha: string, dir: string, subject: string, branch = base) => run(async () => {
      const m = (args: string[]) => git(o.mainWorktree, args);
      const once = async () => {
        await fetchNow();
        // Someone else changed the folder on the base since the run forked: replacing it would drop their change.
        const tip = git(o.root, ['rev-parse', '--verify', `refs/remotes/origin/${branch}^{commit}`]); // pinned: a fetch outside this queue may move the ref
        const tree = (rev: string) => { try { return git(o.root, ['rev-parse', '--verify', '-q', `${rev}:${dir}`]); } catch { return ''; } };
        const fork = git(o.root, ['merge-base', sha, tip]);
        const now = tree(tip);
        if (now !== tree(fork) && now !== tree(sha)) throw new Error(`${dir}/ changed on ${branch} since the run forked; not replacing it`);
        m(['reset', '--hard', tip]);
        m(['clean', '-fd']);
        m(['rm', '-r', '-q', '--ignore-unmatch', '--', `:(literal)${dir}`]);
        m(['checkout', sha, '--', `:(literal)${dir}`]);
        try { m(['diff', '--cached', '--quiet']); return; } catch (e) { if (!(e instanceof GitError && e.status === 1)) throw e; }
        m([...DAEMON_COMMIT_FLAGS, 'commit', '-q', '-m', subject]);
        await gitAsync(o.mainWorktree, ['push', 'origin', `HEAD:refs/heads/${branch}`]);
      };
      try {
        try { await once(); } catch (e) {
          if (!(e instanceof GitError && NON_FAST_FORWARD.test(e.stderr))) throw e;
          await once();
        }
      } finally { await resetNow(); }
    }),
    /** Fetches origin and returns the tip of `origin/<branch>`, outside the queue: it touches no worktree, so it need not wait for a main check. Throws when origin has no such branch. */
    remoteSha: async (branch: string) => { await fetchNow(); return git(o.root, ['rev-parse', '--verify', `refs/remotes/origin/${branch}^{commit}`]); },
    /** `base`: the branch the PR merges into; the forge's own base branch when absent. */
    openPr: async (p: { branch: string; title: string; body: string; base?: string }) => {
      const out = await withBody(p.body, (f) => gh(['pr', 'create', '--base', p.base ?? base, '--head', p.branch, '--title', p.title, '--body-file', f]));
      const url = out.trim().split('\n').at(-1)!.trim();
      const m = /\/pull\/(\d+)$/.exec(url);
      if (!m) throw new Error(`gh pr create: no PR URL in output: ${out}`);
      return { number: Number(m[1]), url };
    },
    commentPr: async (n: number, body: string) => { await withBody(body, (f) => gh(['pr', 'comment', String(n), '--body-file', f])); },
    prState,
    /** Squash-merges under `<PR title> (#n)`, read from the PR at merge time (a title edited on GitHub counts), so the subject on `main` does not depend on the repository's squash setting or on the branch's commits (D-171). */
    mergePr: (n: number, headSha: string) => run(async () => {
      const title = String(JSON.parse(await gh(['pr', 'view', String(n), '--json', 'title'])).title ?? '').trim();
      await gh(['pr', 'merge', String(n), '--squash', '--match-head-commit', headSha, ...(title ? ['--subject', `${title} (#${n})`] : [])]);
      const deadline = Date.now() + 30_000;
      while ((await prState(n)).state !== 'MERGED') {
        if (Date.now() >= deadline) throw new Error(`PR #${n} not merged within 30s`);
        await sleep(1000);
      }
    }),
    closePr: async (n: number, comment?: string) => {
      await gh(['pr', 'close', String(n), ...(comment ? ['--comment', comment] : [])]);
    },
    deleteRemoteBranch: (branch: string) => run(async () => {
      try {
        await gitAsync(o.root, ['push', 'origin', '--delete', branch]);
      } catch (e) {
        if (!(e instanceof GitError && /remote ref does not exist/.test(e.stderr))) throw e;
      }
    }),
  };
}
