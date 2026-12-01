import { getRouteApi, Link } from '@tanstack/react-router';
import type { ItemSummary } from '@/lib/api';
import { StatusBadge } from '@/components/status-badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Surface } from '@/components/layout';
import { cn } from '@/lib/utils';
import type { SortKey } from '@/routes/index';

const route = getRouteApi('/');

type Row = { item: ItemSummary; depth: number; matched: boolean };
export type TreeOptions = { match: ((i: ItemSummary) => boolean) | null; showParents: boolean; sort: SortKey; desc: boolean };

// Items carry no closed_at: a terminal item closed when it was last updated.
const closedAt = (i: ItemSummary) => (i.status === 'done' || i.status === 'cancelled' ? i.updated_at : null);
const SORT_VALUE: Record<Exclude<SortKey, 'id'>, (i: ItemSummary) => string | null> = {
  opened: (i) => i.created_at,
  closed: closedAt,
  updated: (i) => i.updated_at,
};

function comparator(sort: SortKey, desc: boolean) {
  const dir = desc ? -1 : 1;
  return (a: ItemSummary, b: ItemSummary) => {
    if (sort !== 'id') {
      const x = SORT_VALUE[sort](a), y = SORT_VALUE[sort](b);
      if (x !== y) {
        if (x === null || y === null) return x === null ? 1 : -1; // never closed: last in both directions
        return x < y ? -dir : dir;
      }
    }
    return (a.id - b.id) * dir;
  };
}

// ids to show: matches, plus their ancestors when showParents
function visibleIds(items: ItemSummary[], { match, showParents }: TreeOptions): Set<number> {
  const byId = new Map(items.map((i) => [i.id, i]));
  const keep = new Set<number>();
  for (const i of items) {
    if (!match!(i)) continue;
    for (let c: ItemSummary | undefined = i; c && !keep.has(c.id); c = showParents ? byId.get(c.parent_id ?? -1) : undefined) keep.add(c.id);
  }
  return keep;
}

export function treeRows(items: ItemSummary[], opts: TreeOptions): Row[] {
  const { match } = opts;
  const ids = new Set(items.map((i) => i.id));
  const keep = match ? visibleIds(items, opts) : ids;
  const kids = new Map<number | null, ItemSummary[]>();
  for (const i of [...items].sort(comparator(opts.sort, opts.desc))) {
    const p = i.parent_id !== null && ids.has(i.parent_id) ? i.parent_id : null;
    kids.set(p, [...(kids.get(p) ?? []), i]);
  }
  const rows: Row[] = [];
  // a filtered-out parent (showParents off) is skipped without indenting its children
  const walk = (p: number | null, depth: number) => {
    for (const i of kids.get(p) ?? []) {
      const shown = keep.has(i.id);
      if (shown) rows.push({ item: i, depth, matched: !match || match(i) });
      walk(i.id, shown ? depth + 1 : depth);
    }
  };
  walk(null, 0);
  return rows;
}

const date = (s: string | null) => s?.slice(0, 10) ?? '—';

export function ItemTree({ items }: { items: ItemSummary[] }) {
  const { type, status, q, parents, sort, dir } = route.useSearch();
  const needle = q?.trim().toLowerCase();
  const filtered = Boolean(type?.length || status?.length || needle);
  const match = filtered
    ? (i: ItemSummary) =>
        (!type?.length || type.includes(i.type)) &&
        (!status?.length || status.includes(i.status)) &&
        (!needle || i.title.toLowerCase().includes(needle) || needle.replace(/^#/, '') === String(i.id))
    : null;
  const rows = treeRows(items, { match, showParents: parents !== false, sort: sort ?? 'id', desc: dir === 'desc' });
  if (filtered && rows.length === 0)
    return (
      <Surface>
        <p className="text-muted-foreground">
          No items match.{' '}
          <Link to="/" search={{}} className="underline">Clear filters</Link>
        </p>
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
            <TableCell>#{i.id}</TableCell>
            <TableCell>{i.type}</TableCell>
            <TableCell style={{ paddingLeft: `${0.5 + depth * 1.25}rem` }}>
              <Link to="/items/$id" params={{ id: String(i.id) }} className="hover:underline focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">{i.title}</Link>
            </TableCell>
            <TableCell><StatusBadge status={i.status} /></TableCell>
            <TableCell>{date(i.created_at)}</TableCell>
            <TableCell>{date(closedAt(i))}</TableCell>
            <TableCell>{i.open_deps || '—'}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
