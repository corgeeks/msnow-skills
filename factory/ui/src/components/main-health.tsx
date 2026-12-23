import { TONE } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { api, type BranchHealth, type RepositoryHealth } from '@/lib/api';
import { useResource } from '@/lib/events';

/** What refetches health: a check's status transition on any repository's main or feature branch (D-197). */
export const HEALTH_EVENTS = ['main.red', 'main.green', 'branch.red', 'branch.green'] as const;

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

/** A feature branch the factory created, checked as main is (D-197): red holds only the change children that land on it. */
function BranchBadge({ repo, b, named }: { repo: RepositoryHealth; b: BranchHealth; named: boolean }) {
  return (
    <Badge variant="outline" className={`border-transparent ${b.status === 'red' ? TONE.abnormal : TONE.normal}`}
      title={`origin/${b.branch} ${b.sha.slice(0, 7)} ${b.status === 'red' ? 'failed its checks at' : 'passed its checks at'} ${b.checked_at}`}>
      {named && `${repo.name} `}{b.branch}: {b.status}{b.status === 'red' && ' · its changes blocked'}
    </Badge>
  );
}

/** A repository's main badge, then one per checked feature branch beside it. */
export function RepositoryHealthBadges({ repo, named = false }: { repo: RepositoryHealth; named?: boolean }) {
  return (
    <>
      <RepositoryMainBadge repo={repo} named={named} />
      {repo.branches.map((b) => <BranchBadge key={b.branch} repo={repo} b={b} named={named} />)}
    </>
  );
}

// One entry per registered repository (D-175), in the header.
export function MainHealthIndicator() {
  const repositories = useResource(api.health(), { refetchOn: [...HEALTH_EVENTS, 'repository.created', 'repository.deleted'] }).data?.repositories;
  if (!repositories?.length) return null;
  return (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-2" data-testid="main-health">
      {repositories.map((r) => <RepositoryHealthBadges key={r.name} repo={r} named />)}
    </div>
  );
}
