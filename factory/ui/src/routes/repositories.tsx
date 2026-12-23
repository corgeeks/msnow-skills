import { useMemo, useState, type ReactNode } from 'react';
import { createFileRoute, Link } from '@tanstack/react-router';
import { ChevronRight } from 'lucide-react';
import { Inline, Stack } from '@/components/layout';
import { TONE, type Tone } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useActiveRuns } from '@/lib/active-runs';
import { api, type RepositoryHealth } from '@/lib/api';
import { useResource } from '@/lib/events';
import { useHealth } from '@/lib/health';
import { formatTime } from '@/lib/format';
import { itemCounts, mainState, plural, repositoryWork, sortRepositories, statusCounts, summaryLine, type ItemCounts, type MainState, type RepositoryWork } from '@/lib/repositories';

export const Route = createFileRoute('/repositories')({ component: Page });

const FOCUS = 'focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none';
const WRAP = '[overflow-wrap:anywhere]';
const STATE: Record<MainState, { label: string; tone: Tone; says: string }> = {
  green: { label: 'Green', tone: 'normal', says: 'Green: its tests passed' },
  red: { label: 'Red', tone: 'abnormal', says: 'Red: its tests failed' },
  unchecked: { label: 'Unchecked', tone: 'normal', says: 'Unchecked: tests run once a code change is queued' },
  down: { label: 'Down', tone: 'abnormal', says: 'Down: not tested' },
};

const Pill = ({ tone, children }: { tone: Tone; children: ReactNode }) => <Badge variant="outline" className={`border-transparent ${TONE[tone]}`}>{children}</Badge>;

/** Items and runs load apart from health: a failed one shows "—", a pending one a placeholder. */
type Loaded<T> = { data?: T; error?: Error };
const Pending = ({ failed }: { failed: boolean }) => (failed ? <span aria-label="unavailable">—</span> : <Skeleton className="h-4 w-20" />);

function Page() {
  const { data: health, error } = useHealth();
  const items = useResource(api.items(), { refetchOn: ['item.created', 'item.updated'] });
  const runs = useActiveRuns();
  const counts = useMemo(() => (items.error ? undefined : items.data && itemCounts(items.data)), [items.data, items.error]); // a failed refresh shows "—", not the last answer
  const work = useMemo(() => (runs.error ? undefined : runs.data && repositoryWork(runs.data)), [runs.data, runs.error]);
  const repos = useMemo(() => health && sortRepositories(health.repositories), [health]);
  return (
    <Stack space="200">
      <h1 className="text-2xl font-semibold">Repositories</h1>
      {error ? (
        <p role="alert" className="text-destructive">Failed to load repositories: {error.message}</p>
      ) : !repos ? (
        <Skeleton className="h-24 w-full" />
      ) : (
        <>
          <p data-testid="repositories-summary" className="text-sm text-muted-foreground">{summaryLine(repos)}</p>
          {repos.length === 0 ? <Empty /> : <RepositoryTable repos={repos} counts={{ data: counts, error: items.error }} work={{ data: work, error: runs.error }} />}
        </>
      )}
    </Stack>
  );
}

function Empty() {
  return (
    <div className="max-w-160 rounded-lg bg-surface p-6 ring-1 ring-foreground/10">
      <Stack space="150">
        <h2 className="font-semibold">No repositories yet</h2>
        <p>Add one or more from a terminal, each by its folder path:</p>
        <pre className="rounded-md bg-surface-sunken px-4 py-3 font-mono text-sm ring-1 ring-foreground/10">factory repo add &lt;path&gt;...</pre>
        <p className="text-sm text-muted-foreground">This page is read-only. Repositories are added and removed from the command line.</p>
      </Stack>
    </div>
  );
}

