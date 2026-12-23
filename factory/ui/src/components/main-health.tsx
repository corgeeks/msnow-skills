import { Link } from '@tanstack/react-router';
import { TONE } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { api, type RepositoryHealth } from '@/lib/api';
import { useResource } from '@/lib/events';
import { attentionLine, needsAttention } from '@/lib/repositories';

/** One repository's main health. A red main holds that repository's change items (D-46a, D-175); a repository that is down is abnormal too. `named`: prefix its name. */
export function RepositoryMainBadge({ repo, named = false }: { repo: RepositoryHealth; named?: boolean }) {
  const { main, error } = repo;
  const abnormal = needsAttention(repo);
  const title = error !== undefined ? `${repo.name} is down: ${error}`
    : main ? `origin/main ${main.sha.slice(0, 7)} ${main.status === 'red' ? 'failed its checks at' : 'passed its checks at'} ${main.checked_at}`
    : 'origin/main is tested when a change item is queued';
  return (
    <Badge variant="outline" className={`border-transparent ${abnormal ? TONE.abnormal : TONE.normal}`} title={title}>
      {named && `${repo.name} `}main: {main?.status ?? 'unchecked'}{main?.status === 'red' && ' · changes blocked'}{error !== undefined && ' · down'}
    </Badge>
  );
}

/** One health snapshot for a consumer; the header, the sidebar and the Repositories page each read it. */
export const useHealth = () => useResource(api.health(), { refetchOn: ['main.red', 'main.green', 'repository.created', 'repository.updated', 'repository.deleted'] });

/** The count of red and down repositories, and of all; undefined while health is loading or failed. */
export function useAttention(): { attention: number; total: number } | undefined {
  const repositories = useHealth().data?.repositories;
  return repositories && { attention: repositories.filter(needsAttention).length, total: repositories.length };
}

// One link in the header, only while a repository is red or down (D-200). Under 640px it takes a strip of its own under the header.
export function MainHealthIndicator() {
  const a = useAttention();
  if (!a?.attention) return null;
  return (
    <Link to="/repositories" data-testid="main-health" className={`order-last basis-full rounded-md px-2 py-1 text-center text-sm font-medium focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none sm:order-none sm:ml-auto sm:basis-auto ${TONE.abnormal}`}>
      {attentionLine(a.attention, a.total)}
    </Link>
  );
}
