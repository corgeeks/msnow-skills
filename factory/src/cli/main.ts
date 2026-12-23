#!/usr/bin/env node
import { once } from 'node:events';
import { resolve } from 'node:path';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { isBranchName, loadUserConfig } from '../shared/config.ts';
import { installDirs, link, LinkRefused, unlink } from './link.ts';
import { mainWorktreeRoot, userConfigFile } from '../daemon/paths.ts';
import { ITEM_TEMPLATES, TIERS, type BatchItem, type BatchResult, type FactoryEvent, type Gate, type GateView, type GateWithPr, type ItemDetail, type ItemSummary, type MainHealth, type ProjectSummary, type Repository, type RepositoryHealth, type RunDetail, type WorkItem } from '../shared/types.ts';
import { takenAction } from '../shared/gate-actions.ts';
import { nodeLabel } from '../shared/node-labels.ts';
import { ApiError, createClient, DaemonUnreachableError, eventPages, latestSeq, retryTransient, type Client, type Frame } from './client.ts';
import { buildImportBatch } from './import.ts';
import { applyChanges, checkMachine, failed, formatChecks, formatRepo, inspectRepo, type Check, type RepoOptions } from './init.ts';
import { deriveStatus, statusSequence, type ReportedState, type StatusSnapshot } from './herdr-status.ts';

const USAGE = `usage: factory <command> [--port n]
       factory --version                 the installed version, or dev in a msnow-skills checkout

commands:
  daemon [--port n]                       run the daemon in the foreground
  upgrade [--version X.Y.Z]               install the newest published release (or that one); then restart the daemon
  link [checkout]                         run the factory on PATH from a msnow-skills checkout (default: the one this command runs from): no release, no upgrade
  unlink                                  go back to the newest installed release
  init [--json]                           set this machine up: check node, git, omp, gh, the user config and whether the daemon answers, from any directory
                                          (writes nothing; exit 1 if anything is missing). Then register repositories with repo add
  status [--repo NAME] [--json]           main health per repository, counts, active items, open gates, waiting items (--repo: that repository's only)
  show <id> [--json]                      item detail with runs and gates
  brief <id>                              markdown brief: item, children, runs, gates, latest plan proposal, last retro
  add --title T [--type task] [--parent id] [--project KEY] [--body B] [--spec path]
      [--tier heavy|standard|light] [--template change|plan|learn|research|decision|design|external] [--test-cmd c] [--depends-on 1,2] [--ready]
      [--base-branch B]                   build the item and its descendants from origin/B and merge them into B, not the repository's base branch
      [--repo NAME]                       the registered repository it lands in (default: the repository of this directory if registered, else none; with --parent, the parent's)
  edit <id> [--title T] [--body B | --body-file PATH]
                                          change a draft or ready item's title or body (also on its page in the UI)
  base <id> --branch B | --none           set or clear an existing item's base branch (its descendants follow; you create the branch and merge it yourself)
  project add KEY --name N [--description D]
                                          create a project (KEY: A-Z then 1-9 of A-Z0-9)
  projects                                projects with item counts by status
  repo add [path...] [--name N] [--test-cmd C] [--architecture-doc PATH | --no-architecture-doc] [--base-branch B] [--dry-run [--json]]
                                          register repositories (default: this one). One without .factory/config.json gets one, git-ignored, from what is found in it:
                                          its test command, design doc and base branch main. A flag replaces what was found, or changes that key of an existing config;
                                          --name, --test-cmd and --architecture-doc take one repository. --dry-run prints checks and files, writes nothing.
                                          One that fails its checks is reported and skipped (exit 1); one already registered is fine
  repo list [--json]                      registered repositories: name, path
  repo remove <name>                      unregister a repository; refused while it has an item that is not done or cancelled
  repo <id> --name N | --none             set or clear an item's repository (only while it is draft or ready; a leaf needs one to start)
  move <id> --project KEY | --none        put an item in a project, move it to another, or take it out of any; only that item moves (its children keep theirs)
  undep <id> <depends-on-id>              remove a dependency
  import <prd-dir> [--repo NAME] [--dry-run]
                                          import a PRD directory (--repo: as for add, for the whole batch)
  start <id...> | --all                   queue ready leaves (ready -> queued)
  forward <gate-id> [--note N] [--add-to-repo] [--branch B | --base]
                                          accept the gate and move on (merge, accept, collect files, open the PR as-is, keep spending, create children);
                                          --add-to-repo: on an Accept or human gate, also queue a change that commits the kept folder to the repository;
                                          --branch B: on a plan gate, the children land on B, created and pushed where missing (default: the gate's proposal);
                                          --base: on a plan gate, each child lands on its repository's base branch
  back <gate-id> [--note N]               do more work on the item (request changes, revise, rework, re-plan; a note is required on merge, Accept and plan gates)
  stop <gate-id> [--note N]               cancel the item
                                          which of the three a gate offers, and what each does: factory status
  watch [id...] [--repo NAME] [--activity] [--json] [--report-status]
                                          follow events live (of the items and their descendants, or all); --repo: only items in that repository, and its main.red/main.green;
                                          Ctrl-C exits 0; --report-status shows the scope's status in herdr (on a terminal)
  wait <id> [--timeout sec]               block until the item (or a descendant) needs you or is finished

exit codes: 0 ok (wait: item done), 1 API or import error, 2 daemon unreachable, 64 usage;
  wait only: 3 a gate is open, 4 timeout, 5 item cancelled

If \`factory\` is not on PATH: bash <software-factory skill>/scripts/install-factory.sh, or from a checkout node <factory-checkout>/factory/src/cli/main.ts <command>
`;

class UsageError extends Error {}

const out = (s: string) => void process.stdout.write(s + '\n');
const branchArg = (b: unknown, flag: string): string | undefined => {
  if (b === undefined) return undefined;
  if (!isBranchName(b)) throw new UsageError(`${flag} must be a branch name such as feat/big-thing`);
  return b;
};
const err = (s: string) => void process.stderr.write(s + '\n');

type Opts = NonNullable<ParseArgsConfig['options']>;
const COMMANDS: Record<string, Opts> = {
  daemon: {},
  init: { json: { type: 'boolean' } },
  status: { json: { type: 'boolean' }, repo: { type: 'string' } },
  show: { json: { type: 'boolean' } },
  brief: {},
  add: {
    title: { type: 'string' }, type: { type: 'string' }, parent: { type: 'string' }, body: { type: 'string' },
    spec: { type: 'string' }, tier: { type: 'string' }, template: { type: 'string' }, 'test-cmd': { type: 'string' },
    'depends-on': { type: 'string' }, ready: { type: 'boolean' }, project: { type: 'string' }, 'base-branch': { type: 'string' }, repo: { type: 'string' },
  },
  project: { name: { type: 'string' }, description: { type: 'string' } },
  projects: {},
  repo: {
    name: { type: 'string' }, json: { type: 'boolean' }, none: { type: 'boolean' },
    'test-cmd': { type: 'string' }, 'architecture-doc': { type: 'string' }, 'no-architecture-doc': { type: 'boolean' }, 'base-branch': { type: 'string' }, 'dry-run': { type: 'boolean' },
  },
  move: { project: { type: 'string' }, none: { type: 'boolean' } },
  base: { branch: { type: 'string' }, none: { type: 'boolean' } },
  edit: { title: { type: 'string' }, body: { type: 'string' }, 'body-file': { type: 'string' } },
  undep: {},
  import: { 'dry-run': { type: 'boolean' }, repo: { type: 'string' } },
  upgrade: { version: { type: 'string' } },
  start: { all: { type: 'boolean' } },
  forward: { note: { type: 'string' }, 'add-to-repo': { type: 'boolean' }, branch: { type: 'string' }, base: { type: 'boolean' } },
  back: { note: { type: 'string' } },
  link: {},
  unlink: {},
  stop: { note: { type: 'string' } },
  watch: { activity: { type: 'boolean' }, json: { type: 'boolean' }, 'report-status': { type: 'boolean' }, repo: { type: 'string' } },
  wait: { timeout: { type: 'string' } },
};

