import { ConflictError } from './store.ts';
import { computeRetro } from './retro.ts';
import { runChange as realRunChange, runExternal, runTest, INTERRUPTED, type ChangeContext } from './template-change.ts';
import { DECISION, DESIGN, RESEARCH } from './artifacts.ts';
import { runPlan } from './template-plan.ts';
import { runLearn } from './template-learn.ts';
import { createdFeatureBranch, featureRunning, runFeature } from './template-feature.ts';
import { errorMessage, releaseItem } from './run-kit.ts';
import type { RepoSetup } from './repo-context.ts';
import type * as Worktrees from './worktrees.ts';
import type { FactoryEvent, ItemStatus, MachineConfig, MainHealth, Repository, RepositoryHealth, Run, Template, WorkItem } from '../shared/types.ts';
import type { ServedRepository } from './http.ts';

export type Runner = (ctx: ChangeContext) => Promise<void>;

/** One runner per template; the engine launches `RUNNERS[run.template]`. */
export const RUNNERS: Record<Template, Runner> = {
  change: realRunChange, plan: runPlan, learn: runLearn,
  research: (ctx) => realRunChange(ctx, RESEARCH), decision: (ctx) => realRunChange(ctx, DECISION),
  design: (ctx) => realRunChange(ctx, DESIGN), external: runExternal, feature: runFeature,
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
/** One checked branch's health: one default-test run per SHA, cached in memory. */
interface Health {
  last?: MainHealth;
  results: Map<string, MainResult>;
  lastFetch?: number; // cleared when an item of this repository is marked done, so the next due check fetches
  covers: number; // how many of the repository's done transitions were seen when the fetch behind `last` started
  failed: boolean; // the last check threw: its items take no slot until a check succeeds
}
/**
 * One registered repository (D-175): its setup while it is up, else the error that keeps it down (its items stay queued, its runs cannot launch),
 * and the health of each branch it checks: its base branch, and each feature branch the factory created that a change waited on (D-197).
 */
interface RepoContext {
  repository: Repository;
  setup?: RepoSetup;
  error?: string;
  openedAt: number;
  health: Map<string, Health>; // by branch
  // Done transitions of this repository's items seen so far. A dependent is only dispatched on a branch tip whose fetch started after every one
  // of them (`Health.covers`): the fetch can fail, or finish before a dep merges.
  doneSeen: number;
  started: boolean; // false from start() until its runs are recovered: nothing of it launches or dispatches before
  opening?: Promise<void>; // open() in progress
  lanes: Map<Lane, { ticking?: Promise<void>; again: boolean }>; // each lane's dispatch pass in progress, and whether to run one more after it
}

/**
 * A repository dispatches in lanes that never wait for each other (D-46a). A checked lane, named by its branch: the `change` items that land on that
 * branch, which the default test command will judge, so they start only from its green tip: the repository's base branch, and each feature branch
 * the factory created (D-197). `null`, the unchecked lane: everything else (planning, research and the other templates run no repository tests; a
 * branch a person set has no health check), cut from the branch's tip as fetched for the pass.
 */
type Lane = string | null;

export function createEngine(deps: EngineDeps) {
  const { store, config, worktrees: wt, bus } = deps;
  const runners: Record<string, Runner> = deps.runners ?? RUNNERS;
  const inFlight = new Map<number, Promise<void>>();
  const contexts = new Map<number, RepoContext>(); // by repository id
  const adding = new Set<string>(); // names and paths being added
  const removing = new Map<string, Promise<void>>(); // name → its dropped context's main-worktree removal, awaited by a re-add of that name
  let stopped = false;
  let unsubscribe: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  const clock = deps.clock ?? (() => performance.now());
  const mainPollMs = deps.mainPollMs ?? 60_000;

  const abort = new AbortController();

  const context = (repository: Repository, setup?: RepoSetup, started = true): RepoContext => ({ repository, setup, started, openedAt: clock(), health: new Map(), doneSeen: 0, lanes: new Map() });
  const healthOf = (c: RepoContext, branch: string): Health => c.health.get(branch) ?? c.health.set(branch, { results: new Map(), covers: 0, failed: false }).get(branch)!;
  const live = (c: RepoContext) => !stopped && contexts.get(c.repository.id) === c; // not stopped, nor removed meanwhile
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
  function open(c: RepoContext): Promise<void> {
    c.openedAt = clock();
    c.opening ??= (async () => {
      try {
        await removing.get(c.repository.name); // a removed repository of that name: its main worktree is gone before this one is opened
        const setup = await deps.openRepository(c.repository);
        wt.pruneWorktrees(setup.paths.root);
        c.setup = setup;
        c.error = undefined;
      } catch (e) {
        c.error = errorMessage(e);
        log(`repository ${c.repository.name} (${c.repository.path}) is down; its items stay queued`, e);
      } finally { c.opening = undefined; }
    })();
    return c.opening;
  }

  // Item id → when it may be dispatched again after a dispatch that failed (its worktree could not be created, say). Requeuing it emits an event that
  // starts another pass at once, so without this the failure repeats in a loop of synchronous git calls and the daemon answers nothing (D-185a).
  const retryAt = new Map<number, number>();

  // A main check runs a repository's whole test command, and work queued in many repositories makes one due for each at once: only this many run
  // together (D-185a). At least two, so one slow suite does not hold every other repository's changes.
  const checkSlots = Math.max(2, config.loop.maxParallel);
  let checking = 0;
  const waiting: (() => void)[] = [];
  async function inCheckSlot(fn: () => Promise<void>): Promise<void> {
    if (checking < checkSlots) checking++;
    else {
      const { promise, resolve } = Promise.withResolvers<void>();
      waiting.push(resolve); // the finishing check hands its slot over
      await promise;
    }
    try { await fn(); } finally {
      const next = waiting.shift();
      if (next) next(); else checking--;
    }
  }

  /**
   * Syncs a worktree to the branch's tip (`forge.withBranch`) and tests it unless its SHA was already tested.
   * Fetches at most once per `mainPollMs`; a green branch is not re-fetched while nothing waiting on it is dispatchable.
   * Throws on infra errors, so the lane's dispatch stays closed. The caller reads `greenBase()` after the await: a `done` event can land between the check's end and the caller's resumption.
   */
  async function checkBranch(c: RepoContext, branch: string, dispatchable: boolean): Promise<void> {
    const { forge, config: rc } = c.setup!;
    const h = healthOf(c, branch);
    let fetchedAt = 0; // done transitions seen when this call's fetch started (conservative: events during the fetch are not counted)
    // Decided inside the queue, at the fetch attempt: a failed fetch (no cached result) or a queue delay cannot cause a second fetch within the interval.
    const due = () => {
      if (h.last?.status === 'green' && !dispatchable) return false;
      const t = clock();
      if (h.lastFetch !== undefined && t - h.lastFetch < mainPollMs) return false;
      h.lastFetch = t;
      fetchedAt = c.doneSeen;
      return true;
    };
    await forge.withBranch(branch, async ({ sha, path }) => {
      if (!h.results.has(sha)) await inCheckSlot(async () => {
        if (!live(c)) return; // stopped, or removed while it waited for the slot
        const t = await runTest(rc.defaultTestCmd, path, abort.signal);
        if (stopped) return; // killed by stop(): the result is meaningless
        h.results.set(sha, { status: t.code === 0 ? 'green' : 'red', checked_at: now(), exit_code: t.code, output: t.tail.split('\n').slice(-50).join('\n') });
      });
      const r = h.results.get(sha);
      if (!r) return;
      // Events fire on status transitions only; a cached result counts (main went back to a red SHA).
      // The first check counts as a transition from unknown, so clients waiting on 'unchecked' learn the result.
      // A feature branch has events of its own (D-197): it holds only its own children, so it is not the repository's main.
      const was = h.last?.status;
      const at = branch === rc.git.baseBranch ? { type: 'main', data: { repository: c.repository.name } } as const
        : { type: 'branch', data: { repository: c.repository.name, branch } } as const;
      if (r.status === 'red' && was !== 'red') store.recordEvent(`${at.type}.red`, { ...at.data, sha, exit_code: r.exit_code, output: r.output });
      else if (r.status === 'green' && was !== 'green') store.recordEvent(`${at.type}.green`, { ...at.data, sha });
      h.last = { sha, status: r.status, checked_at: r.checked_at };
      h.covers = fetchedAt;
      h.failed = false;
    }, due);
  }

  /** The dispatch base: the branch's checked SHA when it is green and its fetch started after the repository's last `done` transition, else undefined. Read it synchronously, right before use. */
  const greenBase = (c: RepoContext, branch: string) => {
    const h = c.health.get(branch);
    return !stopped && h?.last?.status === 'green' && h.covers === c.doneSeen ? h.last.sha : undefined;
  };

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

  /** The repositories a run works in: its own, and for a `feature` run every one its branch was created in (D-196). */
  function needs(run: Run): (number | null)[] {
    if (run.template !== 'feature') return [run.repository_id];
    const names = createdFeatureBranch(store.getItem(run.item_id))?.repositories ?? [];
    return [run.repository_id, ...store.listRepositories().filter((r) => names.includes(r.name)).map((r) => r.id)];
  }

  function launch(runId: number) {
    if (stopped || inFlight.has(runId)) return;
    const run = store.getRun(runId);
    if (needs(run).some((id) => contextOf(id)?.started === false)) return; // a repository it needs is still opening at start: the last one to open recovers it
    // Unsupported (e.g. persisted by a newer build), or nowhere to run: the run's repository is unknown or down.
    const runner = Object.hasOwn(runners, run.template) ? runners[run.template] : undefined;
    if (!runner) return failRun(runId, `unsupported template '${run.template}'`);
    const why = nowhere(run.repository_id);
    if (why) return failRun(runId, why);
    const { config: rc, paths, forge } = contextOf(run.repository_id)!.setup!;
    const p = runner({ store, bus, runSession: deps.runSession, worktrees: wt, config: rc, paths, forge, forgeOf: (id) => contextOf(id)?.setup?.forge, runId, stopped: () => stopped })
      .catch((e) => log(`run ${runId} failed`, e))
      .finally(() => inFlight.delete(runId));
    inFlight.set(runId, p);
  }

  // Global (D-175). A `feature` run takes no slot: it runs no session and holds no worktree (D-196).
  const free = () => config.loop.maxParallel - store.listRuns({}).filter((r) => r.status === 'running' && r.template !== 'feature').length;

  /** The item's own base branch (D-174b), its or an ancestor's, when it is not the repository's. */
  const ownBranch = (c: RepoContext, i: WorkItem) => {
    const b = store.baseBranchOf(i.id);
    return b !== null && b !== c.setup!.config.git.baseBranch ? b : undefined;
  };
  /**
   * The checked lane of a `change` item: the repository's base branch, or its own base branch when the factory created it as a feature branch
   * in this repository (D-197: the item that sets it still lands on it). A branch a person set has no health check: they own its state, and the
   * item's own test run still decides.
   */
  const laneOf = (c: RepoContext, i: WorkItem): Lane => {
    if (i.template !== 'change') return null;
    const own = ownBranch(c, i);
    if (own === undefined) return c.setup!.config.git.baseBranch;
    let setter = i;
    while (setter.base_branch === null && setter.parent_id !== null) setter = store.getItem(setter.parent_id);
    return createdFeatureBranch(setter)?.repositories.includes(c.repository.name) ? own : null;
  };

  /** The repository's dispatchable leaves in `lane` (every lane: undefined), by priority. */
  const leaves = (c: RepoContext, lane: Lane | undefined) => store.dispatchableItems().filter((i) => i.repository_id === c.repository.id
    && store.getChildren(i.id).length === 0 && clock() >= (retryAt.get(i.id) ?? -Infinity) && (lane === undefined || laneOf(c, i) === lane));

  /** Starts a run of a queued item in a new worktree cut from `base`. Synchronous, so what the caller read right before still holds. */
  function dispatch(c: RepoContext, item: WorkItem, lane: Lane, base: string) {
    // Re-read after the caller's awaits: an item moved to another repository or base branch and queued again meanwhile waits for the next pass.
    const fresh = store.getItem(item.id);
    const branch = ownBranch(c, item);
    if (fresh.repository_id !== c.repository.id || laneOf(c, fresh) !== lane) return;
    try {
      store.transitionItem(item.id, 'queued', 'active');
    } catch (e) {
      if (e instanceof ConflictError) { log(`item ${item.id} already taken`, e); return; }
      throw e;
    }
    try {
      const attempt = Math.max(0, ...store.listRuns({ item_id: item.id }).map((r) => r.attempt)) + 1;
      const { root, worktreesDir } = c.setup!.paths;
      const w = wt.createWorktree(root, worktreesDir, { itemId: item.id, attempt, base }); // a SHA, never a moving origin/main
      const run = store.createRun({ item_id: item.id, template: fresh.template, attempt, base_branch: branch ?? null });
      store.updateRun(run.id, { branch: w.branch, worktree: w.path, started_at: now() });
      store.transitionRun(run.id, 'pending', 'running');
      retryAt.delete(item.id);
      launch(run.id);
    } catch (e) {
      log(`dispatch of item ${item.id} failed; trying again in ${mainPollMs / 1000} s`, e);
      retryAt.set(item.id, clock() + mainPollMs); // before the requeue, whose event re-enters tick()
      try { store.transitionItem(item.id, 'active', 'queued'); } catch (e2) { log(`requeue of item ${item.id} failed`, e2); }
    }
  }


  async function uncheckedPass(c: RepoContext): Promise<void> {
    // The fetch starts after the items were read as dispatchable, so each tip holds every merged dependency.
    const items = leaves(c, null).slice(0, Math.max(0, free())).map((item) => ({ item, branch: ownBranch(c, item) ?? c.setup!.config.git.baseBranch }));
    const tips = new Map<string, string>(); // branch → tip
    for (const { item, branch } of items) {
      if (tips.has(branch)) continue;
      try { tips.set(branch, await c.setup!.forge.remoteSha(branch)); } catch (e) {
        log(`cannot fetch base branch ${branch} of ${c.repository.name}; item ${item.id} waits`, e);
        retryAt.set(item.id, clock() + mainPollMs);
      }
      if (!live(c)) return;
    }
    for (const { item, branch } of items) {
      if (free() <= 0) return; // taken by another pass meanwhile
      const base = tips.get(branch);
      if (base && (ownBranch(c, item) ?? c.setup!.config.git.baseBranch) === branch) dispatch(c, item, null, base);
    }
  }

  async function checkedPass(c: RepoContext, branch: string): Promise<void> {
    // The check costs a run of the repository's tests, so there is none without an item that needs it, a red branch included: many red branches that
    // keep moving would otherwise load the machine for nobody. The last result stands, with its commit and time, until an item asks again.
    if (!leaves(c, branch).length) return;
    const h = healthOf(c, branch);
    // Up to the free slots. On a red branch, and after a check that threw, none: they hold no slot.
    const eligible = () => (h.failed || h.last?.status === 'red' ? [] : leaves(c, branch).slice(0, Math.max(0, free())));
    // Health first, every pass; eligibility and capacity are re-read after the (slow) check.
    const first = eligible();
    const sampled = new Set(first.map((i) => i.id));
    // A failed check asks as dispatchable, so a cached green tip does not skip the fetch it needs to recover; only a completed check clears it.
    try { await checkBranch(c, branch, first.length > 0 || h.failed); } catch (e) { h.failed = true; log(`check of ${branch} in ${c.repository.name} failed`, e); }
    if (!live(c)) return;
    // Only items eligible when the check was asked: with `dispatchable=false` a green tip was not fetched, so the base may be stale.
    const ready = eligible();
    // Stop at the first unsampled item: later ones wait for the next pass, so priority order holds.
    const cut = ready.findIndex((i) => !sampled.has(i.id));
    if (cut >= 0) c.lanes.get(branch)!.again = true; // became eligible during the check (even with no base to dispatch on): pass again, now asking with dispatchable=true
    // One synchronous stretch, so greenBase() and the free slots still hold.
    for (const item of cut < 0 ? ready : ready.slice(0, cut)) {
      if (free() <= 0) return; // taken by another pass meanwhile
      const base = greenBase(c, branch);
      if (base) dispatch(c, item, branch, base);
    }
  }

  /** A lane's passes never overlap: a request during a pass runs exactly one more pass afterwards. */
  function runLane(c: RepoContext, lane: Lane): Promise<void> {
    const l = c.lanes.get(lane) ?? c.lanes.set(lane, { again: false }).get(lane)!;
    if (l.ticking) { l.again = true; return l.ticking; }
    const { promise, resolve } = Promise.withResolvers<void>();
    l.ticking = promise; // set before the pass runs: its store writes emit events that re-enter tick() synchronously
    void (async () => {
      try {
        do { l.again = false; await (lane === null ? uncheckedPass(c) : checkedPass(c, lane)); } while (l.again && live(c));
      } catch (e) {
        log(`dispatch of ${c.repository.name} failed`, e);
      } finally {
        l.ticking = undefined;
        resolve();
      }
    })();
    return promise;
  }

  /**
   * One dispatch pass of one repository in each lane: the unchecked one, and the checked one of each branch a queued `change` leaf lands on.
   * Repositories and lanes run concurrently, so a slow check or busy forge queue holds only its own lane (D-175, D-46a, D-197); they share only
   * the global slots and check slots.
   */
  async function tickRepo(c: RepoContext): Promise<void> {
    if (!live(c) || !c.started) return;
    if (!c.setup) { // down: opened again once per poll interval
      if (c.opening || clock() - c.openedAt < mainPollMs) return;
      await open(c);
      if (!c.setup || !live(c)) return;
    }
    const base = c.setup.config.git.baseBranch;
    // D-197: a feature branch's health is kept while an item still lands on it as the factory created it; one merged or set aside leaves health.
    if (c.health.size > (c.health.has(base) ? 1 : 0)) {
      const kept = new Set(store.listItems().filter((i) => i.status !== 'done' && i.status !== 'cancelled').flatMap((i) => {
        const fb = createdFeatureBranch(i);
        return fb?.repositories.includes(c.repository.name) ? [fb.branch] : [];
      }));
      for (const b of c.health.keys()) if (b !== base && !kept.has(b) && !c.lanes.get(b)?.ticking) c.health.delete(b);
    }
    const lanes = new Set<Lane>([null, base, ...leaves(c, undefined).map((i) => laneOf(c, i))]);
    await Promise.all([...lanes].map((l) => runLane(c, l)));
  }

  /** Opens new registrations, then runs a pass per repository; resolves once every repository's pass has settled. */
  async function tick(): Promise<void> {
    if (stopped) return;
    try { await sync(); } catch (e) { log('tick failed', e); }
    await Promise.all([...contexts.values()].map(tickRepo));
  }

  /**
   * D-196: a container whose children are all closed and whose feature branch the factory created is not done yet: it goes `active` and a `feature`
   * run opens its PRs and its gate. True when that run exists (started now or before).
   */
  function finishFeature(parent: WorkItem): boolean {
    if (parent.status === 'done' || parent.status === 'cancelled' || !createdFeatureBranch(parent)) return false;
    if (featureRunning(store, parent.id)) return true;
    const run = store.atomic(() => {
      if (parent.status !== 'active') store.transitionItem(parent.id, parent.status, 'active');
      const r = store.createRun({ item_id: parent.id, template: 'feature' });
      return store.transitionRun(r.id, 'pending', 'running');
    });
    launch(run.id);
    return true;
  }

  function rollUp(itemId: number) {
    let id = store.getItem(itemId).parent_id;
    while (id !== null) {
      const parent = store.getItem(id);
      const kids = store.getChildren(id).map((c) => c.status);
      let target: ItemStatus | undefined = kids.every((s) => s === 'done' || s === 'cancelled') ? 'done'
        : kids.some((s) => s === 'active' || s === 'queued' || s === 'blocked') ? 'active' : undefined;
      if (target === 'done' && finishFeature(parent)) target = undefined;
      if (target && target !== parent.status) {
        try { store.transitionItem(id, parent.status, target); } catch (e) {
          if (e instanceof ConflictError) { log(`roll-up of item ${id} conflicted`, e); return; }
          throw e;
        }
      }
      id = parent.parent_id;
    }
  }

  /** Restart recovery of one run: a running one has its running nodes marked interrupted and is relaunched; a paused one resumes if its last gate is closed. */
  function recover(run: Run) {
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
        // Nowhere to run it: its open gates are closed (nothing left to decide) so the item is released, then the run fails
        // (here, or already by the gate.closed relaunch).
        for (const g of store.listGates({ run_id: run.id, open: true })) store.decideGate(g.id, 'reject', why);
        if (store.getRun(run.id).status === 'paused') failRun(run.id, why);
      } else if (last?.closed_at) launch(run.id);
    }
  }

  function onEvent(e: FactoryEvent) {
    if (stopped) return;
    try {
      // D-120: a merge makes its dependents dispatchable on a main that now holds the merged files; the cached SHA predates it, so the repository's next check fetches.
      // An item created as done (import) is a merge too. A same-status done → done write is not a merge.
      // Per repository (D-175): a dependency in another repository is met on `done` and needs no refetch here.
      if ((e.type === 'item.updated' || e.type === 'item.created') && e.item_id !== null && e.data.status === 'done' && e.data.from !== 'done') {
        // D-196: a finished feature merged into the base of every repository its branch was created in.
        const it = store.getItem(e.item_id);
        const ids = new Set([it.repository_id, ...(createdFeatureBranch(it)?.repositories ?? []).map((n) => store.listRepositories().find((r) => r.name === n)?.id ?? null)]);
        for (const id of ids) {
          const c = contextOf(id);
          if (!c) continue;
          c.doneSeen++;
          for (const h of c.health.values()) h.lastFetch = undefined;
        }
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
      for (const r of store.listRepositories()) contexts.set(r.id, context(r, undefined, false));
      // D-196: a closed plan whose feature run never started (a stop right after its last child closed) or failed starts one now; recovery launches it.
      for (const i of store.listItems()) {
        const kids = store.getChildren(i.id);
        if (kids.length && kids.every((c) => c.status === 'done' || c.status === 'cancelled')) finishFeature(i);
      }
      const unfinished = store.listRuns({}).filter((r) => r.status === 'running' || r.status === 'paused');
      for (const run of unfinished) if (!contextOf(run.repository_id)) recover(run); // no repository, or one no longer registered: failed now
      unsubscribe = bus.subscribe(onEvent);
      timer = setInterval(() => void tick(), deps.tickMs ?? 5000);
      // Each repository is opened (crash leftovers pruned), recovers its own runs and starts dispatching on its own: a slow or unreachable one holds no other (D-185).
      await Promise.all([...contexts.values()].map(async (c) => {
        await open(c);
        c.started = true;
        // Once, by the last of its repositories to open (no await between marking this one started and the check).
        for (const run of unfinished) {
          const ids = needs(run);
          if (contextOf(run.repository_id) && ids.includes(c.repository.id) && ids.every((id) => contextOf(id)?.started !== false)) recover(store.getRun(run.id));
        }
        await tickRepo(c);
      }));
    },
    async stop() {
      stopped = true;
      abort.abort();
      unsubscribe?.();
      clearInterval(timer);
      await Promise.all([...contexts.values()].flatMap((c) => [...c.lanes.values()].map((l) => l.ticking)));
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
        setup = await deps.openRepository(r); // an existing `repos/<name>/main` of another checkout is replaced (forge.ensureMainWorktree)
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
    /** Every registered repository with its main health, each feature branch it has checked (D-197), and its error while it is down. */
    repositories: (): RepositoryHealth[] => [...contexts.values()].map((c) => {
      const base = c.setup?.config.git.baseBranch;
      return {
        name: c.repository.name, path: c.repository.path, main: (base !== undefined && c.health.get(base)?.last) || null,
        branches: [...c.health].flatMap(([branch, h]) => (branch !== base && h.last ? [{ branch, ...h.last }] : [])),
        ...(c.error !== undefined && { error: c.error }),
      };
    }),
    /** A repository's checkout, main worktree and merged config while it is up; undefined for none, unknown or down. */
    repository(repositoryId: number | null): ServedRepository | undefined {
      const s = contextOf(repositoryId)?.setup;
      return s && { root: s.paths.root, mainDir: s.mainDir, config: s.config };
    },
    /** @internal for tests */
    tick,
  };
}
