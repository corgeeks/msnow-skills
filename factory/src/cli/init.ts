import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, globSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { DEFAULT_CONFIG, loadRepoConfig } from '../shared/config.ts';
import { isMainWorktree, mainWorktreeRoot, resolvePaths } from '../daemon/paths.ts';
import type { RepoConfig } from '../shared/types.ts';

type Env = NodeJS.ProcessEnv;

/** One prerequisite: `ok`, or what is missing and the command that fixes it. An `optional` one does not fail the check. */
export interface Check { name: string; ok: boolean; detail: string; fix?: string; optional?: true }

/** What `factory repo add` was told; anything absent comes from the repository's config, else from what is found in the repository. */
export interface RepoOptions { testCmd?: string; architectureDoc?: string | null; baseBranch?: string }
export interface FileChange { path: string; content: string; created: boolean }

export interface RepoReport {
  /** The repository's main checkout; the path as given when that is not one. */
  path: string;
  checks: Check[];
  /** What the repository runs with once registered; null when a check failed before it was read. */
  config: { defaultTestCmd: string | null; architectureDoc: string | null; baseBranch: string } | null;
  /** Things the person may want to decide on; reported, never acted on. */
  facts: {
    /** Entries already under `.factory/` (dirs end in `/`). */
    existing: string[];
    /** The branch checked out now, '' when HEAD is detached. */
    currentBranch: string;
    testCommands: string[];
    architectureDocs: string[];
    /** Protection and rulesets on the base branch, as `gh api` reports them, or why they were not read. Only for a dry run. */
    baseProtection?: string;
  } | null;
  /** The files registration creates or changes, with their full contents. */
  changes: FileChange[];
}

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

export const shellWord = (s: string) => (/^[\w./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** The test step runs in a fresh worktree, so a lockfile's install comes first, in the form that leaves the lockfile alone. */
function nodeTest(has: (f: string) => boolean): string {
  if (has('pnpm-lock.yaml')) return 'pnpm install --frozen-lockfile && pnpm test';
  if (has('yarn.lock')) return `yarn install ${has('.yarnrc.yml') ? '--immutable' : '--frozen-lockfile'} && yarn test`;
  if (has('bun.lock') || has('bun.lockb')) return 'bun install --frozen-lockfile && bun run test';
  if (has('package-lock.json') || has('npm-shrinkwrap.json')) return 'npm ci && npm test';
  return 'npm test';
}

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
      if (typeof t === 'string' && !t.includes('no test specified')) cmds.push(nodeTest(has));
    } catch { /* not JSON: no candidate */ }
    if (/^test\s*:/m.test(read('Makefile'))) cmds.push('make test');
    if (has('Cargo.toml')) cmds.push('cargo test');
    if (has('go.mod')) cmds.push('go test ./...');
    if (has('pytest.ini') || has('conftest.py') || /pytest/.test(read('pyproject.toml')) || /\[tool:pytest\]/.test(read('setup.cfg'))) cmds.push(has('uv.lock') ? 'uv run pytest' : 'pytest');
    found.push(...cmds.map((c) => (d === '.' ? c : `cd ${shellWord(d)} && ${c}`)));
  }
  return found;
}

export function architectureDocs(root: string): string[] {
  const docs = globSync('docs/**/architecture*.md', { cwd: root }).sort();
  if (existsSync(join(root, 'ARCHITECTURE.md'))) docs.push('ARCHITECTURE.md');
  return docs;
}

function baseProtection(repo: string | null, root: string, env: Env, base: string): string {
  if (!repo) return 'not checked: origin is not a GitHub repository';
  const p = run('gh', ['api', `repos/${repo}/branches/${base}/protection`], root, env);
  // 404 also means "no access" to a token that can read the repo but not its settings: only GitHub's own wording proves the branch is unprotected.
  const prot = p.ok ? 'branch protection on' : /Branch not protected/.test(p.err + p.out) ? 'no branch protection' : `branch protection unknown (${firstLine(p.err)})`;
  const r = run('gh', ['api', `repos/${repo}/rules/branches/${base}`], root, env);
  let rules: string;
  try { rules = r.ok ? `${(JSON.parse(r.out) as unknown[]).length} ruleset rules` : `rulesets unknown (${firstLine(r.err)})`; } catch { rules = 'rulesets unknown (unreadable reply)'; }
  return `${prot}; ${rules.replace(/^0 ruleset rules$/, 'no rulesets')}`;
}

export const failed = (checks: Check[]) => checks.some((c) => !c.ok && !c.optional);

