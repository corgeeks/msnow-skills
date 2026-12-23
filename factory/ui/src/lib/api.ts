import type { WorkItem, ItemSummary, ItemDetail, Run, RunDetail, NodeRun, Gate, GateView, GateActionView, GateFolder, Direction, Activity, EventType, ItemStatus, RunStatus, NodeStatus, MainHealth, BranchHealth, RepositoryHealth, ActiveRun, ProjectSummary } from '../../../src/shared/types.ts';
export type { WorkItem, ItemSummary, ItemDetail, Run, RunDetail, NodeRun, Gate, GateView, GateActionView, GateFolder, Direction, Activity, EventType, ItemStatus, RunStatus, NodeStatus, MainHealth, BranchHealth, RepositoryHealth, ActiveRun, ProjectSummary };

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

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => undefined);
  if (!res.ok) {
    const e = body?.error;
    throw new ApiError(res.status, e?.code ?? 'http_error', e?.message ?? `${res.status} ${res.statusText}`);
  }
  return body as T;
}
const JSON_TYPE = { 'content-type': 'application/json' };

export const fetchJson = <T>(url: Path<T>, signal?: AbortSignal) => request<T>(url, { signal });

export const postJson = <T>(url: string, body: unknown) => request<T>(url, { method: 'POST', headers: JSON_TYPE, body: JSON.stringify(body) });

/** Changes an item's title or body (`PATCH /api/items/:id`). The page refetches on the `item.updated` event. */
export const patchItem = (id: number, patch: { title?: string; body?: string }) =>
  request<WorkItem>(`/api/items/${id}`, { method: 'PATCH', headers: JSON_TYPE, body: JSON.stringify(patch) });

const folderUrl = (gateId: number, name?: string) => `/api/gates/${gateId}/folder${name === undefined ? '' : `/${encodeURIComponent(name)}`}`;
/** The files of an open human gate (D-124a); each call answers with the folder as it is now. */
export const gateFolder = {
  read: (gateId: number) => request<GateFolder>(folderUrl(gateId)),
  add: (gateId: number, name: string, file: File) => request<GateFolder>(folderUrl(gateId, name), { method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: file }),
  remove: (gateId: number, name: string) => request<GateFolder>(folderUrl(gateId, name), { method: 'DELETE', headers: JSON_TYPE }),
};

/** An item's text can be edited until work on it starts: a run reads the title and body at every step. */
export const EDITABLE: readonly ItemStatus[] = ['draft', 'ready'];

/** `addToRepo`: D-193, D-194, Add to the repository; sent only when true. `branch` (D-195): a plan gate's landing, null for the base branch; sent only when given. */
export const decideGate = (id: number, action: Direction, note?: string, addToRepo = false, branch?: string | null) =>
  postJson<Gate>(`/api/gates/${id}/decision`, { action, note: note || undefined, add_to_repo: addToRepo || undefined, branch });
