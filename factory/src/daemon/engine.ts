import { ConflictError } from './store.ts';
import { git } from './git.ts';
import { computeRetro } from './retro.ts';
import { runChange as realRunChange, runExternal, runTest, INTERRUPTED, type ChangeContext } from './template-change.ts';
import { DECISION, DESIGN, RESEARCH } from './artifacts.ts';
import { runPlan } from './template-plan.ts';
import { runLearn } from './template-learn.ts';
import { releaseItem } from './run-kit.ts';
import type * as Worktrees from './worktrees.ts';
import type { Config, FactoryEvent, ItemStatus, MainHealth, Template } from '../shared/types.ts';

export type Runner = (ctx: ChangeContext) => Promise<void>;

/** One runner per template; the engine launches `RUNNERS[run.template]`. */
export const RUNNERS: Record<Template, Runner> = {
  change: realRunChange, plan: runPlan, learn: runLearn,
  research: (ctx) => realRunChange(ctx, RESEARCH), decision: (ctx) => realRunChange(ctx, DECISION),
  design: (ctx) => realRunChange(ctx, DESIGN), external: runExternal,
};

export type EngineDeps = Omit<ChangeContext, 'runId' | 'stopped'> & {
  worktrees: ChangeContext['worktrees'] & Pick<typeof Worktrees, 'createWorktree' | 'pruneWorktrees'>;
  /** Test seam: replaces the template registry. */
  runners?: Record<string, Runner>;
  tickMs?: number;
  /** Minimum ms between origin fetches for the main-health check (default 60 s). */
  mainPollMs?: number;
  /** Monotonic clock (ms) for the fetch interval; tests inject one. Wall time is only used for `checked_at`. */
  clock?: () => number;
};

export function validateReviewerMapping(config: Config): void {
  for (const model of Object.values(config.roles.executor)) {
    const f = model.split('/')[0];
    const reviewer = config.roles.reviewer[f];
    if (!reviewer) throw new Error(`config error: roles.reviewer has no entry for family "${f}" (executor ${model})`);
    if (reviewer.split('/')[0] === f) throw new Error(`config error: roles.reviewer["${f}"] is ${reviewer}, of the same family as executor ${model}`);
  }
}

const now = () => new Date().toISOString();
const log = (msg: string, e?: unknown) => console.error(`engine: ${msg}${e ? `: ${(e as Error).message ?? e}` : ''}`);

