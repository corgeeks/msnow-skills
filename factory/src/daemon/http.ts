import http from 'node:http';
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { artifactMime, itemOutputs, MAX_FILE, MAX_README, storedFile, symlinked } from './artifacts.ts';
import { renderBrief } from './brief.ts';
import { MIGRATIONS } from './db.ts';
import { isFileName, readGateFolder, removeGateFile, writeGateFile } from './gate-folder.ts';
import { git, gitBlob } from './git.ts';
import { isBranchName } from '../shared/config.ts';
import { isMainWorktree } from './paths.ts';
import { buildBudget, checkedFolder, testedSha } from './template-change.ts';
import { defaultLanding } from './template-plan.ts';
import { costGateSpend, itemCap, stepInput } from './run-kit.ts';
import { RouteError, challengeOf, checkProjects, learnOf, resolveRoutes } from './template-learn.ts';
import { ConflictError, CycleError, NotFoundError, type Store } from './store.ts';
import type { Bus } from './bus.ts';
import { ITEM_STATUSES, ITEM_TEMPLATES, PROJECT_KEY, REPO_NAME, TIERS, isCostGate, type Config, type Direction, type FactoryEvent, type Gate, type GateActionView, type GateDecision, type GateDocument, type GateView, type GateWithPr, type MachineConfig, type Repository, type RepositoryHealth } from '../shared/types.ts';
import { GATE_ACTIONS, consequenceOf, gateClass, takenAction, type GateAction, type GateLive } from '../shared/gate-actions.ts';

/** A registered repository while the daemon serves it (D-175): its checkout, its main worktree in the state directory, and the user config ⊕ its own. */
export interface ServedRepository { root: string; mainDir: string; config: Config }
/** The daemon's repositories (the engine in production). */
export interface Repositories {
  /** Undefined for no repository, an unknown one, or one that is down. */
  repository(repositoryId: number | null): ServedRepository | undefined;
  repositories(): RepositoryHealth[];
  /** Builds the repository's context, then commits its row; throws a ConflictError for a clash, else why it cannot be served. */
  addRepository(r: { name: string; path: string }): Promise<Repository>;
  /** Drops the context of a repository whose row is gone. */
  removeRepository(name: string): void;
}

class BadRequest extends Error {}
class TooLarge extends Error {}

type Body = Record<string, unknown>;
type Ctx = { req: http.IncomingMessage; res: http.ServerResponse; m: RegExpMatchArray; q: URLSearchParams; body: () => Promise<Body> };
type Route = { method: string; pattern: RegExp; handler: (c: Ctx) => unknown };

const MAX_BODY = 1 << 20;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.map': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

// D-100: HTML answers cannot be framed, so no page can click the gate buttons through an iframe.
const FRAME_CSP = { 'Content-Security-Policy': "frame-ancestors 'none'" };

// ── hand validation ──
const bad = (msg: string): never => { throw new BadRequest(msg); };
function opt(b: Body, k: string, ok: (v: unknown) => boolean, what: string, nullable = false): void {
  const v = b[k];
  if (v === undefined || (nullable && v === null)) return;
  if (!ok(v)) bad(`${k} must be ${what}`);
}
const isStr = (v: unknown) => typeof v === 'string';
const isInt = (v: unknown) => Number.isInteger(v);
const isIn = (xs: readonly string[]) => (v: unknown) => xs.includes(v as string);
const isArr = (each: (v: unknown) => boolean) => (v: unknown) => Array.isArray(v) && v.every(each);

