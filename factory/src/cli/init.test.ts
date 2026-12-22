import { execFileSync } from 'node:child_process';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createBus } from '../daemon/bus.ts';
import { openDb } from '../daemon/db.ts';
import { createApiServer } from '../daemon/http.ts';
import { createStore } from '../daemon/store.ts';
import { DEFAULT_CONFIG } from '../shared/config.ts';
import { inspectRepo, testCommands, type Check, type RepoReport } from './init.ts';
import { daemonCheck, main } from './main.ts';
import { userConfigFile } from '../daemon/paths.ts';
import { oneRepository } from '../../test/fixtures/served.ts';

const tmp = (p: string) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

function repo(origin?: string, originMain = false): string {
  const dir = tmp('factory-init-');
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  if (origin) git(dir, 'remote', 'add', 'origin', origin);
  if (originMain) git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return dir;
}

/** A PATH holding git, a gh that is logged in and whose protection read fails with `protection404`, and `omp` only when asked. */
function stubPath(withOmp: boolean, protection404 = 'Branch not protected'): string {
  const dir = tmp('factory-path-');
  const realGit = process.env.PATH!.split(path.delimiter).map((d) => path.join(d, 'git')).find((f) => fs.existsSync(f))!;
  fs.symlinkSync(realGit, path.join(dir, 'git'));
  const script = (name: string, body: string) => fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  script('gh', `case "$*" in *protection*) echo "gh: ${protection404} (HTTP 404)" >&2; exit 1;; api*) echo "[]";; esac`);
  if (withOmp) script('omp', 'exit 0');
  return dir;
}

// The CLI reads the user config from XDG_CONFIG_HOME: point it at an empty directory so the real one is never read.
process.env.XDG_CONFIG_HOME = tmp('factory-xdg-');
const userConfig = (c: object) => {
  const file = userConfigFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(c));
};
const NO_DAEMON = { port: 1 }; // nothing listens on port 1; never fall back to a real daemon on the default port
userConfig(NO_DAEMON);

let stdout = '', stderr = '';
/** Runs the CLI in `cwd` (and with `PATH`, when given), capturing its output. */
async function cli(cwd: string, args: string[], PATH?: string): Promise<number> {
  stdout = ''; stderr = '';
  const capture = (stream: NodeJS.WriteStream, sink: (s: string) => void) => {
    const orig = stream.write.bind(stream);
    return mock.method(stream, 'write', (s: unknown, ...a: never[]) => (typeof s === 'string' ? (sink(s), true) : orig(s as Uint8Array, ...a)));
  };
  const before = { cwd: process.cwd(), PATH: process.env.PATH };
  process.chdir(cwd);
  if (PATH) process.env.PATH = PATH;
  const o = capture(process.stdout, (s) => (stdout += s));
  const e = capture(process.stderr, (s) => (stderr += s));
  try { return await main(args); } finally {
    o.mock.restore(); e.mock.restore();
    process.chdir(before.cwd); process.env.PATH = before.PATH;
  }
}

/** `repo add --dry-run --json` in `dir`, with a test command given unless `args` says otherwise. */
async function check(dir: string, protection404?: string, args = ['--test-cmd', 'npm test']) {
  const code = await cli(dir, ['repo', 'add', '--dry-run', '--json', ...args], stubPath(true, protection404));
  const [report]: RepoReport[] = JSON.parse(stdout);
  return { code, report, item: (name: string) => report.checks.find((c) => c.name === name)! };
}

test('init checks the machine from a directory that is not a git repository; omp missing exits 1, optional yq/jq and no daemon do not', async () => {
  const dir = tmp('factory-plain-');
  const machine = async (withOmp: boolean) => {
    const code = await cli(dir, ['init', '--json'], stubPath(withOmp));
    const checks: Check[] = JSON.parse(stdout).checks;
    return { code, item: (name: string) => checks.find((c) => c.name === name)!, missing: checks.filter((c) => !c.ok && !c.optional).map((c) => c.name) };
  };
  const missing = await machine(false);
  assert.equal(missing.code, 1);
  assert.deepEqual(missing.missing, ['omp']);
  assert.match(missing.item('omp').fix!, /install omp/);

  const ok = await machine(true);
  assert.equal(ok.code, 0, stdout);
  assert.equal(ok.item('jq').optional, true);
  assert.match(ok.item('daemon').detail, /none answers on port 1/);
  assert.equal(ok.item('daemon').optional, true);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(await cli(dir, ['init', 'x']), 64);
});

