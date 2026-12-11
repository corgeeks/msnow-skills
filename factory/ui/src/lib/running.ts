import type { ActiveRun, ItemSummary, MainHealth } from './api.ts';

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
  return `${run.status} with no open gate; node ${live.node} is recorded as running, but nothing shows a handler executing it`;
}

/** Why a queued item is not dispatching, mirroring the engine: leaf, no open deps, a checked and not red main, then priority order into the free slots. */
export function queuedWhy(item: ItemSummary, items: ItemSummary[], runs: ActiveRun[], main: MainHealth | null | undefined, maxParallel: number | undefined): string[] {
  const isContainer = (i: ItemSummary) => items.some((c) => c.parent_id === i.id);
  const why: string[] = [];
  if (item.open_deps > 0) why.push(`${item.open_deps} open dep${item.open_deps > 1 ? 's' : ''}`);
  if (isContainer(item)) why.push('container: never dispatched, rolls up from its children');
  if (main?.status === 'red') why.push('main red');
  if (item.open_deps > 0 || isContainer(item)) return why;
  if (main === undefined || maxParallel === undefined) return [...why, 'capacity unknown']; // health not loaded yet
  if (main === null) return [...why, 'waiting for the first main check']; // the engine cannot dispatch without a green SHA (engine.ts checkMain)
  const free = maxParallel - runs.filter((r) => r.run.status === 'running').length; // the engine counts every `running` run
  const ahead = items.filter((i) => i.status === 'queued' && i.open_deps === 0 && !isContainer(i) && (i.priority > item.priority || (i.priority === item.priority && i.id < item.id))).length;
  if (free <= 0) why.push(`all ${maxParallel} slots in use`);
  else if (ahead >= free) why.push(`${ahead} item${ahead > 1 ? 's' : ''} ahead of it for ${free} free slot${free > 1 ? 's' : ''}`);
  return why;
}