function itemFields(b: Body): void {
  if (!isStr(b.title) || !b.title) bad('title is required');
  opt(b, 'type', isStr, 'a string');
  opt(b, 'body', isStr, 'a string');
  opt(b, 'spec_path', isStr, 'a string', true);
  opt(b, 'tier', isIn(TIERS), TIERS.join('|'), true);
  opt(b, 'test_cmd', isStr, 'a string', true);
  opt(b, 'priority', isInt, 'an integer');
  opt(b, 'template', isIn(ITEM_TEMPLATES), ITEM_TEMPLATES.join('|'));
  opt(b, 'status', isIn(ITEM_STATUSES), ITEM_STATUSES.join('|'));
  opt(b, 'source_ref', isStr, 'a string', true);
  opt(b, 'project_key', isStr, 'a string', true);
  opt(b, 'base_branch', isBranchName, 'a branch name', true);
  opt(b, 'repository', isStr, 'a repository name', true);
}
/** A body's `repository` (a registered name) as the store's `repository_id`; an unknown name is a 404. Null or absent is left to inheritance. */
function withRepositoryId(store: Store, b: Body): Body {
  const { repository, ...rest } = b;
  return repository === undefined ? rest : { ...rest, repository_id: repository === null ? null : store.getRepositoryByName(repository as string).id };
}
/** Starting (D-175): a queued leaf lands in a repository, so it needs one; a container may have none. Throws a 400 naming the item, so a caller's transaction rolls back. */
function requireRepository(store: Store, ids: number[]): void {
  for (const id of ids) {
    const it = store.getItem(id);
    if (it.status === 'queued' && it.repository_id === null && !store.getChildren(id).length) {
      bad(`item #${id} ${it.title} has no repository; set one with factory repo ${id} --name NAME`);
    }
  }
}
function intParam(q: URLSearchParams, k: string): number | undefined {
  const v = q.get(k);
  if (v === null || v === '') return undefined;
  if (!/^\d+$/.test(v)) bad(`${k} must be an integer`);
  return Number(v);
}

async function readBytes(req: http.IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    n += c.length;
    if (n > max) throw new TooLarge(`body exceeds ${max >> 20} MiB`);
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
async function readBody(req: http.IncomingMessage): Promise<Body> {
  const data = await readBytes(req, MAX_BODY);
  let v: unknown;
  try { v = data.length ? JSON.parse(data.toString('utf8')) : {}; } catch { bad('invalid JSON'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) bad('body must be a JSON object');
  return v as Body;
}

function send(res: http.ServerResponse, status: number, v: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(v));
}
function sendMarkdown(res: http.ServerResponse, md: string): void {
  res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
  res.end(md);
}
const sendErr = (res: http.ServerResponse, status: number, code: string, message: string) =>
  send(res, status, { error: { code, message } });

/** Mutation guard: a content type a cross-site <form> cannot send (JSON, or raw bytes for a PUT, which carries a file) and same-origin when a browser sends Origin (the CLI sends none). */
function guardMutation(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const origin = req.headers.origin, port = req.socket.localPort;
  // URL.origin drops the default port, as browsers do in the Origin header (port 80 sends none).
  if (origin !== undefined && !['127.0.0.1', 'localhost'].some((h) => new URL(`http://${h}:${port}`).origin === origin)) {
    sendErr(res, 403, 'forbidden_origin', `origin ${origin} is not this daemon`);
    return false;
  }
  const type = req.method === 'PUT' ? 'application/octet-stream' : 'application/json';
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== type) {
    sendErr(res, 415, 'unsupported_media_type', `Content-Type must be ${type}`);
    return false;
  }
  return true;
}

/** D-119: the decision must be in the gate's Gate actions row, with a non-blank note where that row requires one. A gate outside the table takes approve and reject. */
function checkAction(store: Store, gateId: number, decision: GateDecision, note: string | undefined): void {
  const gate = store.getGate(gateId);
  const cls = gateClass(gate, store.getRun(gate.run_id).template);
  const actions: Pick<GateAction, 'decision' | 'noteRequired'>[] = cls ? Object.values(GATE_ACTIONS[cls]) : [{ decision: 'approve', noteRequired: false }, { decision: 'reject', noteRequired: false }];
  const a = actions.find((x) => x.decision === decision);
  if (!a) bad(`${decision} does not apply to ${cls ? `a ${cls} gate` : 'this gate'}; allowed: ${actions.map((x) => x.decision).join(', ')}`);
  if (a!.noteRequired && !note?.trim()) bad(`${decision} on a ${cls} gate needs a note`);
}

/** Why override is refused, or undefined if allowed: only on review-budget gates, and only if the run's latest test passed on exactly the commit the run branch points at. */
function overrideReason(store: Store, root: string | undefined, gateId: number): string | undefined {
  const gate = store.getGate(gateId);
  if (gate.kind !== 'failure') return 'override applies to failure gates only';
  const run = store.getRun(gate.run_id);
  if (isCostGate(gate)) return 'override does not apply to cost gates: there is no review judgment to override';
  if (gate.node !== 'review') return `override applies to review-budget gates only, not ${gate.node}`;
  const sha = testedSha(store.listNodeRuns(run.id));
  if (!sha) return 'override needs a passing latest test with a recorded head_sha';
  if (root === undefined) return `the run's repository is not being served, so its branch ${run.branch} cannot be checked`;
  let tip: string | undefined;
  try { tip = git(root, ['rev-parse', '--verify', `refs/heads/${run.branch}`]); } catch { /* branch missing */ }
  if (tip !== sha) return `branch ${run.branch} is at ${tip ?? 'nothing'}, not the tested commit ${sha}`;
}

