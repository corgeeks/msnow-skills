import { Link } from '@tanstack/react-router';
import { api } from '@/lib/api';
import { useResource } from '@/lib/events';
import { ITEM_STATUSES } from '@/components/status-badge';
import { ItemTree } from '@/components/items/item-tree';
import { FilterCombobox } from '@/components/items/filter-combobox';
import { Inline, Stack } from '@/components/layout';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { NO_PROJECT } from '@/lib/item-tree';
import { SORT_KEYS, type ItemsSearch, type SortKey } from '@/lib/items-search';

const selectCls = 'h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30';

/** Filter bar and tree. With `project`, the list is scoped to that project and the Project filter is hidden. */
export function ItemsView({ search, set, project }: { search: ItemsSearch; set: (patch: Partial<ItemsSearch>) => void; project?: string }) {
  const { data, error } = useResource(api.items(), { refetchOn: ['item.created', 'item.updated'] });
  const { data: projects } = useResource(project ? null : api.projects(), { refetchOn: ['project.created'] });
  const types = [...new Set(data?.map((i) => i.type))].sort();
  const keep = { parents: search.parents, sort: search.sort, dir: search.dir };
  const clear = project
    ? <Link to="/projects/$key" params={{ key: project }} search={keep} className="underline">Clear filters</Link>
    : <Link to="/" search={keep} className="underline">Clear filters</Link>;

  return (
    <Stack space="200">
      <Inline space="200" align="end">
        <FilterCombobox label="Type" options={types} value={search.type ?? []} onChange={(v) => set({ type: v.length ? v : undefined })} />
        <FilterCombobox label="Status" options={ITEM_STATUSES} value={search.status ?? []} onChange={(v) => set({ status: v.length ? v : undefined })} />
        {!project && (
          <FilterCombobox label="Project" options={[...(projects?.map((p) => p.key) ?? []), NO_PROJECT]} value={search.project ?? []}
            display={(v) => (v === NO_PROJECT ? 'No project' : v)} onChange={(v) => set({ project: v.length ? v : undefined })} />
        )}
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
        <ItemTree items={project ? data.filter((i) => i.project_key === project) : data} search={search} clear={clear} />
      )}
    </Stack>
  );
}