/** `#id`, plus the `KEY-n` label when the item belongs to a project. */
const ref = (i: Pick<WorkItem, 'id' | 'project_key' | 'project_seq'>) => `#${i.id}${i.project_key ? ` ${i.project_key}-${i.project_seq}` : ''}`;

function int(s: string | undefined, what: string): number {
  if (s === undefined || !/^\d+$/.test(s)) throw new UsageError(`${what} must be an integer`);
  return Number(s);
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') { process.stdout.write(USAGE); return 0; }
  if (cmd === '--version') { out(version()); return 0; }
  try {
    if (cmd === undefined || !Object.hasOwn(COMMANDS, cmd)) throw new UsageError(cmd === undefined ? 'missing command' : `unknown command ${cmd}`);
    let parsed;
    try {
      parsed = parseArgs({ args: rest, strict: true, allowPositionals: true, options: { port: { type: 'string' }, ...COMMANDS[cmd] } });
    } catch (e) { throw new UsageError((e as Error).message); }
    const pos = parsed.positionals;
    const v: Record<string, string | boolean | undefined> = parsed.values;
    const port = v.port !== undefined ? int(v.port as string, '--port') : undefined;
    if (port !== undefined && port > 65535) throw new UsageError('--port must be at most 65535'); // fetch rejects such a URL before connecting
    if (cmd === 'daemon') return await daemon(port);
    if (cmd === 'upgrade') return upgrade(v.version as string | undefined);
    if (cmd === 'init') return await init(v, port, pos);
    if (cmd === 'repo') return await repo(v, port, pos);
    const api = createClient(port ?? loadUserConfig(userConfigFile()).port);
    if (cmd === 'link' || cmd === 'unlink') {
      if (pos.length > (cmd === 'link' ? 1 : 0)) throw new UsageError(cmd === 'link' ? 'link takes at most one checkout path' : 'unlink takes no arguments');
      if (cmd === 'link' && !pos.length && version() !== 'dev') throw new UsageError('link needs the path of a msnow-skills checkout (this factory is an installed release, not a checkout)');
      try {
        // Without a path: the checkout this very command runs from, so `node <checkout>/factory/src/cli/main.ts link` links it.
        for (const l of cmd === 'link' ? link(pos[0] ?? fileURLToPath(new URL('../../..', import.meta.url)), installDirs()) : unlink(installDirs())) out(l);
        return 0;
      } catch (e) {
        if (!(e instanceof LinkRefused)) throw e;
        err(`factory: ${e.message}`);
        return 1;
      }
    }
    const one = (what: string) => {
      if (pos.length !== 1) throw new UsageError(`${cmd} takes exactly one ${what}`);
      return pos[0];
    };

    switch (cmd) {
      case 'status': return await status(api, v.json === true, v.repo as string | undefined, pos);
      case 'show': {
        const id = int(one('id'), 'id');
        const d: ItemDetail = await api.get(`/api/items/${id}`);
        const runs: RunDetail[] = [];
        for (const r of d.runs) runs.push(await api.get(`/api/runs/${r.id}`));
        if (v.json) { out(JSON.stringify({ ...d, runs })); return 0; }
        const it = d.item;
        out(`${ref(it)} ${it.type} ${it.title} [${it.status}]`);
        out(`  parent: ${it.parent_id ?? '-'}  tier: ${it.tier ?? '-'}  template: ${it.template}  priority: ${it.priority}  source: ${it.source_ref ?? '-'}`);
        out(`  closed: ${it.closed_at ?? '-'}  repository: ${it.repository ?? '-'}`);
        if (d.base && d.base.from !== 'repository') out(`  base branch: ${d.base.branch} (${d.base.from === 'own' ? 'set on this item' : 'from an ancestor'}); built from and merged into it, not the repository's base`);
        out(`  spent: $${runs.flatMap((r) => r.node_runs).reduce((sum, n) => sum + n.cost_usd, 0).toFixed(2)}`);
        if (it.spec_path) out(`  spec: ${it.spec_path}`);
        if (it.test_cmd) out(`  test: ${it.test_cmd}`);
        if (it.body) out(`  body: ${it.body.split('\n').join('\n        ')}`);
        const list = (label: string, xs: WorkItem[]) =>
          xs.length && out(`${label}:\n${xs.map((x) => `  ${ref(x)} ${x.title} [${x.status}]`).join('\n')}`);
        list('children', d.children); list('deps', d.deps); list('dependents', d.dependents);
        for (const { run, node_runs, gates } of runs) {
          out(`run #${run.id} ${run.status} attempt ${run.attempt}${run.pr_url ? ` ${run.pr_url}` : ''}`);
          for (const n of node_runs) out(`  ${nodeLabel(run.template, n.node)}#${n.iteration} ${n.status}${n.model ? ` ${n.model}` : ''}`);
          for (const g of gates.filter((g) => !g.closed_at)) {
            out(`  gate #${g.id} ${g.kind}: ${g.question}`);
            if (g.pr_url) out(`    pr: ${g.pr_url}`);
            printActions(g);
          }
        }
        return 0;
      }
      case 'brief': {
        const md = await api.text(`/api/items/${int(one('id'), 'id')}/brief`);
        process.stdout.write(md.endsWith('\n') ? md : md + '\n');
        return 0;
      }
      case 'add': {
        if (pos.length) throw new UsageError('add takes no positional arguments');
        if (typeof v.title !== 'string' || !v.title) throw new UsageError('add requires --title');
        if (v.tier !== undefined && !(TIERS as readonly unknown[]).includes(v.tier)) throw new UsageError(`--tier must be ${TIERS.join('|')}`);
        if (v.template !== undefined && !(ITEM_TEMPLATES as readonly unknown[]).includes(v.template)) throw new UsageError(`--template must be ${ITEM_TEMPLATES.join('|')}`);
        const deps = typeof v['depends-on'] === 'string' ? v['depends-on'].split(',').map((s) => int(s.trim(), '--depends-on')) : undefined;
        // A child with no --repo inherits its parent's; only a top-level item takes the repository of this directory.
        const repository = v.parent === undefined ? await repoName(api, v.repo) : (v.repo as string | undefined);
        const item = await api.post('/api/items', {
          title: v.title, type: v.type, body: v.body, spec_path: v.spec, tier: v.tier, template: v.template, test_cmd: v['test-cmd'],
          parent_id: v.parent === undefined ? undefined : int(v.parent as string, '--parent'),
          depends_on: deps, status: v.ready ? 'ready' : 'draft', project_key: v.project, base_branch: branchArg(v['base-branch'], '--base-branch'), repository,
        });
        out(String(item.id));
        return 0;
      }
      case 'project': {
        if (pos[0] !== 'add' || pos.length !== 2) throw new UsageError('usage: project add KEY --name N [--description D]');
        if (typeof v.name !== 'string' || !v.name) throw new UsageError('project add requires --name');
        const p = await api.post('/api/projects', { key: pos[1], name: v.name, description: v.description });
        out(p.key);
        return 0;
      }
      case 'projects': {
        if (pos.length) throw new UsageError('projects takes no positional arguments');
        const ps: ProjectSummary[] = await api.get('/api/projects');
        for (const p of ps) {
          const counts = Object.entries(p.counts).map(([k, n]) => `${k}: ${n}`).join('  ') || 'no items';
          out(`${p.key} ${p.name}  ${counts}`);
        }
        if (!ps.length) out('no projects');
        return 0;
      }
      case 'move': {
        if ((v.project === undefined) === (v.none !== true)) throw new UsageError('move takes exactly one of --project KEY or --none');
        const id = int(one('id'), 'id');
        const d: ItemDetail = await api.get(`/api/items/${id}`);
        const from = d.item;
        const to = v.project ?? null;
        const label = (i: Pick<WorkItem, 'project_key' | 'project_seq'>) => (i.project_key ? `${i.project_key}-${i.project_seq}` : 'no project');
        if (to === from.project_key) { out(`#${id} is already in ${label(from)}; unchanged`); return 0; }
        // a 200 whose body was cut yields null: the move happened, so read the label back instead of failing
        const moved: WorkItem | null = (await api.patch(`/api/items/${id}`, { project_key: to }))
          ?? (await api.get(`/api/items/${id}`).then((r: ItemDetail) => r.item, () => null));
        // a label is never reused: moving back later gives a new number, so say the old one is gone
        out(`#${id}: ${label(from)} -> ${moved ? label(moved) : `${to ?? 'no project'} (moved; the new label could not be read, see factory show ${id})`}${from.project_key ? ` (${label(from)} is retired, not reused)` : ''}`);
        if (d.children.length) out(`${d.children.length} children stay in their projects`);
        return 0;
      }
      case 'edit': {
        const id = int(one('id'), 'id');
        if (v.body !== undefined && v['body-file'] !== undefined) throw new UsageError('edit takes --body or --body-file, not both');
        if (v.title === undefined && v.body === undefined && v['body-file'] === undefined) throw new UsageError('edit takes --title T, --body B or --body-file PATH');
        if (v.title !== undefined && !(v.title as string).trim()) throw new UsageError('--title must not be empty');
        const body = v['body-file'] !== undefined ? readFileSync(v['body-file'] as string, 'utf8') : (v.body as string | undefined);
        const { item }: ItemDetail = await api.get(`/api/items/${id}`);
        // A run reads the title and body at every step, so text changes stop when work starts.
        if (item.status !== 'draft' && item.status !== 'ready') { err(`factory: #${id} is ${item.status}; an item's text can be edited only while it is draft or ready`); return 1; }
        await api.patch(`/api/items/${id}`, { ...(v.title !== undefined && { title: (v.title as string).trim() }), ...(body !== undefined && { body }) });
        out(`#${id}: ${[v.title !== undefined && 'title', body !== undefined && 'body'].filter(Boolean).join(' and ')} updated`);
        return 0;
      }
      case 'base': {
        if ((v.branch === undefined) === (v.none !== true)) throw new UsageError('base takes exactly one of --branch B or --none');
        const id = int(one('id'), 'id');
        const to = branchArg(v.branch, '--branch') ?? null;
        await api.patch(`/api/items/${id}`, { base_branch: to });
        out(to === null
          ? `#${id}: no base branch of its own; it and its descendants use an ancestor's, else the repository's`
          : `#${id}: it and its descendants are built from origin/${to} and merged into ${to} (runs already started keep their base)`);
        return 0;
      }
      case 'undep': {
        if (pos.length !== 2) throw new UsageError('undep takes <id> <depends-on-id>');
        const id = int(pos[0], 'id');
        const dep = int(pos[1], 'depends-on-id');
        await api.del(`/api/items/${id}/deps/${dep}`);
        out(`removed dep ${id} -> ${dep}`);
        return 0;
      }
      case 'import': {
        const dir = one('prd-dir');
        // Spec paths are relative to the repository the items land in, which is where a run reads them.
        const repository = v['dry-run'] ? undefined : await repoName(api, v.repo);
        const target = repository === undefined ? undefined : ((await api.get('/api/repositories')) as Repository[]).find((r) => r.name === repository);
        let items: BatchItem[];
        try { items = buildImportBatch(dir, target?.path ?? here() ?? process.cwd()); } catch (e) { err((e as Error).message); return 1; }
        if (v['dry-run']) { printTree(items); return 0; }
        const r: BatchResult = await api.post('/api/items/batch', { items: items.map((i) => ({ ...i, repository })) });
        out(`created ${r.created.length}, skipped ${r.skipped.length}`);
        return 0;
      }
      case 'start': return await start(api, v.all === true, pos);
      case 'forward': case 'back': case 'stop': {
        const id = int(one('gate-id'), 'gate-id');
        if (v.branch !== undefined && v.base === true) throw new UsageError('forward takes --branch B or --base, not both');
        const branch = v.base === true ? null : branchArg(v.branch, '--branch');
        const g: Gate = await api.post(`/api/gates/${id}/decision`, { action: cmd, note: v.note, add_to_repo: v['add-to-repo'], branch });
        const t = takenAction(g);
        out(`gate ${id}: ${t ? `${t.label} (${t.direction})` : cmd}`);
        return 0;
      }
      case 'watch': return await watch(api, pos.map((s) => int(s, 'id')), v.repo as string | undefined, v.activity === true, v.json === true, v['report-status'] === true);
      case 'wait': {
        const secs = v.timeout === undefined ? undefined : int(v.timeout as string, '--timeout');
        if (secs !== undefined && secs > MAX_TIMEOUT_SECS) throw new UsageError(`--timeout must be at most ${MAX_TIMEOUT_SECS}`);
        return await wait(api, int(one('id'), 'id'), secs);
      }
    }
    return 64;
  } catch (e) {
    if (e instanceof UsageError) { err(`factory: ${e.message}\n`); process.stderr.write(USAGE); return 64; }
    if (e instanceof ApiError) { err(`${e.code}: ${e.message}`); return 1; }
    if (e instanceof DaemonUnreachableError) { err(e.message); return 2; }
    throw e;
  }
}

