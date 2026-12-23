import { Link } from '@tanstack/react-router';
import { useState } from 'react';
import { api } from '@/lib/api';
import { useResource } from '@/lib/events';
import { ItemSection } from '@/components/items/item-section';
import { FilterCombobox } from '@/components/items/filter-combobox';
import { Inline, Stack, Surface } from '@/components/layout';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { NO_PROJECT, NO_REPOSITORY } from '@/lib/item-tree';
import { doneShown, isFiltered, itemSections } from '@/lib/item-sections';
import { ITEM_STATUSES, SORT_KEYS, type ItemsSearch, type SortKey } from '@/lib/items-search';

const selectCls = 'h-8 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30';

/** Filter bar and sections. With `project`, the list is scoped to that project and the Project filter is hidden. */
export function ItemsView({ search, set, project }: { search: ItemsSearch; set: (patch: Partial<ItemsSearch>) => void; project?: string }) {
  const { data, error } = useResource(api.items(), { refetchOn: ['item.created', 'item.updated'] });
  const { data: projects } = useResource(project ? null : api.projects(), { refetchOn: ['project.created'] });
  const { data: health } = useResource(api.health(), { refetchOn: ['repository.created', 'repository.updated', 'repository.deleted'] });
  // a user's chevron toggle per section root, in memory only; it wins over the default
  const [toggled, setToggled] = useState<Map<number, boolean>>(new Map());
  const types = [...new Set(data?.map((i) => i.type))].sort();
  const filtered = isFiltered(search);
  const doneByStatus = !!search.status && doneShown({ status: search.status });
  const keep = { parents: search.parents, done: search.done, sort: search.sort, dir: search.dir };
  const clear = project
    ? <Link to="/projects/$key" params={{ key: project }} search={keep} className="underline">Clear filters</Link>
    : <Link to="/" search={keep} className="underline">Clear filters</Link>;
  const scoped = data && (project ? data.filter((i) => i.project_key === project) : data);
  const sections = scoped && itemSections(scoped, search);

  return (
    <Stack space="200">
      <Inline space="200" align="end">
        <FilterCombobox label="Type" options={types} value={search.type ?? []} onChange={(v) => set({ type: v.length ? v : undefined })} />
        <FilterCombobox label="Status" options={ITEM_STATUSES} value={search.status ?? []} onChange={(v) => set({ status: v.length ? v : undefined })} />
        {!project && (
          <FilterCombobox label="Project" options={[...(projects?.map((p) => p.key) ?? []), NO_PROJECT]} value={search.project ?? []}
            display={(v) => (v === NO_PROJECT ? 'No project' : v)} onChange={(v) => set({ project: v.length ? v : undefined })} />
        )}
        <FilterCombobox label="Repository" options={[...(health?.repositories.map((r) => r.name) ?? []), NO_REPOSITORY]} value={search.repository ?? []}
          display={(v) => (v === NO_REPOSITORY ? 'No repository' : v)} onChange={(v) => set({ repository: v.length ? v : undefined })} />
        <label className="flex flex-col gap-1 text-sm">
          Search
          <Input className="w-64" value={search.q ?? ''} placeholder="Title or #id" onChange={(e) => set({ q: e.target.value || undefined })} />
        </label>
        <Stack space="050" className="text-sm">
          <label htmlFor="sort-key">Then sort by</label>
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
        <Inline space="100" className="h-8 text-sm">
          <label className="flex items-center gap-2">
            <Switch checked={doneShown(search)} disabled={doneByStatus} aria-describedby={doneByStatus ? 'done-hint' : undefined}
              onCheckedChange={(on) => set({ done: on ? true : undefined })} />
            Show done
          </label>
          {doneByStatus && <span id="done-hint" className="text-muted-foreground">set by Status filter</span>}
        </Inline>
      </Inline>
      {error ? (
        <p role="alert" className="text-destructive">Failed to load items: {error.message}</p>
      ) : !sections ? (
        <Stack>{[0, 1, 2, 3, 4].map((n) => <Skeleton key={n} className="h-8 w-full" />)}</Stack>
      ) : sections.length === 0 ? (
        <Surface>
          <p className="text-muted-foreground">
            {filtered ? <>No items match. {clear}</>
              : scoped!.length ? <>No open items. <button type="button" className="underline" onClick={() => set({ done: true })}>Show done</button></>
              : 'No items.'}
          </p>
        </Surface>
      ) : (
        <Stack>
          {sections.map((s) => {
            const id = s.head.item.id;
            const expanded = toggled.get(id) ?? (filtered || s.bucket === 'active');
            return <ItemSection key={id} section={s} expanded={expanded} onToggle={() => setToggled((m) => new Map(m).set(id, !expanded))} />;
          })}
        </Stack>
      )}
    </Stack>
  );
}
