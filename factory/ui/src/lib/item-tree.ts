import type { ItemSummary } from './api.ts';
import type { ItemsSearch, SortKey } from './items-search.ts';

/** URL value of the Project filter's 'No project' option; project keys are upper case, so it never collides. */
export const NO_PROJECT = 'none';

export type Row = { item: ItemSummary; depth: number; matched: boolean };
export type TreeOptions = { match: ((i: ItemSummary) => boolean) | null; showParents: boolean; sort: SortKey; desc: boolean };

/** `KEY-n`, or null for an item without a project. */
export const itemLabel = (i: { project_key: string | null; project_seq: number | null }) =>
  i.project_key === null ? null : `${i.project_key}-${i.project_seq}`;

/** URL value of the Repository filter's 'No repository' option; repository names start with a letter or digit, so it never collides. */
export const NO_REPOSITORY = '-';

/** The row filter for the URL's filters, or null when none is active. */
export function itemMatcher({ type, status, project, repository, q }: ItemsSearch): ((i: ItemSummary) => boolean) | null {
  const needle = q?.trim().toLowerCase();
  if (!type?.length && !status?.length && !project?.length && !repository?.length && !needle) return null;
  return (i) =>
    (!type?.length || type.includes(i.type)) &&
    (!status?.length || status.includes(i.status)) &&
    (!project?.length || project.includes(i.project_key ?? NO_PROJECT)) &&
    (!repository?.length || repository.includes(i.repository ?? NO_REPOSITORY)) &&
    (!needle || i.title.toLowerCase().includes(needle) || needle.replace(/^#/, '') === String(i.id));
}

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

// ids to show: matches, plus their ancestors when showParents. Each walk stops at an id already kept, so parent cycles end.
function visibleIds(items: ItemSummary[], { match, showParents }: TreeOptions): Set<number> {
  const byId = new Map(items.map((i) => [i.id, i]));
  const keep = new Set<number>();
  for (const i of items) {
    if (!match!(i)) continue;
    for (let c: ItemSummary | undefined = i; c && !keep.has(c.id); c = showParents ? byId.get(c.parent_id ?? -1) : undefined) keep.add(c.id);
  }
  return keep;
}

/** Items outside `items` (e.g. another project) are never shown, even as ancestors: pass the scoped list. */
export function treeRows(items: ItemSummary[], opts: TreeOptions): Row[] {
  const { match } = opts;
  const keep = match ? visibleIds(items, opts) : null;
  const byId = new Map(items.map((i) => [i.id, i]));
  const sorted = [...items].sort(comparator(opts.sort, opts.desc)).filter((i) => !keep || keep.has(i.id));
  // each shown item hangs off its nearest shown ancestor (or the root), so siblings sort together
  const kids = new Map<number | null, ItemSummary[]>();
  for (const i of sorted) {
    let p = byId.get(i.parent_id ?? -1);
    for (let hops = 0; keep && p && !keep.has(p.id) && hops < items.length; hops++) p = byId.get(p.parent_id ?? -1);
    if (keep && p && !keep.has(p.id)) p = undefined; // hop bound hit: an ancestor cycle with no shown member
    const k = p?.id ?? null;
    kids.set(k, [...(kids.get(k) ?? []), i]);
  }
  const rows: Row[] = [];
  const seen = new Set<number>();
  const walk = (p: number | null, depth: number) => {
    for (const i of kids.get(p) ?? []) {
      if (seen.has(i.id)) continue;
      seen.add(i.id);
      rows.push({ item: i, depth, matched: !match || match(i) });
      walk(i.id, depth + 1);
    }
  };
  walk(null, 0);
  for (const i of sorted) { // members of a parent cycle are unreachable from the root: show each cycle at the root
    if (seen.has(i.id)) continue;
    seen.add(i.id);
    rows.push({ item: i, depth: 0, matched: !match || match(i) });
    walk(i.id, 1);
  }
  return rows;
}
