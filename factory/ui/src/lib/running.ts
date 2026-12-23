import type { ActiveRun, ItemSummary, RepositoryHealth } from './api.ts';
import { nodeLabelOf } from './templates.ts';

export type Kind = 'running' | 'waiting' | 'stalled';

/**
 * One rule for the Running page and the sidebar count; it reads recorded state, never proof of execution. Stalled: the item is closed, or
 * the run has neither an open gate nor a running node. Waiting: paused behind an open gate. Running: status `running` with a running node.
 * A paused run with no open gate but a node still recorded `running` is stalled too: a decision handler may be mid-flight, but a rolled-back
 * decision leaves exactly these rows, and nothing here shows a handler. The engine counts every `running` run toward maxParallel, so a
 * `running` run that classifies as stalled still occupies a slot.
 */
export function classify({ run, item, node_runs, gates }: ActiveRun): Kind {
  const live = node_runs.some((n) => n.status === 'running');
  const gated = gates.some((g) => g.closed_at === null);
  if (item.status === 'done' || item.status === 'cancelled' || (!gated && !live)) return 'stalled';
  if (run.status === 'paused') return gated ? 'waiting' : 'stalled';
  return run.status === 'running' && live ? 'running' : 'stalled';
}

/** The recorded state that put a run in Stalled. */
export function stalledWhy({ run, item, node_runs, gates }: ActiveRun): string {
  if (item.status === 'done' || item.status === 'cancelled') return 'item is closed';
  const live = node_runs.findLast((n) => n.status === 'running');
  if (!live) return gates.some((g) => g.closed_at === null) ? 'no running node' : 'no open gate and no running node';
  return `${run.status} with no open gate; node ${nodeLabelOf(run.template, live.node)} is recorded as running, but nothing shows a handler executing it`;
}

export type RepositoryGroup<T> = { repository: string | null; entries: T[] };

/** `entries` split by repository (D-175): named groups by name, entries without a repository last; each group keeps the entries' order. */
export function groupByRepository<T>(entries: T[], repositoryOf: (e: T) => string | null): RepositoryGroup<T>[] {
  const groups = new Map<string | null, T[]>();
  for (const e of entries) {
    const key = repositoryOf(e);
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  return [...groups].map(([repository, es]) => ({ repository, entries: es })).sort((a, b) => (a.repository === null ? 1 : b.repository === null ? -1 : a.repository.localeCompare(b.repository)));
}

/**
 * Queued items in dispatch order, each with why it is not dispatching (empty: eligible for the next tick), following the engine for what the page
 * can see: open deps, container (has children), then its repository (none, down, and for a change item main red or not tested yet), then priority order into the free
 * slots. Occupancy is global, but each repository fills its own queue in priority order (D-185), so only leaves of the same repository count as
 * ahead, and a leaf held by its repository counts for no one.
 * `repositories` undefined: health not loaded yet. One pass per snapshot.
 */
export function queueReasons(items: ItemSummary[], runs: ActiveRun[], repositories: RepositoryHealth[] | undefined, maxParallel: number | undefined): { item: ItemSummary; why: string[] }[] {
  const parents = new Set(items.map((i) => i.parent_id));
  const queued = items.filter((i) => i.status === 'queued').sort((a, b) => b.priority - a.priority || a.id - b.id);
  // The engine slices `maxParallel - running` to whole slots (Array.slice truncates), so 0.5 free is none.
  const free = maxParallel === undefined ? undefined : Math.max(0, Math.floor(maxParallel - runs.filter((r) => r.run.status === 'running').length));
  const ahead = new Map<string, number>(); // per repository: eligible leaves earlier in dispatch order (D-185: no global priority order across repositories)
  const byId = new Map(items.map((i) => [i.id, i]));
  // The branch whose check a change item waits on, as the engine reads it (D-46a, D-197): null for main; the item's own base branch (its or the
  // nearest ancestor's) when that ancestor's feature branch was created by the factory in the item's repository; undefined for none.
  const checkedBranch = (i: ItemSummary): string | null | undefined => {
    if (i.template !== 'change') return undefined;
    let s: ItemSummary | undefined = i;
    while (s && s.base_branch === null) s = s.parent_id === null ? undefined : byId.get(s.parent_id);
    if (!s) return null;
    const fb = JSON.parse(s.feature_branch ?? 'null') as { branch?: string; repositories?: string[] } | null;
    return fb?.branch === s.base_branch && i.repository !== null && fb.repositories?.includes(i.repository) ? s.base_branch : undefined;
  };
  return queued.map((item) => {
    const why: string[] = [];
    const container = parents.has(item.id);
    const repo = repositories?.find((r) => r.name === item.repository);
    if (item.open_deps > 0) why.push(`${item.open_deps} open dep${item.open_deps > 1 ? 's' : ''}`);
    if (container) why.push('container: never dispatched, rolls up from its children');
    // Only a change waits for a check: of main, or of the feature branch the factory created that it lands on (engine.ts, D-46a, D-197).
    const branch = checkedBranch(item);
    const health = branch === undefined ? undefined : branch === null ? repo?.main : repo?.branches.find((b) => b.branch === branch);
    const red = health?.status === 'red';
    if (red) why.push(`${branch ?? 'main'} red`);
    if (item.open_deps > 0 || container) return { item, why };
    if (item.repository === null) { why.push('no repository'); return { item, why }; }
    if (repositories === undefined || free === undefined) { why.push('capacity unknown'); return { item, why }; } // health not loaded yet
    if (!repo) { why.push('repository not registered'); return { item, why }; }
    if (repo.error !== undefined) { why.push(`repository down: ${repo.error}`); return { item, why }; }
    if (red) return { item, why }; // held: takes no slot
    if (branch !== undefined && !health) { why.push(`waiting for the ${branch ?? 'main'} check`); return { item, why }; } // no green SHA to branch from yet: takes no slot either
    const before = ahead.get(item.repository) ?? 0;
    ahead.set(item.repository, before + 1);
    if (free === 0) why.push(`all ${Math.floor(maxParallel!)} slot${Math.floor(maxParallel!) === 1 ? "" : "s"} in use`);
    else if (before >= free) why.push(`${before} item${before > 1 ? 's' : ''} ahead of it for ${free} free slot${free > 1 ? 's' : ''}`);
    return { item, why };
  });
}
