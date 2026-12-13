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
  assert.ok(ok.report.facts!.firstFreePort >= DEFAULT_CONFIG.port);
  // a bare 404 is also what a token without access to the settings gets: not proof of no protection
  assert.match((await check(dir, true, 'Not Found')).report.facts!.mainProtection, /^branch protection unknown \(gh: Not Found/);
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
  assert.equal(await cli(dir, ['init', '--test-cmd', 'npm test', '--no-architecture-doc', '--state', 'personal', '--dry-run']), 0, stderr);
  assert.equal(fs.existsSync(path.join(dir, '.factory')), false);
  assert.match(stdout, /would create \.factory\/config\.json:\n\{\n {2}"defaultTestCmd": "npm test",\n {2}"architectureDoc": null,/);
  assert.match(stdout, /would create \.factory\/\.gitignore:\n\*\n/);
  assert.doesNotMatch(stdout, /config\.local\.json/);
});

test('personal .gitignore ignores factory.db, shared does not; config holds only the chosen keys', () => {
  const dir = repo();
  const opts = { testCmd: 'make test', architectureDoc: 'ARCHITECTURE.md', force: false };
  const file = (state: 'personal' | 'shared', name: string) => planInit(dir, { ...opts, state }).find((c) => c.path.endsWith(name))!.content;
  assert.equal(file('personal', '.gitignore'), '*\n'); // personal commits nothing: everything under .factory/ is ignored, the .gitignore included
  assert.equal(file('shared', '.gitignore'), 'main/\nlive/\nworktrees/\nsessions/\nartifacts/\n*.local.*\n');
  assert.deepEqual(JSON.parse(file('shared', 'config.json')), { defaultTestCmd: 'make test', architectureDoc: 'ARCHITECTURE.md', git: { commitState: true } });
  // an existing .gitignore keeps its own lines; switching to shared drops factory.db so the snapshot can be committed
  fs.mkdirSync(path.join(dir, '.factory'));
  fs.writeFileSync(path.join(dir, '.factory/.gitignore'), 'notes/\nfactory.db\nmain/\n');
  assert.equal(file('shared', '.gitignore'), 'notes/\nmain/\nlive/\nworktrees/\nsessions/\nartifacts/\n*.local.*\n');
  // personal with an existing .gitignore (it may be committed): its lines are kept and the missing ones added
  assert.equal(file('personal', '.gitignore'), 'notes/\nfactory.db\nmain/\nlive/\nworktrees/\nsessions/\nartifacts/\n*.local.*\n');
  // one that already ignores everything is left as it is; switching to shared drops the `*` so the files can be committed
  fs.writeFileSync(path.join(dir, '.factory/.gitignore'), '*\n');
  assert.equal(planInit(dir, { ...opts, state: 'personal' }).some((c) => c.path.endsWith('.gitignore')), false);
  assert.equal(file('shared', '.gitignore'), 'main/\nlive/\nworktrees/\nsessions/\nartifacts/\n*.local.*\n');
});

test('personal init on a feature branch with uncommitted work leaves git status as it was', async () => {
  const dir = repo();
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  g('checkout', '-q', '-b', 'feat/x');
  fs.writeFileSync(path.join(dir, 'wip.txt'), 'work in progress\n');
  const before = g('status', '--short');
  assert.equal(await cli(dir, ['init', '--test-cmd', 'npm test', '--no-architecture-doc', '--state', 'personal', '--port', '7400']), 0, stderr);
  assert.equal(g('status', '--short'), before); // config.json, .gitignore and config.local.json are all ignored
  assert.equal(fs.readFileSync(path.join(dir, '.factory/.gitignore'), 'utf8'), '*\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.factory/config.local.json'), 'utf8')).port, 7400);
  assert.equal(g('status', '--short', '--ignored', '--', '.factory').trim(), '!! .factory/');
});

async function daemonFor(root: string) {
  const dir = tmp('factory-daemon-');
  const bus = createBus();
  const server = createApiServer({ store: createStore(openDb(path.join(dir, 'f.db')), bus), bus, uiDir: path.join(dir, 'ui'), root, maxParallel: 1, config: DEFAULT_CONFIG, artifactsDir: path.join(dir, 'a'), mainDir: path.join(dir, 'm') });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: String((server.address() as AddressInfo).port) };
}

