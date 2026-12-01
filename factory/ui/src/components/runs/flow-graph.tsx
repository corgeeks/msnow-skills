import { ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { NodeRun, NodeStatus } from '@/lib/api';

// Mirrors the node names in template-change.ts / template-plan.ts; a node outside the list is appended in first-seen order.
const TEMPLATE_NODES: Record<string, string[]> = {
  change: ['build', 'test', 'review', 'pr', 'merge_gate', 'merge', 'retro'],
  plan: ['plan', 'plan_gate', 'retro'],
};

const COLORS: Record<NodeStatus, string> = {
  pending: 'border-dashed text-muted-foreground',
  running: 'border-blue-500 bg-blue-100 text-blue-800 dark:bg-blue-900/60 dark:text-blue-200',
  completed: 'border-emerald-500 bg-emerald-100 text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-200',
  failed: 'border-red-500 bg-red-100 text-red-800 dark:bg-red-900/60 dark:text-red-200',
  skipped: 'border-stone-400 bg-stone-100 text-stone-700 dark:bg-stone-800 dark:text-stone-300',
};

/** Compact left-to-right graph of a template's nodes; each shows its latest node run's status and iteration count. `gateNodes` get an amber ring. */
export function FlowGraph({ template, nodes, gateNodes = [] }: { template: string; nodes: NodeRun[]; gateNodes?: string[] }) {
  const names = [...(TEMPLATE_NODES[template] ?? [])];
  for (const n of nodes) if (!names.includes(n.node)) names.push(n.node);
  return (
    <ol className="flex flex-wrap items-center gap-1 text-xs" aria-label={`${template} flow`}>
      {names.map((name, i) => {
        const rows = nodes.filter((n) => n.node === name);
        const last = rows.reduce<NodeRun | undefined>((a, n) => (!a || n.id > a.id ? n : a), undefined);
        const status = last?.status ?? 'pending';
        return (
          <li key={name} className="flex items-center gap-1" data-node={name} data-status={status}>
            {i > 0 && <ChevronRight className="text-muted-foreground size-3" />}
            <span className={cn('rounded-md border px-2 py-0.5 font-medium', COLORS[status], gateNodes.includes(name) && 'ring-2 ring-amber-500')}>
              {name}{rows.length > 1 && <span className="ml-1 opacity-70">×{rows.length}</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
