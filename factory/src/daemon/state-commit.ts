import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FactoryEvent } from '../shared/types.ts';
import type { Bus } from './bus.ts';
import { snapshot } from './db.ts';
import { DAEMON_COMMIT_FLAGS, git, GitError, type Queue } from './git.ts';

/** Branch on `origin` that carries shared-mode snapshots (D-159); `main` gets only merged work. */
export const STATE_BRANCH = 'factory/state';
const STATE_REF = `refs/remotes/origin/${STATE_BRANCH}`;
const STATE_PATH = '.factory/factory.db';

/** Fetches the state branch into its remote-tracking ref and returns its tip; null when `origin` has no such branch. Other failures throw. */
function fetchStateBranch(cwd: string): string | null {
  try { git(cwd, ['ls-remote', '--exit-code', 'origin', `refs/heads/${STATE_BRANCH}`]); } catch (e) {
    if (e instanceof GitError && e.status === 2) return null;
    throw e;
  }
  git(cwd, ['fetch', 'origin', `+refs/heads/${STATE_BRANCH}:${STATE_REF}`]);
  return git(cwd, ['rev-parse', STATE_REF]);
}

/** The shared snapshot as `<commit>:<path>`: the state branch tip, or before the first state commit (migration, D-159) the snapshot tracked on `origin/main`, never a checkout that may be behind it. Null when origin has neither. Throws when `origin` cannot be read. */
function sharedSnapshot(cwd: string): string | null {
  const tip = fetchStateBranch(cwd);
  if (tip) return `${tip}:${STATE_PATH}`;
  git(cwd, ['fetch', 'origin', 'main']);
  const main = git(cwd, ['rev-parse', 'FETCH_HEAD']);
  return git(cwd, ['ls-tree', '--name-only', main, '--', STATE_PATH]) ? `${main}:${STATE_PATH}` : null;
}

/**
 * Creates the missing live DB `dest`: in shared mode from the shared snapshot on `origin`, else (or when origin has none) from the checkout's `checkoutDb` if present.
 * Installed by hard link from a per-process temp file, so it never replaces a DB another starting daemon already installed and opened (that one wins).
 */
export function seedLiveDb(o: { root: string; dest: string; checkoutDb: string; shared: boolean }): void {
  const src = o.shared ? sharedSnapshot(o.root) : null;
  const data = src ? execFileSync('git', ['cat-file', 'blob', src], { cwd: o.root, maxBuffer: Infinity, stdio: ['ignore', 'pipe', 'pipe'] })
    : existsSync(o.checkoutDb) ? readFileSync(o.checkoutDb) : null;
  if (!data) return;
  const tmp = `${o.dest}.${process.pid}.tmp`;
  writeFileSync(tmp, data);
  try { linkSync(tmp, o.dest); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  } finally { rmSync(tmp, { force: true }); }
}

const DONE = ['completed', 'failed', 'cancelled'];
// `incorrect old value`: the remote moved after ref advertisement (mid-push race); `reference already exists`: another clone created the state branch first. Same remedy as fetch first.
const NON_FAST_FORWARD = /non-fast-forward|\[rejected\]|fetch first|incorrect old value|reference already exists/;

function milestones(e: FactoryEvent): string[] {
  const item = `#${e.item_id ?? '?'}`;
  const d = e.data;
  switch (e.type) {
    case 'run.created': return [`${item} run ${e.run_id} started`];
    case 'run.updated': {
      const out: string[] = [];
      if (typeof d.status === 'string' && DONE.includes(d.status)) out.push(`${item} run ${e.run_id} ${d.status}`);
      if (typeof d.pr_number === 'number') out.push(`${item} PR #${d.pr_number} opened`);
      return out;
    }
    case 'gate.opened': return [`${item} gate opened (${d.kind ?? e.node})`];
    case 'gate.closed': return [`${item} gate closed (${d.decision})`];
    case 'retro.recorded': return [`${item} retro`];
    default: return [];
  }
}

/**
 * Commits snapshots of the live DB to `origin`'s `factory/state` branch at milestones (debounced) or on `flush`, never to `main` (D-159).
 * Uses plumbing (a temp index, `commit-tree`), so no checkout is touched; `mainWorktree` is only the cwd. `enabled: false` (personal mode, D-60) is a no-op.
 */
export function createStateCommitter(o: {
  db: DatabaseSync; bus: Bus; queue: Queue; mainWorktree: string;
  prefix: string; debounceSec: number; enabled?: boolean;
}): { flush(reason?: string): Promise<void>; stop(): void } {
  if (o.enabled === false) return { flush: async () => {}, stop() {} };
  const pending: string[] = [];
  let timer: NodeJS.Timeout | undefined;
  const g = (args: string[], env?: NodeJS.ProcessEnv) => git(o.mainWorktree, args, env && { env });

  // One commit attempt; runs unqueued inside the flush job (awaiting a queued method here deadlocks).
  function commitOnce(batch: string[]): void {
    const parent = fetchStateBranch(o.mainWorktree);
    const tmp = mkdtempSync(join(tmpdir(), 'factory-state-'));
    try {
      const dbFile = join(tmp, 'factory.db');
      snapshot(o.db, dbFile);
      const check = new DatabaseSync(dbFile, { readOnly: true });
      try {
        const rows = check.prepare('PRAGMA integrity_check').all();
        if (rows.length !== 1 || Object.values(rows[0])[0] !== 'ok') throw new Error(`integrity_check failed: ${JSON.stringify(rows)}`);
      } finally { check.close(); }
      const blob = g(['hash-object', '-w', dbFile]);
      const env = { ...process.env, GIT_INDEX_FILE: join(tmp, 'index') };
      g(['update-index', '--add', '--cacheinfo', `100644,${blob},${STATE_PATH}`], env);
      const tree = g(['write-tree'], env);
      if (parent && g(['rev-parse', `${parent}^{tree}`]) === tree) return;
      let text = batch.join(', ');
      if (text.length > 200) text = text.slice(0, 199) + '…';
      const sha = g([...DAEMON_COMMIT_FLAGS, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', batch.length ? `${o.prefix} (${text})` : o.prefix]);
      g(['push', 'origin', `${sha}:refs/heads/${STATE_BRANCH}`]);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }

  function flush(reason?: string): Promise<void> {
    clearTimeout(timer);
    timer = undefined;
    return o.queue.run(() => {
      const n = pending.length;
      const batch = reason === undefined ? pending.slice() : [...pending, reason];
      try {
        try { commitOnce(batch); } catch (e) {
          if (!(e instanceof GitError && NON_FAST_FORWARD.test(e.stderr))) throw e;
          commitOnce(batch);
        }
        pending.splice(0, n);
      } catch (e) {
        console.error(`factory: state commit failed: ${(e as Error).message}`);
        if (reason !== undefined) pending.splice(n, 0, reason); // the whole batch stays pending
      }
    });
  }

  const unsubscribe = o.bus.subscribe((e) => {
    const m = milestones(e);
    if (!m.length) return;
    pending.push(...m);
    clearTimeout(timer);
    timer = setTimeout(() => { void flush(); }, o.debounceSec * 1000);
    timer.unref();
  });

  return {
    flush,
    stop() { clearTimeout(timer); timer = undefined; unsubscribe(); },
  };
}
