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

export type Tone = keyof typeof TONE;

/** Status to tone. Graph and trace colors derive from this map too (`lib/status-colors.ts`). */
export const STATUS_TONE: Record<ItemStatus | RunStatus | NodeStatus, Tone> = {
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

export function StatusBadge({ status }: { status: ItemStatus | RunStatus | NodeStatus }) {
  return <Badge variant="outline" className={cn('border-transparent', TONE[STATUS_TONE[status]])}>{status}</Badge>;
}
