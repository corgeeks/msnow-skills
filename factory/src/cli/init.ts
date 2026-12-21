import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, globSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { delimiter, join } from 'node:path';
import { DEFAULT_CONFIG, loadRepoConfig, loadUserConfig } from '../shared/config.ts';
import { mainWorktreeRoot, resolvePaths, userConfigFile } from '../daemon/paths.ts';

type Env = NodeJS.ProcessEnv;

/** One prerequisite: `ok`, or what is missing and the command that fixes it. An `optional` one does not fail the check. */
export interface Check { name: string; ok: boolean; detail: string; fix?: string; optional?: true }

/** Things the person decides on; reported, never acted on. */
export interface Facts {
  /** Entries already under `.factory/` (dirs end in `/`). */
  existing: string[];
  /** The branch the factory builds from and merges into: `--base-branch`, else `git.baseBranch` of an existing config, else `main`. */
  baseBranch: string;
  /** The branch checked out now, '' when HEAD is detached. A suggestion for the base branch when it is not `main`. */
  currentBranch: string;
  /** Protection and rulesets on the base branch, as `gh api` reports them, or why they were not read. */
  mainProtection: string;
  port: { port: number; source: 'config' | 'default'; free: boolean; health: { root: string | null; repositories: string[] } | null; error?: string };
  firstFreePort: number;
  testCommands: string[];
  architectureDocs: string[];
}

export interface InitReport { root: string | null; checks: Check[]; facts: Facts | null }

const run = (cmd: string, args: string[], cwd: string, env: Env) => {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: 30_000 });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() || (r.error?.message ?? '') };
};

const onPath = (bin: string, env: Env) => (env.PATH ?? '').split(delimiter).some((d) => {
  if (!d) return false;
  try { accessSync(join(d, bin), constants.X_OK); return statSync(join(d, bin)).isFile(); } catch { return false; }
});

const firstLine = (s: string) => s.split('\n')[0];

/** `owner/repo` of a GitHub origin the daemon can reach over HTTPS (D-45: only `git@github.com:` is rewritten); null otherwise. */
export const githubRepo = (url: string) => /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? null;

function nodeCheck(): Check {
  const engines: string = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).engines.node;
  const want = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(engines)?.slice(1).map((n) => Number(n ?? 0));
  const have = process.versions.node.split('.').map(Number);
  const diff = want?.map((w, i) => have[i] - w).find((d) => d !== 0) ?? 0;
  const ok = want !== undefined && diff >= 0;
  return { name: 'node', ok, detail: `${process.version}, engines ${engines}`, ...(ok ? {} : { fix: `install Node ${engines} (e.g. fnm install 24) and run factory with it` }) };
}

const tool = (bin: string, why: string, fix: string, env: Env, optional = false): Check => {
  const ok = onPath(bin, env);
  return { name: bin, ok, detail: ok ? 'on PATH' : `not on PATH (${why})`, ...(ok ? {} : { fix }), ...(optional ? { optional: true as const } : {}) };
};

const shellWord = (s: string) => (/^[\w./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** Test commands a repo suggests, at its root and one directory down (`cd dir && ...`). */
export function testCommands(root: string): string[] {
  const dirs = ['.', ...readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map((e) => e.name).sort()];
  const found: string[] = [];
  for (const d of dirs) {
    const read = (f: string) => { try { return readFileSync(join(root, d, f), 'utf8'); } catch { return ''; } };
    const has = (f: string) => existsSync(join(root, d, f));
    const cmds: string[] = [];
    try {
      const t = JSON.parse(read('package.json') || '{}').scripts?.test;
      if (typeof t === 'string' && !t.includes('no test specified')) cmds.push('npm test');
    } catch { /* not JSON: no candidate */ }
    if (/^test\s*:/m.test(read('Makefile'))) cmds.push('make test');
    if (has('Cargo.toml')) cmds.push('cargo test');
    if (has('go.mod')) cmds.push('go test ./...');
    if (has('pytest.ini') || has('conftest.py') || /pytest/.test(read('pyproject.toml')) || /\[tool:pytest\]/.test(read('setup.cfg'))) cmds.push('pytest');
    found.push(...cmds.map((c) => (d === '.' ? c : `cd ${shellWord(d)} && ${c}`)));
  }
  return found;
}

export function architectureDocs(root: string): string[] {
  const docs = globSync('docs/**/architecture*.md', { cwd: root }).sort();
  if (existsSync(join(root, 'ARCHITECTURE.md'))) docs.push('ARCHITECTURE.md');
  return docs;
}

function isFree(port: number): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const s = createServer();
  s.once('error', () => resolve(false));
  s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  return promise;
}

async function health(port: number): Promise<{ root: string | null; repositories: string[] } | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    return { root: typeof j?.root === 'string' ? j.root : null, repositories: Array.isArray(j?.repositories) ? j.repositories.map((r: { name?: unknown }) => String(r.name)) : [] };
  } catch { return null; }
}

