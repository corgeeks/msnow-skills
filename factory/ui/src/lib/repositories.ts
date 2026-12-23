import type { ActiveRun, ItemStatus, ItemSummary, RepositoryHealth } from './api.ts';
import { ITEM_STATUSES } from './items-search.ts';
import { classify } from './running.ts';

/** The one rule for "needs attention" (D-200): the header link, the sidebar badge, the summary line and the sort order all read it. Unchecked is normal. */
export const needsAttention = ({ main, error }: RepositoryHealth): boolean => main?.status === 'red' || error !== undefined;

export type MainState = 'down' | 'red' | 'unchecked' | 'green';
/** Down is checked first: a repository that cannot be used says nothing about its main. */
export const mainState = ({ main, error }: RepositoryHealth): MainState => (error !== undefined ? 'down' : main === null ? 'unchecked' : main.status);

/** Red and down first, then the rest; each by name. */
export const sortRepositories = (repos: RepositoryHealth[]): RepositoryHealth[] =>
  [...repos].sort((a, b) => Number(needsAttention(b)) - Number(needsAttention(a)) || a.name.localeCompare(b.name));

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const needAttention = (n: number) => `${n} ${n === 1 ? 'needs' : 'need'} attention`;

/** The header link's text. */
export const attentionLine = (n: number, total: number) => `${n} of ${plural(total, 'repository', 'repositories')} ${n === 1 ? 'needs' : 'need'} attention`;

/** "15 repositories · 2 need attention · 11 green · 2 unchecked"; with nothing to attend to and one state only, "2 repositories · all green". */
export function summaryLine(repos: RepositoryHealth[]): string {
  if (!repos.length) return 'No repositories yet';
  const n = (s: MainState) => repos.filter((r) => mainState(r) === s).length;
  const attention = repos.filter(needsAttention).length, green = n('green'), unchecked = n('unchecked');
  const total = plural(repos.length, 'repository', 'repositories');
  if (!attention && (!green || !unchecked)) return `${total} · all ${green ? 'green' : 'unchecked'}`;
  return [total, attention && needAttention(attention), green && `${green} green`, unchecked && `${unchecked} unchecked`].filter(Boolean).join(' · ');
}

export interface ItemCounts { total: number; byStatus: Partial<Record<ItemStatus, number>> }

/** Items per repository name; items with no repository are not counted. */
export function itemCounts(items: ItemSummary[]): Map<string, ItemCounts> {
  const out = new Map<string, ItemCounts>();
  for (const { repository, status } of items) {
    if (repository === null) continue;
    const c = out.get(repository) ?? { total: 0, byStatus: {} };
    c.total++;
    c.byStatus[status] = (c.byStatus[status] ?? 0) + 1;
    out.set(repository, c);
  }
  return out;
}

/** "1 active · 1 blocked · 3 queued · 48 done": statuses in `ITEM_STATUSES` order, zero counts and (unless `all`) cancelled left out. */
export const statusCounts = ({ byStatus }: ItemCounts, all = false): [ItemStatus, number][] =>
  ITEM_STATUSES.filter((s) => (all || s !== 'cancelled') && byStatus[s]).map((s) => [s, byStatus[s]!]);

export interface RepositoryWork { running: number; gates: number }

/** Runs in `running` and open gates per repository name, from the active runs. */
export function repositoryWork(runs: ActiveRun[]): Map<string, RepositoryWork> {
  const out = new Map<string, RepositoryWork>();
  for (const r of runs) {
    const name = r.item.repository;
    if (name === null) continue;
    const w = out.get(name) ?? { running: 0, gates: 0 };
    if (classify(r) === 'running') w.running++;
    w.gates += r.gates.filter((g) => g.closed_at === null).length;
    out.set(name, w);
  }
  return out;
}
