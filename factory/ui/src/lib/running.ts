import type { ActiveRun, ItemSummary, MainHealth } from './api.ts';

export type Kind = 'running' | 'waiting' | 'applying' | 'stalled';

/**
 * One rule for the Running page and the sidebar count. Stalled: the item is closed, or the run has neither an open gate nor a running node.
 * Waiting: paused behind an open gate. Applying: paused with no open gate but a running node (merge rejection: gate decided, daemon still
 * closing the PR); it is neither Running now nor Waiting on you. Running: status `running` with a running node. The engine counts every
 * `running` run toward maxParallel, so a `running` run that classifies as stalled still occupies a slot.
 */
export function classify({ run, item, node_runs, gates }: ActiveRun): Kind {
  const live = node_runs.some((n) => n.status === 'running');
  const gated = gates.some((g) => g.closed_at === null);
  if (item.status === 'done' || item.status === 'cancelled' || (!gated && !live)) return 'stalled';
  if (run.status === 'paused') return gated ? 'waiting' : 'applying';
  return run.status === 'running' && live ? 'running' : 'stalled';
}

/** Why a queued item is not dispatching, mirroring the engine: leaf, no open deps, main not red, then priority order into the free slots. */
export function queuedWhy(item: ItemSummary, items: ItemSummary[], runs: ActiveRun[], main: MainHealth | null | undefined, maxParallel: number | undefined): string[] {
  const isContainer = (i: ItemSummary) => items.some((c) => c.parent_id === i.id);
  const why: string[] = [];
  if (item.open_deps > 0) why.push(`${item.open_deps} open dep${item.open_deps > 1 ? 's' : ''}`);
  if (isContainer(item)) why.push('container: never dispatched, rolls up from its children');
  if (main?.status === 'red') why.push('main red');
  if (item.open_deps > 0 || isContainer(item)) return why;
  if (maxParallel === undefined) return [...why, 'capacity unknown'];
  const free = maxParallel - runs.filter((r) => r.run.status === 'running').length; // the engine counts every `running` run
  const ahead = items.filter((i) => i.status === 'queued' && i.open_deps === 0 && !isContainer(i) && (i.priority > item.priority || (i.priority === item.priority && i.id < item.id))).length;
  if (free <= 0) why.push(`all ${maxParallel} slots in use`);
  else if (ahead >= free) why.push(`${ahead} item${ahead > 1 ? 's' : ''} ahead of it for ${free} free slot${free > 1 ? 's' : ''}`);
  return why;
}
