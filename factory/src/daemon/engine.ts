import { ConflictError } from './store.ts';
import { computeRetro } from './retro.ts';
import { runChange as realRunChange, runExternal, runTest, INTERRUPTED, type ChangeContext } from './template-change.ts';
import { DECISION, DESIGN, RESEARCH } from './artifacts.ts';
import { runPlan } from './template-plan.ts';
import { runLearn } from './template-learn.ts';
import { errorMessage, releaseItem } from './run-kit.ts';
import type { RepoSetup } from './repo-context.ts';
import type * as Worktrees from './worktrees.ts';
import type { FactoryEvent, ItemStatus, MachineConfig, MainHealth, Repository, RepositoryHealth, Template, WorkItem } from '../shared/types.ts';
import type { ServedRepository } from './http.ts';

export type Runner = (ctx: ChangeContext) => Promise<void>;

/** One runner per template; the engine launches `RUNNERS[run.template]`. */
export const RUNNERS: Record<Template, Runner> = {
  change: realRunChange, plan: runPlan, learn: runLearn,
  research: (ctx) => realRunChange(ctx, RESEARCH), decision: (ctx) => realRunChange(ctx, DECISION),
  design: (ctx) => realRunChange(ctx, DESIGN), external: runExternal,
};

export type EngineDeps = Pick<ChangeContext, 'store' | 'bus' | 'runSession'> & {
  /** The user config: `loop.maxParallel` counts running runs across every repository (D-175). */
  config: MachineConfig;
  worktrees: ChangeContext['worktrees'] & Pick<typeof Worktrees, 'createWorktree' | 'pruneWorktrees'>;
  /** A registered repository's setup with its main worktree ready (`openRepository` in production); throws when the repository cannot be served. */
  openRepository: (repo: { name: string; path: string }) => Promise<RepoSetup>;
  /** Test seam: replaces the template registry. */
  runners?: Record<string, Runner>;
  tickMs?: number;
  /** Minimum ms between origin fetches for the main-health check (default 60 s); also how often a down repository is opened again. */
  mainPollMs?: number;
  /** Monotonic clock (ms) for the fetch interval; tests inject one. Wall time is only used for `checked_at`. */
  clock?: () => number;
};

const now = () => new Date().toISOString();
const log = (msg: string, e?: unknown) => console.error(`engine: ${msg}${e ? `: ${(e as Error).message ?? e}` : ''}`);

type MainResult = Omit<MainHealth, 'sha'> & { exit_code: number | string; output: string };
/**
 * One registered repository (D-175): its setup while it is up, else the error that keeps it down (its items stay queued, its runs cannot launch),
 * and its own main health: one default-test run per SHA of its base branch, cached in memory.
 */
interface RepoContext {
  repository: Repository;
  setup?: RepoSetup;
  error?: string;
  openedAt: number;
  main?: MainHealth;
  mainResults: Map<string, MainResult>;
  lastFetch?: number; // cleared when an item of this repository is marked done, so the next due check fetches
  // Done transitions of this repository's items seen so far, and how many of them were already done when the fetch behind `main` started.
  // A dependent is only dispatched on a `main` that covers every done transition (the fetch can fail, or finish before a dep merges).
  doneSeen: number;
  mainCovers: number;
  checkFailed: boolean; // the last checkMain threw: its items take no slot until a check succeeds
}