/**
 * D-179, D-193: an Accept gate's folder at the commit its round checked, every regular file with its size and blob. The gate's round is the iteration
 * of its row (`accept_gate`, or `research_gate` before D-193; one gate per row, both in order). Undefined for another gate, or when the commit is gone from this clone.
 */
function acceptFolder(store: Store, root: string | undefined, g: Gate): { dir: string; head_sha: string; files: { path: string; size: number; blob: string }[] } | undefined {
  if (gateClass(g) !== 'accept' || root === undefined) return undefined;
  const k = store.listRunGates(g.run_id).filter((x) => x.node === g.node).findIndex((x) => x.id === g.id);
  const rows = store.listNodeRuns(g.run_id);
  const row = rows.filter((n) => n.node === g.node)[k];
  if (!row) return undefined;
  const { head_sha, dir } = checkedFolder(rows, row.iteration, store.getItem(store.getRun(g.run_id).item_id));
  if (!head_sha) return undefined;
  let tree: string;
  try { tree = git(root, ['ls-tree', '-r', '-l', '-z', head_sha, '--', `:(literal)${dir}/`], { raw: true, maxBuffer: 64 << 20 }); } catch { return undefined; }
  const files = tree.split('\0').flatMap((e) => {
    const m = /^100\d{3} blob ([0-9a-f]+) +(\d+)\t([\s\S]*)$/.exec(e);
    return m ? [{ path: m[3].slice(dir.length + 1), size: Number(m[2]), blob: m[1] }] : [];
  });
  return { dir, head_sha, files };
}

/** The `document` of an Accept gate's view: README.md's text and the other files. */
function gateDocument(store: Store, root: string | undefined, g: Gate): GateDocument | undefined {
  const f = acceptFolder(store, root, g);
  if (!f || root === undefined) return undefined;
  const readme = f.files.find((x) => x.path === 'README.md');
  const text = readme && readme.size <= MAX_README ? gitBlob(root, readme.blob, MAX_README)?.toString('utf8') ?? null : null;
  return { dir: f.dir, head_sha: f.head_sha, readme: text, files: f.files.filter((x) => x !== readme).map(({ path, size }) => ({ path, size })) };
}

/** The file name of a gate folder URL. */
function fileName(encoded: string): string {
  let name = '';
  try { name = decodeURIComponent(encoded); } catch { /* malformed: not a name */ }
  return isFileName(name) ? name : bad('the file name must be a plain name of at most 200 bytes, without a path or a leading dot');
}

const DIRECTIONS: readonly Direction[] = ['forward', 'back', 'stop'];
/** A gate outside the Gate actions table (no class): forward approves, stop rejects, no back. */
const CLASSLESS_DECISIONS: Partial<Record<Direction, GateDecision>> = { forward: 'approve', stop: 'reject' };

/** The stored decision a direction maps to on this gate (D-119), or a 400 naming the directions it does have. */
function decisionFor(store: Store, gate: Gate, direction: Direction): GateDecision {
  const cls = gateClass(gate, store.getRun(gate.run_id).template);
  const d = cls ? GATE_ACTIONS[cls][direction]?.decision : CLASSLESS_DECISIONS[direction];
  if (d) return d;
  const have = cls ? Object.entries(GATE_ACTIONS[cls]).map(([k, a]) => `${k} (${a.label})`) : Object.keys(CLASSLESS_DECISIONS);
  return bad(`${direction} does not apply to ${cls ? `a ${cls} gate` : 'this gate'}; available actions: ${have.join(', ')}`);
}

/** An approve on an open learn gate must resolve every proposal's route from the note (D-130a). */
function checkLearn(store: Store, gateId: number, note: string | undefined): void {
  const gate = store.getGate(gateId);
  if (gate.kind !== 'learn' || gate.closed_at !== null) return; // a closed gate is decideGate's 409
  const rows = store.listNodeRuns(gate.run_id);
  const { proposals } = learnOf(rows);
  checkProjects(store, proposals, resolveRoutes(proposals, note ?? null, challengeOf(rows)));
}

