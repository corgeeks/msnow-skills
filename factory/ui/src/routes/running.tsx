import { useEffect, useState } from 'react';
import { createFileRoute, Link } from '@tanstack/react-router';
import { FlowGraph } from '@/components/runs/flow-graph';
import { StatusBadge } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { api, type ActiveRun, type ItemSummary } from '@/lib/api';
import { useResource } from '@/lib/events';
import { formatCost, formatDuration } from '@/lib/format';
import { cn } from '@/lib/utils';

export const Route = createFileRoute('/running')({ component: Page });

function Page() {
  const { data: runs, error } = useResource(api.activeRuns(), { refetchOn: ['run.created', 'run.updated', 'node.updated', 'gate.opened', 'gate.closed', 'item.updated'] });
  const { data: items } = useResource(api.items(), { refetchOn: ['item.created', 'item.updated'] });
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []); // elapsed ticks live
  if (!runs) return error ? <p className="text-destructive">{error.message}</p> : <Skeleton className="h-40 w-full" />;
  const queued = (items ?? []).filter((i) => i.status === 'queued').sort((a, b) => b.priority - a.priority || a.id - b.id); // dispatch order
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <h1 className="text-2xl font-semibold">Running</h1>
        <MainHealthBadge />
      </div>
      {runs.length === 0 && <p className="text-muted-foreground text-sm">Nothing running</p>}
      {runs.map((r) => <RunCard key={r.run.id} d={r} />)}
      {queued.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-lg font-semibold">Queued</h2>
          <ol className="space-y-2">{queued.map((i) => <QueuedRow key={i.id} item={i} />)}</ol>
        </section>
      )}
    </div>
  );
}

function MainHealthBadge() {
  const { data } = useResource(api.health(), { refetchOn: ['main.red', 'main.green'] });
  if (!data) return null;
  const main = data.main;
  const red = main?.status === 'red';
  return (
    <Badge variant="outline" title={main ? `${main.sha} checked ${main.checked_at}` : undefined}
      className={cn('border-transparent', red ? 'bg-red-100 text-red-800 dark:bg-red-900/60 dark:text-red-200'
        : main ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-200' : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-200')}>
      main: {main?.status ?? 'unchecked'}{red && ' · dispatch blocked'}
    </Badge>
  );
}

function RunCard({ d }: { d: ActiveRun }) {
  const { run, item, node_runs, gates } = d;
  const open = gates.filter((g) => g.closed_at === null);
  const current = node_runs.findLast((n) => n.status === 'running')?.node ?? open[0]?.node ?? '—';
  return (
    <Card data-run={run.id}>
      <CardHeader>
        <CardTitle>
          <Link to="/items/$id" params={{ id: String(item.id) }} className="underline">#{item.id} {item.title}</Link>
        </CardTitle>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
          <Link to="/runs/$id" params={{ id: String(run.id) }} className="underline">Run #{run.id}</Link>
          <span>{run.template}</span>
          <StatusBadge status={run.status} />
          <span>{formatDuration(run.started_at, null)}</span>
          <span>{formatCost(run.cost_usd)}</span>
          <span className="text-muted-foreground">node: <span className="text-foreground">{current}</span></span>
        </div>
      </CardHeader>
      <CardContent className="space-y-2">
        <FlowGraph template={run.template} nodes={node_runs} gateNodes={open.map((g) => g.node)} />
        {open.map((g) => (
          <Link key={g.id} to="/gates" className="block rounded-md border border-amber-500 px-3 py-2 text-sm underline">
            Gate #{g.id} ({g.node}): {g.question}
          </Link>
        ))}
      </CardContent>
    </Card>
  );
}

function QueuedRow({ item }: { item: ItemSummary }) {
  const { data } = useResource(item.open_deps ? api.item(item.id) : null, { refetchOn: ['item.updated'] });
  const pending = data?.deps.filter((d) => d.status !== 'done') ?? [];
  return (
    <li className="flex flex-wrap items-center gap-x-3 text-sm">
      <Link to="/items/$id" params={{ id: String(item.id) }} className="underline">#{item.id} {item.title}</Link>
      <span className="text-muted-foreground">priority {item.priority}</span>
      {pending.length > 0 && (
        <span className="text-muted-foreground">waiting on {pending.map((p, i) => (
          <span key={p.id}>{i > 0 && ', '}<Link to="/items/$id" params={{ id: String(p.id) }} className="underline">#{p.id} {p.title}</Link> <StatusBadge status={p.status} /></span>
        ))}</span>
      )}
    </li>
  );
}
