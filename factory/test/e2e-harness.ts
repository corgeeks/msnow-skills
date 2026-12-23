import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { createBus } from '../src/daemon/bus.ts';
import { openDb } from '../src/daemon/db.ts';
import { createEngine } from '../src/daemon/engine.ts';
import type { Forge } from '../src/daemon/forge.ts';
import { createApiServer } from '../src/daemon/http.ts';
import { GATE_ACTIONS, gateClass } from '../src/shared/gate-actions.ts';
import type { Direction, MachineConfig, Repository } from '../src/shared/types.ts';
import { killAllSessions, runSession } from '../src/daemon/omp.ts';
import { openRepository } from '../src/daemon/repo-context.ts';
import { createStore } from '../src/daemon/store.ts';
import * as worktrees from '../src/daemon/worktrees.ts';
import { DEFAULT_CONFIG } from '../src/shared/config.ts';
import { makeRepos } from './fixtures/git-repos.ts';

const FAKE_OMP = new URL('./fakes/fake-omp.ts', import.meta.url).pathname;
const FAKE_GH = new URL('./fakes/fake-gh.ts', import.meta.url).pathname;

export type Role = 'build' | 'review' | 'plan';
export type Script = (call: { role: Role; n: number; prompt: string }) => Record<string, string>;

