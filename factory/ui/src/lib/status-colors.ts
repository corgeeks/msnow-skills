import type { NodeStatus } from '@/lib/api';
import { TONE_OF, type Tone } from '@/components/status-badge';

/** A node run status, plus `awaiting` for a node with an open gate on it. */
export type FlowStatus = NodeStatus | 'awaiting';

// Same tones as StatusBadge (`TONE`): solid fills for trace bars, tinted cards for graph nodes.
const BAR: Record<Tone, string> = {
  normal: 'bg-slate-500 dark:bg-slate-400',
  progress: 'bg-[oklch(0.6_0.06_250)]',
  attention: 'bg-amber-700 dark:bg-amber-500',
  abnormal: 'bg-red-700 dark:bg-red-500',
};
const CARD: Record<Tone, string> = {
  normal: 'border-slate-300 bg-slate-100 dark:border-slate-600 dark:bg-slate-800',
  progress: 'border-[oklch(0.6_0.06_250)] bg-[oklch(0.9_0.04_250)] dark:border-[oklch(0.5_0.05_250)] dark:bg-[oklch(0.35_0.05_250)]',
  attention: 'border-amber-500 bg-amber-200 dark:border-amber-600 dark:bg-amber-800',
  abnormal: 'border-red-700 bg-red-200 dark:border-red-500 dark:bg-red-900',
};

export const flowTone = (status: FlowStatus): Tone => (status === 'awaiting' ? 'attention' : TONE_OF[status]);
export const statusBar = (status: FlowStatus): string => BAR[flowTone(status)];
export const statusCard = (status: FlowStatus): string => CARD[flowTone(status)];
