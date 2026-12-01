import { useEffect, useState, type ReactNode } from 'react';
import { createFileRoute, Link } from '@tanstack/react-router';
import { FlowGraph } from '@/components/flow/flow-graph';
import { Inline, Stack, Surface } from '@/components/layout';
import { StatusBadge, TONE } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { api, type ActiveRun, type Activity, type EventType, type ItemSummary, type MainHealth } from '@/lib/api';
import { useLatestActivity, useResource } from '@/lib/events';
import { classify, queuedWhy, type Kind } from '@/lib/running';
import { formatCost, formatDuration } from '@/lib/format';
import { templateGraph, workflowNodes } from '@/lib/templates';

export const Route = createFileRoute('/running')({ component: Page });

function Page() {
  const refetchOn: EventType[] = ['run.created', 'run.updated', 'node.updated', 'gate.opened', 'gate.closed', 'item.updated'];
  const { data: runs, error } = useResource(api.activeRuns(), { refetchOn });
  const { data: items, error: itemsError } = useResource(api.items(), { refetchOn: ['item.created', 'item.updated'] });
  const { data: health } = useResource(api.health(), { refetchOn: ['main.red', 'main.green'] });
  const activity = useLatestActivity();
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []); // elapsed ticks live
  if (!runs) return error ? <p className="text-destructive">{error.message}</p> : <Skeleton className="h-40 w-full" />;
  const by = (s: Kind) => runs.filter((r) => classify(r) === s);
  const running = by('running'), waiting = by('waiting'), applying = by('applying'), stalled = by('stalled');
  const queued = items?.filter((i) => i.status === 'queued').sort((a, b) => b.priority - a.priority || a.id - b.id); // dispatch order
  const maxParallel = health?.maxParallel;
  return (
    <Stack space="300">
      <Inline space="150">
        <h1 className="text-2xl font-semibold">Running</h1>
        <MainHealthBadge main={health?.main} loaded={health !== undefined} />
      </Inline>
      <p data-testid="running-summary" className="text-sm text-muted-foreground">
        running {running.length} / {maxParallel ?? '?'} · waiting {waiting.length} · queued {queued?.length ?? '?'} · stalled {stalled.length}
      </p>
      <RunSection name="running" title="Running now" count={running.length} empty="Nothing running">
        {running.map((r) => <RunSurface key={r.run.id} d={r} latest={activity[r.run.id]} />)}
      </RunSection>
      <RunSection name="waiting" title="Waiting on you" count={waiting.length} empty="Nothing waiting on a gate">
        {waiting.map((d) => (
          <Surface key={d.run.id} data-run={d.run.id} title={<RunTitle d={d} />}>
            {d.gates.filter((g) => g.closed_at === null).map((g) => (
              <Link key={g.id} to="/runs/$id" params={{ id: String(d.run.id) }} hash={`gate-${g.id}`} className="block rounded-md border border-amber-500 px-3 py-2 text-sm underline">
                Gate #{g.id} · {g.kind} ({g.node}): {g.question}
              </Link>
            ))}
          </Surface>
        ))}
      </RunSection>
      {applying.length > 0 && (
        <RunSection name="applying" title="Applying a decision" count={applying.length} empty="">
          {applying.map((d) => (
            <Surface key={d.run.id} data-run={d.run.id} title={<RunTitle d={d} />}>
              <Inline space="200" className="text-sm">
                <StatusBadge status={d.run.status} />
                <span className="text-muted-foreground">gate decided; node <span className="text-foreground">{d.node_runs.findLast((n) => n.status === 'running')?.node}</span> is applying it</span>
              </Inline>
            </Surface>
          ))}
        </RunSection>
      )}
      <RunSection name="stalled" title="Stalled" count={stalled.length} empty="Nothing stalled">
        {stalled.map((d) => (
          <Surface key={d.run.id} data-run={d.run.id} title={<RunTitle d={d} />}>
            <Inline space="200" className="text-sm">
              <span className="text-muted-foreground">item</span><StatusBadge status={d.item.status} />
              <span className="text-muted-foreground">run</span><StatusBadge status={d.run.status} />
              <span className="text-muted-foreground">{d.item.status === 'done' || d.item.status === 'cancelled' ? 'item is closed' : d.gates.some((g) => g.closed_at === null) ? 'no running node' : 'no open gate and no running node'}</span>
            </Inline>
          </Surface>
        ))}
      </RunSection>
      <RunSection name="queued" title="Queued" count={queued?.length} empty="Nothing queued" unknown={itemsError ? `Queue unavailable: ${itemsError.message}` : 'Loading queue…'}>
        <ol className="flex flex-col gap-2">{queued?.map((i) => <QueuedRow key={i.id} item={i} why={queuedWhy(i, items!, runs, health?.main, maxParallel)} />)}</ol>
      </RunSection>
    </Stack>
  );
}

