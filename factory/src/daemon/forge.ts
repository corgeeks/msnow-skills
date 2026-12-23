import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { git, gitAsync, createQueue, GitError, REMOTE_TIMEOUT_MS, type Queue } from './git.ts';

/** `checkRuns`: each status check with its outcome (`conclusion`, else `state` or `status`), as `statusCheckRollup` gives them. */
export interface PrState { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; mergeable: string; mergeStateStatus: string; headRefOid: string; baseRefName: string; checks: number; checkRuns: { name: string; status: string }[] }
/** How a pull request lands on its base (D-196): GitHub's `--merge`, `--squash` or `--rebase`. */
export type MergeMethod = 'merge' | 'squash' | 'rebase';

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
  const remoteRef = (b: string) => `refs/remotes/origin/${b}`;
  /** Makes `path` a detached worktree of this checkout at `ref`. A directory there that is not one (left by a removed repository of the same name) is replaced, never reset. */
  const ensureWorktree = async (path: string, ref: string) => {
    if (existsSync(path)) {
      const at = (cwd: string) => git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']).split('\n').map((p) => realpathSync(p));
      let mine = false;
      try {
        const [top, common] = at(path);
        mine = top === realpathSync(path) && common === at(o.root)[1];
      } catch { /* not a git worktree */ }
      if (!mine) await rm(path, { recursive: true, force: true });
    }
    // Missing dir = not registered; `worktree prune` clears stale admin entries first.
    if (!existsSync(path)) {
      git(o.root, ['worktree', 'prune']);
      await gitAsync(o.root, ['worktree', 'add', '--detach', path, ref], 0);
    } else {
      await gitAsync(path, ['reset', '--hard', ref], 0);
      await gitAsync(path, ['clean', '-fd'], 0);
    }
  };
  const removeWorktree = async (path: string) => {
    try { await gitAsync(o.root, ['worktree', 'remove', '--force', path], 0); } catch { await rm(path, { recursive: true, force: true }); }
  };
  // D-197: feature branches are tested in a worktree of their own (`repos/<name>/check`), never the main one (gate views and item outputs read it),
  // one branch at a time in a queue of their own: a branch check holds neither the forge queue nor merges.
  const checkWorktree = join(dirname(o.mainWorktree), 'check');
  const checks = createQueue();

  const viewOnce = async (n: number): Promise<PrState> => {
    const v = JSON.parse(await gh(['pr', 'view', String(n), '--json', 'number,state,mergeable,mergeStateStatus,headRefOid,baseRefName,statusCheckRollup']));
    const rollup: Record<string, string | undefined>[] = v.statusCheckRollup ?? [];
    return {
      number: v.number, state: v.state, mergeable: v.mergeable, mergeStateStatus: v.mergeStateStatus, headRefOid: v.headRefOid, baseRefName: v.baseRefName, checks: rollup.length,
      checkRuns: rollup.map((c) => ({ name: c.name || c.context || '(unnamed)', status: c.conclusion || c.state || c.status || 'PENDING' })),
    };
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
    /** The branch of origin this repository's runs are cut from and its PRs target (`config.git.baseBranch`). */
    baseBranch: base,
    ensureMainWorktree: () => run(async () => {
      await fetchNow();
      await ensureWorktree(o.mainWorktree, `origin/${base}`);
    }),
    /** Unregisters and deletes the main worktree and the branch-check one (the repository leaves the registry); a repository already gone from disk leaves only the directories to delete. */
    removeMainWorktree: async () => {
      await run(() => removeWorktree(o.mainWorktree));
      await checks.run(() => removeWorktree(checkWorktree));
    },
    fetch: () => run(fetchNow),
    syncMain: () => run(syncNow),
    /**
     * Brings a worktree to the tip of `origin/<branch>` after a fetch and runs `fn` with its HEAD sha and path. The base branch: the main worktree,
     * inside the forge queue, so no state commit or merge can move it meanwhile. Any other branch (D-197): the branch-check worktree, in its own queue.
     * `due` is asked inside the queue, right before the fetch; false skips the sync and `fn` (resolves undefined).
     */
    withBranch: <T>(branch: string, fn: (m: { sha: string; path: string }) => Promise<T>, due?: () => boolean) => branch === base
      ? run(async () => {
        if (due && !due()) return undefined;
        await syncNow();
        return fn({ sha: git(o.mainWorktree, ['rev-parse', 'HEAD']), path: o.mainWorktree });
      })
      : checks.run(async () => {
        if (due && !due()) return undefined;
        await fetchNow();
        await ensureWorktree(checkWorktree, remoteRef(branch));
        return fn({ sha: git(checkWorktree, ['rev-parse', 'HEAD']), path: checkWorktree });
      }),
    /** `sha` pushes exactly that commit to the branch (the override path); default pushes the branch tip. */
    pushBranch: (worktreePath: string, branch: string, sha?: string) => run(async () => {
      await gitAsync(worktreePath, ['push', '--force-with-lease', 'origin', sha ? `${sha}:refs/heads/${branch}` : branch]);
    }),
    /** Fetches origin and returns the tip of `origin/<branch>`, outside the queue: it touches no worktree, so it need not wait for a main check. Throws when origin has no such branch. */
    remoteSha: async (branch: string) => { await fetchNow(); return git(o.root, ['rev-parse', '--verify', `${remoteRef(branch)}^{commit}`]); },
    /** D-197: whether merging `origin/<onto>` into `origin/<branch>` conflicts, after a fetch. `git merge-tree` touches no worktree. */
    conflicts: async (branch: string, onto: string): Promise<boolean> => {
      await fetchNow();
      try { await gitAsync(o.root, ['merge-tree', '--write-tree', '--quiet', remoteRef(onto), remoteRef(branch)], 0); } catch (e) {
        if (e instanceof GitError && e.status === 1) return true;
        throw e;
      }
      return false;
    },
    /** D-197: moves `branch` on origin to `sha` by a plain push, which origin refuses unless it is a fast-forward (never a force push). */
    fastForward: (sha: string, branch: string) => run(async () => { await gitAsync(o.root, ['push', 'origin', `${sha}:refs/heads/${branch}`]); }),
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
    /** D-196: the open PR from `head` into `base`, if any (an interrupted run finds the PR it opened instead of opening another). */
    findPr: async (head: string, base: string): Promise<{ number: number; url: string } | undefined> => {
      const [p] = JSON.parse(await gh(['pr', 'list', '--head', head, '--base', base, '--state', 'open', '--json', 'number,url'])) as { number: number; url: string }[];
      return p && { number: p.number, url: p.url };
    },
    /** D-196: commits on `origin/<branch>` that `origin/<onto>` lacks, after a fetch; 0 when origin has no such branch. */
    commitsAhead: async (branch: string, onto: string): Promise<number> => {
      await fetchNow();
      try { git(o.root, ['rev-parse', '--verify', '-q', `${remoteRef(branch)}^{commit}`]); } catch { return 0; }
      return Number(git(o.root, ['rev-list', '--count', `${remoteRef(onto)}..${remoteRef(branch)}`]));
    },
    /** D-196: the merge methods the repository allows, read from GitHub (`allow_merge_commit`, `allow_squash_merge`, `allow_rebase_merge`), in the order the factory prefers them. */
    mergeMethods: async (): Promise<MergeMethod[]> => {
      const r = JSON.parse(await gh(['api', 'repos/{owner}/{repo}']));
      return (['merge', 'squash', 'rebase'] as const).filter((m) => r[{ merge: 'allow_merge_commit', squash: 'allow_squash_merge', rebase: 'allow_rebase_merge' }[m]] === true);
    },
    /**
     * Merges under `<PR title> (#n)`, read from the PR at merge time (a title edited on GitHub counts), so the subject on `main` does not depend on the
     * repository's squash setting or on the branch's commits (D-171). A squash unless `method` says otherwise (D-196), with `body` as the commit body;
     * a rebase takes neither subject nor body.
     */
    mergePr: (n: number, headSha: string, m: { method?: MergeMethod; body?: string } = {}) => run(async () => {
      const method = m.method ?? 'squash';
      const title = method === 'rebase' ? '' : String(JSON.parse(await gh(['pr', 'view', String(n), '--json', 'title'])).title ?? '').trim();
      await gh(['pr', 'merge', String(n), `--${method}`, '--match-head-commit', headSha, ...(title ? ['--subject', `${title} (#${n})`] : []),
        ...(m.body !== undefined && method !== 'rebase' ? ['--body', m.body] : [])]);
      const deadline = Date.now() + 30_000;
      while ((await prState(n)).state !== 'MERGED') {
        if (Date.now() >= deadline) throw new Error(`PR #${n} not merged within 30s`);
        await sleep(1000);
      }
    }),
    closePr: async (n: number, comment?: string) => {
      await gh(['pr', 'close', String(n), ...(comment ? ['--comment', comment] : [])]);
    },
    /** D-195: creates `branch` on origin at the tip of `origin/<from>` (default: the base branch) unless origin already has it; true when this call created it. */
    createBranch: (branch: string, from = base) => run(async () => {
      if (await gitAsync(o.root, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`])) return false;
      await fetchNow();
      try { // only while still absent: a branch someone pushed since the check is theirs, never claimed
        await gitAsync(o.root, ['push', `--force-with-lease=refs/heads/${branch}:`, 'origin', `refs/remotes/origin/${from}:refs/heads/${branch}`]);
      } catch (e) {
        if (await gitAsync(o.root, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`])) return false;
        throw e;
      }
      return true;
    }),
    /**
     * Deletes `branch` on origin; true when it is gone. With `expect` (D-196), only while its tip is that commit: false, and the branch kept, when
     * it has moved (commits pushed after the head that merged).
     */
    deleteRemoteBranch: (branch: string, expect?: string) => run(async () => {
      try {
        await gitAsync(o.root, ['push', ...(expect ? [`--force-with-lease=refs/heads/${branch}:${expect}`] : []), 'origin', '--delete', branch]);
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        if (/remote ref does not exist/.test(e.stderr)) return true;
        if (expect) { // a refused lease: gone already, or moved
          const tip = (await gitAsync(o.root, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`])).split(/\s/)[0];
          if (!tip) return true;
          if (tip !== expect) return false;
        }
        throw e;
      }
      return true;
    }),
  };
}