test('init reports a running daemon, a listener that is not one, and a broken user config', async (t) => {
  t.after(() => userConfig(NO_DAEMON));
  const dir = tmp('factory-plain-');
  const PATH = stubPath(true);
  const d = await daemonFor(repo());
  t.after(() => d.server.close());
  userConfig({ port: Number(d.port) });
  assert.equal(await cli(dir, ['init'], PATH), 0, stdout);
  assert.match(stdout, new RegExp(`ok +daemon: answers on port ${d.port}`));

  const http = await import('node:http');
  const other = http.createServer((_, res) => res.end('{"ok":true}')); // answers, but is no factory daemon
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
  t.after(() => other.close());
  userConfig({ port: (other.address() as AddressInfo).port });
  assert.equal(await cli(dir, ['init'], PATH), 1);
  assert.match(stdout, /not a factory daemon of this release/);

  fs.writeFileSync(userConfigFile(), '{ not json');
  assert.equal(await cli(dir, ['init'], PATH), 1);
  assert.match(stdout, /MISSING +user config/);
});

test('a port that accepts but does not answer in time is reported as maybe a busy daemon, not as none or another program', async (t) => {
  const http = await import('node:http');
  const slow = http.createServer(() => {}); // never answers
  await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
  t.after(() => { slow.closeAllConnections(); slow.close(); });
  const c = await daemonCheck((slow.address() as AddressInfo).port, 100);
  assert.equal(c.ok, false);
  assert.equal(c.optional, undefined);
  assert.match(c.detail, /no answer in 0\.1 s: a busy factory daemon/);
});