/**
 * The items a command follows (the given ids and every descendant), their runs, and a snapshot of those items.
 * `visit` sees each item's detail as the snapshot arrives; a number it returns ends the snapshot there, as `early.code`.
 * Later items are placed by their creation frame's `parent_id` when that parent is already placed (or null), else by walking `parent_id` up
 * through `GET /api/items/:id`, so the order of creation events does not matter (a batch may emit a grandchild before its parent).
 * ponytail: a cached verdict goes stale if an item is re-parented.
 * Placing never waits on a request: an item whose parent is not yet placed has its events held and its ancestry looked up in the
 * background (retrying), so a stalled or failing lookup never delays an event already known to be in scope, however many stall at once.
 * Held events that turn out to be in scope come out of `frames` later, flagged `late`, possibly after newer events.
 */
async function resolveScope(api: Client, ids: number[], signal: AbortSignal, visit?: (d: ItemDetail) => Promise<number | undefined>) {
  const inScope = new Map<number, boolean>();
  const runs = new Map<number, number>(); // run id -> item id
  const items: WorkItem[] = []; // snapshot, roots first
  const early: { code?: number } = {};
  const walk = async (id: number): Promise<void> => {
    if (inScope.get(id)) return;
    inScope.set(id, true);
    const d: ItemDetail = await api.get(`/api/items/${id}`, signal);
    items.push(d.item);
    for (const r of d.runs) runs.set(r.id, id);
    early.code = await visit?.(d);
    for (const c of d.children) {
      if (early.code !== undefined) return;
      await walk(c.id);
    }
  };
  for (const id of ids) { if (early.code === undefined) await walk(id); }

  type Held = { n: number; f: Frame }; // n: arrival order
  const held = new Map<number, { parent: number | null | undefined; fs: Held[] }>(); // unplaced item -> its creation's parent and its frames, oldest first
  const heldRuns = new Map<number, number>(); // run id -> unplaced item whose run.created is held (its activity waits too)
  let arrived = 0;
  const ready: (Frame & { late: true })[] = []; // held frames released as in scope, not yet yielded
  let wake: (() => void) | undefined;
  let failure: { e: unknown } | undefined;
  /**
   * Re-reads the subtree before a terminal result: runs (a `run.created` can trail the terminal event of the same transaction) and children
   * (one transaction can finish a child, create another and open a gate on it; their frames may still be on the way).
   */
  const syncRuns = async () => {
    const queue = [...inScope].filter(([, v]) => v).map(([id]) => id);
    for (const id of queue) { // grows as new children are found
      const d: ItemDetail = await api.get(`/api/items/${id}`, signal);
      for (const r of d.runs) runs.set(r.id, id);
      for (const c of d.children) if (!inScope.get(c.id)) { inScope.set(c.id, true); queue.push(c.id); }
    }
  };
  const track = (e: FactoryEvent) => { if (e.type === 'run.created' && e.run_id !== null) runs.set(e.run_id, e.item_id!); };
  // Retries while the daemon is unreachable or failing; a 4xx ends the command like any other API error.
  const patient = (path: string) => retryTransient<ItemDetail>(() => api.get(path, signal), signal);
  // `parent` is the creation event's own parent_id: an item whose creation frame says it has none needs no lookup.
  const under = async (id: number, parent: number | null | undefined): Promise<boolean> => {
    const chain: number[] = []; // unresolved ancestors, nearest first
    let r: boolean | undefined;
    for (let cur: number | null = id; r === undefined;) {
      if (cur === null || chain.includes(cur)) r = false; // reached no watched root, or a parent cycle that never does
      else if (inScope.has(cur)) r = inScope.get(cur);
      else {
        chain.push(cur);
        cur = cur === id && parent !== undefined ? parent : (await patient(`/api/items/${cur}`)).item.parent_id;
      }
    }
    for (const c of chain) inScope.set(c, r);
    return r!;
  };
  // Releases the held items that can now be placed: by their own lookup, or by the parent named in their creation frame having been placed.
  // ponytail: held activity is unbounded while a lookup is pending; it ends with the lookup (or the command)
  const releaseHeld = () => {
    const rel: Held[] = [];
    for (let again = true; again;) {
      again = false;
      for (const [k, h] of held) {
        let v = inScope.get(k);
        if (v === undefined && typeof h.parent === 'number' && inScope.has(h.parent)) { v = inScope.get(h.parent)!; inScope.set(k, v); }
        if (v === undefined) continue;
        held.delete(k);
        for (const [r, i] of heldRuns) if (i === k) heldRuns.delete(r);
        if (v) rel.push(...h.fs);
        again = true;
      }
    }
    rel.sort((a, b) => a.n - b.n);
    for (const { f } of rel) { if (f.kind === 'event') track(f.event); ready.push({ ...f, late: true }); }
  };
  // ponytail: one background lookup per held creation; a daemon that stays down for a long time with many held items multiplies the retries
  const defer = (id: number, parent: number | null | undefined) => {
    void under(id, parent).then(releaseHeld, (e) => { if (!signal.aborted) failure = { e }; }).then(() => wake?.());
  };
  /** True when `e` belongs to the scope, false when not, undefined while its item's ancestry is unresolved (the event is held). */
  function admit(e: FactoryEvent): boolean | undefined {
    const id = e.item_id;
    if (id === null) return false;
    let v = inScope.get(id);
    if (v === undefined) {
      const h = held.get(id);
      if (h) {
        if (!h.fs.some((x) => x.f.kind === 'event' && x.f.event.seq === e.seq)) {
          h.fs.push({ n: arrived++, f: { kind: 'event', event: e } });
          if (e.type === 'run.created' && e.run_id !== null) heldRuns.set(e.run_id, id);
        }
        return undefined;
      }
      if (e.type !== 'item.created') return false; // an item never placed has no creation event in scope: no lookup, so an unrelated item's update costs nothing
      const p = e.data.parent_id;
      const parent = typeof p === 'number' || p === null ? p : undefined;
      v = parent === null ? false : parent === undefined ? undefined : inScope.get(parent); // no request: only a placed (or absent) parent decides now
      if (v === undefined) {
        held.set(id, { parent, fs: [{ n: arrived++, f: { kind: 'event', event: e } }] });
        defer(id, parent);
        return undefined;
      }
      inScope.set(id, v);
      releaseHeld(); // placing this item can place held children whose parent it is
    }
    if (v) track(e);
    return v;
  }
  /** Frames of `source` that belong to the scope (activity: runs in scope; events: placed items), and the item-less events `keep` accepts. */
  async function* frames(source: AsyncGenerator<Frame>, keep?: (e: FactoryEvent) => boolean): AsyncGenerator<Frame & { late?: true }> {
    let next: Promise<IteratorResult<Frame>> | undefined;
    try {
      for (;;) {
        if (failure) throw failure.e;
        if (ready.length) { yield ready.shift()!; continue; }
        next ??= source.next();
        const w = Promise.withResolvers<undefined>();
        wake = () => w.resolve(undefined);
        const r = await Promise.race([next, w.promise]);
        if (!r) continue; // a deferred lookup finished
        next = undefined;
        if (r.done) return;
        const f = r.value;
        if (f.kind === 'activity') {
          const k = heldRuns.get(f.activity.run_id);
          if (k !== undefined) held.get(k)!.fs.push({ n: arrived++, f });
          else if (runs.has(f.activity.run_id)) yield f;
          continue;
        }
        const v = admit(f.event);
        while (ready.length) yield ready.shift()!; // released ones are older
        if (v || (f.event.item_id === null && keep?.(f.event))) yield f;
      }
    } finally { void source.return(undefined).catch(() => {}); } // queued behind a pending read; the caller's abort ends it
  }
  /** Events released since the last call, tracked (their runs are in `runs`). */
  const take = () => ready.splice(0).flatMap((f) => (f.kind === 'event' ? [f.event] : []));
  return { runs, items, early, admit, frames, take, syncRuns };
}

