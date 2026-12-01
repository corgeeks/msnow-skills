import type { ActiveRun, ItemSummary, MainHealth } from './api.ts';

export type Kind = 'running' | 'waiting' | 'stalled';

/**
 * One rule for the Running page and the sidebar count. Stalled: the item is closed, or the run has neither an open gate nor a running node.
 * Waiting: paused behind an open gate. Otherwise a running node means the run is executing: status `running`, or `paused` with its gate
 * just decided and the node still finishing the decision (e.g. closing the PR on a merge rejection).
 */
export function classify({ run, item, node_runs, gates }: ActiveRun): Kind {
  const live = node_runs.some((n) => n.status === 'running');
  const gated = gates.some((g) => g.closed_at === null);
  if (item.status === 'done' || item.status === 'cancelled' || (!gated && !live)) return 'stalled';
  if (run.status === 'paused' && gated) return 'waiting';
  return live ? 'running' : 'stalled'; // a non-paused run with an open gate and no running node is neither executing nor waiting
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
