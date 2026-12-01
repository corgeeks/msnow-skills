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

const SORT_VALUE: Record<Exclude<SortKey, 'id'>, (i: ItemSummary) => string | null> = {
  opened: (i) => i.created_at,
  closed: (i) => i.closed_at,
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
  const keep = match ? visibleIds(items, opts) : null;
  const byId = new Map(items.map((i) => [i.id, i]));
  // each shown item hangs off its nearest shown ancestor (or the root), so siblings sort together
  const kids = new Map<number | null, ItemSummary[]>();
  for (const i of [...items].sort(comparator(opts.sort, opts.desc))) {
    if (keep && !keep.has(i.id)) continue;
    let p = byId.get(i.parent_id ?? -1);
    for (let hops = 0; keep && p && !keep.has(p.id) && hops < items.length; hops++) p = byId.get(p.parent_id ?? -1);
    const k = p?.id ?? null;
    kids.set(k, [...(kids.get(k) ?? []), i]);
  }
  const rows: Row[] = [];
  const walk = (p: number | null, depth: number) => {
    for (const i of kids.get(p) ?? []) {
      rows.push({ item: i, depth, matched: !match || match(i) });
      walk(i.id, depth + 1);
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
          <Link to="/" search={{ parents, sort, dir }} className="underline">Clear filters</Link>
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
            <TableCell>{date(i.closed_at)}</TableCell>
            <TableCell>{i.open_deps || '—'}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