function mainProtection(repo: string | null, ghReady: boolean, root: string, env: Env, base: string): string {
  if (!repo) return 'not checked: origin is not a GitHub repository';
  if (!ghReady) return 'not checked: gh is missing or not logged in';
  const p = run('gh', ['api', `repos/${repo}/branches/${base}/protection`], root, env);
  // 404 also means "no access" to a token that can read the repo but not its settings: only GitHub's own wording proves the branch is unprotected.
  const prot = p.ok ? 'branch protection on' : /Branch not protected/.test(p.err + p.out) ? 'no branch protection' : `branch protection unknown (${firstLine(p.err)})`;
  const r = run('gh', ['api', `repos/${repo}/rules/branches/${base}`], root, env);
  let rules: string;
  try { rules = r.ok ? `${(JSON.parse(r.out) as unknown[]).length} ruleset rules` : `rulesets unknown (${firstLine(r.err)})`; } catch { rules = 'rulesets unknown (unreadable reply)'; }
  return `${prot}; ${rules.replace(/^0 ruleset rules$/, 'no rulesets')}`;
}

/** `factory init --check`: reads only. Missing required checks mean the repo is not ready; nothing is worked around. */
export async function checkInit(cwd: string, env: Env = process.env, baseFlag?: string): Promise<InitReport> {
  const checks: Check[] = [nodeCheck()];
  let root: string | null = null;
  try { root = mainWorktreeRoot(cwd, env); } catch { /* not a repo */ }
  let base = baseFlag ?? DEFAULT_CONFIG.git.baseBranch;
  let repoConfigError: string | null = null;
  if (root) { try { const p = resolvePaths(root); const c = loadRepoConfig(p.configFile, p.localConfig); if (baseFlag === undefined) base = c.git.baseBranch; } catch (e) { repoConfigError = (e as Error).message; } }
  checks.push(root
    ? { name: 'git repo', ok: true, detail: root }
    : { name: 'git repo', ok: false, detail: `${cwd} is not inside a git repository`, fix: 'cd into the target repository (or git init, then add a GitHub origin)' });

  if (repoConfigError) checks.push({ name: 'repository config', ok: false, detail: repoConfigError, fix: 'fix or remove that key; the daemon refuses to start with this file' });

  let repo: string | null = null;
  if (root) {
    const url = run('git', ['remote', 'get-url', 'origin'], root, env);
    repo = url.ok ? githubRepo(url.out) : null;
    const https = `git remote set-url origin https://github.com/OWNER/REPO.git`;
    checks.push(!url.ok
      ? { name: 'origin', ok: false, detail: 'no origin remote', fix: 'git remote add origin https://github.com/OWNER/REPO.git' }
      : repo
        ? { name: 'origin', ok: true, detail: url.out }
        : url.out.startsWith('ssh://')
          ? { name: 'origin', ok: false, detail: `${url.out}: an ssh:// origin is not rewritten to HTTPS (D-45), so unattended fetch/push would need the SSH agent`, fix: https }
          : { name: 'origin', ok: false, detail: `${url.out} is not GitHub (the forge uses gh, D-11)`, fix: https });
    const main = run('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`], root, env);
    checks.push(main.ok
      ? { name: `origin/${base}`, ok: true, detail: main.out.slice(0, 7) }
      : { name: `origin/${base}`, ok: false, detail: `no origin/${base} ref`, fix: `git fetch origin ${base} (or, for a branch that is not on GitHub yet, git push -u origin ${base})` });
  }
  checks.push(tool('omp', 'every build, review and plan session runs omp', 'install omp and put it on PATH', env));
  const gh = tool('gh', 'the forge opens and merges PRs with gh', 'install the GitHub CLI (https://cli.github.com)', env);
  if (gh.ok) {
    const auth = run('gh', ['auth', 'status', '--hostname', 'github.com'], root ?? cwd, env);
    Object.assign(gh, auth.ok ? { detail: 'logged in to github.com' } : { ok: false, detail: `gh auth status failed: ${firstLine(auth.err)}`, fix: 'gh auth login --hostname github.com --git-protocol https' });
  }
  checks.push(gh);
  checks.push(tool('yq', 'only factory import needs it', 'install yq (mikefarah/yq)', env, true));
  checks.push(tool('jq', 'only factory import needs it', 'install jq', env, true));
  if (!root) return { root, checks, facts: null };

  const p = resolvePaths(root);
  const existing = ['config.json', 'config.local.json', '.gitignore', 'factory.db', 'main/', 'live/', 'worktrees/', 'sessions/', 'artifacts/']
    .filter((f) => existsSync(join(p.factoryDir, f)));
  let port: Facts['port'];
  try {
    const userConfig = userConfigFile(env);
    const n = loadUserConfig(userConfig).port;
    port = { port: n, source: existsSync(userConfig) ? 'config' : 'default', free: await isFree(n), health: await health(n) };
  } catch (e) {
    const n = DEFAULT_CONFIG.port;
    port = { port: n, source: 'default', free: await isFree(n), health: await health(n), error: (e as Error).message };
  }
  let firstFreePort = DEFAULT_CONFIG.port;
  while (firstFreePort < 65535 && !(await isFree(firstFreePort))) firstFreePort++;
  return {
    root,
    checks,
    facts: {
      existing,
      baseBranch: base,
      currentBranch: run('git', ['branch', '--show-current'], root, env).out.trim(),
      mainProtection: mainProtection(repo, gh.ok, root, env, base),
      port,
      firstFreePort,
      testCommands: testCommands(root),
      architectureDocs: architectureDocs(root),
    },
  };
}

export const failed = (r: InitReport) => r.checks.some((c) => !c.ok && !c.optional);

export function formatReport(r: InitReport): string {
  const lines = r.checks.map((c) => `${c.ok ? 'ok      ' : c.optional ? 'optional' : 'MISSING '} ${c.name}: ${c.detail}${c.fix ? `\n         fix: ${c.fix}` : ''}`);
  const f = r.facts;
  if (f) {
    const { port: pt } = f;
    const who = pt.health ? `a factory daemon answers /api/health (repositories: ${pt.health.repositories.join(', ') || 'none'})` : pt.free ? 'free' : 'in use, and not by a factory daemon';
    lines.push('', 'decide:',
      `  .factory/: ${f.existing.length ? `${f.existing.join(', ')} already exist` : 'nothing yet'}`,
      `  base branch: ${f.baseBranch}${f.currentBranch && f.currentBranch !== f.baseBranch ? ` (checked out now: ${f.currentBranch}; pass --base-branch ${f.currentBranch} to build from and merge into it)` : ''}`,
      `  ${f.baseBranch} on GitHub: ${f.mainProtection}`,
      `  port ${pt.port} (${pt.source}): ${who}${pt.error ? `; config error: ${pt.error}` : ''}`,
      `  first free port from ${DEFAULT_CONFIG.port}: ${f.firstFreePort}`,
      `  test commands found: ${f.testCommands.join(' | ') || 'none'}`,
      `  design docs found: ${f.architectureDocs.join(', ') || 'none'}`);
  }
  return lines.join('\n');
}

export const IGNORES = ['main/', 'live/', 'worktrees/', 'sessions/', 'artifacts/', '*.local.*'];

export interface InitOptions { testCmd: string; architectureDoc: string | null; force: boolean; baseBranch?: string }
export interface FileChange { path: string; content: string; created: boolean }
export class InitRefused extends Error {}

const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n';
const readOrNull = (f: string) => { try { return readFileSync(f, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; } };

/** The files `factory init` would create or change under `root`, with their full contents. Writes nothing. */
export function planInit(root: string, o: InitOptions): FileChange[] {
  const p = resolvePaths(root);
  const ignorePath = join(p.factoryDir, '.gitignore');
  // A symlink (dangling or not) would send the write, or the existence check, somewhere else.
  for (const f of [p.factoryDir, p.configFile, ignorePath]) {
    let link = false;
    try { link = lstatSync(f).isSymbolicLink(); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    if (link) throw new InitRefused(`${f} is a symlink; init writes only regular files inside the repository. Replace it with a regular file or directory, then run init again.`);
  }
  const changes: FileChange[] = [];
  const put = (path: string, content: string, before: string | null) => { if (content !== before) changes.push({ path, content, created: before === null }); };

  const config = readOrNull(p.configFile);
  if (config !== null && !o.force) throw new InitRefused(`${p.configFile} already exists; pass --force to overwrite it`);
  put(p.configFile, json({ defaultTestCmd: o.testCmd, architectureDoc: o.architectureDoc, ...(o.baseBranch !== undefined && o.baseBranch !== DEFAULT_CONFIG.git.baseBranch && { git: { baseBranch: o.baseBranch } }) }), config);

  // The database is personal and nothing under .factory/ is committed (D-175): a new .gitignore is `*`, which ignores everything there,
  // itself included, so setup leaves the working tree clean on any branch. An existing .gitignore keeps its lines (it may be committed)
  // and gets the missing ones; one that already holds `*` is left alone.
  const ignore = readOrNull(ignorePath);
  const all = ignore === null || ignore.split('\n').some((l) => l.trimEnd() === '*');
  const want = all ? ['*'] : [...IGNORES, 'factory.db'];
  const kept = (ignore ?? '').split('\n').filter((l, i, a) => !(i === a.length - 1 && l === ''));
  const missing = want.filter((l) => !kept.some((k) => k.trimEnd() === l));
  if (missing.length) put(ignorePath, [...kept, ...missing].join('\n') + '\n', ignore);
  return changes;
}

/** Writes the planned files; a file planned as new is created exclusively. */
export function applyInit(changes: FileChange[]): void {
  for (const c of changes) {
    mkdirSync(join(c.path, '..'), { recursive: true });
    writeFileSync(c.path, c.content, { flag: c.created ? 'wx' : 'w' });
  }
}
