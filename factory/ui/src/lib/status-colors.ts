import { STATUS_TONE, type Tone } from '@/components/status-badge';
import type { NodeStatus } from '@/lib/api';

/** A node run status, plus `awaiting` for a node with an open gate on it. */
export type FlowStatus = NodeStatus | 'awaiting';

/** StatusBadge's tone per status; `awaiting` (open gate) needs a human, so amber. */
export const FLOW_TONE: Record<FlowStatus, Tone> = { ...STATUS_TONE, awaiting: 'attention' };

/** Solid fills for trace bars, per StatusBadge tone. */
export const TONE_BAR: Record<Tone, string> = {
  normal: 'bg-slate-400',
  progress: 'bg-[oklch(0.6_0.06_250)]',
  attention: 'bg-amber-500',
  abnormal: 'bg-red-500',
};
/** Tinted cards for graph nodes, per StatusBadge tone. */
export const TONE_CARD: Record<Tone, string> = {
  normal: 'border-slate-300 bg-slate-100 dark:border-slate-600 dark:bg-slate-800',
  progress: 'border-[oklch(0.6_0.06_250)] bg-[oklch(0.9_0.04_250)] dark:bg-[oklch(0.35_0.05_250)]',
  attention: 'border-amber-500 bg-amber-100 dark:bg-amber-900/60',
  abnormal: 'border-red-500 bg-red-100 dark:bg-red-900/60',
};
