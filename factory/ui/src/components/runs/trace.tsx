import { useEffect, useState } from 'react';
import { formatCost, formatDuration } from '@/lib/format';
import { STATUS_BAR } from '@/lib/status-colors';
import type { NodeRun, Run } from '@/lib/api';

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
export function Trace({ run, nodes }: { run: Run; nodes: NodeRun[] }) {
  const rows = [...nodes].sort((a, b) => a.id - b.id);
  const live = !run.ended_at || rows.some((n) => n.status === 'running' && !n.ended_at);
  const now = useTick(live);
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">No nodes yet</p>;
  const t0 = Math.min(...[run.started_at, ...rows.map((n) => n.started_at)].filter((s): s is string => !!s).map(Date.parse), now);
  const t1 = Math.max(run.ended_at ? Date.parse(run.ended_at) : now, ...rows.map((n) => (n.ended_at ? Date.parse(n.ended_at) : 0)), t0 + 1);
  const pct = (t: number) => ((t - t0) / (t1 - t0)) * 100;
  return (
    <div className="space-y-1 text-sm">
      <div className="grid grid-cols-[8rem_1fr_5rem_4rem] items-center gap-x-3 text-xs text-muted-foreground sm:grid-cols-[10rem_1fr_12rem_5rem_4rem]">
        <span>Node</span><span>Timeline</span><span className="hidden sm:block">Model</span><span>Cost</span><span>Time</span>
      </div>
      {rows.map((n) => {
        const start = n.started_at ? Date.parse(n.started_at) : null;
        const end = n.ended_at ? Date.parse(n.ended_at) : n.status === 'running' ? now : start;
        return (
          <div key={n.id}>
            <div className="grid grid-cols-[8rem_1fr_5rem_4rem] items-center gap-x-3 sm:grid-cols-[10rem_1fr_12rem_5rem_4rem]">
              <span className="truncate font-medium">{n.node}{n.iteration > 1 && <span className="text-muted-foreground"> #{n.iteration}</span>}</span>
              <div className="relative h-5 rounded bg-muted" title={`${n.node} #${n.iteration}: ${n.status}`}>
                {start !== null && end !== null && (
                  <div
                    className={`absolute inset-y-0 min-w-0.5 rounded ${STATUS_BAR[n.status]}`}
                    style={{ left: `${pct(start)}%`, width: `${Math.max(0, pct(end) - pct(start))}%` }}
                  />
                )}
              </div>
              <span className="hidden truncate text-muted-foreground sm:block">{n.model ?? '—'}</span>
              <span>{formatCost(n.cost_usd)}</span>
              <span>{formatDuration(n.started_at, n.ended_at)}</span>
            </div>
            {n.output && (
              <details className="pl-1">
                <summary className="cursor-pointer text-xs text-muted-foreground">Output</summary>
                <pre className="whitespace-pre-wrap font-mono text-xs">{n.output}</pre>
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
}
