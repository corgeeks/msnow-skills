import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { tx } from './db.ts';
import type { Bus } from './bus.ts';
import type {
  ActiveRun,
  BatchItem, BatchResult, EventType, FactoryEvent, Gate, GateArtifact, GateDecision, GateWithPr, ItemDetail, ItemStatus,
  ItemSummary, NodeRun, NodeStatus, Project, ProjectSummary, Repository, Retro, Run, RunStatus, WorkItem,
} from '../shared/types.ts';

export class ConflictError extends Error { readonly code = 'conflict'; }
export class CycleError extends Error {
  readonly code = 'cycle';
  constructor(itemId: number, dependsOnId: number) {
    super(`dependency ${itemId} -> ${dependsOnId} would create a cycle`);
  }
}
export class NotFoundError extends Error { readonly code = 'not_found'; }

export type NewItem = Omit<BatchItem, 'ref' | 'parent_ref' | 'depends_on_refs'> & {
  parent_id?: number | null; depends_on?: number[];
};
export type ItemPatch = Partial<Pick<WorkItem, 'type' | 'title' | 'body' | 'spec_path' | 'tier' | 'test_cmd' | 'priority' | 'template' | 'project_key' | 'base_branch' | 'repository_id' | 'feature_branch'>>;
export interface NewProject { key: string; name: string; description?: string }
export interface NewRun { item_id: number; template: string; attempt?: number; base_branch?: string | null }
export type RunPatch = Partial<Pick<Run, 'branch' | 'worktree' | 'pr_number' | 'pr_url' | 'head_sha' | 'cost_usd' | 'started_at' | 'ended_at'>>;
export interface NewNodeRun { run_id: number; node: string; iteration?: number; model?: string | null; session_file?: string | null }
export type NodeRunPatch = Partial<Pick<NodeRun, 'model' | 'session_file' | 'cost_usd' | 'output' | 'profiles' | 'started_at' | 'ended_at'>>;
export interface NewGate {
  run_id: number; node: string; kind: string; question: string; recommendation?: string | null;
  artifacts?: Omit<GateArtifact, 'id' | 'gate_id'>[];
}

const NOW = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
const CLOSED: Record<ItemStatus, boolean> = { draft: false, ready: false, queued: false, active: false, blocked: false, done: true, cancelled: true };
const ITEM_COLS = ['type', 'title', 'body', 'spec_path', 'tier', 'test_cmd', 'priority', 'template', 'base_branch', 'repository_id', 'feature_branch'] as const;
// Items and runs are read with their repository's name (D-175): `repository` is what the API shows, `repository_id` what the store writes.
const ITEM_SELECT = `SELECT w.*, (SELECT name FROM repositories WHERE id = w.repository_id) AS repository FROM work_items w`;
const RUN_SELECT = `SELECT r.*, (SELECT name FROM repositories WHERE id = r.repository_id) AS repository FROM runs r`;
const RUN_COLS = ['branch', 'worktree', 'pr_number', 'pr_url', 'head_sha', 'cost_usd', 'started_at', 'ended_at'] as const;
const NODE_COLS = ['model', 'session_file', 'cost_usd', 'output', 'profiles', 'started_at', 'ended_at'] as const;

interface Scope { item_id?: number | null; run_id?: number | null; node?: string | null }
type Row = Record<string, SQLInputValue>;

export type Store = ReturnType<typeof createStore>;