/** One physical line: line breaks and terminal control characters become visible escapes. */
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => (c === '\n' ? '\\n' : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`));

function describe(e: FactoryEvent, node: string | null): string {
  const d = e.data as Record<string, any>;
  const parts: string[] = [];
  if (e.type === 'item.created' || e.type === 'project.created') parts.push(String(d.title ?? d.name));
  if (typeof d.status === 'string') parts.push(typeof d.from === 'string' ? `${d.from} -> ${d.status}` : d.status);
  if (e.type === 'gate.opened') parts.push(`gate #${d.id} ${d.kind}: ${d.question}`);
  if (e.type === 'gate.closed') parts.push(`gate #${d.id} ${d.decision}`);
  if (e.type === 'session.denied') parts.push(`${node} session refused ${d.tool}: ${d.reason}`);
  if (typeof d.pr_url === 'string') parts.push(d.pr_url);
  if (e.type === 'main.red' || e.type === 'main.green') parts.push(`${d.repository ?? '-'} ${d.sha ?? ''}`);
  if (e.type === 'branch.red' || e.type === 'branch.green') parts.push(`${d.repository} ${d.branch} ${d.sha}`);
  return parts.join(' ');
}

/** The reads behind `--report-status`, all plain GETs so the caller can retry them. `/api/runs` is every run: an open gate on a finished run still blocks. Every item is read: `deriveStatus` walks ancestors across repositories before it filters by one. */
async function statusSnapshot(api: Client, signal: AbortSignal): Promise<StatusSnapshot & { repositories: RepositoryHealth[] }> {
  const [health, items, runs, gates] = await Promise.all([
    api.get('/api/health', signal), api.get('/api/items', signal), api.get('/api/runs', signal), api.get('/api/gates?open=1', signal),
  ]);
  return { main: null, items, runs, gates, repositories: health.repositories };
}