test('repo add --dry-run: a non-GitHub origin is missing, with the fix, and exits 1', async () => {
  const { code, item } = await check(repo('https://gitlab.com/o/r.git', true));
  assert.equal(code, 1);
  assert.equal(item('origin').ok, false);
  assert.match(item('origin').detail, /not GitHub/);
  assert.match(item('origin').fix!, /git remote set-url origin https:\/\/github\.com\//);
});

test('repo add --dry-run: an ssh:// origin is reported (D-45)', async () => {
  const { code, item } = await check(repo('ssh://git@github.com/o/r.git', true));
  assert.equal(code, 1);
  assert.match(item('origin').detail, /ssh:\/\/.*D-45/);
});

test('repo add --dry-run: no origin/main is missing, with the fix, and exits 1', async () => {
  const { code, item } = await check(repo('https://github.com/o/r.git'));
  assert.equal(code, 1);
  assert.equal(item('origin').ok, true);
  assert.equal(item('origin/main').ok, false);
  assert.match(item('origin/main').fix!, /git fetch origin main/);
});

test('repo add --dry-run reports protection on the base branch', async () => {
  const dir = repo('git@github.com:o/r.git', true);
  const ok = await check(dir);
  assert.equal(ok.code, 0, stdout);
  assert.equal(ok.report.facts!.baseProtection, 'no branch protection; no rulesets');
  // a bare 404 is also what a token without access to the settings gets: not proof of no protection
  assert.match((await check(dir, 'Not Found')).report.facts!.baseProtection!, /^branch protection unknown \(gh: Not Found/);
});

test('repo add reports a repository config the daemon would refuse', async () => {
  const dir = repo();
  fs.mkdirSync(path.join(dir, '.factory'));
  fs.writeFileSync(path.join(dir, '.factory/config.json'), JSON.stringify({ roles: {} }));
  const { code, item } = await check(dir);
  assert.equal(code, 1);
  assert.equal(item('repository config').ok, false);
  assert.match(item('repository config').detail, /roles is a machine setting.*user config/);
});

test('the test command and design doc are found in the repository; none found is a failed check', async () => {
  const dir = repo('https://github.com/o/r.git', true);
  const none = await check(dir, undefined, []);
  assert.equal(none.code, 1);
  assert.equal(none.item('test command').ok, false);
  assert.deepEqual(none.report.changes, []);

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  fs.mkdirSync(path.join(dir, 'web'));
  fs.writeFileSync(path.join(dir, 'web/package.json'), JSON.stringify({ scripts: { test: 'vitest' } }));
  fs.mkdirSync(path.join(dir, 'stub'));
  fs.writeFileSync(path.join(dir, 'stub/package.json'), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
  fs.mkdirSync(path.join(dir, 'docs/design'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs/design/architecture.md'), '#');
  assert.deepEqual(testCommands(dir), ['npm test', 'cd web && npm test']);
  const { code, report } = await check(dir, undefined, []);
  assert.equal(code, 0, stdout);
  assert.deepEqual(report.facts!.testCommands, ['npm test', 'cd web && npm test']);
  assert.deepEqual(report.config, { defaultTestCmd: 'npm test', architectureDoc: 'docs/design/architecture.md', baseBranch: 'main' });
});

test('a lockfile puts its own install before the tests: they run in a fresh worktree', () => {
  for (const [files, want] of [
    [['package-lock.json'], 'npm ci && npm test'],
    [['pnpm-lock.yaml'], 'pnpm install --frozen-lockfile && pnpm test'],
    [['yarn.lock'], 'yarn install --frozen-lockfile && yarn test'],
    [['yarn.lock', '.yarnrc.yml'], 'yarn install --immutable && yarn test'],
    [['bun.lock'], 'bun install --frozen-lockfile && bun run test'],
  ] as const) {
    const dir = tmp('factory-lock-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }));
    for (const f of files) fs.writeFileSync(path.join(dir, f), '');
    assert.deepEqual(testCommands(dir), [want]);
  }
});

test('--dry-run writes nothing, needs no daemon and prints both files with their contents', async () => {
  const dir = repo('https://github.com/o/r.git', true);
  assert.equal(await cli(dir, ['repo', 'add', '--test-cmd', 'npm test', '--dry-run'], stubPath(true)), 0, stderr + stdout);
  assert.equal(fs.existsSync(path.join(dir, '.factory')), false);
  assert.match(stdout, /would create \.factory\/config\.json:\n\{\n {2}"defaultTestCmd": "npm test",\n {2}"architectureDoc": null\n\}\n/);
  assert.match(stdout, /would create \.factory\/\.gitignore:\n\*\n/);
});

test('a new .gitignore is `*`; an existing one keeps its lines and gets the missing ones; config holds only the chosen keys', () => {
  const dir = repo();
  const file = (name: string) => inspectRepo(dir, { testCmd: 'make test', architectureDoc: 'ARCHITECTURE.md' }).changes.find((c) => c.path.endsWith(name))?.content;
  assert.equal(file('.gitignore'), '*\n'); // nothing under .factory/ is committed: everything is ignored, the .gitignore included
  assert.deepEqual(JSON.parse(file('config.json')!), { defaultTestCmd: 'make test', architectureDoc: 'ARCHITECTURE.md' });
  // an existing .gitignore (it may be committed) keeps its own lines and gets the missing ones
  fs.mkdirSync(path.join(dir, '.factory'));
  fs.writeFileSync(path.join(dir, '.factory/.gitignore'), 'notes/\nfactory.db\nmain/\n');
  assert.equal(file('.gitignore'), 'notes/\nfactory.db\nmain/\n*.local.*\n');
  // one that already ignores everything is left as it is
  fs.writeFileSync(path.join(dir, '.factory/.gitignore'), '*\n');
  assert.equal(file('.gitignore'), undefined);
  fs.writeFileSync(path.join(dir, '.factory/.gitignore'), '*'); // no trailing newline: still left alone
  assert.equal(file('.gitignore'), undefined);
  // ` *` is a different pattern to git (the space is part of it): it is not a catch-all
  fs.writeFileSync(path.join(dir, '.factory/.gitignore'), ' *\n');
  assert.equal(file('.gitignore'), ' *\n*.local.*\n');
});

test('an existing config is kept: only the keys named by a flag change', () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'Makefile'), 'test:\n\ttrue\n'); // found, but the config already says
  fs.mkdirSync(path.join(dir, '.factory'));
  const file = path.join(dir, '.factory/config.json');
  const before = { defaultTestCmd: './check', git: { baseBranch: 'dev' }, sessions: [{ name: 'mine', match: {} }] };
  fs.writeFileSync(file, JSON.stringify(before));
  const kept = inspectRepo(dir);
  assert.deepEqual(kept.changes, []);
  assert.equal(kept.config!.defaultTestCmd, './check');
  assert.equal(kept.config!.baseBranch, 'dev');
  const { changes } = inspectRepo(dir, { testCmd: 'make test' });
  assert.deepEqual(changes.map((c) => c.path), [file]);
  assert.deepEqual(JSON.parse(changes[0].content), { ...before, defaultTestCmd: 'make test' });
});

async function daemonFor(root: string) {
  const dir = tmp('factory-daemon-');
  const bus = createBus();
  const store = createStore(openDb(path.join(dir, 'f.db')), bus);
  const server = createApiServer({ store, bus, uiDir: path.join(dir, 'ui'), maxParallel: 1, config: DEFAULT_CONFIG, artifactsDir: path.join(dir, 'a'), repos: () => oneRepository(store, { root, mainDir: path.join(dir, 'm'), config: DEFAULT_CONFIG }) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: String((server.address() as AddressInfo).port) };
}

test('repo add registers many repositories at once: each with what was found in it, the unready ones reported, a second run harmless', async (t) => {
  const node = repo('https://github.com/o/node.git', true);
  fs.writeFileSync(path.join(node, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }));
  fs.writeFileSync(path.join(node, 'package-lock.json'), '{}');
  const make = repo('https://github.com/o/make.git', true);
  fs.writeFileSync(path.join(make, 'Makefile'), 'test:\n\ttrue\n');
  const untested = repo('https://github.com/o/untested.git', true);
  const plain = tmp('factory-plain-');
  const inside = path.join(node, 'sub'); // a directory of another repository is not one itself
  fs.mkdirSync(inside);

  const d = await daemonFor(node);
  t.after(() => { d.server.close(); userConfig(NO_DAEMON); });
  const PATH = stubPath(true);
  const cmd = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, '.factory/config.json'), 'utf8')).defaultTestCmd;
  const reg = async () => ((await (await fetch(`http://127.0.0.1:${d.port}/api/repositories`)).json()) as { path: string }[]).map((r) => r.path).sort();

  assert.equal(await cli(plain, ['repo', 'add', node], PATH), 2); // no daemon: nothing is written
  assert.equal(fs.existsSync(path.join(node, '.factory')), false);

  userConfig({ port: Number(d.port) });
  const status = git(node, 'status', '--short');
  const all = [untested, plain, inside, node, make];
  assert.equal(await cli(plain, ['repo', 'add', ...all], PATH), 1);
  assert.deepEqual(await reg(), [node, make].sort());
  assert.equal(cmd(node), 'npm ci && npm test');
  assert.equal(cmd(make), 'make test');
  assert.equal(git(node, 'status', '--short'), status); // git ignores what was written
  assert.match(stderr, /MISSING +test command: none found/);
  assert.match(stderr, new RegExp(`${plain} is not inside a git repository`));
  assert.match(stderr, new RegExp(`${inside} is not the main checkout`));
  for (const dir of [untested, plain, inside]) assert.equal(fs.existsSync(path.join(dir, '.factory')), false);

  assert.equal(await cli(plain, ['repo', 'add', node, make], PATH), 0, stderr);
  assert.equal(stdout.match(/^already registered as /gm)?.length, 2);
  assert.equal(await cli(plain, ['repo', 'add', untested, '--test-cmd', './check'], PATH), 0, stderr);
  assert.equal(cmd(untested), './check');
  assert.equal(await cli(node, ['repo', 'add', '--test-cmd', 'npm run ci'], PATH), 0, stderr);
  assert.match(stdout, /already registered as .*restart the daemon/);
  assert.equal(cmd(node), 'npm run ci');
});