/** `count` undefined: the snapshot is not known yet, so show `unknown` instead of the empty state. */
function RunSection({ name, title, count, empty, unknown, children }: { name: string; title: string; count: number | undefined; empty: string; unknown?: string; children: ReactNode }) {
  return (
    <section data-section={name}>
      <Stack space="150">
        <h2 className="text-lg font-semibold">{title} <span className="text-muted-foreground text-sm font-normal">{count ?? '?'}</span></h2>
        {count === undefined ? <p className="text-muted-foreground text-sm">{unknown}</p> : count === 0 ? <p className="text-muted-foreground text-sm">{empty}</p> : children}
      </Stack>
    </section>
  );
}

function MainHealthBadge({ main, loaded }: { main: MainHealth | null | undefined; loaded: boolean }) {
  if (!loaded) return null; // still loading
  const red = main?.status === 'red';
  return (
    <Badge variant="outline" className={`border-transparent ${red ? TONE.abnormal : TONE.normal}`}
      title={main ? `origin/main ${main.sha.slice(0, 7)} checked ${main.checked_at}` : 'origin/main has not been checked yet'}>
      main: {main?.status ?? 'unchecked'}{red && ' · dispatch blocked'}
    </Badge>
  );
}

const RunTitle = ({ d }: { d: ActiveRun }) => (
  <Link to="/items/$id" params={{ id: String(d.item.id) }} className="underline">#{d.item.id} {d.item.title}</Link>
);

function RunSurface({ d, latest }: { d: ActiveRun; latest: Activity | undefined }) {
  const { run, node_runs, gates } = d;
  const cur = node_runs.findLast((n) => n.status === 'running');
  const graph = templateGraph(run.template);
  return (
    <Surface data-run={run.id} title={<RunTitle d={d} />}>
      <Inline space="200" className="text-sm">
        <Link to="/runs/$id" params={{ id: String(run.id) }} className="underline">Run #{run.id}</Link>
        <span>{run.template}</span>
        <StatusBadge status={run.status} />
        <span>{formatDuration(run.started_at, null)}</span>
        <span>{formatCost(run.cost_usd)}</span>
        <span className="text-muted-foreground">node: <span className="text-foreground">{cur?.node ?? '—'}</span></span>
        <span className="text-muted-foreground">model: <span className="text-foreground">{cur?.model ?? '—'}</span></span>
        <span className="text-muted-foreground">in node: <span className="text-foreground">{formatDuration(cur?.started_at ?? null, null)}</span></span>
      </Inline>
      <p data-testid="activity" className="font-mono text-xs text-muted-foreground">{latest ? latest.text : 'no activity yet'}</p>
      {graph && <FlowGraph nodes={workflowNodes(graph, [...node_runs].sort((a, b) => a.id - b.id), gates)} edges={graph.edges} compact />}
    </Surface>
  );
}

function QueuedRow({ item, why }: { item: ItemSummary; why: string[] }) {
  const { data } = useResource(item.open_deps ? api.item(item.id) : null, { refetchOn: ['item.updated'] });
  const pending = data?.deps.filter((d) => d.status !== 'done') ?? [];
  return (
    <li className="flex flex-wrap items-center gap-x-3 text-sm">
      <Link to="/items/$id" params={{ id: String(item.id) }} className="underline">#{item.id} {item.title}</Link>
      <span className="text-muted-foreground">priority {item.priority}</span>
      <span data-testid="queued-why" className="text-muted-foreground">{why.length ? `not dispatching: ${why.join(' · ')}` : 'eligible: waiting for the next dispatch tick'}</span>
      {pending.length > 0 && (
        <span className="text-muted-foreground">waiting on {pending.map((p, i) => (
          <span key={p.id}>{i > 0 && ', '}<Link to="/items/$id" params={{ id: String(p.id) }} className="underline">#{p.id} {p.title}</Link> <StatusBadge status={p.status} /></span>
        ))}</span>
      )}
    </li>
  );
}