/** Passes every frame through; `onMain` runs first for each main.red/main.green, which carry no item and so no scope. */
async function* seeMain(source: AsyncGenerator<Frame>, onMain: (e: FactoryEvent) => Promise<void>): AsyncGenerator<Frame> {
  for await (const f of source) {
    if (f.kind === 'event' && mainOf(f.event)) await onMain(f.event);
    yield f;
  }
}

/** The repository and main health a persisted `main.red`/`main.green` event records; undefined for any other event, or one from before D-175 (no repository). */
function mainOf(e: FactoryEvent): { repository: string; main: MainHealth } | undefined {
  const d = e.data as Record<string, unknown>;
  if (e.item_id !== null || (e.type !== 'main.red' && e.type !== 'main.green') || typeof d.repository !== 'string') return undefined;
  return { repository: d.repository, main: { sha: String(d.sha ?? ''), status: e.type === 'main.red' ? 'red' : 'green', checked_at: e.at } };
}

/** `--repo NAME` must name a registered repository: its health entry. */
async function repoHealth(api: Client, name: string, signal?: AbortSignal): Promise<RepositoryHealth> {
  const found = ((await api.get('/api/health', signal)).repositories as RepositoryHealth[]).find((r) => r.name === name);
  if (!found) throw new ApiError(404, 'not_found', `no repository named ${name}; see factory repo list`);
  return found;
}

/**
 * Frames of items in repository `name`, and its main.red/main.green; others are dropped. An item's repository is read once (`item.created`
 * carries it) and read again after an `item.updated` that changed it; an activity frame's run names its repository.
 */
async function* inRepository(api: Client, name: string, source: AsyncGenerator<Frame>, signal: AbortSignal): AsyncGenerator<Frame> {
  const items = new Map<number, string | null>();
  const runs = new Map<number, string | null>();
  for await (const f of source) {
    if (f.kind === 'activity') {
      const id = f.activity.run_id;
      if (!runs.has(id)) runs.set(id, (await retryTransient<RunDetail>(() => api.get(`/api/runs/${id}`, signal), signal)).run.repository);
      if (runs.get(id) === name) yield f;
      continue;
    }
    const e = f.event;
    if (e.item_id === null) { if (mainOf(e)?.repository === name) yield f; continue; }
    if (e.type === 'item.created') items.set(e.item_id, (e.data.repository as string | null | undefined) ?? null);
    else if (e.type === 'item.updated' && 'repository_id' in e.data) items.delete(e.item_id);
    if (!items.has(e.item_id)) items.set(e.item_id, (await retryTransient<ItemDetail>(() => api.get(`/api/items/${e.item_id}`, signal), signal)).item.repository);
    if (items.get(e.item_id) === name) yield f;
  }
}

/** Set by Ctrl-C in `watch`: its pending stdout write (an idle reader, a full pipe) would otherwise keep the process alive after `watch` returns 0. */
let interrupted = false;

/** Longest wait for a run's template before its event shows the stored node name (D-178). */
const LABEL_LOOKUP_MS = 2000;

async function watch(api: Client, ids: number[], repo: string | undefined, activity: boolean, json: boolean, reportStatus: boolean): Promise<number> {
  const ac = new AbortController();
  const stop = () => { interrupted = true; ac.abort(); };
  process.once('SIGINT', stop);
  // A full pipe stops frame reading (so neither live output nor a reconnect replay piles up in memory) until it drains; SIGINT ends the wait.
  const emit = async (s: string) => { if (!process.stdout.write(s + '\n')) await once(process.stdout, 'drain', { signal: ac.signal }); };
  try {
    if (repo !== undefined) await repoHealth(api, repo, ac.signal);
    const seq = await latestSeq(api, ac.signal);
    const scope = ids.length ? await resolveScope(api, ids, ac.signal) : undefined;
    const source = api.follow(seq, ac.signal);
    // herdr status only on a terminal: the OSC bytes would otherwise land in a pipe or file as text. Written only when the state changes.
    const herdr = reportStatus && process.stdout.isTTY === true;
    let reported: ReportedState | undefined;
    // Last known main per repository: a daemon that restarted answers `main: null` until a repository's first check, which must not clear a red.
    // While health is unknown the persisted main.red/main.green transition decides, so a green replayed after a restart still clears the error.
    // A red repository (the --repo one, else any) puts the scope in error.
    const mains = new Map<string, MainHealth>();
    const reportState = async (e?: FactoryEvent) => {
      const m = e && mainOf(e);
      if (m) mains.set(m.repository, m.main);
      const { repositories, ...snap } = await retryTransient(() => statusSnapshot(api, ac.signal), ac.signal);
      for (const name of mains.keys()) if (!repositories.some((r) => r.name === name)) mains.delete(name); // a removed repository's red is gone with it
      for (const r of repositories) if (r.main) mains.set(r.name, r.main);
      const seen = [...mains].filter(([name]) => repo === undefined || name === repo).map(([, h]) => h);
      const state = deriveStatus({ ...snap, main: seen.find((h) => h.status === 'red') ?? seen[0] ?? null }, ids, repo);
      if (state !== reported) { reported = state; process.stdout.write(statusSequence(state)); }
    };
    if (herdr) await reportState();
    // A scoped watch drops the item-less main events, but main health is part of the status: they refresh it and print nothing.
    const events = scope && herdr ? seeMain(source, reportState) : source;
    // A node's label is its run's template's (D-178). A watch can start after the run was created, so a template is fetched once and cached on success.
    // A failed or slow lookup (over LABEL_LOOKUP_MS) shows the stored name for that event only: the label never holds back or ends the stream.
    const templates = new Map<number, string>();
    const labelOf = async (runId: number | null, node: string | null): Promise<string | null> => {
      if (runId === null || node === null) return node;
      let template = templates.get(runId);
      if (template === undefined) {
        template = await api.get(`/api/runs/${runId}`, AbortSignal.any([ac.signal, AbortSignal.timeout(LABEL_LOOKUP_MS)])).then((d: RunDetail) => d.run.template, () => undefined);
        if (template === undefined) return node;
        templates.set(runId, template);
      }
      return nodeLabel(template, node);
    };
    // the scope drops events and activity of other items, and every item-less event but the --repo repository's main events
    const scoped = scope ? scope.frames(events, repo === undefined ? undefined : (e) => mainOf(e)?.repository === repo) : events;
    for await (const f of repo === undefined ? scoped : inRepository(api, repo, scoped, ac.signal)) {
      const time = (f.kind === 'event' ? f.event.at : f.activity.at).slice(11, 19);
      if (f.kind === 'event') {
        const e = f.event;
        const node = json ? e.node : await labelOf(e.run_id, e.node);
        await emit(json ? JSON.stringify(e) : oneLine([time, e.item_id === null ? '-' : `#${e.item_id}`, e.run_id === null ? '-' : `run ${e.run_id}`, node ?? '-', e.type, describe(e, node)].join(' ').trimEnd()));
        if (herdr) await reportState(e);
      } else if (activity) {
        const a = f.activity;
        const item = scope?.runs.get(a.run_id);
        await emit(json ? JSON.stringify({ type: 'activity', ...a }) : oneLine([time, item === undefined ? '-' : `#${item}`, `run ${a.run_id}`, await labelOf(a.run_id, a.node), 'activity', a.text].join(' ')));
      }
    }
    return 0;
  } catch (e) {
    if (ac.signal.aborted) return 0; // Ctrl-C during a request or a drain
    throw e;
  } finally { process.off('SIGINT', stop); ac.abort(); }
}