export const formatChecks = (checks: Check[]) =>
  checks.map((c) => `${c.ok ? 'ok      ' : c.optional ? 'optional' : 'MISSING '} ${c.name}: ${c.detail}${c.fix ? `\n         fix: ${c.fix}` : ''}`).join('\n');

/** What every repository on this machine needs. Reads only, from any directory. */
export function checkMachine(env: Env = process.env): Check[] {
  const gh = tool('gh', 'the forge opens and merges PRs with gh', 'install the GitHub CLI (https://cli.github.com)', env);
  if (gh.ok) {
    const auth = run('gh', ['auth', 'status', '--hostname', 'github.com'], process.cwd(), env);
    Object.assign(gh, auth.ok ? { detail: 'logged in to github.com' } : { ok: false, detail: `gh auth status failed: ${firstLine(auth.err)}`, fix: 'gh auth login --hostname github.com --git-protocol https' });
  }
  return [
    nodeCheck(),
    tool('git', 'every item is built in a git worktree', 'install git', env),
    tool('omp', 'every build, review and plan session runs omp', 'install omp and put it on PATH', env),
    gh,
    tool('yq', 'only factory import needs it', 'install yq (mikefarah/yq)', env, true),
    tool('jq', 'only factory import needs it', 'install jq', env, true),
  ];
}

/**
 * What `factory repo add` finds at `path` (default: the repository of the current directory) and would write there. Reads only.
 * A repository that already has a config keeps it: only what `o` names changes. `protection` also asks GitHub about the base branch.
 */
export function inspectRepo(path: string | undefined, o: RepoOptions = {}, protection = false, env: Env = process.env): RepoReport {
  const at = resolve(path ?? '.');
  const checks: Check[] = [];
  const report: RepoReport = { path: at, checks, config: null, facts: null, changes: [] };
  let root: string;
  try { root = realpathSync(mainWorktreeRoot(at, env)); } catch {
    checks.push({ name: 'git repo', ok: false, detail: `${at} is not inside a git repository`, fix: 'name the repository: factory repo add <path>' });
    return report;
  }
  // A path is taken literally: a plain directory inside some other repository must not set that one up.
  if ((path !== undefined && realpathSync(at) !== root) || !isMainWorktree(root)) {
    checks.push({ name: 'git repo', ok: false, detail: `${at} is not the main checkout of a repository (that is ${root})`, fix: `factory repo add ${shellWord(root)}` });
    return report;
  }
  report.path = root;
  checks.push({ name: 'git repo', ok: true, detail: root });

  const p = resolvePaths(root);
  const ignorePath = join(p.factoryDir, '.gitignore');
  // A symlink (dangling or not) would send the write, or the existence check, somewhere else.
  const link = [p.factoryDir, p.configFile, ignorePath].find((f) => lstatSync(f, { throwIfNoEntry: false })?.isSymbolicLink());
  if (link) {
    checks.push({ name: '.factory', ok: false, detail: `${link} is a symlink; only regular files inside the repository are written`, fix: 'replace it with a regular file or directory' });
    return report;
  }
  let current: RepoConfig | null = null;
  try {
    const c = loadRepoConfig(p.configFile, p.localConfig);
    if (existsSync(p.configFile)) current = c;
  } catch (e) {
    checks.push({ name: 'repository config', ok: false, detail: (e as Error).message, fix: 'fix or remove that key; the daemon refuses to serve the repository with this file' });
    return report;
  }

  const testCmds = testCommands(root), docs = architectureDocs(root);
  const base = o.baseBranch ?? current?.git.baseBranch ?? DEFAULT_CONFIG.git.baseBranch;
  const config = report.config = {
    defaultTestCmd: o.testCmd ?? current?.defaultTestCmd ?? testCmds[0] ?? null,
    architectureDoc: o.architectureDoc !== undefined ? o.architectureDoc : current ? current.architectureDoc : docs[0] ?? null,
    baseBranch: base,
  };

  const url = run('git', ['remote', 'get-url', 'origin'], root, env);
  const repo = url.ok ? githubRepo(url.out) : null;
  const https = 'git remote set-url origin https://github.com/OWNER/REPO.git';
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
    : { name: `origin/${base}`, ok: false, detail: `no origin/${base} ref`, fix: `git fetch origin ${base} (or, for a branch that is not on GitHub yet, git push -u origin ${base}); --base-branch names another branch` });
  checks.push(config.defaultTestCmd !== null
    ? { name: 'test command', ok: true, detail: config.defaultTestCmd }
    : { name: 'test command', ok: false, detail: 'none found in the repository', fix: `factory repo add ${shellWord(root)} --test-cmd '<command>'` });

  report.facts = {
    existing: ['config.json', 'config.local.json', '.gitignore', 'factory.db', 'main/', 'live/', 'worktrees/', 'sessions/', 'artifacts/'].filter((f) => existsSync(join(p.factoryDir, f))),
    currentBranch: run('git', ['branch', '--show-current'], root, env).out,
    testCommands: testCmds,
    architectureDocs: docs,
    ...(protection && { baseProtection: baseProtection(repo, root, env, base) }),
  };
  if (config.defaultTestCmd !== null) report.changes = planFiles(p.configFile, ignorePath, o, config);
  return report;
}

