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
import { checkInit, planInit, testCommands, type InitReport } from './init.ts';
import { main } from './main.ts';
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

async function check(dir: string, withOmp: boolean, protection404?: string) {
  const code = await cli(dir, ['init', '--check', '--json'], stubPath(withOmp, protection404));
  const report: InitReport = JSON.parse(stdout);
  return { code, report, item: (name: string) => report.checks.find((c) => c.name === name)! };
}

test('--check: a non-GitHub origin is missing, with the fix, and exits 1', async () => {
  const { code, item } = await check(repo('https://gitlab.com/o/r.git', true), true);
  assert.equal(code, 1);
  assert.equal(item('origin').ok, false);
  assert.match(item('origin').detail, /not GitHub/);
  assert.match(item('origin').fix!, /git remote set-url origin https:\/\/github\.com\//);
});

test('--check: an ssh:// origin is reported (D-45)', async () => {
  const { code, item } = await check(repo('ssh://git@github.com/o/r.git', true), true);
  assert.equal(code, 1);
  assert.match(item('origin').detail, /ssh:\/\/.*D-45/);
});

test('--check: no origin/main is missing, with the fix, and exits 1', async () => {
  const { code, item } = await check(repo('https://github.com/o/r.git'), true);
  assert.equal(code, 1);
  assert.equal(item('origin').ok, true);
  assert.equal(item('origin/main').ok, false);
  assert.match(item('origin/main').fix!, /git fetch origin main/);
});

test('--check: omp missing from PATH exits 1; with it the same repo passes, and optional yq/jq do not fail it', async () => {
  const dir = repo('git@github.com:o/r.git', true);
  const missing = await check(dir, false);
  assert.equal(missing.code, 1);
  assert.equal(missing.item('omp').ok, false);
  assert.match(missing.item('omp').fix!, /install omp/);
  assert.deepEqual(missing.report.checks.filter((c) => !c.ok && !c.optional).map((c) => c.name), ['omp']);

  const ok = await check(dir, true);
  assert.equal(ok.code, 0, stdout);
  assert.equal(ok.item('jq').optional, true);
  assert.equal(ok.report.facts!.mainProtection, 'no branch protection; no rulesets');
  // a bare 404 is also what a token without access to the settings gets: not proof of no protection
  assert.match((await check(dir, true, 'Not Found')).report.facts!.mainProtection, /^branch protection unknown \(gh: Not Found/);
});

test('init --check reports a repository config the daemon would refuse', async () => {
  const dir = repo();
  fs.mkdirSync(path.join(dir, '.factory'));
  fs.writeFileSync(path.join(dir, '.factory/config.json'), JSON.stringify({ roles: {} }));
  const { code, item } = await check(dir, true);
  assert.equal(code, 1);
  assert.equal(item('repository config').ok, false);
  assert.match(item('repository config').detail, /roles is a machine setting.*user config/);
});

test('candidate test commands of a package.json repo, at the root and one level down; design docs', async () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  fs.mkdirSync(path.join(dir, 'web'));
  fs.writeFileSync(path.join(dir, 'web/package.json'), JSON.stringify({ scripts: { test: 'vitest' } }));
  fs.mkdirSync(path.join(dir, 'stub'));
  fs.writeFileSync(path.join(dir, 'stub/package.json'), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
  fs.mkdirSync(path.join(dir, 'docs/design'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs/design/architecture.md'), '#');
  assert.deepEqual(testCommands(dir), ['npm test', 'cd web && npm test']);
  const { report } = await check(dir, true);
  assert.deepEqual(report.facts!.testCommands, ['npm test', 'cd web && npm test']);
  assert.deepEqual(report.facts!.architectureDocs, ['docs/design/architecture.md']);
});

test('--dry-run writes nothing and prints both files with their contents', async () => {
  const dir = repo();
  assert.equal(await cli(dir, ['init', '--test-cmd', 'npm test', '--no-architecture-doc', '--dry-run']), 0, stderr);
  assert.equal(fs.existsSync(path.join(dir, '.factory')), false);
  assert.match(stdout, /would create \.factory\/config\.json:\n\{\n {2}"defaultTestCmd": "npm test",\n {2}"architectureDoc": null\n\}\n/);
  assert.match(stdout, /would create \.factory\/\.gitignore:\n\*\n/);
  assert.match(stdout, /would register .* with the daemon/);
  assert.doesNotMatch(stdout, /config\.local\.json/);
});

test('a new .gitignore is `*`; an existing one keeps its lines and gets the missing ones; config holds only the chosen keys', () => {
  const dir = repo();
  const opts = { testCmd: 'make test', architectureDoc: 'ARCHITECTURE.md', force: false };
  const file = (name: string) => planInit(dir, opts).find((c) => c.path.endsWith(name))!.content;
  assert.equal(file('.gitignore'), '*\n'); // nothing under .factory/ is committed: everything is ignored, the .gitignore included
  assert.deepEqual(JSON.parse(file('config.json')), { defaultTestCmd: 'make test', architectureDoc: 'ARCHITECTURE.md' });
  // an existing .gitignore (it may be committed) keeps its own lines and gets the missing ones
  fs.mkdirSync(path.join(dir, '.factory'));
  fs.writeFileSync(path.join(dir, '.factory/.gitignore'), 'notes/\nfactory.db\nmain/\n');
  assert.equal(file('.gitignore'), 'notes/\nfactory.db\nmain/\n*.local.*\n');
  // one that already ignores everything is left as it is
  fs.writeFileSync(path.join(dir, '.factory/.gitignore'), '*\n');
  assert.equal(planInit(dir, opts).some((c) => c.path.endsWith('.gitignore')), false);
  fs.writeFileSync(path.join(dir, '.factory/.gitignore'), '*'); // no trailing newline: still left alone
  assert.equal(planInit(dir, opts).some((c) => c.path.endsWith('.gitignore')), false);
  // ` *` is a different pattern to git (the space is part of it): it is not a catch-all
  fs.writeFileSync(path.join(dir, '.factory/.gitignore'), ' *\n');
  assert.equal(file('.gitignore'), ' *\n*.local.*\n');
});

test('init on a feature branch with uncommitted work leaves git status as it was', async () => {
  const dir = repo();
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  g('checkout', '-q', '-b', 'feat/x');
  fs.writeFileSync(path.join(dir, 'wip.txt'), 'work in progress\n');
  const before = g('status', '--short');
  assert.equal(await cli(dir, ['init', '--test-cmd', 'npm test', '--no-architecture-doc']), 0, stderr);
  assert.equal(g('status', '--short'), before); // config.json and .gitignore are ignored
  assert.equal(fs.readFileSync(path.join(dir, '.factory/.gitignore'), 'utf8'), '*\n');
  assert.equal(g('status', '--short', '--ignored', '--', '.factory').trim(), '!! .factory/');
});

async function daemonFor(root: string) {
  const dir = tmp('factory-daemon-');
  const bus = createBus();
  const store = createStore(openDb(path.join(dir, 'f.db')), bus);
  const server = createApiServer({ store, bus, uiDir: path.join(dir, 'ui'), maxParallel: 1, config: DEFAULT_CONFIG, artifactsDir: path.join(dir, 'a'), repos: () => oneRepository(store, { root, mainDir: path.join(dir, 'm'), config: DEFAULT_CONFIG }) });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: String((server.address() as AddressInfo).port) };
}

const init = (dir: string, ...extra: string[]) => cli(dir, ['init', '--test-cmd', 'npm test', '--no-architecture-doc', ...extra]);

test('init takes no --port; a client command reads the port from the user config; a second init needs --force', async (t) => {
  const dir = repo();
  const d = await daemonFor(dir);
  t.after(() => d.server.close());
  assert.equal(await init(dir, '--port', d.port), 64);
  assert.match(stderr, /init takes no --port.*user config/);
  assert.equal(fs.existsSync(path.join(dir, '.factory')), false);
  assert.equal(await init(dir), 0, stderr);
  assert.equal(fs.existsSync(path.join(dir, '.factory/config.local.json')), false);
  userConfig({ port: Number(d.port) });
  t.after(() => userConfig(NO_DAEMON));
  assert.equal(await cli(dir, ['status']), 0, stderr);
  assert.match(stdout, /no items/);

  userConfig(NO_DAEMON); // the daemon would register the repository, which fails the check here
  assert.equal(await init(dir), 1);
  assert.match(stderr, /config\.json already exists; pass --force/);
  assert.equal(await init(dir, '--force', '--test-cmd', 'make test'), 0, stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.factory/config.json'), 'utf8')).defaultTestCmd, 'make test');
});


test('init with no daemon answering writes the files and prints the commands to run', async () => {
  const dir = repo();
  assert.equal(await init(dir), 0, stderr);
  assert.ok(fs.existsSync(path.join(dir, '.factory/config.json')));
  assert.match(stdout, /no factory daemon answers on port 1, so \S+ is not registered yet/);
  assert.match(stdout, /\n {2}factory daemon\n/);
  assert.match(stdout, new RegExp(`\\n {2}factory repo add ${dir}\\n`));
});

test('init registers the repository with a running daemon; a second init finds it registered; one that fails the check is not registered', async (t) => {
  const dir = repo('https://github.com/o/r.git', true);
  const d = await daemonFor(dir);
  t.after(() => { d.server.close(); userConfig(NO_DAEMON); });
  userConfig({ port: Number(d.port) });
  const PATH = stubPath(true);
  const reg = async () => (await fetch(`http://127.0.0.1:${d.port}/api/repositories`)).json() as Promise<{ name: string; path: string }[]>;

  assert.equal(await cli(dir, ['init', '--test-cmd', 'npm test', '--no-architecture-doc', '--dry-run'], PATH), 0, stderr);
  assert.deepEqual(await reg(), []);
  assert.equal(await cli(dir, ['init', '--test-cmd', 'npm test', '--no-architecture-doc'], PATH), 0, stderr);
  assert.match(stdout, /^added \S+ /m);
  assert.deepEqual((await reg()).map((r) => r.path), [dir]);
  assert.equal(await cli(dir, ['init', '--force', '--test-cmd', 'make test', '--no-architecture-doc'], PATH), 0, stderr);
  assert.match(stdout, /already registered as /);

  const bare = repo(); // no origin: files are written, registration is refused
  assert.equal(await cli(bare, ['init', '--test-cmd', 'npm test', '--no-architecture-doc'], PATH), 1);
  assert.match(stderr, /not ready to register/);
  assert.ok(fs.existsSync(path.join(bare, '.factory/config.json')));
  assert.equal((await reg()).length, 1);
});

test('init with a broken user config writes nothing; a listener that is not a factory daemon is reported after the files', async (t) => {
  const dir = repo();
  fs.mkdirSync(path.dirname(userConfigFile()), { recursive: true });
  fs.writeFileSync(userConfigFile(), '{ not json');
  t.after(() => userConfig(NO_DAEMON));
  assert.equal(await init(dir), 1);
  assert.match(stderr, /config/);
  assert.equal(fs.existsSync(path.join(dir, '.factory')), false);

  const http = await import('node:http');
  const other = http.createServer((_, res) => res.end('{"ok":true}')); // answers, but is no factory daemon
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
  t.after(() => other.close());
  userConfig({ port: (other.address() as AddressInfo).port });
  assert.equal(await init(dir), 1);
  assert.match(stderr, /not a factory daemon of this release/);
  assert.ok(fs.existsSync(path.join(dir, '.factory/config.json')));
});

test('without --port, an argument error is still exit 64 when no daemon listens', async () => {
  const dir = repo();
  try {
    assert.equal(await cli(dir, ['add']), 64);
    assert.match(stderr, /add requires --title/);
    assert.equal(await cli(dir, ['status']), 2);
  } finally { userConfig(NO_DAEMON); }
});

test('init refuses symlinked targets', async () => {
  const outside = tmp('factory-outside-');
  fs.writeFileSync(path.join(outside, 'ignore'), 'mine\n');
  const linked = repo();
  fs.mkdirSync(path.join(linked, '.factory'));
  fs.symlinkSync(path.join(outside, 'ignore'), path.join(linked, '.factory/.gitignore'));
  assert.equal(await init(linked), 1);
  assert.match(stderr, /\.gitignore is a symlink/);
  assert.equal(fs.readFileSync(path.join(outside, 'ignore'), 'utf8'), 'mine\n');
  assert.equal(fs.existsSync(path.join(linked, '.factory/config.json')), false);

  const dangling = repo();
  fs.mkdirSync(path.join(dangling, '.factory'));
  fs.symlinkSync(path.join(outside, 'absent.json'), path.join(dangling, '.factory/config.json'));
  assert.equal(await init(dangling), 1);
  assert.match(stderr, /config\.json is a symlink/);
  assert.equal(fs.existsSync(path.join(outside, 'absent.json')), false);
});

test('--base-branch: the check looks at that branch of origin, and init writes it to the config unless it is main', async () => {
  const dir = repo();
  const opts = { testCmd: 'npm test', architectureDoc: null, force: false };
  const cfg = (baseBranch?: string) => JSON.parse(planInit(dir, { ...opts, baseBranch }).find((c) => c.path.endsWith('config.json'))!.content);
  assert.deepEqual(cfg('feat/mvp-3').git, { baseBranch: 'feat/mvp-3' });
  assert.deepEqual(cfg('main').git, undefined);
  assert.deepEqual(cfg().git, undefined);
  const r = await checkInit(dir, process.env, 'feat/mvp-3');
  const c = r.checks.find((x) => x.name === 'origin/feat/mvp-3')!;
  assert.equal(c.ok, false);
  assert.match(c.fix!, /git push -u origin feat\/mvp-3/);
  assert.equal(await cli(dir, ['init', '--check', '--base-branch', '-x']), 64);
});