function RepositoryTable({ repos, counts, work }: { repos: RepositoryHealth[]; counts: Loaded<Map<string, ItemCounts>>; work: Loaded<Map<string, RepositoryWork>> }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set()); // every row starts closed; not kept in the URL
  const toggle = (name: string) => setOpen((o) => { const n = new Set(o); if (!n.delete(name)) n.add(name); return n; });
  const th = 'h-auto py-2 align-top';
  return (
    <div className="rounded-lg bg-surface ring-1 ring-foreground/10">
      <Table className="table-fixed">
        <TableHeader>
          <TableRow>
            <TableHead scope="col" className={`${th} w-[66%] md:w-[27%]`}>Repository</TableHead>
            <TableHead scope="col" className={`${th} w-[34%] md:w-[35%]`}>Main</TableHead>
            <TableHead scope="col" className={`${th} hidden w-[20%] md:table-cell`}>Work items</TableHead>
            <TableHead scope="col" className={`${th} hidden w-[18%] md:table-cell`}>In progress</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {repos.map((r) => (
            <RepositoryRows key={r.name} repo={r} open={open.has(r.name)} toggle={() => toggle(r.name)}
              counts={counts.data ? counts.data.get(r.name) ?? { total: 0, byStatus: {} } : undefined} countsFailed={!!counts.error}
              work={work.data ? work.data.get(r.name) ?? { running: 0, gates: 0 } : undefined} workFailed={!!work.error} />
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

const sha7 = (r: RepositoryHealth) => r.main?.sha.slice(0, 7);

/** Why a red or down repository is held, and what the person does about it; nothing for green and unchecked. */
function Reason({ repo }: { repo: RepositoryHealth }) {
  const state = mainState(repo);
  if (state === 'red') return (
    <Stack space="100" className={`text-sm ${WRAP}`}>
      <p>Tests failed on main. New code changes are blocked here. Planning and research still run.</p>
      <p><strong>What to do:</strong> Get the tests passing on main. It is checked again when a code change is queued.</p>
    </Stack>
  );
  if (state === 'down') return (
    <Stack space="100" className={`text-sm ${WRAP}`}>
      <p>The factory cannot use this repository.</p>
      <code className="font-mono">{repo.error}</code>
      <p><strong>What to do:</strong> Fix the cause named above. The repository comes back on the next check.</p>
    </Stack>
  );
  return null;
}

function WorkItemsLink({ name, children }: { name: string; children: ReactNode }) {
  return <Link to="/" search={{ repository: [name], done: true }} className={`underline ${FOCUS}`}>{children}</Link>;
}

function Progress({ work }: { work: RepositoryWork }) {
  if (!work.running && !work.gates) return <span className="text-muted-foreground">Nothing running</span>;
  return (
    <Inline space="100">
      {work.running > 0 && <Pill tone="progress">{work.running} running</Pill>}
      {work.gates > 0 && <Pill tone="attention">{plural(work.gates, 'gate')} waiting</Pill>}
    </Inline>
  );
}

function RepositoryRows({ repo, open, toggle, counts, countsFailed, work, workFailed }: {
  repo: RepositoryHealth; open: boolean; toggle: () => void;
  counts?: ItemCounts; countsFailed: boolean; work?: RepositoryWork; workFailed: boolean;
}) {
  const state = mainState(repo), { label, tone } = STATE[state];
  const panel = `repository-${repo.name}`;
  const itemsLink = counts && <WorkItemsLink name={repo.name}>{plural(counts.total, 'work item')}</WorkItemsLink>;
  const itemsLine = counts && statusCounts(counts).map(([s, n]) => `${n} ${s}`).join(' · ');
  const workItems = counts ? <>{itemsLink}{itemsLine && <p className="text-xs text-muted-foreground">{itemsLine}</p>}</> : <Pending failed={countsFailed} />;
  const progress = work ? <Progress work={work} /> : <Pending failed={workFailed} />;
  return (
    <>
      <TableRow>
        <TableHead scope="row" className={`whitespace-normal p-2 align-top font-normal ${WRAP}`}>
          <button type="button" aria-expanded={open} aria-controls={panel} onClick={toggle}
            className={`flex min-h-11 w-full items-center gap-1 py-1 md:min-h-0 md:items-start text-left font-semibold ${FOCUS}`}>
            <ChevronRight aria-hidden className={`mt-0.5 size-4 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`} />
            <span>{repo.name}</span>
          </button>
          <p className="pl-5 font-mono text-xs font-normal text-muted-foreground">{repo.path}</p>
          <Stack space="100" className="mt-2 pl-5 font-normal md:hidden">
            <Reason repo={repo} />
            {workFailed ? <span aria-label="unavailable">—</span> : work && (work.running > 0 || work.gates > 0) && <Progress work={work} />}
            <div>{workItems}</div>
          </Stack>
        </TableHead>
        <TableCell className="whitespace-normal align-top">
          <Inline space="100" className="mb-1 content-start">
            <Pill tone={tone}>{label}</Pill>
            {state === 'unchecked' ? <span className="text-xs text-muted-foreground">tests run once a code change is queued</span>
              : state !== 'down' && repo.main && <span className="text-xs text-muted-foreground"><code className="font-mono">{sha7(repo)}</code> · {formatTime(repo.main.checked_at)}</span>}
          </Inline>
          <div className="hidden md:block"><Reason repo={repo} /></div>
        </TableCell>
        <TableCell className="hidden whitespace-normal align-top md:table-cell">{workItems}</TableCell>
        <TableCell className="hidden whitespace-normal align-top md:table-cell">{progress}</TableCell>
      </TableRow>
      <TableRow id={panel} hidden={!open}>
        <TableCell colSpan={4} className="whitespace-normal bg-surface-sunken/60 px-4 py-4">
          <Detail repo={repo} counts={counts} work={work} />
        </TableCell>
      </TableRow>
    </>
  );
}

function Fact({ label, children, mono = false }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <div className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-x-3 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={mono ? `font-mono whitespace-pre-wrap ${WRAP}` : WRAP}>{children}</dd>
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-2 text-xs font-medium text-muted-foreground">{title}</h3>
      <dl className="flex flex-col gap-2">{children}</dl>
    </section>
  );
}

function Detail({ repo, counts, work }: { repo: RepositoryHealth; counts?: ItemCounts; work?: RepositoryWork }) {
  const state = mainState(repo), { config } = repo;
  const unavailable = '—';
  return (
    <div className="grid gap-x-8 gap-y-6 [grid-template-columns:repeat(auto-fit,minmax(224px,1fr))]">
      <Group title="Main branch">
        <Fact label="State">{STATE[state].says}</Fact>
        <Fact label="Commit" mono={!!repo.main}>{sha7(repo) ?? 'None yet'}</Fact>
        <Fact label="Checked">{repo.main ? formatTime(repo.main.checked_at) : 'Not yet'}</Fact>
      </Group>
      <Group title="Work items">
        {counts ? statusCounts(counts, true).map(([s, n]) => <Fact key={s} label={s[0].toUpperCase() + s.slice(1)}>{n}</Fact>) : <Fact label="Counts">{unavailable}</Fact>}
        <Fact label="Runs in progress">{work ? work.running : unavailable}</Fact>
        <Fact label="Gates waiting">{work ? work.gates : unavailable}</Fact>
        {counts && <div className="mt-1 text-sm"><WorkItemsLink name={repo.name}>{`View ${plural(counts.total, 'work item')}`}</WorkItemsLink></div>}
      </Group>
      <Group title="Settings · read-only">
        <Fact label="Folder" mono>{repo.path}</Fact>
        <Fact label="Base branch" mono>{config?.baseBranch ?? unavailable}</Fact>
        <Fact label="Test command" mono>{config?.defaultTestCmd ?? unavailable}</Fact>
        <Fact label="Design document" mono>{config ? config.architectureDoc ?? 'None' : unavailable}</Fact>
      </Group>
    </div>
  );
}
