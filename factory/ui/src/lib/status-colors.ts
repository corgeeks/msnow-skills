import type { NodeStatus } from '@/lib/api';

/** A node run status, plus `awaiting` for a node with an open gate on it. */
export type FlowStatus = NodeStatus | 'awaiting';

/** Solid fills (trace bars) and tinted cards (graph nodes); same hues as StatusBadge, amber = needs a human. */
export const STATUS_BAR: Record<FlowStatus, string> = {
  pending: 'bg-slate-400',
  running: 'bg-blue-500',
  completed: 'bg-emerald-500',
  failed: 'bg-red-500',
  skipped: 'bg-stone-400',
  awaiting: 'bg-amber-500',
};
export const STATUS_CARD: Record<FlowStatus, string> = {
  pending: 'border-slate-300 bg-slate-50 dark:border-slate-600 dark:bg-slate-900',
  running: 'border-blue-500 bg-blue-100 dark:bg-blue-900/60',
  completed: 'border-emerald-500 bg-emerald-100 dark:bg-emerald-900/60',
  failed: 'border-red-500 bg-red-100 dark:bg-red-900/60',
  skipped: 'border-stone-300 bg-stone-100 dark:border-stone-600 dark:bg-stone-800',
  awaiting: 'border-amber-500 bg-amber-100 dark:bg-amber-900/60',
};
