import { useEffect, useState } from 'react';
import { createFileRoute, Link } from '@tanstack/react-router';
import { FlowGraph } from '@/components/flow/flow-graph';
import { Inline, Stack, Surface } from '@/components/layout';
import { StatusBadge, TONE } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { api, type ActiveRun, type ItemSummary } from '@/lib/api';
import { useResource } from '@/lib/events';
import { formatCost, formatDuration } from '@/lib/format';
import { templateGraph, workflowNodes } from '@/lib/templates';

export const Route = createFileRoute('/running')({ component: Page });

function Page() {
  const { data: runs, error } = useResource(api.activeRuns(), { refetchOn: ['run.created', 'run.updated', 'node.updated', 'gate.opened', 'gate.closed', 'item.updated'] });
  const { data: items } = useResource(api.items(), { refetchOn: ['item.created', 'item.updated'] });
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []); // elapsed ticks live
  if (!runs) return error ? <p className="text-destructive">{error.message}</p> : <Skeleton className="h-40 w-full" />;
  const queued = (items ?? []).filter((i) => i.status === 'queued').sort((a, b) => b.priority - a.priority || a.id - b.id); // dispatch order
  return (
    <Stack space="300">
      <Inline space="150">
        <h1 className="text-2xl font-semibold">Running</h1>
        <MainHealthBadge />
      </Inline>
      {runs.length === 0 && <p className="text-muted-foreground text-sm">Nothing running</p>}
      {runs.map((r) => <RunSurface key={r.run.id} d={r} />)}
      {queued.length > 0 && (
        <Surface title="Queued">
          <ol className="flex flex-col gap-2">{queued.map((i) => <QueuedRow key={i.id} item={i} />)}</ol>
        </Surface>
      )}
    </Stack>
  );
}

function MainHealthBadge() {
  const main = useResource(api.health(), { refetchOn: ['main.red', 'main.green'] }).data?.main;
  if (main === undefined) return null; // still loading
  const red = main?.status === 'red';
  return (
    <Badge variant="outline" className={`border-transparent ${red ? TONE.abnormal : TONE.normal}`}
      title={main ? `origin/main ${main.sha.slice(0, 7)} checked ${main.checked_at}` : 'origin/main has not been checked yet'}>
      main: {main?.status ?? 'unchecked'}{red && ' · dispatch blocked'}
    </Badge>
  );
}

function RunSurface({ d }: { d: ActiveRun }) {
  const { run, item, node_runs, gates } = d;
  const open = gates.filter((g) => g.closed_at === null);
  const current = node_runs.findLast((n) => n.status === 'running')?.node ?? open[0]?.node ?? '—';
  const graph = templateGraph(run.template);
  return (
    <Surface data-run={run.id} title={<Link to="/items/$id" params={{ id: String(item.id) }} className="underline">#{item.id} {item.title}</Link>}>
      <Inline space="200" className="text-sm">
        <Link to="/runs/$id" params={{ id: String(run.id) }} className="underline">Run #{run.id}</Link>
        <span>{run.template}</span>
        <StatusBadge status={run.status} />
        <span>{formatDuration(run.started_at, null)}</span>
        <span>{formatCost(run.cost_usd)}</span>
        <span className="text-muted-foreground">node: <span className="text-foreground">{current}</span></span>
      </Inline>
      {graph && <FlowGraph nodes={workflowNodes(graph, [...node_runs].sort((a, b) => a.id - b.id), gates)} edges={graph.edges} compact />}
      {open.map((g) => (
        <Link key={g.id} to="/runs/$id" params={{ id: String(run.id) }} hash={`gate-${g.id}`} className="block rounded-md border border-amber-500 px-3 py-2 text-sm underline">
          Gate #{g.id} ({g.node}): {g.question}
        </Link>
      ))}
    </Surface>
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
