import type { Gate, MainHealth, Run, WorkItem } from '../shared/types.ts';

/**
 * herdr agent status for `factory watch --report-status`. The OSC 7501 payload
 * `ESC ] 7501 ; state=<s>[:app=<name>] ESC \` is the one omp emits
 * (`packages/coding-agent/src/utils/run-status.ts`, which herdr reads); the
 * `state` values are herdr's `idle|working|done|blocked|error`.
 */
export type ReportedState = 'idle' | 'working' | 'done' | 'blocked' | 'error';

/** The reads `watch` makes: `/api/health`, `/api/items`, `/api/runs`, `/api/gates?open=1`. */
export interface StatusSnapshot {
  main: MainHealth | null;
  items: WorkItem[];
  runs: Run[];
  gates: Gate[];
}

const ACTIVE: ReadonlySet<Run['status']> = new Set(['pending', 'running', 'paused']);

/** Item ids in scope, as `watch` scopes events: every item, or the ids and their descendants. */
function scopeOf(items: WorkItem[], ids: number[]): Set<number> {
  if (!ids.length) return new Set(items.map((i) => i.id));
  const parent = new Map(items.map((i) => [i.id, i.parent_id]));
  const want = new Set(ids);
  const scope = new Set<number>();
  for (const { id } of items) {
    // seen guards against a parent cycle in the data
    const seen = new Set<number>();
    for (let cur: number | null | undefined = id; cur != null && !seen.has(cur); cur = parent.get(cur)) {
      if (want.has(cur)) { scope.add(id); break; }
      seen.add(cur);
    }
  }
  return scope;
}

/**
 * Scope status, most urgent first: blocked > error > working > done > idle. Pure: snapshot in, state out.
 * `repo`: only the items in that repository count; ancestry is walked over every item first, so a descendant in `repo` under a parent elsewhere is in scope.
 */
export function deriveStatus(snap: StatusSnapshot, ids: number[], repo?: string): ReportedState {
  const scope = scopeOf(snap.items, ids);
  if (repo !== undefined) for (const i of snap.items) if (i.repository !== repo) scope.delete(i.id);
  const runItem = new Map(snap.runs.map((r) => [r.id, r.item_id]));
  const gateOpen = snap.gates.some((g) => {
    const item = runItem.get(g.run_id);
    return g.closed_at === null && item !== undefined && scope.has(item);
  });
  if (gateOpen) return 'blocked';
  if (snap.main?.status === 'red') return 'error';
  if (snap.runs.some((r) => ACTIVE.has(r.status) && scope.has(r.item_id))) return 'working';
  const items = snap.items.filter((i) => scope.has(i.id));
  // ponytail: an empty scope is idle, not done (`every` on nothing is true)
  if (items.length && items.every((i) => i.status === 'done')) return 'done';
  return 'idle';
}

/** The report herdr reads; `app` names this program in herdr's agent list. */
export const statusSequence = (state: ReportedState): string => `\x1b]7501;state=${state}:app=factory\x1b\\`;
