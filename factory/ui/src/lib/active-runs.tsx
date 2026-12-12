import { createContext, useContext, type ReactNode } from 'react';
import { api, type ActiveRun } from './api.ts';
import { useResource } from './events.ts';

type Snapshot = { data?: ActiveRun[]; error?: Error };
const Ctx = createContext<Snapshot>({});

/** One `/api/runs/active` snapshot for the whole layout, so the sidebar badge and the Running page change together from one fetch. */
export function ActiveRunsProvider({ children }: { children: ReactNode }) {
  const snapshot = useResource(api.activeRuns(), { refetchOn: ['run.created', 'run.updated', 'node.updated', 'gate.opened', 'gate.closed', 'item.updated'] });
  return <Ctx.Provider value={snapshot}>{children}</Ctx.Provider>;
}

export const useActiveRuns = () => useContext(Ctx);
