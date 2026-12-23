import { createContext, useContext, type ReactNode } from 'react';
import { api, type RepositoryHealth } from './api.ts';
import { useResource } from './events.ts';

type Snapshot = { data?: { repositories: RepositoryHealth[]; maxParallel: number }; error?: Error };
const Ctx = createContext<Snapshot>({});

/** One `/api/health` snapshot for the header, the sidebar badge and the Repositories page, so they change together from one fetch (D-200). */
export function HealthProvider({ children }: { children: ReactNode }) {
  const snapshot = useResource(api.health(), { refetchOn: ['main.red', 'main.green', 'repository.created', 'repository.updated', 'repository.deleted'] });
  return <Ctx.Provider value={snapshot}>{children}</Ctx.Provider>;
}

export const useHealth = () => useContext(Ctx);
