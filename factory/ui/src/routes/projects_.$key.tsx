import { createFileRoute, Link } from '@tanstack/react-router';
import { api } from '@/lib/api';
import { useResource } from '@/lib/events';
import { ItemsView } from '@/components/items/items-view';
import { Stack } from '@/components/layout';
import { validateItemsSearch, type ItemsSearch } from '@/lib/items-search';

export const Route = createFileRoute('/projects_/$key')({
  validateSearch: (s: Record<string, unknown>): ItemsSearch => ({ ...validateItemsSearch(s), project: undefined }), // the project is the path
  component: Page,
});

function Page() {
  const { key } = Route.useParams();
  const navigate = Route.useNavigate();
  const search = Route.useSearch();
  const { data: projects, error } = useResource(api.projects(), { refetchOn: ['project.created'] });
  const project = projects?.find((p) => p.key === key);
  const set = (patch: Partial<ItemsSearch>) => navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true });
  if (error) return <p role="alert" className="text-destructive">Failed to load project: {error.message}</p>;
  if (projects && !project)
    return (
      <Stack space="100">
        <h1 className="text-2xl font-semibold">Project not found</h1>
        <Link to="/projects" className="underline">Back to projects</Link>
      </Stack>
    );
  return (
    <Stack space="200">
      <Stack space="050">
        <h1 className="text-2xl font-semibold">{key}{project && <span className="ml-2 font-normal text-muted-foreground">{project.name}</span>}</h1>
        {project?.description && <p className="text-muted-foreground">{project.description}</p>}
        <Link to="/projects" className="text-sm underline">All projects</Link>
      </Stack>
      <ItemsView search={search} set={set} project={key} />
    </Stack>
  );
}
