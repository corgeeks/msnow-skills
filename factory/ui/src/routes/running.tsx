import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { InlineMarkdown } from '@/components/markdown';
import { createFileRoute, Link } from '@tanstack/react-router';
import { FlowGraph } from '@/components/flow/flow-graph';
import { Inline, Stack, Surface } from '@/components/layout';
import { StatusBadge } from '@/components/status-badge';
import { HEALTH_EVENTS, RepositoryHealthBadges } from '@/components/main-health';
import { Skeleton } from '@/components/ui/skeleton';
import { api, type ActiveRun, type Activity, type ItemSummary, type RepositoryHealth } from '@/lib/api';
import { useLatestActivity, useResource } from '@/lib/events';
import { useActiveRuns } from '@/lib/active-runs';
import { classify, groupByRepository, queueReasons, stalledWhy, type Kind } from '@/lib/running';
import { formatCost, formatDuration } from '@/lib/format';
import { nodeLabelOf, templateGraph, workflowNodes } from '@/lib/templates';

export const Route = createFileRoute('/running')({ component: Page });

function Page() {
  const { data: runs, error } = useActiveRuns();
  const { data: items, error: itemsError } = useResource(api.items(), { refetchOn: ['item.created', 'item.updated'] });
  const { data: health } = useResource(api.health(), { refetchOn: [...HEALTH_EVENTS] });
  const activity = useLatestActivity();
  const maxParallel = health?.maxParallel;
  const repositories = health?.repositories;
  const queued = useMemo(() => items && runs && queueReasons(items, runs, repositories, maxParallel), [items, runs, repositories, maxParallel]); // not per activity frame or clock tick
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []); // elapsed ticks live
  if (!runs) return error ? <p className="text-destructive">{error.message}</p> : <Skeleton className="h-40 w-full" />;
  const by = (s: Kind) => runs.filter((r) => classify(r) === s);
  const running = by('running'), waiting = by('waiting'), stalled = by('stalled');
  return (
    <Stack space="300">
      <h1 className="text-2xl font-semibold">Running</h1>
      <p data-testid="running-summary" className="text-sm text-muted-foreground">
        running {running.length} / {maxParallel ?? '?'} · waiting {waiting.length} · queued {queued?.length ?? '?'} · stalled {stalled.length}
      </p>
      <RunSection name="running" title="Running now" count={running.length} empty="Nothing running">
        <p data-testid="running-note" className="text-xs text-muted-foreground">Recorded as running. The page cannot confirm a handler is executing the node; a run whose activity line stays at "no activity yet" or stops changing may be stuck.</p>
        <ByRepository entries={running} repositoryOf={(r) => r.item.repository} repositories={repositories}>
          {(rs) => rs.map((r) => <RunSurface key={r.run.id} d={r} latest={activity[r.run.id]} />)}
        </ByRepository>
      </RunSection>
      <RunSection name="waiting" title="Waiting on you" count={waiting.length} empty="Nothing waiting on a gate">
        <ByRepository entries={waiting} repositoryOf={(d) => d.item.repository} repositories={repositories}>
          {(ds) => ds.map((d) => (
            <Surface key={d.run.id} data-run={d.run.id} title={<RunTitle d={d} />}>
              {d.gates.filter((g) => g.closed_at === null).map((g) => (
                <Link key={g.id} to="/runs/$id" params={{ id: String(d.run.id) }} hash={`gate-${g.id}`} className="block rounded-md border border-amber-500 px-3 py-2 text-sm underline">
                  Gate #{g.id} · {g.kind} ({nodeLabelOf(d.run.template, g.node)}): <InlineMarkdown text={g.question} plain />
                </Link>
              ))}
            </Surface>
          ))}
        </ByRepository>
      </RunSection>
      <RunSection name="stalled" title="Stalled" count={stalled.length} empty="Nothing stalled">
        <ByRepository entries={stalled} repositoryOf={(d) => d.item.repository} repositories={repositories}>
          {(ds) => ds.map((d) => (
            <Surface key={d.run.id} data-run={d.run.id} title={<RunTitle d={d} />}>
              <Inline space="200" className="text-sm">
                <span className="text-muted-foreground">item</span><StatusBadge status={d.item.status} />
                <span className="text-muted-foreground">run</span><StatusBadge status={d.run.status} />
                <span className="text-muted-foreground">{stalledWhy(d)}</span>
              </Inline>
            </Surface>
          ))}
        </ByRepository>
      </RunSection>
      <RunSection name="queued" title="Queued" count={queued?.length} empty="Nothing queued" unknown={itemsError ? `Queue unavailable: ${itemsError.message}` : 'Loading queue…'}>
        <ByRepository entries={queued ?? []} repositoryOf={({ item }) => item.repository} repositories={repositories}>
          {(qs) => <ol className="flex flex-col gap-2">{qs.map(({ item, why }) => <QueuedRow key={item.id} item={item} why={why} />)}</ol>}
        </ByRepository>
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

/** `entries` grouped by repository (D-175), each group under its repository's name and main health; entries without a repository come last. */
function ByRepository<T>({ entries, repositoryOf, repositories, children }: { entries: T[]; repositoryOf: (e: T) => string | null; repositories: RepositoryHealth[] | undefined; children: (entries: T[]) => ReactNode }) {
  return (
    <Stack space="200">
      {groupByRepository(entries, repositoryOf).map(({ repository, entries: es }) => {
        const repo = repositories?.find((r) => r.name === repository);
        return (
          <div key={repository ?? ''} data-repository={repository ?? ''}>
            <Stack space="100">
              <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold">{repository ?? 'No repository'}{repo && <RepositoryHealthBadges repo={repo} />}</h3>
              {children(es)}
            </Stack>
          </div>
        );
      })}
    </Stack>
  );
}

const RunTitle = ({ d }: { d: ActiveRun }) => (
  <Link to="/items/$id" params={{ id: String(d.item.id) }} className="underline">#{d.item.id} {d.item.title}</Link>
);

function RunSurface({ d, latest }: { d: ActiveRun; latest: Activity | undefined }) {
  const { run, node_runs, gates } = d;
  const cur = node_runs.findLast((n) => n.status === 'running');
  const graph = templateGraph(run.template, node_runs);
  return (
    <Surface data-run={run.id} title={<RunTitle d={d} />}>
      <Inline space="200" className="text-sm">
        <Link to="/runs/$id" params={{ id: String(run.id) }} className="underline">Run #{run.id}</Link>
        <span>{run.template}</span>
        <StatusBadge status={run.status} />
        <span>{formatDuration(run.started_at, null)}</span>
        <span>{formatCost(run.cost_usd)}</span>
        <span className="text-muted-foreground">node: <span className="text-foreground">{cur ? nodeLabelOf(run.template, cur.node) : '—'}</span></span>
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
