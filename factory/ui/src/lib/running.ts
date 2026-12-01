import type { ActiveRun } from './api.ts';

export type Kind = 'running' | 'waiting' | 'stalled';

/** One rule for the Running page and the sidebar count. A closed item or a run with neither an open gate nor a running node is stalled. */
export function classify({ run, item, node_runs, gates }: ActiveRun): Kind {
  const live = node_runs.some((n) => n.status === 'running');
  const gated = gates.some((g) => g.closed_at === null);
  if (item.status === 'done' || item.status === 'cancelled' || (!gated && !live)) return 'stalled';
  return run.status === 'running' && live ? 'running' : gated ? 'waiting' : 'stalled';
}