const init = (dir: string, ...extra: string[]) => cli(dir, ['init', '--test-cmd', 'npm test', '--no-architecture-doc', '--state', 'shared', ...extra]);

test('--port goes to config.local.json and a client command reads it; a second init needs --force', async (t) => {
  const dir = repo();
  const d = await daemonFor(dir);
  t.after(() => d.server.close());
  assert.equal(await init(dir, '--port', d.port), 0, stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.factory/config.local.json'), 'utf8')), { port: Number(d.port) });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.factory/config.json'), 'utf8')).port, undefined);
  assert.equal(await cli(dir, ['status']), 0, stderr);
  assert.match(stdout, /no items/);

  assert.equal(await init(dir), 1);
  assert.match(stderr, /config\.json already exists; pass --force/);
  assert.equal(await init(dir, '--force', '--test-cmd', 'make test'), 0, stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.factory/config.json'), 'utf8')).defaultTestCmd, 'make test');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.factory/config.local.json'), 'utf8')), { port: Number(d.port) }, 'no --port leaves the local port');
});

test('a client whose configured port answers for another repo is refused with exit 1', async (t) => {
  const dir = repo();
  const d = await daemonFor(repo());
  t.after(() => d.server.close());
  assert.equal(await init(dir, '--port', d.port), 0, stderr);
  assert.equal(await cli(dir, ['status']), 1);
  assert.match(stderr, new RegExp(`daemon on port ${d.port} serves .*, not ${dir}\\.`));
  assert.equal(await cli(dir, ['status', '--port', d.port]), 0, 'an explicit --port names the daemon');
});

test('without --port, an argument error is still exit 64 when no daemon listens', async () => {
  const dir = repo();
  fs.mkdirSync(path.join(dir, '.factory'));
  fs.writeFileSync(path.join(dir, '.factory/config.json'), JSON.stringify({ port: 1 })); // nothing listens on port 1
  assert.equal(await cli(dir, ['add']), 64);
  assert.match(stderr, /add requires --title/);
  assert.equal(await cli(dir, ['status']), 2);
});

test('init refuses symlinked targets, a local commitState that contradicts --state, and a port git would not ignore', async () => {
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

  const state = repo();
  fs.mkdirSync(path.join(state, '.factory'));
  fs.writeFileSync(path.join(state, '.factory/config.local.json'), JSON.stringify({ git: { commitState: false } }));
  assert.equal(await init(state), 1, 'shared asked, personal in effect');
  assert.match(stderr, /sets git\.commitState to false, which overrides --state shared/);

  const negated = repo();
  fs.mkdirSync(path.join(negated, '.factory'));
  fs.writeFileSync(path.join(negated, '.factory/.gitignore'), '*.local.*\n!config.local.json\n');
  assert.equal(await init(negated, '--port', '7318'), 1);
  assert.match(stderr, /git does not ignore .*config\.local\.json, so the port was not written/);
  assert.equal(fs.existsSync(path.join(negated, '.factory/config.local.json')), false);
  assert.match(stdout, /created \.factory\/config\.json/);
});

test('--base-branch: the check looks at that branch of origin, and init writes it to the config unless it is main', async () => {
  const dir = repo();
  const opts = { testCmd: 'npm test', architectureDoc: null, force: false, state: 'personal' as const };
  const cfg = (baseBranch?: string) => JSON.parse(planInit(dir, { ...opts, baseBranch }).find((c) => c.path.endsWith('config.json'))!.content);
  assert.deepEqual(cfg('feat/mvp-3').git, { commitState: false, baseBranch: 'feat/mvp-3' });
  assert.deepEqual(cfg('main').git, { commitState: false });
  assert.deepEqual(cfg().git, { commitState: false });
  const r = await checkInit(dir, process.env, undefined, 'feat/mvp-3');
  const c = r.checks.find((x) => x.name === 'origin/feat/mvp-3')!;
  assert.equal(c.ok, false);
  assert.match(c.fix!, /git push -u origin feat\/mvp-3/);
  assert.equal(await cli(dir, ['init', '--check', '--base-branch', '-x']), 64);
});