/** `repos`: undefined until the engine exists (the server binds the port first, as the instance lock). */
/** `stateDir`: the state directory, which holds the gate-artifact store (`artifacts/`, D-112) and the items' kept outputs (`outputs/`, D-191). */
export function createApiServer(opts: { store: Store; bus: Bus; uiDir: string; stateDir: string; maxParallel: number; config: MachineConfig; repos: () => Repositories | undefined }): http.Server {
  const { store, bus, stateDir, config } = opts;
  const artifactsDir = join(stateDir, 'artifacts');
  const uiDir = resolve(opts.uiDir);
  const repos = () => opts.repos() ?? bad('the daemon is still starting; try again');
  /** The checkout of a run's repository (gate documents and files, override checks), undefined when it is not served. */
  const runRoot = (runId: number) => opts.repos()?.repository(store.getRun(runId).repository_id)?.root;

  /** An open gate gets its `actions`, a closed one what it `taken` (Gate actions, section 5). Live values come from the engine's own helpers. */
  const gateView = (gate: GateWithPr): GateView => {
    const document = gateDocument(store, runRoot(gate.run_id), gate);
    const g: GateView = document ? { ...gate, document } : gate;
    if (g.closed_at !== null) { const taken = takenAction(g); return taken ? { ...g, taken } : g; }
    const cls = gateClass(g, store.getRun(g.run_id).template);
    if (!cls) return { ...g, actions: [] };
    const live: GateLive = {};
    if (cls !== 'plan' && cls !== 'learn' && cls !== 'decision' && cls !== 'design' && cls !== 'human' && cls !== 'merge_external' && cls !== 'feature') {
      const i = stepInput(store, config, store.getRun(g.run_id));
      if (cls === 'cost') {
        live.spend = i.itemCost;
        live.cap = itemCap({ ...i, approvedSpend: Math.max(i.approvedSpend, costGateSpend(g)) });
      } else {
        const { failed, limit } = buildBudget(i, cls === 'build_budget' ? 1 : 0); // Rework on a build-budget gate adds one full budget
        live.attempts = Math.max(0, limit - failed);
      }
    }
    // D-195: the branch Create children lands on when the gate names none, for the card's field; unknown while the repository is not served.
    let landing: GateView['landing'];
    if (cls === 'plan') {
      const run = store.getRun(g.run_id);
      const repoBase = opts.repos()?.repository(run.repository_id)?.config.git.baseBranch;
      const branch = repoBase === undefined ? undefined : defaultLanding(store, run.item_id, store.listNodeRuns(run.id), repoBase);
      if (branch !== undefined) landing = { branch };
    }
    const reason = cls === 'review_budget' ? overrideReason(store, runRoot(g.run_id), g.id) : undefined;
    const actions = (Object.entries(GATE_ACTIONS[cls]) as [Direction, GateAction][]).map(([direction, a]): GateActionView => ({
      direction, label: a.label, decision: a.decision,
      ...(direction === 'forward' && reason ? { eligible: false, reason } : { eligible: true }),
      consequence: consequenceOf(cls, direction, live), note: a.note, noteRequired: a.noteRequired,
    }));
    return landing ? { ...g, actions, landing } : { ...g, actions };
  };

  const routes: Route[] = [
    { method: 'GET', pattern: /^\/api\/health$/, handler: () => ({ ok: true, pid: process.pid, schemaVersion: MIGRATIONS.length, maxParallel: opts.maxParallel, repositories: opts.repos()?.repositories() ?? [] }) },
    { method: 'GET', pattern: /^\/api\/projects$/, handler: () => store.listProjects() },
    {
      method: 'POST', pattern: /^\/api\/projects$/, handler: async ({ body }) => {
        const b = await body();
        if (!isStr(b.key) || !PROJECT_KEY.test(b.key)) bad(`key must match ${PROJECT_KEY.source}`);
        if (!isStr(b.name) || !b.name) bad('name is required');
        opt(b, 'description', isStr, 'a string');
        return store.createProject(b as never);
      },
    },
    { method: 'GET', pattern: /^\/api\/repositories$/, handler: () => store.listRepositories() },
    {
      method: 'POST', pattern: /^\/api\/repositories$/, handler: async ({ body }) => {
        const b = await body();
        if (!isStr(b.path) || !isAbsolute(b.path as string)) bad('path must be an absolute path');
        opt(b, 'name', isStr, 'a string');
        let path: string;
        try {
          path = realpathSync(b.path as string);
          // a bare repository has no main worktree, though `git worktree list` names its directory first
          if (!isMainWorktree(path)) throw new Error('not the main worktree');
        } catch { return bad(`${b.path} is not the main worktree of a git repository`); }
        const name = (b.name as string | undefined) ?? basename(path);
        if (!REPO_NAME.test(name)) bad(`name must match ${REPO_NAME.source}`);
        // Served before it is registered (D-175): a repository whose config, ignore rules or main worktree fail is refused with the reason.
        try { return await repos().addRepository({ name, path }); } catch (e) {
          if (e instanceof ConflictError || e instanceof BadRequest) throw e;
          return bad(`cannot serve ${path}: ${(e as Error).message}`);
        }
      },
    },
    { method: 'DELETE', pattern: /^\/api\/repositories\/([^/]+)$/, handler: ({ m }) => {
        let name: string;
        try { name = decodeURIComponent(m[1]); } catch { return bad('malformed repository name'); }
        const r = repos();
        store.deleteRepository(name);
        r.removeRepository(name);
        return { ok: true };
      } },
    {
      method: 'GET', pattern: /^\/api\/items$/, handler: ({ q }) => {
        const status = q.get('status') || undefined;
        if (status !== undefined && !isIn(ITEM_STATUSES)(status)) bad(`unknown status ${status}`);
        return store.listItems({ status: status as never, parent_id: intParam(q, 'parent'), type: q.get('type') || undefined, repository: q.get('repository') || undefined });
      },
    },
    { method: 'GET', pattern: /^\/api\/items\/(\d+)$/, handler: ({ m }) => {
        const d = store.getItemDetail(Number(m[1]));
        const set = store.baseBranchOf(d.item.id);
        const r = opts.repos()?.repository(d.item.repository_id);
        const branch = set ?? r?.config.git.baseBranch; // unknown for an item whose repository is not served
        const base = branch === undefined ? {} : { base: { branch, from: d.item.base_branch ? 'own' : set ? 'inherited' : 'repository' } };
        return { ...d, outputs: itemOutputs(stateDir, r?.mainDir, d.item.id), ...base };
      } },
    { method: 'GET', pattern: /^\/api\/items\/(\d+)\/brief$/, handler: ({ m }) => renderBrief(store, Number(m[1])) },
    {
      method: 'POST', pattern: /^\/api\/items$/, handler: async ({ body }) => {
        const b = await body();
        itemFields(b);
        opt(b, 'parent_id', isInt, 'an integer', true);
        opt(b, 'depends_on', isArr(isInt), 'an array of integers');
        return store.atomic(() => {
          const item = store.createItem(withRepositoryId(store, b) as never);
          requireRepository(store, [item.id]);
          return item;
        });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/items\/batch$/, handler: async ({ body }) => {
        const b = await body();
        if (!Array.isArray(b.items)) bad('items must be an array');
        for (const it of b.items as unknown[]) {
          if (!it || typeof it !== 'object' || Array.isArray(it)) bad('each item must be an object');
          const o = it as Body;
          if (!isStr(o.ref) || !o.ref) bad('each item needs a ref');
          itemFields(o);
          opt(o, 'parent_ref', isStr, 'a string');
          opt(o, 'depends_on_refs', isArr(isStr), 'an array of strings');
        }
        return store.atomic(() => {
          const r = store.createItemsBatch((b.items as Body[]).map((it) => withRepositoryId(store, it)) as never);
          requireRepository(store, r.created.map((ref) => r.ids[ref]));
          return r;
        });
      },
    },
    {
      method: 'PATCH', pattern: /^\/api\/items\/(\d+)$/, handler: async ({ m, body }) => {
        const { status, from, ...rest } = await body();
        const itemId = Number(m[1]);
        opt({ title: rest.title }, 'title', (v) => isStr(v) && v !== '', 'a non-empty string');
        opt(rest, 'body', isStr, 'a string');
        opt(rest, 'tier', isIn(TIERS), TIERS.join('|'), true);
        opt(rest, 'test_cmd', isStr, 'a string', true);
        opt(rest, 'priority', isInt, 'an integer');
        opt(rest, 'template', isIn(ITEM_TEMPLATES), ITEM_TEMPLATES.join('|'));
        opt(rest, 'project_key', isStr, 'a string', true);
        opt(rest, 'base_branch', isBranchName, 'a branch name', true);
        opt(rest, 'repository', isStr, 'a repository name', true);
        const unknown = Object.keys(rest).filter((k) => !['title', 'body', 'tier', 'test_cmd', 'priority', 'template', 'project_key', 'base_branch', 'repository'].includes(k));
        if (unknown.length) bad(`unknown fields: ${unknown.join(', ')}`);
        if (status !== undefined) {
          if (!isIn(ITEM_STATUSES)(status)) bad(`unknown status ${String(status)}`);
          if (!isIn(ITEM_STATUSES)(from)) bad('status change requires a valid from');
        }
        const patch = withRepositoryId(store, rest);
        // One transaction: a refused status change (or a leaf that cannot start) leaves the other fields as they were.
        return store.atomic(() => {
          let item = Object.keys(patch).length ? store.updateItem(itemId, patch) : store.getItem(itemId);
          if (status !== undefined) item = store.transitionItem(itemId, from as never, status as never);
          requireRepository(store, [itemId]);
          return item;
        });
      },
    },
    {
      method: 'POST', pattern: /^\/api\/items\/(\d+)\/deps$/, handler: async ({ m, body }) => {
        const b = await body();
        if (!isInt(b.depends_on)) bad('depends_on must be an integer');
        const itemId = Number(m[1]);
        store.getItem(itemId);
        store.getItem(b.depends_on as number);
        store.addDep(itemId, b.depends_on as number);
        return { ok: true };
      },
    },
    {
      method: 'DELETE', pattern: /^\/api\/items\/(\d+)\/deps\/(\d+)$/, handler: ({ m }) => {
        store.removeDep(Number(m[1]), Number(m[2]));
        return { ok: true };
      },
    },
    { method: 'GET', pattern: /^\/api\/runs$/, handler: ({ q }) => store.listRuns({ item_id: intParam(q, 'item') }) },
    { method: 'GET', pattern: /^\/api\/runs\/active$/, handler: () => store.listActiveRuns() },
    {
      method: 'GET', pattern: /^\/api\/runs\/(\d+)$/, handler: ({ m }) => {
        const run = store.getRun(Number(m[1]));
        return { run, node_runs: store.listNodeRuns(run.id), gates: store.listGates({ run_id: run.id }).map(gateView) };
      },
    },
    { method: 'GET', pattern: /^\/api\/gates$/, handler: ({ q }) => store.listGates({ open: q.get('open') === '1' }).map(gateView) },
    {
      method: 'POST', pattern: /^\/api\/gates\/(\d+)\/decision$/, handler: async ({ m, body }) => {
        const b = await body();
        const id = Number(m[1]);
        opt(b, 'note', isStr, 'a string');
        opt(b, 'add_to_repo', (v) => typeof v === 'boolean', 'a boolean');
        opt(b, 'branch', isBranchName, 'a branch name such as feat/big-thing, or null for the base branch', true);
        if (b.action === undefined) bad('action is required: forward|back|stop');
        if (b.decision !== undefined) bad('the decision body was removed; send action only');
        if (!DIRECTIONS.includes(b.action as Direction)) bad(`action must be ${DIRECTIONS.join('|')}`);
        const decision = decisionFor(store, store.getGate(id), b.action as Direction);
        const note = b.note as string | undefined;
        checkAction(store, id, decision, note); // these checks run before decideGate's closed-gate 409
        if (decision === 'override') { const why = overrideReason(store, runRoot(store.getGate(id).run_id), id); if (why) bad(why); }
        if (decision === 'approve') checkLearn(store, id, note);
        // D-193, D-194: Add to the repository goes with the forward of an Accept or human gate only, and never with a run that opened a PR.
        const addToRepo = b.add_to_repo === true;
        if (addToRepo && (b.action !== 'forward' || !['accept', 'human'].includes(gateClass(store.getGate(id)) ?? ''))) bad('add_to_repo applies only to forward (Accept or Collect files) on an Accept or human gate');
        if (addToRepo && store.listNodeRuns(store.getGate(id).run_id).some((n) => n.node === 'pr')) bad('add_to_repo does not apply to a run that opened a PR');
        // D-195: Create children on a plan gate may name the branch the children land on, or null for each repository's base branch.
        if (b.branch !== undefined && (b.action !== 'forward' || gateClass(store.getGate(id)) !== 'plan')) bad('branch applies only to forward (Create children) on a plan gate');
        return store.decideGate(id, decision, note, addToRepo, b.branch as string | null | undefined);
      },
    },
    { method: 'GET', pattern: /^\/api\/gates\/(\d+)\/folder$/, handler: ({ m }) => readGateFolder(store, stateDir, Number(m[1])) },
    { method: 'PUT', pattern: /^\/api\/gates\/(\d+)\/folder\/([^/]+)$/, handler: async ({ req, m }) => { const name = fileName(m[2]); return writeGateFile(store, stateDir, Number(m[1]), name, await readBytes(req, MAX_FILE)); } },
    { method: 'DELETE', pattern: /^\/api\/gates\/(\d+)\/folder\/([^/]+)$/, handler: ({ m }) => removeGateFile(store, stateDir, Number(m[1]), fileName(m[2])) },
    { method: 'GET', pattern: /^\/api\/events$/, handler: ({ q }) => store.listEvents({ after: intParam(q, 'after'), limit: intParam(q, 'limit') }) },
  ];

  /** A regular blob file read through one fd, never following a symlink; undefined if absent (or not a regular file). */
  function readBlob(path: string): Buffer | undefined {
    let fd: number;
    try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) {
      if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return undefined;
      throw e;
    }
    try { return fstatSync(fd).isFile() ? readFileSync(fd) : undefined; } finally { closeSync(fd); }
  }

  /** D-179: a file of an Accept gate's folder, by its path in the folder, from the commit the gate shows. Images and video keep their type; anything else, HTML included, is plain text. */
  function serveGateFile(res: http.ServerResponse, id: number, path: string): void {
    const gate = store.getGate(id);
    const root = runRoot(gate.run_id);
    const f = acceptFolder(store, root, gate)?.files.find((x) => x.path === path);
    const data = f && root !== undefined && gitBlob(root, f.blob, MAX_FILE);
    if (!data) return sendErr(res, 404, 'not_found', `no file ${path} in this gate's folder on this clone`);
    const mime = artifactMime(path);
    res.writeHead(200, {
      'Content-Type': mime?.startsWith('image/') || mime?.startsWith('video/') ? mime : 'text/plain; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
    });
    res.end(data);
  }

  /** D-191: a listed regular file of an item's kept folder. Its type by extension (`application/octet-stream`, as a download, for any other); HTML and SVG are sandboxed. */
  function serveOutputFile(res: http.ServerResponse, id: number, path: string): void {
    const data = storedFile(stateDir, id, path);
    if (!data) return sendErr(res, 404, 'not_found', `no file ${path} in item ${id}'s kept outputs`);
    const mime = artifactMime(path);
    res.writeHead(200, {
      'Content-Type': mime ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `${mime ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(basename(path))}`,
      ...(mime === 'text/html' || mime === 'image/svg+xml' ? { 'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'" } : {}),
    });
    res.end(data);
  }

  /** D-112: bytes come only from blobs/<sha256> (hash from the row, validated); the CSP sandbox keeps staged HTML/SVG from reaching the daemon's origin. */
  function serveArtifact(res: http.ServerResponse, id: number): void {
    const a = store.getArtifact(id);
    const blobs = join(artifactsDir, 'blobs');
    let data: Buffer | undefined;
    try {
      data = /^[0-9a-f]{64}$/.test(a.sha256) && !symlinked(artifactsDir, blobs) ? readBlob(join(blobs, a.sha256)) : undefined; // a symlinked store root or blobs dir would serve files from outside the store
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e; // a store root that is a regular file holds no blob: a miss, not a 500
    }
    if (!data) return sendErr(res, 404, 'not_found', 'artifact not on this clone');
    res.writeHead(200, {
      'Content-Type': a.mime,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `inline; filename="${a.name}"`,
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Content-Security-Policy': a.mime === 'text/html'
        ? "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:"
        : "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
    });
    res.end(data);
  }

  function events(req: http.IncomingMessage, res: http.ServerResponse, q: URLSearchParams): void {
    const raw = req.headers['last-event-id'] ?? q.get('after');
    const after = raw != null && /^\d+$/.test(String(raw)) ? Number(raw) : undefined;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders();
    res.write('retry: 3000\n\n');

    let last = after ?? 0;
    let buffer: FactoryEvent[] | null = [];
    const frame = (e: FactoryEvent) => {
      if (e.seq <= last) return;
      last = e.seq;
      res.write(`id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    };
    const unsub = bus.subscribe((e) => (buffer ? buffer.push(e) : frame(e)));
    const unsubActivity = bus.subscribeActivity((a) => res.write(`event: activity\ndata: ${JSON.stringify(a)}\n\n`));
    if (after !== undefined) {
      for (let page = store.listEvents({ after: last }); page.length; page = store.listEvents({ after: last })) page.forEach(frame);
    }
    buffer.forEach(frame);
    buffer = null;

    const ping = setInterval(() => res.write(': ping\n\n'), 15_000);
    res.on('close', () => { unsub(); unsubActivity(); clearInterval(ping); });
  }

  function serveStatic(pathname: string, res: http.ServerResponse): void {
    let rel: string;
    try { rel = decodeURIComponent(pathname); } catch { return void res.writeHead(400).end(); }
    const file = resolve(join(uiDir, rel));
    if (file !== uiDir && !file.startsWith(uiDir + sep)) return void res.writeHead(403).end('Forbidden');
    const isFile = existsSync(file) && statSync(file).isFile();
    if (!isFile && extname(file)) return void res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
    const target = isFile ? file : join(uiDir, 'index.html');
    if (!existsSync(target)) {
      res.writeHead(200, { ...FRAME_CSP, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return void res.end(`<!doctype html><p>UI not built — run <code>npm run build:ui</code> in the factory package (expected at <code>${uiDir.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`)}</code>)</p>`);
    }
    const cache = target === join(uiDir, 'index.html') ? 'no-cache'
      : target.startsWith(join(uiDir, 'assets') + sep) ? 'max-age=31536000, immutable' : 'no-cache';
    res.writeHead(200, { 'Content-Type': MIME[extname(target)] ?? 'application/octet-stream', 'Cache-Control': cache, ...(extname(target) === '.html' ? FRAME_CSP : {}) });
    res.end(readFileSync(target));
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    try {
      if ((method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') && !guardMutation(req, res)) return;
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        const art = method === 'GET' ? url.pathname.match(/^\/api\/artifacts\/(\d+)$/) : null;
        if (art) return serveArtifact(res, Number(art[1]));
        const file = method === 'GET' ? url.pathname.match(/^\/api\/gates\/(\d+)\/files\/(.+)$/) : null;
        if (file) {
          let path: string;
          try { path = decodeURIComponent(file[2]); } catch { return sendErr(res, 400, 'bad_request', 'malformed file path'); }
          return serveGateFile(res, Number(file[1]), path);
        }
        const output = method === 'GET' ? url.pathname.match(/^\/api\/items\/(\d+)\/outputs\/(.+)$/) : null;
        if (output) {
          let path: string;
          try { path = decodeURIComponent(output[2]); } catch { return sendErr(res, 400, 'bad_request', 'malformed file path'); }
          return serveOutputFile(res, Number(output[1]), path);
        }
        for (const r of routes) {
          const m = r.method === method ? url.pathname.match(r.pattern) : null;
          if (!m) continue;
          const v = await r.handler({ req, res, m, q: url.searchParams, body: () => readBody(req) });
          return typeof v === 'string' ? sendMarkdown(res, v) : send(res, 200, v);
        }
        return sendErr(res, 404, 'not_found', `no route ${method} ${url.pathname}`);
      }
      if (method !== 'GET' && method !== 'HEAD') return sendErr(res, 404, 'not_found', `no route ${method} ${url.pathname}`);
      if (url.pathname === '/events') return events(req, res, url.searchParams);
      serveStatic(url.pathname, res);
    } catch (e) {
      if (res.headersSent) { res.destroy(); return; }
      if (e instanceof BadRequest) return sendErr(res, 400, 'bad_request', e.message);
      if (e instanceof RouteError) return sendErr(res, 400, e.code, e.message);
      if (e instanceof TooLarge) { res.setHeader('Connection', 'close'); return sendErr(res, 413, 'too_large', e.message); }
      if (e instanceof NotFoundError) return sendErr(res, 404, 'not_found', e.message);
      if (e instanceof ConflictError) return sendErr(res, 409, 'conflict', e.message);
      if (e instanceof CycleError) return sendErr(res, 409, 'cycle', e.message);
      console.error(e);
      sendErr(res, 500, 'internal', 'internal error');
    }
  });
}
