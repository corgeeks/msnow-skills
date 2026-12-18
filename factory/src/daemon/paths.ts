import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = join('corgeek.net', 'software-factory');
/** An XDG base directory: the variable when it is set and absolute (the spec ignores anything else), else `~/<fallback>`. */
const xdg = (v: string | undefined, fallback: string) => (v && isAbsolute(v) ? v : join(homedir(), fallback));

/** The per-user state directory (D-175). */
export const stateDir = (env: NodeJS.ProcessEnv = process.env) => join(xdg(env.XDG_STATE_HOME, '.local/state'), APP);
/** The per-user config file (D-175): `port`, `roles`, `caps`, `loop`. */
export const userConfigFile = (env: NodeJS.ProcessEnv = process.env) => join(xdg(env.XDG_CONFIG_HOME, '.config'), APP, 'config.json');

export function resolvePaths(root?: string) {
  root = resolve(root ?? execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()); // absolute: sessions run in other cwds
  const factoryDir = join(root, '.factory');
  const liveDir = join(factoryDir, 'live');
  return {
    root,
    packageDir: fileURLToPath(new URL('../..', import.meta.url)), // the factory package; independent of the target repo
    factoryDir,
    configFile: join(factoryDir, 'config.json'),
    localConfig: join(factoryDir, 'config.local.json'),
    liveDir,
    liveDb: join(liveDir, 'factory.db'),
    mainWorktree: join(factoryDir, 'main'),
    worktreesDir: join(factoryDir, 'worktrees'),
    sessionsDir: join(factoryDir, 'sessions'),
    artifactsDir: join(factoryDir, 'artifacts'),
    uiDir: fileURLToPath(new URL('../../ui/dist', import.meta.url)),
  };
}

/** The main worktree of the repository at `cwd`: the checkout a daemon runs in, also when `cwd` is a linked worktree such as an item's. */
export function mainWorktreeRoot(cwd?: string, env?: NodeJS.ProcessEnv): string {
  const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return resolve(out.slice('worktree '.length, out.indexOf('\n')));
}

/** Problem message when `file` exists but git does not ignore it (a per-user file must never be committed by accident); null when absent or ignored. */
export function unignoredLocalConfig(root: string, file: string): string | null {
  try {
    lstatSync(file); // the entry itself: a dangling symlink still counts, git can stage it
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  const r = spawnSync('git', ['check-ignore', '-q', file], { cwd: root });
  if (r.status === 0) return null;
  const why = r.status === 1 ? 'git does not ignore it' : `git check-ignore failed: ${String(r.stderr).trim() || r.error?.message}`;
  return `factory: ${file} exists but ${why}. The file must be untracked and matched by an ignore rule that no later '!' rule negates: add '*.local.*' to .factory/.gitignore (or fix the negation), and if it is already tracked or staged, run 'git rm --cached ${file}' first. Then start again.`;
}
