import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import type { ItemStatus, NodeStatus, RunStatus } from '@/lib/api';

const ITEM: Record<ItemStatus, true> = { draft: true, ready: true, queued: true, active: true, blocked: true, done: true, cancelled: true };
export const ITEM_STATUSES = Object.keys(ITEM) as ItemStatus[];

// HMI palette: grey is normal, blue-grey is in progress, amber needs a human, red is abnormal.
export const TONE = {
  normal: 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100',
  progress: 'bg-[oklch(0.9_0.04_250)] text-[oklch(0.3_0.06_250)] dark:bg-[oklch(0.35_0.05_250)] dark:text-[oklch(0.95_0.02_250)]',
  attention: 'bg-amber-200 text-amber-950 dark:bg-amber-800 dark:text-amber-50',
  abnormal: 'bg-red-700 text-white dark:bg-red-800',
};

const COLORS: Record<ItemStatus | RunStatus | NodeStatus, string> = {
  draft: TONE.normal,
  pending: TONE.normal,
  ready: TONE.normal,
  queued: TONE.normal,
  active: TONE.progress,
  running: TONE.progress,
  paused: TONE.attention,
  blocked: TONE.attention,
  failed: TONE.abnormal,
  done: TONE.normal,
  completed: TONE.normal,
  cancelled: TONE.normal,
  skipped: TONE.normal,
};

export function StatusBadge({ status }: { status: ItemStatus | RunStatus | NodeStatus }) {
  return <Badge variant="outline" className={cn('border-transparent', COLORS[status])}>{status}</Badge>;
}