export function formatRepo(r: RepoReport): string {
  const lines = [r.path, formatChecks(r.checks)];
  const { config: c, facts: f } = r;
  if (c && f) {
    const others = f.testCommands.filter((t) => t !== c.defaultTestCmd);
    if (others.length) lines.push(`  other test commands found: ${others.join(' | ')}`);
    lines.push(`  design doc: ${c.architectureDoc ?? 'none'}${f.architectureDocs.length > 1 ? ` (found: ${f.architectureDocs.join(', ')})` : ''}`,
      `  base branch: ${c.baseBranch}${f.currentBranch && f.currentBranch !== c.baseBranch ? ` (checked out now: ${f.currentBranch}; --base-branch ${f.currentBranch} builds from and merges into it)` : ''}`);
    if (f.baseProtection !== undefined) lines.push(`  ${c.baseBranch} on GitHub: ${f.baseProtection}`);
    if (f.existing.length) lines.push(`  .factory/ already has: ${f.existing.join(', ')}`);
  }
  for (const w of r.changes) lines.push(`would ${w.created ? 'create' : 'change'} ${w.path.slice(r.path.length + 1)}:\n${w.content.trimEnd()}`);
  return lines.join('\n');
}

export const IGNORES = ['*.local.*'];

const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n';
const readOrNull = (f: string) => { try { return readFileSync(f, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; } };

function planFiles(configFile: string, ignorePath: string, o: RepoOptions, c: NonNullable<RepoReport['config']>): FileChange[] {
  const before = readOrNull(configFile);
  if (before !== null) {
    // An existing config may be committed and hold other keys: nothing changes but the keys named on the command line.
    if (o.testCmd === undefined && o.architectureDoc === undefined && o.baseBranch === undefined) return [];
    const raw = JSON.parse(before);
    const content = json({
      ...raw,
      ...(o.testCmd !== undefined && { defaultTestCmd: o.testCmd }),
      ...(o.architectureDoc !== undefined && { architectureDoc: o.architectureDoc }),
      ...(o.baseBranch !== undefined && { git: { ...raw.git, baseBranch: o.baseBranch } }),
    });
    return content === before ? [] : [{ path: configFile, content, created: false }];
  }
  const changes: FileChange[] = [{
    path: configFile, created: true,
    content: json({ defaultTestCmd: c.defaultTestCmd, architectureDoc: c.architectureDoc, ...(c.baseBranch !== DEFAULT_CONFIG.git.baseBranch && { git: { baseBranch: c.baseBranch } }) }),
  }];
  // The daemon keeps nothing in .factory/ (D-175) and the factory commits nothing there: a new .gitignore is `*`, which ignores everything,
  // itself included, so setup leaves the working tree clean on any branch. An existing .gitignore keeps its lines (it may be committed)
  // and gets the missing ones; one that already holds `*` is left alone.
  const ignore = readOrNull(ignorePath);
  const all = ignore === null || ignore.split('\n').some((l) => l.trimEnd() === '*');
  const want = all ? ['*'] : IGNORES;
  const kept = (ignore ?? '').split('\n').filter((l, i, a) => !(i === a.length - 1 && l === ''));
  const missing = want.filter((l) => !kept.some((k) => k.trimEnd() === l));
  if (missing.length) changes.push({ path: ignorePath, content: [...kept, ...missing].join('\n') + '\n', created: ignore === null });
  return changes;
}

/** Writes the planned files; a file planned as new is created exclusively. */
export function applyChanges(changes: FileChange[]): void {
  for (const c of changes) {
    mkdirSync(join(c.path, '..'), { recursive: true });
    writeFileSync(c.path, c.content, { flag: c.created ? 'wx' : 'w' });
  }
}
