import type { WorkItem, ItemSummary, ItemDetail, Run, RunDetail, NodeRun, Gate, GateWithPr, Activity, EventType, ItemStatus, RunStatus, NodeStatus, MainHealth, ActiveRun, ProjectSummary } from '../../../src/shared/types.ts';
export { isCostGate } from '../../../src/shared/types.ts';
import { GATE_ACTIONS, gateClass, type Direction } from '../../../src/shared/gate-actions.ts';
export type { WorkItem, ItemSummary, ItemDetail, Run, RunDetail, NodeRun, Gate, GateWithPr, Activity, EventType, ItemStatus, RunStatus, NodeStatus, MainHealth, ActiveRun, ProjectSummary };

export type Path<T> = string & { readonly __response: T }; // phantom: ties a URL to its response type
const path = <T>(p: string) => p as Path<T>;

export const api = {
  items: () => path<ItemSummary[]>('/api/items'),
  projects: () => path<ProjectSummary[]>('/api/projects'),
  item: (id: number) => path<ItemDetail>(`/api/items/${id}`),
  runs: () => path<Run[]>('/api/runs'),
  run: (id: number) => path<RunDetail>(`/api/runs/${id}`),
  activeRuns: () => path<ActiveRun[]>('/api/runs/active'),
  health: () => path<{ main: MainHealth | null; maxParallel: number }>('/api/health'), // main is null until the daemon first checks origin/main
  gates: () => path<GateWithPr[]>('/api/gates'), // open first, then closed by closed_at desc (server limit 100)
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

/** The direction the gate's class maps a stored decision from (Gate actions, D-119); a learn gate approves forward and rejects as a stop. */
export function directionOf(gate: Gate, decision: 'approve' | 'reject' | 'override'): Direction {
  const cls = gateClass(gate);
  const row: Partial<Record<Direction, { decision: string }>> = cls ? GATE_ACTIONS[cls] : { forward: { decision: 'approve' }, stop: { decision: 'reject' } };
  return (Object.entries(row).find(([, a]) => a!.decision === decision)?.[0] ?? decision) as Direction; // unmapped: sent as is, the daemon refuses it
}

export const decideGate = (gate: Gate, decision: 'approve' | 'reject' | 'override', note?: string) =>
  postJson<Gate>(`/api/gates/${gate.id}/decision`, { action: directionOf(gate, decision), note: note || undefined });