/** Longest `--timeout` in seconds that fits a Node timer (2^31-1 ms). */
const MAX_TIMEOUT_SECS = Math.floor(2147483647 / 1000);

async function wait(api: Client, id: number, secs: number | undefined): Promise<number> {
  const ac = new AbortController();
  const timer = secs === undefined ? undefined : setTimeout(() => ac.abort(), secs * 1000);
  const finished = (item: number, status: string) => { out(`#${item} ${status}`); return status === 'done' ? 0 : 5; };
  const gate = (g: GateWithPr, item: number) => {
    out(oneLine(`gate #${g.id} ${g.kind} on #${item}: ${g.question}`));
    if (g.recommendation) out(oneLine(`  recommendation: ${g.recommendation}`));
    if (g.pr_url) out(oneLine(`  pr: ${g.pr_url}`));
    return 3;
  };
  const terminal = (status: unknown): status is 'done' | 'cancelled' => status === 'done' || status === 'cancelled';
  try {
    // seq first, then the snapshot: anything that changes after the snapshot is also in the stream from seq
    let seen = await latestSeq(api, ac.signal); // events up to here are admitted
    const from = seen;
    // An open gate wins over a finished item (closing an item does not close its gates), so every result waits on this check.
    // It reads every run in scope, not just the one an event names: the reads are not atomic, and a closed gate on a run says nothing about its others.
    // Returns what to report (nothing is printed until a result is chosen), or undefined when the run has no open gate.
    const runGate = async (runId: number, item: number): Promise<(() => number) | undefined> => {
      const g = (await api.get(`/api/runs/${runId}`, ac.signal) as RunDetail).gates.find((g) => !g.closed_at);
      if (g) return () => gate(g, item);
    };
    // The snapshot checks each item's runs as that item arrives: a gate already open on the root is reported
    // without waiting for (or failing on) the requests for the rest of the tree.
    const scope = await resolveScope(api, [id], ac.signal, async (d) => {
      for (const r of d.runs) {
        const report = await runGate(r.id, d.item.id);
        if (report) return report();
      }
    });
    if (scope.early.code !== undefined) return scope.early.code;
    const st: { fin?: [number, string] } = {}; // first finished item seen
    const snap = scope.items.find((i) => terminal(i.status));
    if (snap) st.fin = [snap.id, snap.status];
    let pending = true; // gates must be (re)read: the snapshot, a gate.opened or the first finished item arrived since the last read
    /** Notes what an in-scope event means for the result. */
    const note = (e: FactoryEvent) => {
      if (e.type === 'gate.opened') pending = true;
      if (!st.fin && (e.type === 'item.updated' || e.type === 'item.created') && terminal(e.data.status)) { st.fin = [e.item_id!, e.data.status]; pending = true; }
    };
    const openGate = async (): Promise<(() => number) | undefined> => {
      for (const [runId, item] of scope.runs) {
        const report = await runGate(runId, item);
        if (report) return report;
      }
    };
    // Startup only. Admits the events up to a watermark (the log's head when the pass starts, so unrelated writes arriving meanwhile cannot hold
    // a result back, and no event older than the watermark is skipped), then reads the gates if one may have opened. A gate that is read open
    // is reported at once; `pending` (an in-scope gate.opened or the first finished item among the events replayed meanwhile) sends it round
    // again. An event whose ancestry cannot be resolved now is deferred by the scope and reaches the stream loop below as a late frame.
    const settle = async (): Promise<number | undefined> => {
      for (;;) {
        const mark = await latestSeq(api, ac.signal);
        for await (const page of eventPages(api, seen, mark, ac.signal)) {
          for (const e of page) {
            if (e.seq > mark) break; // the last page can run past the watermark; the next pass (or the stream) has those
            if (scope.admit(e)) note(e);
            seen = e.seq;
          }
        }
        // held children released while replaying (a parent's creation placed them) count before any result
        scope.take().forEach(note);
        if (!pending) return;
        pending = false;
        const report = await openGate();
        if (report) return report();
      }
    };
    // Known runs first: replaying events needs lookups of unrelated items, which must not delay a gate that is already open.
    const known = await openGate();
    const code = known ? known() : await settle();
    if (code !== undefined) return code;
    if (st.fin) return finished(st.fin[0], st.fin[1]);
    // From here on, reads retry while the stream keeps being consumed, each in its own task: one failing request (a closed gate's run
    // answering 503, `/api/events` down) cannot hide a result another read or a later frame produces. The first result wins and ends the stream.
    const res: { report?: () => number; failed?: { e: unknown } } = {}; // the first result chosen (printed once, after the stream ends) or failure
    const sc = new AbortController();
    const background = (read: () => Promise<(() => number) | undefined>) => {
      void retryTransient(read, ac.signal).then(
        (r) => { if (r && !res.report) { res.report = r; sc.abort(); } },
        (e) => { if (!ac.signal.aborted) { res.failed ??= { e }; sc.abort(); } }, // a 4xx ends the command; the timer's abort is not a failure
      );
    };
    let checked = false;
    const firstFin = () => st.fin;
    for await (const f of scope.frames(api.follow(from, AbortSignal.any([ac.signal, sc.signal])))) {
      if (f.kind !== 'event' || (!f.late && f.event.seq <= seen)) continue; // settled events are covered by a gate read
      const e = f.event;
      if (!f.late) seen = e.seq; // a late (deferred) event can be older than `seen`
      note(e);
      if (e.type === 'gate.opened' && e.run_id !== null) { // read the run it names at once; a gate already closed again reports nothing
        scope.runs.set(e.run_id, e.item_id!);
        const [run, item] = [e.run_id, e.item_id!];
        background(() => runGate(run, item));
      }
      const fin = firstFin(); // (not `st.fin`: the early return above narrows it to undefined)
      if (fin && !checked) { // a gate wins over the finished item: read every run first, including ones whose run.created has not arrived yet
        checked = true;
        const [item, status] = fin;
        background(async () => { await scope.syncRuns(); return (await openGate()) ?? (() => finished(item, status)); });
      }
    }
    if (res.report) return res.report(); // a result beats a failed read that raced it
    if (res.failed) throw res.failed.e;
    return timedOut();
  } catch (e) {
    if (ac.signal.aborted) return timedOut(); // only the timer aborts before the finally below
    throw e;
  } finally { clearTimeout(timer); ac.abort(); }
  function timedOut() { err(`timed out after ${secs}s`); return 4; }
}

/** One line per action an open gate offers (Gate actions, architecture.md section 5); an ineligible forward says why. */
function printActions(g: GateView): void {
  for (const a of g.actions ?? []) {
    out(a.eligible ? `    ${a.direction}  ${a.label}: ${a.consequence} (note → ${a.note})` : `    ${a.direction} unavailable: ${a.reason}`);
  }
}

