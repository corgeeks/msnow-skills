import { TONE } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { api, type RepositoryHealth } from '@/lib/api';
import { useResource } from '@/lib/events';

/** One repository's main health. A red main holds that repository's change items (D-46a, D-175); a repository that is down is abnormal too. `named`: prefix its name. */
export function RepositoryMainBadge({ repo, named = false }: { repo: RepositoryHealth; named?: boolean }) {
  const { main, error } = repo;
  const abnormal = main?.status === 'red' || error !== undefined;
  const title = error !== undefined ? `${repo.name} is down: ${error}`
    : main ? `origin/main ${main.sha.slice(0, 7)} ${main.status === 'red' ? 'failed its checks at' : 'passed its checks at'} ${main.checked_at}`
    : 'origin/main is tested when a change item is queued';
  return (
    <Badge variant="outline" className={`border-transparent ${abnormal ? TONE.abnormal : TONE.normal}`} title={title}>
      {named && `${repo.name} `}main: {main?.status ?? 'unchecked'}{main?.status === 'red' && ' · changes blocked'}{error !== undefined && ' · down'}
    </Badge>
  );
}

// One entry per registered repository (D-175), in the header.
export function MainHealthIndicator() {
  const repositories = useResource(api.health(), { refetchOn: ['main.red', 'main.green', 'repository.created', 'repository.updated', 'repository.deleted'] }).data?.repositories;
  if (!repositories?.length) return null;
  return (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-2" data-testid="main-health">
      {repositories.map((r) => <RepositoryMainBadge key={r.name} repo={r} named />)}
    </div>
  );
}