test('without --port, an argument error is still exit 64 when no daemon listens', async () => {
  const dir = repo();
  try {
    assert.equal(await cli(dir, ['add']), 64);
    assert.match(stderr, /add requires --title/);
    assert.equal(await cli(dir, ['status']), 2);
  } finally { userConfig(NO_DAEMON); }
});

test('repo add refuses symlinked targets', () => {
  const outside = tmp('factory-outside-');
  fs.writeFileSync(path.join(outside, 'ignore'), 'mine\n');
  for (const [name, target] of [['.gitignore', 'ignore'], ['config.json', 'absent.json']]) { // the second one dangles
    const dir = repo();
    fs.mkdirSync(path.join(dir, '.factory'));
    fs.symlinkSync(path.join(outside, target), path.join(dir, '.factory', name));
    const r = inspectRepo(dir, { testCmd: 'x' });
    assert.match(r.checks.find((c) => !c.ok)!.detail, new RegExp(`${name} is a symlink`));
    assert.deepEqual(r.changes, []);
  }
});

test('--base-branch: the check looks at that branch of origin, and it is written to the config unless it is main', () => {
  const dir = repo();
  const cfg = (baseBranch?: string) => JSON.parse(inspectRepo(dir, { testCmd: 'npm test', baseBranch }).changes.find((c) => c.path.endsWith('config.json'))!.content);
  assert.deepEqual(cfg('feat/mvp-3').git, { baseBranch: 'feat/mvp-3' });
  assert.deepEqual(cfg('main').git, undefined);
  assert.deepEqual(cfg().git, undefined);
  const c = inspectRepo(dir, { baseBranch: 'feat/mvp-3' }).checks.find((x) => x.name === 'origin/feat/mvp-3')!;
  assert.equal(c.ok, false);
  assert.match(c.fix!, /git push -u origin feat\/mvp-3/);
});