async function status(api: Client, json: boolean, repo: string | undefined, pos: string[]): Promise<number> {
  if (pos.length) throw new UsageError('status takes no positional arguments');
  const repositories: RepositoryHealth[] = repo === undefined ? (await api.get('/api/health')).repositories : [await repoHealth(api, repo)];
  const items: ItemSummary[] = await api.get(`/api/items${repo === undefined ? '' : `?repository=${encodeURIComponent(repo)}`}`);
  const runItem = new Map<number, number>();
  let gates: GateView[] = await api.get('/api/gates?open=1');
  if (repo !== undefined) { // a gate belongs to its run's repository
    const runRepo = new Map<number, string | null>();
    for (const g of gates) {
      if (runRepo.has(g.run_id)) continue;
      const r = ((await api.get(`/api/runs/${g.run_id}`)) as RunDetail).run;
      runRepo.set(r.id, r.repository);
      runItem.set(r.id, r.item_id);
    }
    gates = gates.filter((g) => runRepo.get(g.run_id) === repo);
  }
  const counts: Record<string, number> = {};
  for (const i of items) counts[i.status] = (counts[i.status] ?? 0) + 1;
  const active = [];
  const templateOf = new Map<number, string>(); // text labels only: the JSON keeps the stored node names
  for (const i of items.filter((i) => i.status === 'active')) {
    const d: ItemDetail = await api.get(`/api/items/${i.id}`);
    const last = d.runs.reduce<ItemDetail['runs'][number] | null>((a, r) => (!a || r.id > a.id ? r : a), null);
    const rd: RunDetail | null = last ? await api.get(`/api/runs/${last.id}`) : null;
    if (last && rd) templateOf.set(last.id, rd.run.template);
    active.push({
      id: i.id, project_key: i.project_key, project_seq: i.project_seq, title: i.title, run_id: last?.id ?? null, pr_url: last?.pr_url ?? null,
      node: rd?.node_runs.find((n) => n.status === 'running')?.node ?? null,
    });
  }
  const waiting = items.filter((i) => i.status === 'queued' && i.open_deps > 0)
    .map((i) => ({ id: i.id, project_key: i.project_key, project_seq: i.project_seq, title: i.title, open_deps: i.open_deps }));
  if (json) { out(JSON.stringify({ repositories, counts, active, gates, waiting })); return 0; }
  for (const r of repositories) {
    out(`${r.name} main: ${r.main?.status ?? 'unchecked'}${r.error !== undefined ? ` (down: ${oneLine(r.error)})` : ''}`);
    for (const b of r.branches) out(`${r.name} ${b.branch}: ${b.status}`);
  }
  out(Object.entries(counts).map(([k, n]) => `${k}: ${n}`).join('  ') || 'no items');
  if (active.length) out('active:');
  for (const a of active) out(`  ${ref(a)} ${a.title} run ${a.run_id ?? '-'}${a.node ? ` node ${nodeLabel(templateOf.get(a.run_id!), a.node)}` : ''}${a.pr_url ? ` ${a.pr_url}` : ''}`);
  const byId = new Map(items.map((i) => [i.id, i]));
  if (gates.length) out('open gates:');
  for (const g of gates) {
    if (!runItem.has(g.run_id)) runItem.set(g.run_id, ((await api.get(`/api/runs/${g.run_id}`)) as RunDetail).run.item_id);
    const itemId = runItem.get(g.run_id)!;
    out(`  gate #${g.id} item ${byId.has(itemId) ? ref(byId.get(itemId)!) : `#${itemId}`} ${g.kind}: ${g.question}`);
    if (g.pr_url) out(`    pr: ${g.pr_url}`);
    printActions(g);
  }
  if (waiting.length) out('waiting on deps:');
  for (const w of waiting) out(`  ${ref(w)} ${w.title} (${w.open_deps} open)`);
  return 0;
}

async function start(api: Client, all: boolean, pos: string[]): Promise<number> {
  if (all === pos.length > 0) throw new UsageError('start takes ids or --all, not both');
  const ids = pos.map((p) => int(p, 'id'));
  const items: ItemSummary[] = await api.get('/api/items');
  const byId = new Map(items.map((i) => [i.id, i]));
  const kids = new Map<number, ItemSummary[]>();
  for (const i of items) if (i.parent_id !== null) kids.set(i.parent_id, [...(kids.get(i.parent_id) ?? []), i]);
  const leaves = (id: number): ItemSummary[] => {
    const ks = kids.get(id);
    return ks ? ks.flatMap((k) => leaves(k.id)) : [byId.get(id)!];
  };
  const targets = new Set<ItemSummary>();
  if (all) for (const i of items) { if (!kids.has(i.id) && i.status === 'ready') targets.add(i); }
  for (const id of ids) {
    const it = byId.get(id);
    if (!it) throw new ApiError(404, 'not_found', `item ${id} not found`);
    if (kids.has(id)) leaves(id).filter((l) => l.status === 'ready').forEach((l) => targets.add(l));
    else if (it.status !== 'ready') throw new ApiError(409, 'conflict', `item ${id} is ${it.status}`);
    else targets.add(it);
  }
  const homeless = [...targets].find((t) => t.repository_id === null);
  if (homeless) throw new ApiError(400, 'bad_request', `item #${homeless.id} ${homeless.title} has no repository; set one with factory repo ${homeless.id} --name NAME`);
  for (const t of targets) await api.patch(`/api/items/${t.id}`, { status: 'queued', from: 'ready' });
  out(`queued ${targets.size}`);
  return 0;
}

/** The main worktree of the current directory's repository; undefined outside one. */
function here(): string | undefined {
  try { return mainWorktreeRoot(); } catch { return undefined; }
}

/** `--repo NAME`, else the registered repository whose path is this directory's main worktree (D-175); undefined outside any. */
async function repoName(api: Client, flag: unknown): Promise<string | undefined> {
  if (flag !== undefined) return flag as string;
  const root = here();
  if (root === undefined) return undefined;
  const real = realpathSync(root);
  return ((await api.get('/api/repositories')) as Repository[]).find((r) => r.path === real)?.name;
}

function printTree(items: BatchItem[]): void {
  const depth = new Map<string, number>();
  for (const it of items) {
    const d = it.parent_ref === undefined ? 0 : (depth.get(it.parent_ref) ?? 0) + 1;
    depth.set(it.ref, d);
    const deps = it.depends_on_refs?.length ? ` ← deps: ${it.depends_on_refs.join(', ')}` : '';
    out(`${'  '.repeat(d)}${it.type ?? 'task'} ${it.title} [${it.status ?? 'draft'}] (${it.source_ref ?? it.ref})${deps}`);
  }
}

/** The machine, once; repositories are `repo add`'s. */
async function init(v: Record<string, string | boolean | undefined>, port: number | undefined, pos: string[]): Promise<number> {
  if (pos.length) throw new UsageError('init takes no arguments; register a repository with factory repo add [path...]');
  const checks = [...checkMachine(), await daemonCheck(port)];
  out(v.json ? JSON.stringify({ checks }) : formatChecks(checks));
  if (failed(checks)) return 1;
  if (!v.json) out('\nthis machine is ready; register repositories with: factory repo add [path...]');
  return 0;
}

/** The user config, and who holds its port. No daemon yet is a state of a ready machine, not a missing prerequisite; one that is slow to answer is not a foreign program. */
export async function daemonCheck(port: number | undefined, timeoutMs = 30_000): Promise<Check> {
  let at: number;
  try { at = port ?? loadUserConfig(userConfigFile()).port; } catch (e) { return { name: 'user config', ok: false, detail: (e as Error).message, fix: `fix ${userConfigFile()}` }; }
  const other: Check = { name: 'daemon', ok: false, detail: `what answers on port ${at} is not a factory daemon of this release`, fix: `upgrade and restart an old daemon, or set another \`port\` in ${userConfigFile()}` };
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const health = await createClient(at).get('/api/health', signal) as { repositories?: unknown } | null;
    return Array.isArray(health?.repositories) ? { name: 'daemon', ok: true, detail: `answers on port ${at}, repositories: ${health.repositories.length}` } : other;
  } catch (e) {
    if (signal.aborted) return { name: 'daemon', ok: false, detail: `port ${at} accepts connections but gave no answer in ${timeoutMs / 1000} s: a busy factory daemon, or another program`, fix: 'run factory init again in a minute; do not start a second daemon' };
    if (e instanceof DaemonUnreachableError) return { name: 'daemon', ok: false, optional: true, detail: `none answers on port ${at}`, fix: 'factory daemon (one per user, as a background service)' };
    return other;
  }
}