export function createEngine(deps: EngineDeps) {
  const { store, config, paths, forge, worktrees: wt, bus } = deps;
  const runners: Record<string, Runner> = deps.runners ?? RUNNERS;
  const inFlight = new Map<number, Promise<void>>();
  let stopped = false;
  let ticking: Promise<void> | undefined;
  let again = false;
  let unsubscribe: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;

  const ctxDeps = { ...deps };
  delete ctxDeps.runners;
  delete ctxDeps.tickMs;
  delete ctxDeps.mainPollMs;
  delete ctxDeps.clock;

  // Main health: one default-test run per origin/main SHA, cached in memory.
  type MainResult = Omit<MainHealth, 'sha'> & { exit_code: number | string; output: string };
  const mainResults = new Map<string, MainResult>();
  let main: MainHealth | undefined;
  let lastFetch: number | undefined; // cleared when an item is marked done, so the next due check fetches
  // Done transitions seen so far, and how many of them were already done when the fetch behind `main` started.
  // A dependent is only dispatched on a `main` that covers every done transition (the fetch can fail, or finish before a dep merges).
  let doneSeen = 0;
  let mainCovers = 0;
  const clock = deps.clock ?? (() => performance.now());
  const mainPollMs = deps.mainPollMs ?? 60_000;

  const abort = new AbortController();

  /** A commit that only touches the state DB cannot change test outcomes. `--no-renames` so a rename cannot hide a second path; an empty diff (same tree, other SHA) is not state-only. */
  function stateOnly(cwd: string, from: string, to: string): boolean {
    try {
      const files = git(cwd, ['diff', '--name-only', '--no-renames', from, to]).split('\n').filter(Boolean);
      return files.length === 1 && files[0] === '.factory/factory.db';
    } catch { return false; }
  }

  /**
   * Syncs `.factory/main` (in the forge queue) and tests it unless its SHA, or its code, was already tested.
   * Fetches at most once per `mainPollMs`; a green main is not re-fetched while nothing is dispatchable.
   * Throws on infra errors, so dispatch stays closed. The caller reads `greenBase()` after the await: a `done` event can land between the check's end and the caller's resumption.
   */
  async function checkMain(dispatchable: boolean): Promise<void> {
    let fetchedAt = 0; // done transitions seen when this call's fetch started (conservative: events during the fetch are not counted)
    // Decided inside the queue, at the fetch attempt: a failed fetch (no cached result) or a queue delay cannot cause a second fetch within the interval.
    const due = () => {
      if (main?.status === 'green' && !dispatchable) return false;
      const t = clock();
      if (lastFetch !== undefined && t - lastFetch < mainPollMs) return false;
      lastFetch = t;
      fetchedAt = doneSeen;
      return true;
    };
    await forge.withMain(async ({ sha, path }) => {
      let r = mainResults.get(sha);
      if (!r) {
        const prev = main && stateOnly(path, main.sha, sha) ? mainResults.get(main.sha) : undefined;
        if (prev) r = prev;
        else {
          const t = await runTest(config.defaultTestCmd, path, abort.signal);
          if (stopped) return; // killed by stop(): the result is meaningless
          r = { status: t.code === 0 ? 'green' : 'red', checked_at: now(), exit_code: t.code, output: t.tail.split('\n').slice(-50).join('\n') };
        }
        mainResults.set(sha, r);
      }
      // Events fire on status transitions only; a cached result counts (main went back to a red SHA).
      // The first check counts as a transition from unknown, so clients waiting on 'unchecked' learn the result.
      const was = main?.status;
      if (r.status === 'red' && was !== 'red') store.recordEvent('main.red', { sha, exit_code: r.exit_code, output: r.output });
      else if (r.status === 'green' && was !== 'green') store.recordEvent('main.green', { sha });
      main = { sha, status: r.status, checked_at: r.checked_at };
      mainCovers = fetchedAt;
    }, due);
  }

  /** The dispatch base: main's SHA when it is green and its fetch started after the last `done` transition, else undefined. Read it synchronously, right before use. */
  const greenBase = () => (!stopped && main?.status === 'green' && mainCovers === doneSeen ? main.sha : undefined);

  function launch(runId: number) {
    if (stopped || inFlight.has(runId)) return;
    const { template, status } = store.getRun(runId);
    const runner = Object.hasOwn(runners, template) ? runners[template] : undefined;
    if (!runner) {
      // Unsupported (e.g. persisted by a newer build): fail the run so it frees its slot (D-41: the item goes back to ready unless an open gate of the run still blocks it).
      log(`run ${runId} has unsupported template '${template}'; failing it`);
      try {
        store.atomic(() => {
          releaseItem(store, runId);
          store.updateRun(runId, { ended_at: now() });
          if (!store.getRetro(runId)) {
            const retro = computeRetro(store.getRun(runId), store.listNodeRuns(runId), []);
            retro.notes = `unsupported template '${template}'`;
            store.recordRetro(retro);
          }
          store.transitionRun(runId, status, 'failed'); // last: the dispatch slot is counted by 'running'
        });
      } catch (e) { log(`failing run ${runId} failed`, e); }
      return;
    }
    const p = runner({ ...ctxDeps, runId, stopped: () => stopped })
      .catch((e) => log(`run ${runId} failed`, e))
      .finally(() => inFlight.delete(runId));
    inFlight.set(runId, p);
  }

  async function dispatch() {
    // Health first, every tick; eligibility and capacity are re-read after the (slow) check.
    const eligible = () => {
      const free = config.loop.maxParallel - store.listRuns({}).filter((r) => r.status === 'running').length;
      return store.dispatchableItems().filter((i) => store.getChildren(i.id).length === 0).slice(0, Math.max(0, free));
    };
    const sampled = new Set(eligible().map((i) => i.id));
    await checkMain(sampled.size > 0);
    // Only items eligible when the check was asked: with `dispatchable=false` a green main was not fetched, so the base may be stale.
    const ready = eligible();
    // Stop at the first unsampled item: later ones wait for the next pass, so priority order holds.
    const cut = ready.findIndex((i) => !sampled.has(i.id));
    const items = cut < 0 ? ready : ready.slice(0, cut);
    if (items.length < ready.length) again = true; // became eligible during the check (even with no base to dispatch on): tick again, now asking with dispatchable=true
    // An item under its own base branch (D-174b) is cut from that branch's tip, fetched now. That branch has no health check:
    // the person who set it owns its state, and the item's own test run still decides. Such items do not wait for a green main.
    const own = new Map(items.map((i) => [i.id, store.baseBranchOf(i.id)] as const).filter(([, b]) => b !== null && b !== config.git.baseBranch) as [number, string][]);
    const tips = new Map<string, string>();
    for (const b of new Set(own.values())) {
      try { tips.set(b, await forge.remoteSha(b)); } catch (e) { log(`base branch ${b} is not on origin; its items wait`, e); }
      if (stopped) return;
    }
    const main = greenBase(); // after eligible() and the awaits: the same synchronous stretch as the dispatches below
    for (const item of items) {
      if (stopped) return;
      const branch = own.get(item.id);
      const base = branch === undefined ? main : tips.get(branch);
      if (!base) continue;
      try {
        store.transitionItem(item.id, 'queued', 'active');
      } catch (e) {
        if (e instanceof ConflictError) { log(`item ${item.id} already taken`, e); continue; }
        throw e;
      }
      try {
        const attempt = Math.max(0, ...store.listRuns({ item_id: item.id }).map((r) => r.attempt)) + 1;
        const w = wt.createWorktree(paths.root, { itemId: item.id, attempt, base }); // the tested SHA, never a moving origin/main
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
    // D-120: a merge makes its dependents dispatchable on a main that now holds the merged files; the cached SHA predates it, so the next check fetches.
    // An item created as done (import) is a merge too.
    // A same-status done → done write is not a merge.
    if ((e.type === 'item.updated' || e.type === 'item.created') && e.data.status === 'done' && e.data.from !== 'done') { doneSeen++; lastFetch = undefined; }
    try {
      if (e.type === 'item.updated' && e.item_id !== null && ['done', 'cancelled', 'blocked'].includes(e.data.status as string)) rollUp(e.item_id);
      if (e.type === 'gate.closed' && e.run_id !== null && store.getRun(e.run_id).status === 'paused') launch(e.run_id);
    } catch (err) {
      log(`handling ${e.type} failed`, err);
    }
    if (e.type === 'item.updated' || e.type === 'gate.closed' || e.type === 'run.updated') void tick();
  }

  return {
    async start() {
      wt.pruneWorktrees(paths.root);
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
          if (last?.closed_at) launch(run.id);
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
    mainHealth: (): MainHealth | undefined => main,
    /** @internal for tests */
    tick,
  };
}