export function createEngine(deps: EngineDeps) {
  const { store, config, worktrees: wt, bus } = deps;
  const runners: Record<string, Runner> = deps.runners ?? RUNNERS;
  const inFlight = new Map<number, Promise<void>>();
  const contexts = new Map<number, RepoContext>(); // by repository id
  const adding = new Set<string>(); // names and paths being added
  const removing = new Map<string, Promise<void>>(); // name → its dropped context's main-worktree removal, awaited by a re-add of that name
  let stopped = false;
  let ticking: Promise<void> | undefined;
  let again = false;
  let unsubscribe: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  const clock = deps.clock ?? (() => performance.now());
  const mainPollMs = deps.mainPollMs ?? 60_000;

  const abort = new AbortController();

  const context = (repository: Repository, setup?: RepoSetup): RepoContext => ({ repository, setup, openedAt: clock(), mainResults: new Map(), doneSeen: 0, mainCovers: 0, checkFailed: false });
  const contextOf = (repositoryId: number | null) => (repositoryId === null ? undefined : contexts.get(repositoryId));

  /** Gives every registered repository without a context one (at start, and a row committed by anything but `addRepository`), opened now. */
  async function sync(): Promise<void> {
    const fresh = store.listRepositories().filter((r) => !contexts.has(r.id)).map((r) => {
      const c = context(r);
      contexts.set(r.id, c);
      return c;
    });
    await Promise.all(fresh.map(open));
  }

  /** Opens (or reopens) a context's setup; a failure keeps the repository down with its error. Worktrees left by a crash are pruned on the way up. */
  async function open(c: RepoContext): Promise<void> {
    c.openedAt = clock();
    try {
      const setup = await deps.openRepository(c.repository);
      wt.pruneWorktrees(setup.paths.root);
      c.setup = setup;
      c.error = undefined;
    } catch (e) {
      c.error = errorMessage(e);
      log(`repository ${c.repository.name} (${c.repository.path}) is down; its items stay queued`, e);
    }
  }

  /**
   * Syncs the repository's main worktree (in its forge queue) and tests it unless its SHA was already tested.
   * Fetches at most once per `mainPollMs`; a green main is not re-fetched while nothing of the repository is dispatchable.
   * Throws on infra errors, so the repository's dispatch stays closed. The caller reads `greenBase()` after the await: a `done` event can land between the check's end and the caller's resumption.
   */
  async function checkMain(c: RepoContext, dispatchable: boolean): Promise<void> {
    const { forge, config: rc } = c.setup!;
    let fetchedAt = 0; // done transitions seen when this call's fetch started (conservative: events during the fetch are not counted)
    // Decided inside the queue, at the fetch attempt: a failed fetch (no cached result) or a queue delay cannot cause a second fetch within the interval.
    const due = () => {
      if (c.main?.status === 'green' && !dispatchable) return false;
      const t = clock();
      if (c.lastFetch !== undefined && t - c.lastFetch < mainPollMs) return false;
      c.lastFetch = t;
      fetchedAt = c.doneSeen;
      return true;
    };
    await forge.withMain(async ({ sha, path }) => {
      let r = c.mainResults.get(sha);
      if (!r) {
        const t = await runTest(rc.defaultTestCmd, path, abort.signal);
        if (stopped) return; // killed by stop(): the result is meaningless
        r = { status: t.code === 0 ? 'green' : 'red', checked_at: now(), exit_code: t.code, output: t.tail.split('\n').slice(-50).join('\n') };
        c.mainResults.set(sha, r);
      }
      // Events fire on status transitions only; a cached result counts (main went back to a red SHA).
      // The first check counts as a transition from unknown, so clients waiting on 'unchecked' learn the result.
      const was = c.main?.status;
      const repository = c.repository.name;
      if (r.status === 'red' && was !== 'red') store.recordEvent('main.red', { repository, sha, exit_code: r.exit_code, output: r.output });
      else if (r.status === 'green' && was !== 'green') store.recordEvent('main.green', { repository, sha });
      c.main = { sha, status: r.status, checked_at: r.checked_at };
      c.mainCovers = fetchedAt;
      c.checkFailed = false;
    }, due);
  }

  /** The dispatch base: the repository's main SHA when it is green and its fetch started after the repository's last `done` transition, else undefined. Read it synchronously, right before use. */
  const greenBase = (c: RepoContext) => (!stopped && c.main?.status === 'green' && c.mainCovers === c.doneSeen ? c.main.sha : undefined);

  /** Fails a run that cannot launch (D-41: it frees its slot; the item goes back to ready unless an open gate of the run still blocks it). */
  function failRun(runId: number, why: string) {
    log(`run ${runId}: ${why}; failing it`);
    try {
      store.atomic(() => {
        const { status } = store.getRun(runId);
        releaseItem(store, runId);
        store.updateRun(runId, { ended_at: now() });
        if (!store.getRetro(runId)) {
          const retro = computeRetro(store.getRun(runId), store.listNodeRuns(runId), []);
          retro.notes = why;
          store.recordRetro(retro);
        }
        store.transitionRun(runId, status, 'failed'); // last: the dispatch slot is counted by 'running'
      });
    } catch (e) { log(`failing run ${runId} failed`, e); }
  }

  /** Why a run of this repository cannot run now (unknown or down), or undefined when it can. */
  function nowhere(repositoryId: number | null): string | undefined {
    const c = contextOf(repositoryId);
    if (!c) return repositoryId === null ? 'the run has no repository' : `repository #${repositoryId} is not registered`;
    if (!c.setup) return `repository ${c.repository.name} is down: ${c.error}`;
  }

  function launch(runId: number) {
    if (stopped || inFlight.has(runId)) return;
    const run = store.getRun(runId);
    // Unsupported (e.g. persisted by a newer build), or nowhere to run: the run's repository is unknown or down.
    const runner = Object.hasOwn(runners, run.template) ? runners[run.template] : undefined;
    if (!runner) return failRun(runId, `unsupported template '${run.template}'`);
    const why = nowhere(run.repository_id);
    if (why) return failRun(runId, why);
    const { config: rc, paths, forge } = contextOf(run.repository_id)!.setup!;
    const p = runner({ store, bus, runSession: deps.runSession, worktrees: wt, config: rc, paths, forge, runId, stopped: () => stopped })
      .catch((e) => log(`run ${runId} failed`, e))
      .finally(() => inFlight.delete(runId));
    inFlight.set(runId, p);
  }

  async function dispatch() {
    await sync();
    if (stopped) return;
    // An item under its own base branch (D-174b) is cut from that branch's tip, fetched now. That branch has no health check:
    // the person who set it owns its state, and the item's own test run still decides. Such items do not wait for a green main.
    const ownBranch = (i: WorkItem, c: RepoContext) => {
      const b = store.baseBranchOf(i.id);
      return b !== null && b !== c.setup!.config.git.baseBranch ? b : undefined;
    };
    // Leaves of up repositories, by priority, up to the free slots (global). A red repository's items on its base branch, and a repository whose last check threw, are left out, so they hold no slot.
    const eligible = () => {
      const free = config.loop.maxParallel - store.listRuns({}).filter((r) => r.status === 'running').length;
      return store.dispatchableItems().filter((i) => {
        const c = contextOf(i.repository_id);
        return c?.setup && !c.checkFailed && store.getChildren(i.id).length === 0 && (c.main?.status !== 'red' || ownBranch(i, c) !== undefined);
      }).slice(0, Math.max(0, free));
    };
    // Health first, every tick, for every repository; eligibility and capacity are re-read after the (slow) checks.
    const first = eligible();
    const sampled = new Set(first.map((i) => i.id));
    const asked = new Set(first.map((i) => i.repository_id));
    await Promise.all([...contexts.values()].map((c) => {
      // A failed repository asks as dispatchable, so a cached green main does not skip the fetch it needs to recover; only a completed check clears it.
      if (c.setup) return checkMain(c, asked.has(c.repository.id) || c.checkFailed).catch((e) => { c.checkFailed = true; log(`main check of ${c.repository.name} failed`, e); });
      return clock() - c.openedAt >= mainPollMs ? open(c) : undefined;
    }));
    if (stopped) return;
    // Only items eligible when the check was asked: with `dispatchable=false` a green main was not fetched, so the base may be stale.
    const ready = eligible();
    // Stop at the first unsampled item: later ones wait for the next pass, so priority order holds.
    const cut = ready.findIndex((i) => !sampled.has(i.id));
    const items = (cut < 0 ? ready : ready.slice(0, cut)).flatMap((item) => {
      const c = contextOf(item.repository_id)!;
      return [{ item, c, branch: ownBranch(item, c) }];
    });
    if (cut >= 0) again = true; // became eligible during the check (even with no base to dispatch on): tick again, now asking with dispatchable=true
    const tips = new Map<string, string>(); // `<repository id> <branch>` → tip
    for (const { c, branch } of items) {
      const key = `${c.repository.id} ${branch}`;
      if (branch === undefined || tips.has(key)) continue;
      try { tips.set(key, await c.setup!.forge.remoteSha(branch)); } catch (e) { log(`base branch ${branch} of ${c.repository.name} is not on origin; its items wait`, e); }
      if (stopped) return;
    }
    // From here to the dispatches: one synchronous stretch, so each repository's greenBase() still holds.
    for (const { item, c, branch } of items) {
      if (stopped) return;
      if (!c.setup || contexts.get(c.repository.id) !== c) continue; // removed while the checks ran
      const base = branch === undefined ? greenBase(c) : tips.get(`${c.repository.id} ${branch}`);
      if (!base) continue;
      // Re-read after the awaits: an item moved to another repository or base branch and queued again meanwhile waits for the next pass.
      const fresh = store.getItem(item.id);
      if (fresh.repository_id !== c.repository.id || ownBranch(fresh, c) !== branch) continue;
      try {
        store.transitionItem(item.id, 'queued', 'active');
      } catch (e) {
        if (e instanceof ConflictError) { log(`item ${item.id} already taken`, e); continue; }
        throw e;
      }
      try {
        const attempt = Math.max(0, ...store.listRuns({ item_id: item.id }).map((r) => r.attempt)) + 1;
        const { root, worktreesDir } = c.setup.paths;
        const w = wt.createWorktree(root, worktreesDir, { itemId: item.id, attempt, base }); // the tested SHA, never a moving origin/main
        const run = store.createRun({ item_id: item.id, template: item.template, attempt, base_branch: branch ?? null });
        store.updateRun(run.id, { branch: w.branch, worktree: w.path, started_at: now() });
        store.transitionRun(run.id, 'pending', 'running');
        launch(run.id);
      } catch (e) {
        log(`dispatch of item ${item.id} failed`, e);
        try { store.transitionItem(item.id, 'active', 'queued'); } catch (e2) { log(`requeue of item ${item.id} failed`, e2); }
      }
    }
  }

  /** Never overlaps: a request during a tick runs exactly one more tick afterwards. */
  function tick(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (ticking) { again = true; return ticking; }
    const { promise, resolve } = Promise.withResolvers<void>();
    ticking = promise; // set before dispatch runs: its store writes emit events that re-enter tick() synchronously
    void (async () => {
      try {
        do { again = false; await dispatch(); } while (again && !stopped);
      } catch (e) {
        log('tick failed', e);
      } finally {
        ticking = undefined;
        resolve();
      }
    })();
    return promise;
  }

  function rollUp(itemId: number) {
    let id = store.getItem(itemId).parent_id;
    while (id !== null) {
      const parent = store.getItem(id);
      const kids = store.getChildren(id).map((c) => c.status);
      const target: ItemStatus | undefined = kids.every((s) => s === 'done' || s === 'cancelled') ? 'done'
        : kids.some((s) => s === 'active' || s === 'queued' || s === 'blocked') ? 'active' : undefined;
      if (target && target !== parent.status) {
        try { store.transitionItem(id, parent.status, target); } catch (e) {
          if (e instanceof ConflictError) { log(`roll-up of item ${id} conflicted`, e); return; }
          throw e;
        }
      }
      id = parent.parent_id;
    }
  }

  function onEvent(e: FactoryEvent) {
    if (stopped) return;
    try {
      // D-120: a merge makes its dependents dispatchable on a main that now holds the merged files; the cached SHA predates it, so the repository's next check fetches.
      // An item created as done (import) is a merge too. A same-status done → done write is not a merge.
      // Per repository (D-175): a dependency in another repository is met on `done` and needs no refetch here.
      if ((e.type === 'item.updated' || e.type === 'item.created') && e.item_id !== null && e.data.status === 'done' && e.data.from !== 'done') {
        const c = contextOf(store.getItem(e.item_id).repository_id);
        if (c) { c.doneSeen++; c.lastFetch = undefined; }
      }
      if (e.type === 'item.updated' && e.item_id !== null && ['done', 'cancelled', 'blocked'].includes(e.data.status as string)) rollUp(e.item_id);
      if (e.type === 'gate.closed' && e.run_id !== null && store.getRun(e.run_id).status === 'paused') launch(e.run_id);
    } catch (err) {
      log(`handling ${e.type} failed`, err);
    }
    if (e.type === 'item.updated' || e.type === 'gate.closed' || e.type === 'run.updated') void tick();
  }

  return {
    async start() {
      await sync(); // every context opened (and its crash leftovers pruned) before recovery relaunches runs
      for (const run of store.listRuns({})) {
        if (run.status === 'running') {
          for (const n of store.listNodeRuns(run.id)) {
            if (n.status !== 'running') continue;
            // One transaction: a crash between the two writes would leave a failed row no later start recognises as interrupted.
            store.atomic(() => {
              store.transitionNodeRun(n.id, 'running', 'failed');
              store.updateNodeRun(n.id, { output: INTERRUPTED, ended_at: now() });
            });
          }
          launch(run.id);
        } else if (run.status === 'paused') {
          const gates = store.listGates({ run_id: run.id });
          const last = gates.reduce<(typeof gates)[number] | undefined>((m, g) => (!m || g.id > m.id ? g : m), undefined);
          const why = nowhere(run.repository_id);
          if (why) {
            // Nowhere to run it: its open gates are closed (nothing left to decide) so the item is released, then the run fails.
            for (const g of store.listGates({ run_id: run.id, open: true })) store.decideGate(g.id, 'reject', why);
            failRun(run.id, why);
          } else if (last?.closed_at) launch(run.id);
        }
      }
      unsubscribe = bus.subscribe(onEvent);
      timer = setInterval(() => void tick(), deps.tickMs ?? 5000);
      await tick();
    },
    async stop() {
      stopped = true;
      abort.abort();
      unsubscribe?.();
      clearInterval(timer);
      await ticking;
    },
    /**
     * Registers a repository (D-175): its context is built first (config, ignore guard, main worktree), and only then is the row committed.
     * Throws a ConflictError for a registered or pending name or path, and the open error otherwise.
     */
    async addRepository(r: { name: string; path: string }): Promise<Repository> {
      const clash = store.listRepositories().find((x) => x.name === r.name || x.path === r.path);
      if (clash) throw new ConflictError(clash.name === r.name ? `repository ${r.name} already exists` : `${r.path} is already registered`);
      if (adding.has(r.name) || adding.has(r.path)) throw new ConflictError(`repository ${r.name} (${r.path}) is being added`);
      adding.add(r.name).add(r.path);
      let setup: RepoSetup;
      try {
        await removing.get(r.name); // a removed repository of that name: its main worktree is gone before this one is opened
        setup = await deps.openRepository(r);
      } finally { adding.delete(r.name); adding.delete(r.path); }
      let repo: Repository;
      try { repo = store.createRepository(r); } catch (e) {
        await setup.forge.removeMainWorktree().catch((e2) => log(`removing the main worktree of ${r.name} failed`, e2));
        throw e;
      }
      contexts.set(repo.id, context(repo, setup));
      void tick();
      return repo;
    },
    /** Drops a repository's context once its row is gone, and its main worktree. */
    removeRepository(name: string): void {
      for (const [id, c] of contexts) {
        if (c.repository.name !== name) continue;
        contexts.delete(id);
        const p = c.setup?.forge.removeMainWorktree().catch((e) => log(`removing the main worktree of ${name} failed`, e));
        if (!p) continue;
        removing.set(name, p);
        void p.finally(() => { if (removing.get(name) === p) removing.delete(name); });
      }
    },
    /** Every registered repository with its main health, and its error while it is down. */
    repositories: (): RepositoryHealth[] => [...contexts.values()].map((c) => ({
      name: c.repository.name, path: c.repository.path, main: c.main ?? null, ...(c.error !== undefined && { error: c.error }),
    })),
    /** A repository's checkout, main worktree and merged config while it is up; undefined for none, unknown or down. */
    repository(repositoryId: number | null): ServedRepository | undefined {
      const s = contextOf(repositoryId)?.setup;
      return s && { root: s.paths.root, mainDir: s.mainDir, config: s.config };
    },
    /** @internal for tests */
    tick,
  };
}
