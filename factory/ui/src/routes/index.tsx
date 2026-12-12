import { createFileRoute } from '@tanstack/react-router';
import { ItemsView } from '@/components/items/items-view';
import { Stack } from '@/components/layout';
import { validateItemsSearch, type ItemsSearch } from '@/lib/items-search';

export const Route = createFileRoute('/')({
  validateSearch: validateItemsSearch,
  component: Page,
});

function Page() {
  const navigate = Route.useNavigate();
  const set = (patch: Partial<ItemsSearch>) => navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });
  return (
    <Stack space="200">
      <h1 className="text-2xl font-semibold">Work items</h1>
      <ItemsView search={Route.useSearch()} set={set} />
    </Stack>
  );
}
