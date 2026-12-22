import { execFile, execFileSync, spawn } from 'node:child_process';

// Daemon identity for every factory-made commit; unsigned (global signers block unattended) and without the repository's Git hooks
// (a commit-msg or pre-commit hook must not stop an unattended commit; the subject that reaches `main` is the PR title, see `prTitle`).
export const DAEMON_COMMIT_FLAGS = ['-c', 'user.name=factory', '-c', 'user.email=factory@localhost', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null'];

/** Appends `pairs` as GIT_CONFIG_COUNT entries after any already in `base`, so earlier config is kept and later entries win per key. Multi-valued keys keep their order. */
function appendGitConfig(base: NodeJS.ProcessEnv, pairs: [string, string][]): Record<string, string> {
  const start = Number.parseInt(base.GIT_CONFIG_COUNT ?? '', 10) || 0;
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(start + pairs.length) };
  pairs.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${start + i}`] = k; env[`GIT_CONFIG_VALUE_${start + i}`] = v; });
  return env;
}

/** Env overrides that turn off global commit/tag signing for every git child process. */
export function gitSigningOffEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return appendGitConfig(base, [['commit.gpgsign', 'false'], ['tag.gpgsign', 'false']]);
}

/** Env overrides that make remote traffic use HTTPS with the gh token, never SSH (SSH needs the 1Password agent, which needs a present human). The empty `credential.helper` resets inherited helpers before gh is added. */
export function gitRemoteEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return appendGitConfig(base, [
    ['url.https://github.com/.insteadOf', 'git@github.com:'],
    ['credential.helper', ''],
    ['credential.helper', '!gh auth git-credential'],
  ]);
}

export class GitError extends Error {
  stderr: string;
  args: string[];
  status: number | null;
  constructor(args: string[], stderr: string, status: number | null) {
    super(`git ${args.join(' ')} failed: ${stderr}`);
    this.name = 'GitError';
    this.args = args;
    this.stderr = stderr;
    this.status = status;
  }
}

/** `raw`: stdout as is (default: trimmed), for NUL-separated lists and file contents. */
export function git(cwd: string, args: string[], o?: { env?: NodeJS.ProcessEnv; maxBuffer?: number; raw?: boolean }): string {
  try {
    const out = execFileSync('git', args, {
      cwd,
      env: o?.env ?? { ...process.env, ...gitRemoteEnv() },
      encoding: 'utf8',
      ...(o?.maxBuffer ? { maxBuffer: o.maxBuffer } : {}),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return o?.raw ? out : out.trim();
  } catch (e) {
    const err = e as { stderr?: string; status?: number | null };
    const stderr = (err.stderr ?? '').trim();
    throw new GitError(args, stderr, typeof err.status === 'number' ? err.status : null);
  }
}

/** Bound on one remote call (fetch, push, gh). ponytail: fixed; a config key if a slow origin ever needs more. */
export const REMOTE_TIMEOUT_MS = 120_000;

/**
 * `git` off the event loop, killed after `timeout` ms (0: never), so a slow or hung origin stalls only its own repository's queue (D-185).
 * For remote traffic, and with no bound for a checkout: a large one takes many seconds, during which the daemon must still answer (D-185a).
 */
export function gitAsync(cwd: string, args: string[], timeout = REMOTE_TIMEOUT_MS): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd, env: { ...process.env, ...gitRemoteEnv() }, encoding: 'utf8', timeout }, (e, stdout, stderr) => {
      if (!e) return resolve(stdout.trim());
      reject(new GitError(args, e.killed && timeout ? `timed out after ${timeout / 1000} s` : String(stderr).trim(), typeof e.code === 'number' ? e.code : null));
    });
    child.stdin?.end();
  });
}

/** The bytes of blob `sha` (no text decoding: a wireframe may be an image), or undefined if it is larger than `max`. */
export function gitBlob(cwd: string, sha: string, max: number): Buffer | undefined {
  if (Number(git(cwd, ['cat-file', '-s', sha])) > max) return undefined;
  return execFileSync('git', ['cat-file', 'blob', sha], { cwd, env: { ...process.env, ...gitRemoteEnv() }, maxBuffer: max, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Raw stdout of a git command, read through a bound: at most `max` bytes are kept and `truncated` says more was available (the child is killed then). */
export function gitBytes(cwd: string, args: string[], max: number): Promise<{ data: Buffer; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, env: { ...process.env, ...gitRemoteEnv() }, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let size = 0, truncated = false, stderr = '';
    child.stdout.on('data', (c: Buffer) => {
      if (truncated) return;
      const room = max - size;
      out.push(c.length > room ? c.subarray(0, room) : c);
      size += Math.min(c.length, room);
      if (c.length > room) { truncated = true; child.kill(); }
    });
    child.stderr.on('data', (c: Buffer) => { if (stderr.length < 8192) stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (truncated || code === 0) resolve({ data: Buffer.concat(out), truncated });
      else reject(new GitError(args, stderr.trim(), code));
    });
  });
}

/** A push refused because the remote moved: re-fetch and try again. `incorrect old value`: the remote moved after ref advertisement (mid-push race). */
export const NON_FAST_FORWARD = /non-fast-forward|\[rejected\]|fetch first|incorrect old value/;

export interface Queue { run<T>(fn: () => Promise<T> | T): Promise<T> }

export function createQueue(): Queue {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    run(fn) {
      const p = tail.then(() => fn());
      tail = p.catch(() => {}); // keep the chain alive after a failure
      return p;
    },
  };
}
