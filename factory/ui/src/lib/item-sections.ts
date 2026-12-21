import type { ItemStatus, ItemSummary } from './api.ts';
import type { ItemsSearch } from './items-search.ts';
import { itemMatcher, treeRows, type Row } from './item-tree.ts';

// D-165: a section is a depth-0 row of treeRows; buckets rank sections and siblings at every depth.
export const BUCKETS = ['active', 'next', 'backlog', 'closed'] as const;
export type Bucket = (typeof BUCKETS)[number];
const BUCKET: Record<ItemStatus, Bucket> = {
  active: 'active', blocked: 'active', queued: 'next', ready: 'next', draft: 'backlog', done: 'closed', cancelled: 'closed',
};
export const bucketOf = (s: ItemStatus) => BUCKET[s];
const closed = (s: ItemStatus) => BUCKET[s] === 'closed';

/** Done leaves over leaves (cancelled leaves left out) in an item's whole scoped subtree; a childless item is its own leaf. */
export type Progress = { done: number; total: number };
/** `progress` is null for an item without children in the scope. */
export type SectionRow = Row & { progress: Progress | null; kids: SectionRow[] };
/** `hidden`: closed items under this section that match the filters but are hidden only because done is off. */
export type Section = { head: SectionRow; bucket: Bucket; progress: Progress; hidden: number };

/** Closed items show with `?done=true` or when the Status filter selects a closed status. */
export const doneShown = (s: ItemsSearch) => !!s.done || !!s.status?.some(closed);
/** Filters that narrow the list (the switches and sort do not count). */
export const isFiltered = ({ type, status, project, repository, q }: ItemsSearch) => !!(type?.length || status?.length || project?.length || repository?.length || q?.trim());

/** `items` is the scope (a project's items, or all). */
export function itemSections(items: ItemSummary[], search: ItemsSearch): Section[] {
  const filter = itemMatcher(search);
  const showDone = doneShown(search);
  const match = showDone ? filter : (i: ItemSummary) => !closed(i.status) && (!filter || filter(i));
  const rows = treeRows(items, { match, showParents: search.parents !== false, sort: search.sort ?? 'id', desc: search.dir === 'desc' });

  const kidsOf = new Map<number, ItemSummary[]>();
  for (const i of items) if (i.parent_id !== null) kidsOf.set(i.parent_id, [...(kidsOf.get(i.parent_id) ?? []), i]);
  // ponytail: one walk per shown parent, O(depth × n); memoize per item (cycle members excepted) if lists reach thousands.
  const progress = (root: ItemSummary): Progress => {
    const p = { done: 0, total: 0 };
    const seen = new Set<number>(); // parent cycles end
    const walk = (i: ItemSummary) => {
      if (seen.has(i.id)) return;
      seen.add(i.id);
      const kids = kidsOf.get(i.id);
      if (kids) return kids.forEach(walk);
      if (i.status !== 'cancelled') p.total++;
      if (i.status === 'done') p.done++;
    };
    walk(root);
    return p;
  };

  // treeRows' flat, depth-first rows back into a forest
  const roots: SectionRow[] = [];
  const stack: SectionRow[] = [];
  for (const r of rows) {
    const node: SectionRow = { ...r, progress: kidsOf.has(r.item.id) ? progress(r.item) : null, kids: [] };
    stack.length = r.depth;
    (r.depth ? stack[r.depth - 1].kids : roots).push(node);
    stack.push(node);
  }

  // A matched row ranks by its own bucket; a context row (not matched) by the best bucket among the matched rows
  // under it, at any depth. A section with no matched row (a parent cycle treeRows puts at the root) is dropped.
  // Stable sorts keep treeRows' sort/dir order as the last tie-break.
  const rank = new Map<SectionRow, number>();
  const order = (nodes: SectionRow[]) =>
    nodes.sort((a, b) => rank.get(a)! - rank.get(b)! || b.item.priority - a.item.priority);
  const best = (n: SectionRow): number => { // Infinity when no row in n's subtree matches
    const kids = Math.min(...n.kids.map(best));
    order(n.kids);
    const own = BUCKETS.indexOf(bucketOf(n.item.status));
    rank.set(n, n.matched ? own : kids);
    return n.matched ? Math.min(own, kids) : kids;
  };
  const shown = order(roots.filter((r) => best(r) !== Infinity));

  // Hidden closed items count toward the section of their nearest shown ancestor.
  const sectionOf = new Map<number, number>();
  const mark = (n: SectionRow, root: number) => { sectionOf.set(n.item.id, root); n.kids.forEach((k) => mark(k, root)); };
  shown.forEach((r) => mark(r, r.item.id));
  const hidden = new Map<number, number>();
  if (!showDone) {
    const byId = new Map(items.map((i) => [i.id, i]));
    for (const i of items) {
      if (!closed(i.status) || sectionOf.has(i.id) || (filter && !filter(i))) continue;
      let p = byId.get(i.parent_id ?? -1);
      for (let hops = 0; p && !sectionOf.has(p.id) && hops < items.length; hops++) p = byId.get(p.parent_id ?? -1);
      const s = p && sectionOf.get(p.id);
      if (s !== undefined) hidden.set(s, (hidden.get(s) ?? 0) + 1);
    }
  }

  return shown.map((head) => ({
    head, bucket: BUCKETS[rank.get(head)!], progress: head.progress ?? progress(head.item), hidden: hidden.get(head.item.id) ?? 0,
  }));
}
