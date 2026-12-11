import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import type { ItemSummary } from '@/lib/api';
import { StatusBadge } from '@/components/status-badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Surface } from '@/components/layout';
import { cn } from '@/lib/utils';
import type { ItemsSearch } from '@/lib/items-search';
import { itemLabel, itemMatcher, treeRows } from '@/lib/item-tree';

const date = (s: string | null) => s?.slice(0, 10) ?? '—';

/** `items` is the scope (a fixed project's items, or all); `clear` is the link back to the unfiltered view. */
export function ItemTree({ items, search, clear }: { items: ItemSummary[]; search: ItemsSearch; clear: ReactNode }) {
  const match = itemMatcher(search);
  const rows = treeRows(items, { match, showParents: search.parents !== false, sort: search.sort ?? 'id', desc: search.dir === 'desc' });
  if (rows.length === 0)
    return (
      <Surface>
        <p className="text-muted-foreground">{match ? <>No items match. {clear}</> : 'No items.'}</p>
      </Surface>
    );
  return (
    <Table>
      <TableHeader>
        <TableRow>
          {['ID', 'Type', 'Title', 'Status', 'Opened', 'Closed', 'Blocked by'].map((h) => <TableHead key={h} scope="col">{h}</TableHead>)}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map(({ item: i, depth, matched }) => (
          <TableRow key={i.id} className={cn(!matched && 'text-muted-foreground')}>
            <TableCell>#{i.id}{itemLabel(i) && <span className="ml-1.5 text-muted-foreground">{itemLabel(i)}</span>}</TableCell>
            <TableCell>{i.type}</TableCell>
            <TableCell style={{ paddingLeft: `${0.5 + depth * 1.25}rem` }}>
              <Link to="/items/$id" params={{ id: String(i.id) }} className="hover:underline focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">{i.title}</Link>
            </TableCell>
            <TableCell><StatusBadge status={i.status} /></TableCell>
            <TableCell>{date(i.created_at)}</TableCell>
            <TableCell>{date(i.closed_at)}</TableCell>
            <TableCell>{i.open_deps || '—'}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
