import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import type { ItemStatus, NodeStatus, RunStatus } from '@/lib/api';

// HMI palette: grey is normal, blue-grey is in progress, amber needs a human, red is abnormal.
export const TONE = {
  normal: 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100',
  progress: 'bg-[oklch(0.9_0.04_250)] text-[oklch(0.3_0.06_250)] dark:bg-[oklch(0.35_0.05_250)] dark:text-[oklch(0.95_0.02_250)]',
  attention: 'bg-amber-200 text-amber-950 dark:bg-amber-800 dark:text-amber-50',
  abnormal: 'bg-red-700 text-white dark:bg-red-800',
};

export type Tone = keyof typeof TONE;

/** The tone each status shows: StatusBadge, graph nodes and trace bars all read it. */
export const TONE_OF: Record<ItemStatus | RunStatus | NodeStatus, Tone> = {
  draft: 'normal',
  pending: 'normal',
  ready: 'normal',
  queued: 'normal',
  active: 'progress',
  running: 'progress',
  paused: 'attention',
  blocked: 'attention',
  failed: 'abnormal',
  done: 'normal',
  completed: 'normal',
  cancelled: 'normal',
  skipped: 'normal',
};

export function StatusBadge({ status, tone = TONE_OF[status] }: { status: ItemStatus | RunStatus | NodeStatus; tone?: Tone }) {
  return <Badge variant="outline" className={cn('border-transparent', TONE[tone])}>{status}</Badge>;
}
