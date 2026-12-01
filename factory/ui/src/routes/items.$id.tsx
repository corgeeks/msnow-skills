import { createFileRoute, Link } from '@tanstack/react-router';
import { api, ApiError } from '@/lib/api';
import { useResource } from '@/lib/events';
import { formatCost, formatTime } from '@/lib/format';
import { StatusBadge } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { IssueTable } from '@/components/items/issue-table';
import { Stack, Inline, Surface } from '@/components/layout';
import { Markdown } from '@/components/markdown';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

export const Route = createFileRoute('/items/$id')({ component: Page });

// The acceptance criteria start at the first `**Done when:**` line, `Done when` ATX heading, or `Done when` Setext heading.
const DONE_WHEN = new RegExp(
  [
    String.raw`^[ \t]*\*\*done when:\*\*`,
    String.raw`^ {0,3}#{1,6}[ \t]+done when[ \t]*(?:#+[ \t]*)?\r?$`,
    String.raw`^ {0,3}done when[ \t]*\r?\n {0,3}(?:=+|-+)[ \t]*\r?$`,
  ].join('|'),
  'im',
);

function splitBody(body: string): [string, string] {
  const at = body.search(DONE_WHEN);
  return at < 0 ? [body, ''] : [body.slice(0, at), body.slice(at)];
}

const linkCls = 'hover:underline focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none';

function NotFound() {
  return (
    <div className="space-y-2">
      <h1 className="text-2xl font-semibold">Item not found</h1>
      <Link to="/" search={{}} className="underline">Back to work items</Link>
    </div>
  );
}

function Page() {
  const id = Number(Route.useParams().id);
  const valid = Number.isInteger(id) && id > 0;
  const { data, error } = useResource(valid ? api.item(id) : null, {
    refetchOn: ['item.created', 'item.updated', 'run.created', 'run.updated'],
  });
  if (!valid || (error instanceof ApiError && error.status === 404)) return <NotFound />;
  if (error) return <p role="alert" className="text-destructive">Failed to load item: {error.message}</p>;
  if (!data) return <div className="space-y-2">{[0, 1, 2].map((n) => <Skeleton key={n} className="h-8 w-full" />)}</div>;

  const { item } = data;
  const fields: [string, string | number | null][] = [
    ['Tier', item.tier], ['Priority', item.priority], ['Opened', formatTime(item.created_at)], ['Closed', formatTime(item.closed_at)],
    ['Updated', formatTime(item.updated_at)], ['Spec', item.spec_path], ['Test command', item.test_cmd], ['Source', item.source_ref],
  ];
  const runs = [...data.runs].sort((a, b) => b.attempt - a.attempt);
  const [description, criteria] = splitBody(item.body);

  return (
    <Stack space="200">
      <Surface>
        <Inline space="100">
          <span className="text-muted-foreground">#{item.id}</span>
          <h1 className="text-2xl font-semibold">{item.title}</h1>
          <StatusBadge status={item.status} />
          <Badge variant="outline">{item.template}</Badge>
          <Badge variant="secondary">{item.type}</Badge>
        </Inline>
        {item.parent_id !== null && (
          <p className="text-sm text-muted-foreground">Parent <Link to="/items/$id" params={{ id: String(item.parent_id) }} className={linkCls}>#{item.parent_id}</Link></p>
        )}
      </Surface>

      <Surface title="Metadata">
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
          {fields.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="break-all">{v ?? '—'}</dd>
            </div>
          ))}
        </dl>
      </Surface>

      <Surface title="Description">
        {description.trim() ? <Markdown text={description} /> : <p className="text-sm text-muted-foreground">No description</p>}
      </Surface>

      <Surface title="Acceptance Criteria">
        {criteria ? <Markdown text={criteria} /> : <p className="text-sm text-muted-foreground">No acceptance criteria stated</p>}
      </Surface>

      <Surface title="Depends On"><IssueTable items={data.deps} /></Surface>
      <Surface title="Dependents"><IssueTable items={data.dependents} /></Surface>
      <Surface title="Children"><IssueTable items={data.children} /></Surface>

      <Surface title="Runs">
        {runs.length === 0 ? <p className="text-sm text-muted-foreground">None</p> : (
          <Table>
            <TableHeader>
              <TableRow>
                {['Attempt', 'Status', 'Template', 'Branch', 'PR', 'Cost', 'Started', 'Ended'].map((h) => <TableHead key={h} scope="col">{h}</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {runs.map((r) => (
                <TableRow key={r.id}>
                  <TableCell><Link to="/runs/$id" params={{ id: String(r.id) }} className={linkCls}>Attempt {r.attempt}</Link></TableCell>
                  <TableCell><StatusBadge status={r.status} /></TableCell>
                  <TableCell>{r.template}</TableCell>
                  <TableCell>{r.branch ?? '—'}</TableCell>
                  <TableCell>
                    {r.pr_url ? <a href={r.pr_url} target="_blank" rel="noreferrer" className={linkCls}>#{r.pr_number}</a> : r.pr_number !== null ? `#${r.pr_number}` : '—'}
                  </TableCell>
                  <TableCell>{formatCost(r.cost_usd)}</TableCell>
                  <TableCell>{formatTime(r.started_at)}</TableCell>
                  <TableCell>{formatTime(r.ended_at)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Surface>
    </Stack>
  );
}
