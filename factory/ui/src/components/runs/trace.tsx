import { useEffect, useState } from 'react';
import { formatCost, formatDuration } from '@/lib/format';
import { StatusBadge } from '@/components/status-badge';
import { flowTone, statusBar, type FlowStatus } from '@/lib/status-colors';
import type { Gate, NodeRun, Run } from '@/lib/api';
import { awaitingNodes, nodeLabelOf } from '@/lib/templates';

/** Re-renders every second while `active`. */
function useTick(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

/** Waterfall: one row per node run, bar spans its start..end on the run's start..end (or now) axis. */
export function Trace({ run, nodes, gates }: { run: Run; nodes: NodeRun[]; gates: Gate[] }) {
  const rows = [...nodes].sort((a, b) => a.id - b.id);
  const open = awaitingNodes(gates);
  // An open gate sits on a node name; like the graph, it marks that node's latest row.
  const latest = new Map(rows.map((n) => [n.node, n.id] as const));
  const live = !run.ended_at;
  const now = useTick(live);
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">No nodes yet</p>;
  // The run's bounds are the axis; rows outside them (e.g. retro written after run.ended_at) are clamped.
  const first = rows.find((n) => n.started_at)?.started_at;
  const t0 = Date.parse(run.started_at ?? first ?? new Date(now).toISOString());
  const t1 = Math.max(run.ended_at ? Date.parse(run.ended_at) : now, t0 + 1);
  const pct = (t: number) => (Math.min(Math.max(t, t0), t1) - t0) / (t1 - t0) * 100;
  // Below lg each row stacks (name, cost, time / model / bar) so nothing is hidden or squeezed at 320px.
  const GRID = 'grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-1 lg:grid-cols-[minmax(0,12rem)_minmax(8rem,1fr)_minmax(0,8rem)_4rem_4rem]';
  return (
    <div className="min-w-0 space-y-3 text-sm lg:space-y-1">
      <div className={`${GRID} hidden text-xs text-muted-foreground lg:grid`}>
        <span>Node</span><span>Timeline</span><span>Model</span><span>Cost</span><span>Time</span>
      </div>
      {rows.map((n) => {
        const flow: FlowStatus = open.has(n.node) && latest.get(n.node) === n.id ? 'awaiting' : n.status;
        const start = n.started_at ? Date.parse(n.started_at) : null;
        // A node resumed in place can be running with a stale ended_at; running means open-ended.
        const running = n.status === 'running';
        const end = running ? now : n.ended_at ? Date.parse(n.ended_at) : start;
        const label = nodeLabelOf(run.template, n.node);
        return (
          <div key={n.id} className="min-w-0">
            <div className={GRID}>
              <span className="order-1 flex min-w-0 flex-wrap items-center gap-x-2 lg:order-none">
                <span className="truncate font-medium">{label}</span>
                <span className="text-muted-foreground">#{n.iteration}</span>
                <StatusBadge status={n.status} tone={flowTone(flow)} />
              </span>
              <div className="relative order-5 col-span-3 h-5 rounded bg-muted lg:order-none lg:col-span-1" title={`${label} #${n.iteration}: ${n.status}`}>
                {start !== null && end !== null && (
                  <div
                    className={`absolute inset-y-0 min-w-0.5 rounded ${statusBar(flow)}`}
                    style={{ left: `${pct(start)}%`, width: `${Math.max(0, pct(end) - pct(start))}%` }}
                  />
                )}
              </div>
              <span className="order-4 col-span-3 text-muted-foreground [overflow-wrap:anywhere] lg:order-none lg:col-span-1" title={n.model ?? undefined}>{n.model ?? '—'}</span>
              <span className="order-2 lg:order-none">{formatCost(n.cost_usd)}</span>
              <span className="order-3 lg:order-none">{formatDuration(n.started_at, running ? null : n.ended_at)}</span>
            </div>
            {n.output && (
              <details className="pl-1">
                <summary className="cursor-pointer text-xs text-muted-foreground">Output</summary>
                <pre className="max-w-full overflow-x-auto whitespace-pre-wrap font-mono text-xs [overflow-wrap:anywhere]">{n.output}</pre>
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
}