export function createStore(db: DatabaseSync, bus: Bus) {
  const pending: FactoryEvent[] = [];
  const one = <T>(sql: string, ...p: SQLInputValue[]) => db.prepare(sql).get(...p) as T | undefined;
  const all = <T>(sql: string, ...p: SQLInputValue[]) => db.prepare(sql).all(...p) as T[];

  // Committed events publish strictly in queue (= sequence) order: a subscriber that writes while
  // events drain only appends to the queue, so its events can never overtake unpublished ones.
  let draining = false;
  function drain(): void {
    if (draining) return;
    draining = true;
    try { while (pending.length) bus.publish(pending.shift()!); } finally { draining = false; }
  }

  /** Runs a mutation in a tx; publishes its queued events after the outermost commit. */
  function mutate<T>(fn: () => T): T {
    const outer = !db.isTransaction;
    const mark = pending.length;
    let r: T;
    try {
      r = tx(db, fn);
    } catch (e) {
      pending.length = mark;
      throw e;
    }
    if (outer) drain();
    return r;
  }

  function emit(type: EventType, s: Scope, data: Record<string, unknown>): void {
    const row = one<FactoryEvent & { data: string }>(
      `INSERT INTO events (item_id, run_id, node, type, data) VALUES (?, ?, ?, ?, ?) RETURNING *`,
      s.item_id ?? null, s.run_id ?? null, s.node ?? null, type, JSON.stringify(data))!;
    pending.push({ ...row, data: JSON.parse(row.data) });
  }

  function must<T>(row: T | undefined, what: string): T {
    if (row === undefined) throw new NotFoundError(`${what} not found`);
    return row;
  }

  /** Whitelisted-column UPDATE; returns the changed fields. */
  function patch(table: string, id: number, cols: readonly string[], p: object, touch: boolean): Row {
    const changed: Row = {};
    for (const [k, v] of Object.entries(p)) if (cols.includes(k) && v !== undefined) changed[k] = v as SQLInputValue;
    const keys = Object.keys(changed);
    if (!keys.length) return changed;
    const set = keys.map((k) => `${k} = ?`).concat(touch ? [`updated_at = ${NOW}`] : []).join(', ');
    const res = db.prepare(`UPDATE ${table} SET ${set} WHERE id = ?`).run(...keys.map((k) => changed[k]), id);
    if (res.changes !== 1) throw new NotFoundError(`${table} ${id} not found`);
    return changed;
  }

  function cas(table: string, id: number, from: string, to: string, touch: string): void {
    const res = db.prepare(`UPDATE ${table} SET status = ?, ${touch} WHERE id = ? AND status = ?`).run(to, id, from);
    if (res.changes !== 1) throw new ConflictError(`${table} ${id} is not '${from}'`);
  }

  const reaches = db.prepare(`
    WITH RECURSIVE r(id) AS (
      SELECT depends_on_id FROM item_deps WHERE item_id = ?
      UNION SELECT d.depends_on_id FROM item_deps d JOIN r ON d.item_id = r.id)
    SELECT 1 FROM r WHERE id = ? LIMIT 1`);
  function insertDep(itemId: number, dependsOnId: number): void {
    if (itemId === dependsOnId || reaches.get(dependsOnId, itemId)) throw new CycleError(itemId, dependsOnId);
    db.prepare(`INSERT OR IGNORE INTO item_deps (item_id, depends_on_id) VALUES (?, ?)`).run(itemId, dependsOnId);
  }

  /** Next label number in a project: bumps `projects.last_seq`, so keys are never reused (FAC-1 moved away → next is FAC-2). Unknown project → NotFoundError. */
  function nextSeq(key: string): number {
    return must(one<{ last_seq: number }>(`UPDATE projects SET last_seq = last_seq + 1 WHERE key = ? RETURNING last_seq`, key), `project ${key}`).last_seq;
  }
  const projectOf = (id: number | null | undefined): string | null =>
    id == null ? null : one<{ project_key: string | null }>(`SELECT project_key FROM work_items WHERE id = ?`, id)?.project_key ?? null;

  const repositoryOf = (id: number | null | undefined): number | null =>
    id == null ? null : one<{ repository_id: number | null }>(`SELECT repository_id FROM work_items WHERE id = ?`, id)?.repository_id ?? null;

  /** `i.project_key` and `i.repository_id` are final here; callers resolve inheritance from the parent. */
  function insertItem(i: NewItem): number {
    const key = i.project_key ?? null;
    const row = one<{ id: number }>(
      `INSERT INTO work_items (parent_id, type, title, body, spec_path, tier, test_cmd, priority, template, status, source_ref, project_key, project_seq, base_branch, repository_id, closed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${i.status === 'done' || i.status === 'cancelled' ? NOW : 'NULL'}) RETURNING id`,
      i.parent_id ?? null, i.type ?? 'task', i.title, i.body ?? '', i.spec_path ?? null, i.tier ?? null,
      i.test_cmd ?? null, i.priority ?? 0, i.template ?? 'change', i.status ?? 'draft', i.source_ref ?? null,
      key, key === null ? null : nextSeq(key), i.base_branch ?? null, i.repository_id ?? null)!;
    return row.id;
  }

  const getItem = (id: number): WorkItem => must(one<WorkItem>(`${ITEM_SELECT} WHERE w.id = ?`, id), `item ${id}`);
  const getRun = (id: number): Run => must(one<Run>(`${RUN_SELECT} WHERE r.id = ?`, id), `run ${id}`);
  const getNodeRun = (id: number): NodeRun => must(one<NodeRun>(`SELECT * FROM node_runs WHERE id = ?`, id), `node run ${id}`);
  const getArtifact = (id: number): GateArtifact => must(one<GateArtifact>(`SELECT * FROM gate_artifacts WHERE id = ?`, id), `artifact ${id}`);
  const getGate = (id: number): Gate => must(one<Gate>(`SELECT * FROM gates WHERE id = ?`, id), `gate ${id}`);

  function emitCreated(id: number, depends_on: number[]): WorkItem {
    const item = getItem(id);
    emit('item.created', { item_id: id }, { ...item, depends_on });
    return item;
  }

  const listNodeRuns = (runId: number) => all<NodeRun>(`SELECT * FROM node_runs WHERE run_id = ? ORDER BY id`, runId);

  /** open=true: every open gate, uncapped (the paused runs, a small set; the status reporter needs all of them). Otherwise open first, then closed by closed_at desc, max 100. */
  function listGates(f: { open?: boolean; run_id?: number } = {}): GateWithPr[] {
    const gates = all<Omit<GateWithPr, 'artifacts'>>(
      `SELECT g.*, r.pr_number, r.pr_url FROM gates g JOIN runs r ON r.id = g.run_id
       WHERE (?1 IS NULL OR g.run_id = ?1) AND (?2 = 0 OR g.closed_at IS NULL)
       ORDER BY g.closed_at IS NOT NULL, g.closed_at DESC, g.id LIMIT ?3`,
      f.run_id ?? null, f.open ? 1 : 0, f.open ? -1 : 100); // SQLite: a negative LIMIT is no limit
    const by = new Map<number, GateArtifact[]>();
    // One query for every listed gate; json_each keeps the id list a single bound parameter.
    for (const a of all<GateArtifact>(`SELECT * FROM gate_artifacts WHERE gate_id IN (SELECT value FROM json_each(?)) ORDER BY id`, JSON.stringify(gates.map((g) => g.id)))) {
      (by.get(a.gate_id) ?? by.set(a.gate_id, []).get(a.gate_id)!).push(a);
    }
    return gates.map((g) => ({ ...g, artifacts: by.get(g.id) ?? [] }));
  }

  return {
    /** Runs `fn` as one transaction; events from its writes publish after commit. */
    atomic: mutate,

    // ── items ──
    /** Without `project_key` or `repository_id` the item takes its parent's. */
    createItem(i: NewItem): WorkItem {
      return mutate(() => {
        const id = insertItem({ ...i, project_key: i.project_key ?? projectOf(i.parent_id), repository_id: i.repository_id ?? repositoryOf(i.parent_id) });
        for (const d of i.depends_on ?? []) insertDep(id, d);
        return emitCreated(id, i.depends_on ?? []);
      });
    },

    /**
     * One transaction; refs resolve within the batch; `source_ref`s already in the DB or earlier in the batch are skipped
     * (mapped to that item's id). Items without `parent_ref` go under `parentId`.
     * Items with `project_key` or `repository_id` null or absent take their parent's (`parent_ref`, else `parentId`).
     */
    createItemsBatch(items: BatchItem[], parentId: number | null = null): BatchResult {
      return mutate(() => {
        // Prototype-free: a ref like '__proto__' or 'toString' is an ordinary own key here.
        const res: BatchResult = { ids: Object.create(null) as Record<string, number>, created: [], skipped: [] };
        const byRef = new Map<string, BatchItem>();
        const firstBySource = new Map<string, string>();
        const alias = new Map<string, string>(); // ref → earlier ref with the same new source_ref
        for (const b of items) {
          if (byRef.has(b.ref)) throw new ConflictError(`duplicate ref '${b.ref}'`);
          byRef.set(b.ref, b);
          if (b.source_ref == null) continue;
          const first = firstBySource.get(b.source_ref);
          if (first !== undefined) { alias.set(b.ref, first); res.skipped.push(b.ref); continue; }
          firstBySource.set(b.source_ref, b.ref);
          const existing = one<{ id: number }>(`SELECT id FROM work_items WHERE source_ref = ?`, b.source_ref);
          if (existing) { res.ids[b.ref] = existing.id; res.skipped.push(b.ref); }
        }
        // What a ref inherits (project, repository): its own value, else its parent's. Iterative walk up parent_ref with a cache: any order, any depth, each ref resolved once.
        const inheritor = <T extends string | number>(own: (b: BatchItem) => T | null | undefined, stored: (id: number) => T | null, root: T | null) => {
          const cache = new Map<string, T | null>();
          return (ref: string): T | null => {
            const path = new Set<string>();
            let v: T | null = null;
            for (let r: string | undefined = ref; r !== undefined && !path.has(r);) { // a parent_ref cycle has no root: null
              if (cache.has(r)) { v = cache.get(r)!; break; }
              path.add(r);
              const b = byRef.get(r);
              if (!b) break; // unknown ref fails in resolve below
              if (Object.hasOwn(res.ids, r)) { v = stored(res.ids[r]); break; } // already in the DB
              if (alias.has(r)) { r = alias.get(r); continue; }
              if (own(b) != null) { v = own(b)!; break; }
              if (b.parent_ref === undefined) { v = root; break; }
              r = b.parent_ref;
            }
            for (const r of path) cache.set(r, v);
            return v;
          };
        };
        const keyOf = inheritor((b) => b.project_key, projectOf, projectOf(parentId));
        const repoOf = inheritor((b) => b.repository_id, repositoryOf, repositoryOf(parentId));
        for (const b of items) {
          if (Object.hasOwn(res.ids, b.ref)) continue;
          const first = alias.get(b.ref);
          if (first !== undefined) { res.ids[b.ref] = res.ids[first]; continue; }
          res.ids[b.ref] = insertItem({ ...b, parent_id: parentId, project_key: keyOf(b.ref), repository_id: repoOf(b.ref) });
          res.created.push(b.ref);
        }
        const resolve = (ref: string) => must(Object.hasOwn(res.ids, ref) ? res.ids[ref] : undefined, `batch ref '${ref}'`);
        for (const ref of res.created) {
          const b = byRef.get(ref)!;
          if (b.parent_ref !== undefined) {
            db.prepare(`UPDATE work_items SET parent_id = ? WHERE id = ?`).run(resolve(b.parent_ref), res.ids[ref]);
          }
          for (const d of b.depends_on_refs ?? []) insertDep(res.ids[ref], resolve(d));
        }
        for (const ref of res.created) {
          emitCreated(res.ids[ref], (byRef.get(ref)!.depends_on_refs ?? []).map(resolve));
        }
        return res;
      });
    },

    getItem,

    /** `repository`: a registered repository's name; an unknown name matches nothing. */
    listItems(f: { status?: ItemStatus; parent_id?: number; type?: string; repository?: string } = {}): ItemSummary[] {
      return all<ItemSummary>(
        `SELECT w.*, (SELECT name FROM repositories WHERE id = w.repository_id) AS repository,
                (SELECT count(*) FROM item_deps d JOIN work_items x ON x.id = d.depends_on_id
                  WHERE d.item_id = w.id AND x.status <> 'done') AS open_deps
         FROM work_items w
         WHERE (?1 IS NULL OR w.status = ?1) AND (?2 IS NULL OR w.parent_id = ?2) AND (?3 IS NULL OR w.type = ?3)
           AND (?4 IS NULL OR w.repository_id = (SELECT id FROM repositories WHERE name = ?4))
         ORDER BY w.id`,
        f.status ?? null, f.parent_id ?? null, f.type ?? null, f.repository ?? null);
    },

    getItemDetail(id: number): Omit<ItemDetail, 'outputs'> {
      return {
        item: getItem(id),
        deps: all<WorkItem>(`${ITEM_SELECT} JOIN item_deps d ON d.depends_on_id = w.id WHERE d.item_id = ? ORDER BY w.id`, id),
        dependents: all<WorkItem>(`${ITEM_SELECT} JOIN item_deps d ON d.item_id = w.id WHERE d.depends_on_id = ? ORDER BY w.id`, id),
        children: all<WorkItem>(`${ITEM_SELECT} WHERE w.parent_id = ? ORDER BY w.id`, id),
        runs: all<Run>(`${RUN_SELECT} WHERE r.item_id = ? ORDER BY r.id`, id),
      };
    },

    /** A different `project_key` assigns that project's next seq; null clears both. `repository_id` changes only while the item is draft or ready (409 otherwise). */
    updateItem(id: number, p: ItemPatch): WorkItem {
      return mutate(() => {
        if (p.repository_id !== undefined) {
          const { status } = getItem(id);
          if (status !== 'draft' && status !== 'ready') throw new ConflictError(`item ${id} is ${status}; its repository can change only while it is draft or ready`);
        }
        const changed = patch('work_items', id, ITEM_COLS, p, true);
        if (p.project_key !== undefined && p.project_key !== getItem(id).project_key) {
          const seq = p.project_key === null ? null : nextSeq(p.project_key);
          db.prepare(`UPDATE work_items SET project_key = ?, project_seq = ?, updated_at = ${NOW} WHERE id = ?`).run(p.project_key, seq, id);
          Object.assign(changed, { project_key: p.project_key, project_seq: seq });
        }
        emit('item.updated', { item_id: id }, changed);
        return getItem(id);
      });
    },

    transitionItem(id: number, from: ItemStatus, to: ItemStatus): WorkItem {
      return mutate(() => {
        // Same-status writes keep closed_at. A real transition into done/cancelled stamps it (done↔cancelled re-stamps);
        // a transition from done/cancelled to a non-closed status clears it; other transitions leave it (already NULL).
        const closedAt = from === to ? 'closed_at' : CLOSED[to] ? NOW : CLOSED[from] ? 'NULL' : 'closed_at';
        cas('work_items', id, from, to, `updated_at = ${NOW}, closed_at = ${closedAt}`);
        emit('item.updated', { item_id: id }, { status: to, from });
        return getItem(id);
      });
    },

    // ── projects ── (key format is checked by the caller: PROJECT_KEY in types.ts)
    createProject(p: NewProject): Project {
      return mutate(() => {
        if (one(`SELECT 1 FROM projects WHERE key = ?`, p.key)) throw new ConflictError(`project ${p.key} already exists`);
        const project = one<Project>(`INSERT INTO projects (key, name, description) VALUES (?, ?, ?) RETURNING *`,
          p.key, p.name, p.description ?? '')!;
        emit('project.created', {}, { ...project });
        return project;
      });
    },
    // ── repositories ── (name format and path are checked by the caller: REPO_NAME in types.ts)
    createRepository(r: { name: string; path: string }): Repository {
      return mutate(() => {
        if (one(`SELECT 1 FROM repositories WHERE name = ?`, r.name)) throw new ConflictError(`repository ${r.name} already exists`);
        if (one(`SELECT 1 FROM repositories WHERE path = ?`, r.path)) throw new ConflictError(`${r.path} is already registered`);
        const repo = one<Repository>(`INSERT INTO repositories (name, path, created_at) VALUES (?, ?, ${NOW}) RETURNING *`, r.name, r.path)!;
        emit('repository.created', {}, { ...repo });
        return repo;
      });
    },
    listRepositories(): Repository[] { return all<Repository>(`SELECT * FROM repositories ORDER BY name`); },
    getRepositoryByName(name: string): Repository { return must(one<Repository>(`SELECT * FROM repositories WHERE name = ?`, name), `repository ${name}`); },
    getRepository(id: number): Repository { return must(one<Repository>(`SELECT * FROM repositories WHERE id = ?`, id), `repository ${id}`); },
    deleteRepository(name: string): void {
      mutate(() => {
        const repo = must(one<Repository>(`SELECT * FROM repositories WHERE name = ?`, name), `repository ${name}`);
        const open = one<{ id: number }>(`SELECT id FROM work_items WHERE repository_id = ? AND status NOT IN ('done', 'cancelled') LIMIT 1`, repo.id);
        if (open) throw new ConflictError(`repository ${name} has an open item (#${open.id}); finish or cancel its items first`);
        // Closed items and their runs only remember the repository: they lose that link, not their rows.
        for (const t of ['work_items', 'runs']) db.prepare(`UPDATE ${t} SET repository_id = NULL WHERE repository_id = ?`).run(repo.id);
        db.prepare(`DELETE FROM repositories WHERE id = ?`).run(repo.id);
        emit('repository.deleted', {}, { ...repo });
      });
    },
    listProjects(): ProjectSummary[] {
      const counts = new Map<string, ProjectSummary['counts']>();
      for (const r of all<{ project_key: string; status: ItemStatus; n: number }>(
        `SELECT project_key, status, count(*) AS n FROM work_items WHERE project_key IS NOT NULL GROUP BY project_key, status`)) {
        counts.set(r.project_key, { ...counts.get(r.project_key), [r.status]: r.n });
      }
      return all<Project>(`SELECT * FROM projects ORDER BY key`).map((p) => ({ ...p, counts: counts.get(p.key) ?? {} }));
    },

    // ── dependencies ──
    addDep(itemId: number, dependsOnId: number): void {
      mutate(() => {
        insertDep(itemId, dependsOnId);
        emit('item.updated', { item_id: itemId }, { depends_on: dependsOnId });
      });
    },
    removeDep(itemId: number, dependsOnId: number): void {
      mutate(() => {
        const res = db.prepare(`DELETE FROM item_deps WHERE item_id = ? AND depends_on_id = ?`).run(itemId, dependsOnId);
        if (res.changes !== 1) throw new NotFoundError(`dependency ${itemId} -> ${dependsOnId} not found`);
        emit('item.updated', { item_id: itemId }, { depends_on: dependsOnId, removed: true });
      });
    },
    getDeps: (id: number) => all<WorkItem>(`${ITEM_SELECT} JOIN item_deps d ON d.depends_on_id = w.id WHERE d.item_id = ? ORDER BY w.id`, id),
    getDependents: (id: number) => all<WorkItem>(`${ITEM_SELECT} JOIN item_deps d ON d.item_id = w.id WHERE d.depends_on_id = ? ORDER BY w.id`, id),
    getChildren: (id: number) => all<WorkItem>(`${ITEM_SELECT} WHERE w.parent_id = ? ORDER BY w.id`, id),

    /** Queued items whose deps are all done (in any repository), highest priority first. */
    dispatchableItems(): WorkItem[] {
      return all<WorkItem>(
        `${ITEM_SELECT}
         WHERE w.status = 'queued' AND NOT EXISTS (
           SELECT 1 FROM item_deps d JOIN work_items x ON x.id = d.depends_on_id
           WHERE d.item_id = w.id AND x.status <> 'done')
         ORDER BY w.priority DESC, w.id ASC`);
    },

    /** The base branch set on the item or its nearest ancestor that has one; null when none does (the repository's `git.baseBranch` applies). */
    baseBranchOf(id: number): string | null {
      return one<{ b: string | null }>(
        `WITH RECURSIVE up(id, parent_id, base_branch, depth) AS (
           SELECT id, parent_id, base_branch, 0 FROM work_items WHERE id = ?
           UNION ALL SELECT w.id, w.parent_id, w.base_branch, up.depth + 1 FROM work_items w JOIN up ON w.id = up.parent_id WHERE up.base_branch IS NULL AND up.depth < 1000)
         SELECT base_branch AS b FROM up WHERE base_branch IS NOT NULL ORDER BY depth LIMIT 1`, id)?.b ?? null;
    },

    // ── runs ──
    createRun(r: NewRun): Run {
      return mutate(() => {
        const attempt = r.attempt
          ?? one<{ n: number }>(`SELECT coalesce(max(attempt), 0) + 1 AS n FROM runs WHERE item_id = ?`, r.item_id)!.n;
        const { id } = one<{ id: number }>(
          `INSERT INTO runs (item_id, template, attempt, base_branch, repository_id) VALUES (?1, ?2, ?3, ?4, (SELECT repository_id FROM work_items WHERE id = ?1)) RETURNING id`,
          r.item_id, r.template, attempt, r.base_branch ?? null)!;
        const run = getRun(id);
        emit('run.created', { item_id: run.item_id, run_id: run.id }, { ...run });
        return run;
      });
    },
    getRun,
    listRuns(f: { item_id?: number } = {}): Run[] {
      return all<Run>(`${RUN_SELECT} WHERE (?1 IS NULL OR r.item_id = ?1) ORDER BY r.id`, f.item_id ?? null);
    },
    /** Every pending/running/paused run with its nodes, gates and item, oldest first. */
    listActiveRuns(): ActiveRun[] {
      return all<Run>(`${RUN_SELECT} WHERE r.status IN ('pending', 'running', 'paused') ORDER BY r.id`).map((run) => ({
        run, node_runs: listNodeRuns(run.id), gates: listGates({ run_id: run.id }), item: getItem(run.item_id),
      }));
    },
    updateRun(id: number, p: RunPatch): Run {
      return mutate(() => {
        const changed = patch('runs', id, RUN_COLS, p, false);
        const run = getRun(id);
        emit('run.updated', { item_id: run.item_id, run_id: id }, changed);
        return run;
      });
    },
    transitionRun(id: number, from: RunStatus, to: RunStatus): Run {
      return mutate(() => {
        cas('runs', id, from, to, `started_at = coalesce(started_at, ${NOW})`);
        const run = getRun(id);
        emit('run.updated', { item_id: run.item_id, run_id: id }, { status: to, from });
        return run;
      });
    },

    // ── node runs ──
    createNodeRun(n: NewNodeRun): NodeRun {
      return mutate(() => {
        const nr = one<NodeRun>(
          `INSERT INTO node_runs (run_id, node, iteration, model, session_file) VALUES (?, ?, ?, ?, ?) RETURNING *`,
          n.run_id, n.node, n.iteration ?? 1, n.model ?? null, n.session_file ?? null)!;
        emit('node.updated', { item_id: getRun(n.run_id).item_id, run_id: n.run_id, node: n.node }, { ...nr });
        return nr;
      });
    },
    updateNodeRun(id: number, p: NodeRunPatch): NodeRun {
      return mutate(() => {
        const changed = patch('node_runs', id, NODE_COLS, p, false);
        const nr = getNodeRun(id);
        emit('node.updated', { item_id: getRun(nr.run_id).item_id, run_id: nr.run_id, node: nr.node }, changed);
        return nr;
      });
    },
    transitionNodeRun(id: number, from: NodeStatus, to: NodeStatus): NodeRun {
      return mutate(() => {
        cas('node_runs', id, from, to, `started_at = coalesce(started_at, ${NOW})`);
        const nr = getNodeRun(id);
        emit('node.updated', { item_id: getRun(nr.run_id).item_id, run_id: nr.run_id, node: nr.node }, { status: to, from });
        return nr;
      });
    },
    listNodeRuns,

    // ── gates ──
    getGate,
    getArtifact,
    openGate(g: NewGate): Gate {
      return mutate(() => {
        const gate = one<Gate>(
          `INSERT INTO gates (run_id, node, kind, question, recommendation) VALUES (?, ?, ?, ?, ?) RETURNING *`,
          g.run_id, g.node, g.kind, g.question, g.recommendation ?? null)!;
        for (const a of g.artifacts ?? []) {
          db.prepare(`INSERT INTO gate_artifacts (gate_id, name, mime, size, sha256) VALUES (?, ?, ?, ?, ?)`).run(gate.id, a.name, a.mime, a.size, a.sha256);
        }
        emit('gate.opened', { item_id: getRun(g.run_id).item_id, run_id: g.run_id, node: g.node }, { ...gate });
        return gate;
      });
    },
    /** `addToRepo`: D-193, D-194, Add to the repository of an Accept or human gate. `branch` (D-195): a plan gate's landing, null for each repository's base branch; absent, the default. */
    decideGate(id: number, decision: GateDecision, note?: string, addToRepo = false, branch?: string | null): Gate {
      return mutate(() => {
        const res = db.prepare(`UPDATE gates SET decision = ?, note = ?, add_to_repo = ?, branch = ?, closed_at = ${NOW} WHERE id = ? AND closed_at IS NULL`)
          .run(decision, note ?? null, addToRepo ? 1 : 0, branch === undefined ? null : branch ?? '', id);
        const gate = getGate(id);
        if (res.changes !== 1) throw new ConflictError(`gate ${id} is already closed`);
        emit('gate.closed', { item_id: getRun(gate.run_id).item_id, run_id: gate.run_id, node: gate.node },
          { id, decision, note: gate.note, closed_at: gate.closed_at });
        return gate;
      });
    },
    listGates,

    /** Every gate of a run, oldest first; uncapped (unlike listGates) so engine decisions and prompts see the full history. */
    listRunGates: (runId: number) => all<Gate>(`SELECT * FROM gates WHERE run_id = ? ORDER BY id`, runId),
    /** Every gate on every run of an item, oldest first. */
    listItemGates: (itemId: number) => all<Gate>(`SELECT g.* FROM gates g JOIN runs r ON r.id = g.run_id WHERE r.item_id = ? ORDER BY g.id`, itemId),

    // ── retros ──
    recordRetro(r: Retro): void {
      mutate(() => {
        db.prepare(`INSERT INTO retros (run_id, failures, findings, rework_count, cost_usd, duration_s, notes)
                    VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(r.run_id, JSON.stringify(r.failures), JSON.stringify(r.findings), r.rework_count, r.cost_usd, r.duration_s, r.notes);
        emit('retro.recorded', { item_id: getRun(r.run_id).item_id, run_id: r.run_id }, { ...r });
      });
    },
    getRetro(runId: number): Retro | undefined {
      const row = one<Retro & { failures: string; findings: string }>(`SELECT * FROM retros WHERE run_id = ?`, runId);
      return row && { ...row, failures: JSON.parse(row.failures), findings: JSON.parse(row.findings) };
    },

    // ── events ──
    /** Persists and publishes an event that belongs to no item or run (`main.red`, `main.green`). */
    recordEvent(type: EventType, data: Record<string, unknown>): void { mutate(() => emit(type, {}, data)); },
    /** Persists and publishes an event that belongs to an item, run or node (`session.denied`, D-156). */
    recordRunEvent(type: EventType, scope: Scope, data: Record<string, unknown>): void { mutate(() => emit(type, scope, data)); },
    listEvents(f: { after?: number; limit?: number } = {}): FactoryEvent[] {
      return all<FactoryEvent & { data: string }>(`SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?`,
        f.after ?? 0, f.limit ?? 100).map((e) => ({ ...e, data: JSON.parse(e.data) }));
    },
  };
}
