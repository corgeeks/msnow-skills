import { createFileRoute } from '@tanstack/react-router';
import { api, type ItemStatus } from '@/lib/api';
import { useResource } from '@/lib/events';
import { ITEM_STATUSES } from '@/components/status-badge';
import { ItemTree } from '@/components/items/item-tree';
import { FilterCombobox } from '@/components/items/filter-combobox';
import { Inline, Stack } from '@/components/layout';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';

export const SORT_KEYS = ['id', 'opened', 'closed', 'updated'] as const;
export type SortKey = (typeof SORT_KEYS)[number];
export type SortDir = 'asc' | 'desc';
// Defaults are stored as undefined so they stay out of the URL.
export type ItemsSearch = { type?: string[]; status?: ItemStatus[]; q?: string; parents?: false; sort?: SortKey; dir?: 'desc' };

const str = (v: unknown) => (typeof v === 'number' ? String(v) : typeof v === 'string' && v.trim() ? v : undefined);
// Accepts a scalar (old `?status=ready`) or an array (`?status=["ready","done"]`).
const list = (v: unknown) => {
  const out = [...new Set((Array.isArray(v) ? v : [v]).map(str).filter((s): s is string => !!s))];
  return out.length ? out : undefined;
};

const statuses = (v?: string[]) => {
  const ok = v?.filter((x): x is ItemStatus => ITEM_STATUSES.includes(x as ItemStatus));
  return ok?.length ? ok : undefined;
};

export const Route = createFileRoute('/')({
  validateSearch: (s: Record<string, unknown>): ItemsSearch => ({
    type: list(s.type),
    status: statuses(list(s.status)),
    q: str(s.q),
    parents: s.parents === false || s.parents === 'false' ? false : undefined,
    sort: SORT_KEYS.find((k) => k === s.sort && k !== 'id'),
    dir: s.dir === 'desc' ? 'desc' : undefined,
  }),
  component: Page,
});

const selectCls = 'h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30';

function Page() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const { data, error } = useResource(api.items(), { refetchOn: ['item.created', 'item.updated'] });
  const set = (patch: Partial<ItemsSearch>) =>
    navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });
  const types = [...new Set(data?.map((i) => i.type))].sort();

  return (
    <Stack space="200">
      <h1 className="text-2xl font-semibold">Work items</h1>
      <Inline space="200" align="end">
        <FilterCombobox label="Type" options={types} value={search.type ?? []} onChange={(v) => set({ type: v.length ? v : undefined })} />
        <FilterCombobox label="Status" options={ITEM_STATUSES} value={search.status ?? []} onChange={(v) => set({ status: v.length ? v : undefined })} />
        <label className="flex flex-col gap-1 text-sm">
          Search
          <Input className="w-64" value={search.q ?? ''} placeholder="Title or #id" onChange={(e) => set({ q: e.target.value || undefined })} />
        </label>
        <Stack space="050" className="text-sm">
          <label htmlFor="sort-key">Sort by</label>
          <Inline space="050">
            <select id="sort-key" className={selectCls} value={search.sort ?? 'id'} onChange={(e) => set({ sort: e.target.value === 'id' ? undefined : (e.target.value as SortKey) })}>
              {SORT_KEYS.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
            <select aria-label="Sort direction" className={selectCls} value={search.dir ?? 'asc'} onChange={(e) => set({ dir: e.target.value === 'desc' ? 'desc' : undefined })}>
              <option value="asc">asc</option>
              <option value="desc">desc</option>
            </select>
          </Inline>
        </Stack>
        <label className="flex h-8 items-center gap-2 text-sm">
          <Switch checked={search.parents !== false} onCheckedChange={(on) => set({ parents: on ? undefined : false })} />
          Show parents
        </label>
      </Inline>
      {error ? (
        <p role="alert" className="text-destructive">Failed to load items: {error.message}</p>
      ) : !data ? (
        <Stack>{[0, 1, 2, 3, 4].map((n) => <Skeleton key={n} className="h-8 w-full" />)}</Stack>
      ) : (
        <ItemTree items={data} />
      )}
    </Stack>
  );
}
