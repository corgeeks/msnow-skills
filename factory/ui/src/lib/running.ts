import type { ActiveRun, ItemSummary, MainHealth } from './api.ts';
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

/**
 * Queued items in dispatch order, each with why it is not dispatching (empty: eligible for the next tick), following the engine for what the page
 * can see: open deps, container (has children), main red, no green SHA yet, then priority order into the free slots. One pass per snapshot.
 */
export function queueReasons(items: ItemSummary[], runs: ActiveRun[], main: MainHealth | null | undefined, maxParallel: number | undefined): { item: ItemSummary; why: string[] }[] {
  const parents = new Set(items.map((i) => i.parent_id));
  const queued = items.filter((i) => i.status === 'queued').sort((a, b) => b.priority - a.priority || a.id - b.id);
  // The engine slices `maxParallel - running` to whole slots (Array.slice truncates), so 0.5 free is none.
  const free = maxParallel === undefined ? undefined : Math.max(0, Math.floor(maxParallel - runs.filter((r) => r.run.status === 'running').length));
  let ahead = 0; // eligible leaves earlier in dispatch order
  return queued.map((item) => {
    const why: string[] = [];
    const container = parents.has(item.id);
    if (item.open_deps > 0) why.push(`${item.open_deps} open dep${item.open_deps > 1 ? 's' : ''}`);
    if (container) why.push('container: never dispatched, rolls up from its children');
    if (main?.status === 'red') why.push('main red');
    if (item.open_deps > 0 || container) return { item, why };
    const before = ahead++;
    if (main === undefined || free === undefined) why.push('capacity unknown'); // health not loaded yet
    else if (main === null) why.push('waiting for the first main check'); // no green SHA to branch from (engine.ts checkMain)
    else if (free === 0) why.push(`all ${Math.floor(maxParallel!)} slot${Math.floor(maxParallel!) === 1 ? "" : "s"} in use`);
    else if (before >= free) why.push(`${before} item${before > 1 ? 's' : ''} ahead of it for ${free} free slot${free > 1 ? 's' : ''}`);
    return { item, why };
  });
}