/** Each repository on its own: one that is not ready, or that the daemon refuses, is reported and the rest go on. */
async function addRepositories(paths: string[], v: Record<string, string | boolean | undefined>, api: Client): Promise<number> {
  const machine = checkMachine();
  if (failed(machine)) { err(`factory: this machine is not ready:\n${formatChecks(machine)}`); return 1; }
  const o: RepoOptions = {
    testCmd: v['test-cmd'] as string | undefined,
    architectureDoc: v['no-architecture-doc'] ? null : v['architecture-doc'] as string | undefined,
    baseBranch: v['base-branch'] as string | undefined,
  };
  const targets = paths.length ? [...new Set(paths)] : [undefined];
  const reports = targets.map((p) => inspectRepo(p, o, v['dry-run'] === true));
  if (v['dry-run']) {
    out(v.json ? JSON.stringify(reports) : reports.map(formatRepo).join('\n\n'));
    return reports.some((r) => failed(r.checks)) ? 1 : 0;
  }
  const known: Repository[] = await api.get('/api/repositories'); // before anything is written: no daemon is exit 2
  let code = 0;
  for (const r of reports) {
    if (failed(r.checks)) { err(`factory: ${r.path} is not ready to register:\n${formatChecks(r.checks)}`); code = 1; continue; }
    try {
      applyChanges(r.changes);
      const have = known.find((k) => k.path === r.path);
      if (have && (v.name === undefined || v.name === have.name)) out(`already registered as ${have.name}${r.changes.length ? '; restart the daemon to apply its changed config' : ''}`);
      else {
        const added: Repository = await api.post('/api/repositories', { path: r.path, name: v.name });
        out(`added ${added.name} ${added.path} (test command: ${r.config!.defaultTestCmd})`);
      }
    } catch (e) {
      if (e instanceof DaemonUnreachableError) throw e;
      err(`${e instanceof ApiError ? e.code : 'factory'}: ${r.path}: ${(e as Error).message}`);
      code = 1;
    }
  }
  return code;
}

/** The registry is the daemon's, not a repository's; the port is --port or the user config's. */
async function repo(v: Record<string, string | boolean | undefined>, port: number | undefined, pos: string[]): Promise<number> {
  const [sub, ...args] = pos;
  if (sub !== 'add') {
    const extra = ['test-cmd', 'architecture-doc', 'no-architecture-doc', 'base-branch', 'dry-run'].find((k) => v[k] !== undefined);
    if (extra) throw new UsageError(`--${extra} goes with repo add`);
  }
  if (sub !== undefined && /^\d+$/.test(sub)) {
    if (args.length || (v.name === undefined) === (v.none !== true) || v.json !== undefined) throw new UsageError('repo <id> takes exactly one of --name N or --none');
    const name = v.none === true ? null : v.name as string;
    await createClient(port ?? loadUserConfig(userConfigFile()).port).patch(`/api/items/${sub}`, { repository: name });
    out(name === null ? `#${sub}: no repository` : `#${sub}: repository ${name}`);
    return 0;
  }
  if (sub !== 'add' && sub !== 'list' && sub !== 'remove') throw new UsageError('usage: repo add [path...] [--name N] | repo list [--json] | repo remove <name> | repo <id> --name N | --none');
  if (v.none !== undefined) throw new UsageError('--none goes with repo <id>');
  if (sub === 'list' ? args.length > 0 : sub === 'remove' && args.length !== 1) throw new UsageError(`repo ${sub} takes ${sub === 'list' ? 'no arguments' : 'exactly one name'}`);
  if (v.name !== undefined && sub !== 'add') throw new UsageError('--name goes with repo add');
  if (v.json !== undefined && sub !== 'list' && !(sub === 'add' && v['dry-run'])) throw new UsageError('--json goes with repo list or repo add --dry-run');
  if (sub === 'add') {
    const single = args.length > 1 && ['name', 'test-cmd', 'architecture-doc'].find((k) => v[k] !== undefined);
    if (single) throw new UsageError(`--${single} takes one repository`);
    if (typeof v['test-cmd'] === 'string' && !v['test-cmd'].trim()) throw new UsageError('--test-cmd must not be empty');
    if (v['architecture-doc'] === '') throw new UsageError('--architecture-doc must not be empty');
    if (v['architecture-doc'] !== undefined && v['no-architecture-doc']) throw new UsageError('repo add takes one of --architecture-doc PATH or --no-architecture-doc');
    branchArg(v['base-branch'], '--base-branch');
  }
  const api = createClient(port ?? loadUserConfig(userConfigFile()).port);
  if (sub === 'add') {
    return await addRepositories(args, v, api);
  } else if (sub === 'remove') {
    await api.del(`/api/repositories/${encodeURIComponent(args[0])}`);
    out(`removed ${args[0]}`);
  } else {
    const rs: Repository[] = await api.get('/api/repositories');
    if (v.json) out(JSON.stringify(rs));
    else if (!rs.length) out('no repositories');
    else for (const r of rs) out(`${r.name} ${r.path}`);
  }
  return 0;
}

function daemon(port: number | undefined): Promise<number> {
  const entry = fileURLToPath(new URL('../daemon/main.ts', import.meta.url));
  const child = spawn(process.execPath, [entry, ...(port !== undefined ? ['--port', String(port)] : [])], { stdio: 'inherit' });
  const fwd = (sig: NodeJS.Signals) => () => child.kill(sig);
  const onInt = fwd('SIGINT'), onTerm = fwd('SIGTERM');
  process.on('SIGINT', onInt).on('SIGTERM', onTerm);
  return new Promise((resolve) => child.on('exit', (code, sig) => {
    process.off('SIGINT', onInt).off('SIGTERM', onTerm);
    resolve(code ?? (sig ? 1 : 0));
  }));
}

/** `dev` when the package runs from a msnow-skills checkout (its parent has `.git`), else the version the release stamped into package.json. */
function version(): string {
  if (existsSync(new URL('../../../.git', import.meta.url))) return 'dev';
  return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? 'dev';
}

/** Runs the installer this release shipped in bootstrap mode: it fetches the newest (or named) release's own installer and runs that (D-172). */
function upgrade(want: string | undefined): number {
  if (want !== undefined && !/^\d+\.\d+\.\d+$/.test(want)) throw new UsageError('--version must be X.Y.Z');
  if (version() === 'dev') { err('factory: this is a msnow-skills checkout; update it with git pull, or run factory unlink to go back to an installed release (README, Upgrade)'); return 1; }
  const script = fileURLToPath(new URL('../../../skills/software-factory/scripts/install-factory.sh', import.meta.url));
  return spawnSync('bash', [script, ...(want ? ['--version', want] : [])], { stdio: 'inherit' }).status ?? 1;
}

if (import.meta.main) {
  // stdout closed early (e.g. `factory import … --dry-run | head`): exit quietly like other Unix tools
  process.stdout.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code !== 'EPIPE') throw e;
    process.exit(0);
  });
  const code = await main(process.argv.slice(2));
  process.exitCode = code;
  if (interrupted) process.exit(code); // drops the unflushed output Ctrl-C meant to abandon
}
