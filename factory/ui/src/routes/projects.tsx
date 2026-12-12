import { createFileRoute, Link } from '@tanstack/react-router';
import { api } from '@/lib/api';
import { useResource } from '@/lib/events';
import { StatusBadge } from '@/components/status-badge';
import { ITEM_STATUSES } from '@/lib/items-search';
import { Inline, Stack } from '@/components/layout';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

export const Route = createFileRoute('/projects')({ component: Page });

function Page() {
  const { data, error } = useResource(api.projects(), { refetchOn: ['project.created', 'item.created', 'item.updated'] });
  return (
    <Stack space="200">
      <h1 className="text-2xl font-semibold">Projects</h1>
      {error ? (
        <p role="alert" className="text-destructive">Failed to load projects: {error.message}</p>
      ) : !data ? (
        <Skeleton className="h-24 w-full" />
      ) : data.length === 0 ? (
        <p className="text-muted-foreground">No projects.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>{['Key', 'Name', 'Description', 'Items'].map((h) => <TableHead key={h} scope="col">{h}</TableHead>)}</TableRow>
          </TableHeader>
          <TableBody>
            {data.map((p) => (
              <TableRow key={p.key}>
                <TableCell><Link to="/projects/$key" params={{ key: p.key }} className="font-medium hover:underline focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">{p.key}</Link></TableCell>
                <TableCell>{p.name}</TableCell>
                <TableCell className="whitespace-normal text-muted-foreground">{p.description || '—'}</TableCell>
                <TableCell>
                  <Inline space="100">
                    {ITEM_STATUSES.filter((s) => p.counts[s]).map((s) => (
                      <span key={s} className="inline-flex items-center gap-1"><StatusBadge status={s} />{p.counts[s]}</span>
                    ))}
                    {!Object.keys(p.counts).length && '—'}
                  </Inline>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Stack>
  );
}