/** A build session that writes `files` (repo-relative path → content) and commits them. */
export const writes = (files: Record<string, string>): Record<string, string> => ({
  FAKE_OMP_SCENARIO: 'edit',
  FAKE_OMP_EDIT: Object.entries(files).map(([path, text]) =>
    `mkdir -p '${dirname(path)}' && printf %s '${Buffer.from(text).toString('base64')}' | base64 -d > '${path}'`).join(' && ')
    + ` && git add -A && git -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -qm feat`,
});
/** A planner session whose final message holds `plan`. */
export const proposes = (plan: object): Record<string, string> => ({ FAKE_OMP_SCENARIO: 'complete', FAKE_OMP_TEXT: '```json\n' + JSON.stringify(plan) + '\n```' });
/** The folder a build prompt names for its committed output. */
export const outputDir = (prompt: string): string => /committed instead, in `([^`]+)\/`/.exec(prompt)![1];

export const APPROVE = '```json\n{"verdict":"approve","findings":[]}\n```';
export const defaultScript: Script = ({ role, n }): Record<string, string> => role === 'build'
  ? { FAKE_OMP_SCENARIO: 'edit', FAKE_OMP_EDIT: `echo x > factory/feature-${n}.txt && git add -A && git -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit -qm feat` }
  : { FAKE_OMP_SCENARIO: 'complete', FAKE_OMP_TEXT: APPROVE };

export const gitOut = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();

export async function waitFor<T>(pred: () => T, timeoutMs = 15000): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = pred();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`waitFor timed out: ${pred}`);
    await sleep(50);
  }
}

type GhState = { prs: Record<string, { state: string; base?: string; branch: string; title: string; body: string; comments: string[]; method?: string; refuseClose?: boolean }> };

/**
 * One daemon (store, engine, API) over the state directory `<T>/state`, serving one git repository per name in `repos` (default: one, `fixture`), each with
 * its own origin and fake gh. `later` names repositories made but not registered. `baseBranch`: each repository's base is that branch of origin, which holds
 * one file (`big.txt`) that `main` does not; `bases` sets that per repository name. `merge`: per repository name, the merge methods its fake GitHub
 * allows (`merge,squash,rebase`; default `squash`).
 */
export async function setupFactory(t: TestContext, opts: { script?: Script; baseBranch?: string; bases?: Record<string, string>; repos?: string[]; later?: string[]; maxParallel?: number; merge?: Record<string, string> } = {}) {
  const script = opts.script ?? defaultScript;
  const names = opts.repos ?? ['fixture'];
  const made = [...names, ...(opts.later ?? [])].map((name) => ({ name, ...makeRepos() }));
  const T = made[0].dir;
  const state = join(T, 'state');

  // Seed each main with factory/README.md, the repository's .factory/config.json and a test.sh driven by marker files in T.
  for (const { name, dir, origin, root } of made) {
    const baseBranch = opts.bases?.[name] ?? opts.baseBranch;
    const seed = join(dir, 'seed');
    gitOut(dir, ['clone', '-q', origin, seed]);
    mkdirSync(join(seed, 'factory'));
    writeFileSync(join(seed, 'factory', 'README.md'), '# factory\n');
    mkdirSync(join(seed, '.factory'));
    writeFileSync(join(seed, '.factory', 'config.json'), JSON.stringify({ defaultTestCmd: 'sh test.sh', git: { baseBranch: baseBranch ?? 'main' } }));
    writeFileSync(join(seed, 'test.sh'),
      // Marker files make the item's tests fail, not the health checks (also `defaultTestCmd`, run in the state directory's repos/<name>/main, and
      // for a feature branch in repos/<name>/check, D-197).
      `case "$PWD" in */main|*/check) echo main ok; exit 0;; esac\necho running tests\nif [ -e '${T}/fail' ]; then echo boom; exit 1; fi\n` +
      `if [ -e '${T}/fail-once' ]; then rm '${T}/fail-once'; echo boom-once; exit 1; fi\necho ok\n`);
    gitOut(seed, ['add', '-A']);
    gitOut(seed, ['commit', '-qm', 'seed']);
    gitOut(seed, ['push', '-q', 'origin', 'main']);
    if (baseBranch) {
      gitOut(seed, ['checkout', '-q', '-b', baseBranch]);
      writeFileSync(join(seed, 'big.txt'), 'only on the base branch\n');
      gitOut(seed, ['add', '-A']);
      gitOut(seed, ['commit', '-qm', 'big']);
      gitOut(seed, ['push', '-q', 'origin', baseBranch]);
    }
    rmSync(seed, { recursive: true, force: true });
    gitOut(root, ['pull', '-q']);
  }

  mkdirSync(state, { recursive: true });
  const db = openDb(join(state, 'factory.db'));
  const bus = createBus();
  const store = createStore(db, bus);
  const registered = names.map((name) => store.createRepository({ name, path: made.find((m) => m.name === name)!.root }));
  const config: MachineConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    loop: { ...DEFAULT_CONFIG.loop, maxParallel: opts.maxParallel ?? 1 },
    caps: { ...DEFAULT_CONFIG.caps, sessionMinutes: 1 },
  };

  const prompts: { role: Role; n: number; prompt: string }[] = [];
  const counts = { build: 0, review: 0, plan: 0, settled: 0 };
  const recordingRunSession: typeof runSession = (prompt, o) => {
    // The planner runs on an executor model, so its prompt tells it from a build.
    const role: Role = prompt.startsWith('# Plan work item') ? 'plan' : Object.values(config.roles.executor).includes(o.model) ? 'build' : 'review';
    const n = ++counts[role];
    prompts.push({ role, n, prompt });
    const vars = Object.entries(script({ role, n, prompt })).map(([k, v]) => `${k}=${v}`);
    return runSession(prompt, { ...o, command: ['env', ...vars, process.execPath, FAKE_OMP], graceMs: { ready: 2000, exit: 500, abort: 500 } })
      .finally(() => counts.settled++);
  };
  const ghState = (dir: string) => join(dir, 'gh.json');
  const forges = new Map<string, Forge>(); // the forge each repository was last opened with
  // The current engine: a test may replace f.engine (a restart).
  const server = createApiServer({ store, bus, uiDir: join(T, 'ui'), maxParallel: config.loop.maxParallel, config, stateDir: state, repos: () => f.engine });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const newEngine = () => createEngine({
    store, bus, config: { ...config, port }, runSession: recordingRunSession, worktrees, tickMs: 50,
    openRepository: async (repo) => {
      const m = made.find((x) => realpathSync(x.root) === realpathSync(repo.path))!;
      const setup = await openRepository(repo, {
        stateDir: state, machine: { ...config, port }, packageDir: join(repo.path, 'factory'), // each fixture repo hosts a fake factory/ dir
        ghCommand: ['env', `FAKE_GH_REMOTE=${m.origin}`, `FAKE_GH_STATE=${ghState(m.dir)}`, `FAKE_GH_MERGE=${opts.merge?.[m.name] ?? 'squash'}`, 'GH_PROMPT_DISABLED=1', process.execPath, FAKE_GH],
      });
      forges.set(repo.name, setup.forge);
      return setup;
    },
  });

  /** The `{action}` body for a stored decision: the direction its gate class maps it from (an unmapped decision is sent as is and refused). */
  const actionFor = (gateId: number, decision: string) => {
    const cls = gateClass(store.getGate(gateId));
    const row: Partial<Record<Direction, { decision: string }>> = cls ? GATE_ACTIONS[cls] : { forward: { decision: 'approve' }, stop: { decision: 'reject' } };
    return Object.entries(row).find(([, a]) => a!.decision === decision)?.[0] ?? decision;
  };
  const gh = (dir: string): GhState => existsSync(ghState(dir)) ? JSON.parse(readFileSync(ghState(dir), 'utf8')) : { prs: {} };

  const f = {
    T, state, root: made[0].root, origin: made[0].origin, port, base, db, store, repository: registered[0] as Repository, bus, config, prompts, engine: newEngine(), newEngine,
    /** Every repository made, by name: its checkout, origin and fake gh's pull requests. */
    repos: Object.fromEntries(made.map((m) => [m.name, { root: m.root, origin: m.origin, gh: () => gh(m.dir), git: (args: string[]) => gitOut(m.root, args) }])),
    /** The first repository's forge, as the engine opened it. */
    get forge(): Forge { return forges.get(names[0])!; },
    sessionsSettled: () => counts.settled,
    waitFor,
    async decide(gateId: number, decision: 'approve' | 'reject' | 'override', note?: string) {
      const res = await fetch(`${base}/api/gates/${gateId}/decision`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: actionFor(gateId, decision), note }),
      });
      if (res.status !== 200) throw new Error(`decision ${res.status}: ${await res.text()}`);
      return res.json();
    },
    /** Raw decision call; unlike `decide` it returns non-200 responses instead of throwing. */
    async rawDecide(gateId: number, decision: string, note?: string) {
      const res = await fetch(`${base}/api/gates/${gateId}/decision`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: actionFor(gateId, decision), note }),
      });
      return { status: res.status, json: await res.json() as { error?: { code: string; message: string } } };
    },
    gh: () => gh(made[0].dir),
    /** Changes the first repository's fake GitHub state, as someone on GitHub would. */
    editGh(change: (s: GhState) => void) { const s = gh(made[0].dir); change(s); writeFileSync(ghState(made[0].dir), JSON.stringify(s, null, 2)); },
    nodes(runId: number) { return store.listNodeRuns(runId); },
    git: (args: string[]) => gitOut(made[0].root, args),
    /** A queued leaf in the first repository, or in `repository_id`. */
    queueItem(title = 'add feature', over: { base_branch?: string; parent_id?: number; repository_id?: number } = {}) {
      const item = store.createItem({ title, body: 'b', repository_id: registered[0].id, ...over } as never);
      store.transitionItem(item.id, 'draft', 'ready');
      store.transitionItem(item.id, 'ready', 'queued');
      return item;
    },
  };
  t.after(async () => {
    await f.engine.stop();
    killAllSessions();
    await waitFor(() => counts.settled === prompts.length);
    server.close();
    server.closeAllConnections();
    db.close();
    for (const m of made) rmSync(m.dir, { recursive: true, force: true });
  });
  await f.engine.start();
  return f;
}
