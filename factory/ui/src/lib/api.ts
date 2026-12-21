import type { WorkItem, ItemSummary, ItemDetail, Run, RunDetail, NodeRun, Gate, GateView, GateActionView, Direction, Activity, EventType, ItemStatus, RunStatus, NodeStatus, MainHealth, RepositoryHealth, ActiveRun, ProjectSummary } from '../../../src/shared/types.ts';
export type { WorkItem, ItemSummary, ItemDetail, Run, RunDetail, NodeRun, Gate, GateView, GateActionView, Direction, Activity, EventType, ItemStatus, RunStatus, NodeStatus, MainHealth, RepositoryHealth, ActiveRun, ProjectSummary };

export type Path<T> = string & { readonly __response: T }; // phantom: ties a URL to its response type
const path = <T>(p: string) => p as Path<T>;

export const api = {
  items: () => path<ItemSummary[]>('/api/items'),
  projects: () => path<ProjectSummary[]>('/api/projects'),
  item: (id: number) => path<ItemDetail>(`/api/items/${id}`),
  runs: () => path<Run[]>('/api/runs'),
  run: (id: number) => path<RunDetail>(`/api/runs/${id}`),
  activeRuns: () => path<ActiveRun[]>('/api/runs/active'),
  health: () => path<{ repositories: RepositoryHealth[]; maxParallel: number }>('/api/health'), // a repository's main is null until the daemon first checks its origin
  gates: () => path<GateView[]>('/api/gates'), // open first, then closed by closed_at desc (server limit 100)
};

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function fetchJson<T>(url: Path<T>, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal });
  const body = await res.json().catch(() => undefined);
  if (!res.ok) {
    const e = body?.error;
    throw new ApiError(res.status, e?.code ?? 'http_error', e?.message ?? `${res.status} ${res.statusText}`);
  }
  return body as T;
}

export async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => undefined);
  if (!res.ok) {
    const e = data?.error;
    throw new ApiError(res.status, e?.code ?? 'http_error', e?.message ?? `${res.status} ${res.statusText}`);
  }
  return data as T;
}

/** Changes an item's title or body (`PATCH /api/items/:id`). The page refetches on the `item.updated` event. */
export async function patchItem(id: number, patch: { title?: string; body?: string }): Promise<WorkItem> {
  const res = await fetch(`/api/items/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) });
  const data = await res.json().catch(() => undefined);
  if (!res.ok) {
    const e = data?.error;
    throw new ApiError(res.status, e?.code ?? 'http_error', e?.message ?? `${res.status} ${res.statusText}`);
  }
  return data as WorkItem;
}

/** An item's text can be edited until work on it starts: a run reads the title and body at every step. */
export const EDITABLE: readonly ItemStatus[] = ['draft', 'ready'];

export const decideGate = (id: number, action: Direction, note?: string) =>
  postJson<Gate>(`/api/gates/${id}/decision`, { action, note: note || undefined });
