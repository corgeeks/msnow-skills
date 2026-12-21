import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { delimiter, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import { acquireInstanceLock, acquireStateLock, onShutdown, runShutdown } from './lifecycle.ts';
import { createBus } from './bus.ts';
import { openDb } from './db.ts';
import { git } from './git.ts';
import { createStore } from './store.ts';
import { makeRepos } from '../../test/fixtures/git-repos.ts';

const MAIN = join(import.meta.dirname, 'main.ts');
const CLI = join(import.meta.dirname, '../cli/main.ts');

async function waitFor(pred: () => Promise<unknown>, ms = 15_000) {
  for (const end = Date.now() + ms; !(await pred()); await sleep(50)) if (Date.now() > end) throw new Error(`timed out: ${pred}`);
}

test('second instance on same port rejects', async () => {
  const a = createServer();
  await acquireInstanceLock(a, 0);
  const port = (a.address() as AddressInfo).port;
  await assert.rejects(acquireInstanceLock(createServer(), port), { message: `daemon already running on 127.0.0.1:${port}` });
  a.close();
});

test('hooks run in reverse; hung hook is cut at graceMs', async () => {
  const order: number[] = [];
  onShutdown(() => { order.push(1); });
  onShutdown(() => new Promise(() => {})); // never resolves
  onShutdown(() => { order.push(3); });
  const server = createServer();
  await acquireInstanceLock(server, 0);
  const db = openDb(':memory:');
  const t0 = Date.now();
  await runShutdown({ server, db, graceMs: 100 });
  assert.deepEqual(order, [3]); // hook 1 is behind the hung one
  assert.ok(Date.now() - t0 < 2000);
  assert.ok(!db.isOpen);
  assert.ok(!server.listening);
});

test('one process owns a state directory; a file left by a dead process is taken over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-lock-'));
  const file = join(dir, 'daemon.pid');
  writeFileSync(file, `${spawnSync(process.execPath, ['-e', '']).pid}\n`); // exited
  acquireStateLock(dir);
  assert.equal(readFileSync(file, 'utf8'), `${process.pid}\n`);
  assert.throws(() => acquireStateLock(dir), { message: `daemon ${process.pid} already owns ${dir}` });
});

/** Isolated user config and state directories (never the developer's); `userConfig` is written when given. */
function isolated(userConfig?: object) {
  const xdg = mkdtempSync(join(tmpdir(), 'factory-xdg-'));
  if (userConfig) {
    mkdirSync(join(xdg, 'corgeek.net/software-factory'), { recursive: true });
    writeFileSync(join(xdg, 'corgeek.net/software-factory/config.json'), JSON.stringify(userConfig));
  }
  const xdgState = mkdtempSync(join(tmpdir(), 'factory-state-'));
  return { XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: xdgState, state: join(xdgState, 'corgeek.net/software-factory') };
}

/** Runs the daemon from a directory outside any repository with `env` added. */
async function startDaemon(args = ['--port', '0'], env: NodeJS.ProcessEnv = isolated()) {
  const child = spawn(process.execPath, [MAIN, ...args], { cwd: tmpdir(), stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env } });
  const [line] = (await once(createInterface({ input: child.stdout! }), 'line')) as [string];
  const m = line.match(/^factory daemon listening on (http:\/\/127\.0\.0\.1:\d+) \(state (.+)\)$/);
  assert.ok(m, line);
  assert.equal(m[2], join(env.XDG_STATE_HOME!, 'corgeek.net/software-factory'));
  return { child, base: m[1], state: m[2] };
}

test('smoke: a daemon outside any repository starts, serves health, exits 0 on SIGTERM (D-175)', async () => {
  const { child, base, state } = await startDaemon();
  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.ok, true);
  assert.deepEqual(health.repositories, []);
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.ok(existsSync(join(state, 'factory.db')));
});

test('the daemon binds the port of the user config when no --port is given', async () => {
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  const { child, base } = await startDaemon([], isolated({ port }));
  assert.equal(base, `http://127.0.0.1:${port}`);
  child.kill('SIGTERM');
  await once(child, 'exit');
});

test('a daemon outside any repository serves the registered repositories, refuses a second daemon on its state, and repo add reaches it without a restart (D-175)', async () => {
  const env = isolated();
  const [a, b, c] = [makeRepos(), makeRepos(), makeRepos()];
  mkdirSync(env.state, { recursive: true });
  const db = openDb(join(env.state, 'factory.db'));
  const store = createStore(db, createBus());
  store.createRepository({ name: 'a', path: a.root });
  store.createRepository({ name: 'b', path: b.root });
  db.close();
  // c's origin is a GitHub URL (factory repo add requires one); git in the daemon reads it from c's local origin.
  const github = 'https://github.com/o/c.git';
  git(c.root, ['remote', 'set-url', 'origin', github]);
  const n = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  const daemonEnv = { ...env, GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: `url.${c.origin}.insteadOf`, [`GIT_CONFIG_VALUE_${n}`]: github };
  const { child, base } = await startDaemon(['--port', '0'], daemonEnv);
  try {
    const health = async () => (await (await fetch(`${base}/api/health`)).json()) as { repositories: { name: string; path: string; main: { sha: string } | null }[] };
    const shaOf = (r: { root: string }) => git(r.root, ['rev-parse', 'origin/main']);
    await waitFor(async () => (await health()).repositories.every((r) => r.main));
    assert.deepEqual((await health()).repositories.map((r) => [r.name, r.path, r.main!.sha]), [['a', a.root, shaOf(a)], ['b', b.root, shaOf(b)]]);
    assert.ok(existsSync(join(env.state, 'repos/a/main')));

    // A second daemon on another port, same state directory: refused before it opens the database.
    const second = spawn(process.execPath, [MAIN, '--port', '0'], { cwd: tmpdir(), stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, ...env } });
    let stderr = '';
    second.stderr!.on('data', (d) => { stderr += d; });
    const [code] = await once(second, 'exit');
    assert.equal(code, 1);
    assert.match(stderr, new RegExp(`already owns ${env.state}`));

    // factory repo add (a stub gh and omp on PATH for its prerequisites) against the running daemon.
    const bin = mkdtempSync(join(tmpdir(), 'factory-bin-'));
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    writeFileSync(join(bin, 'omp'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const port = new URL(base).port;
    const out = execFileSync(process.execPath, [CLI, 'repo', 'add', c.root, '--name', 'c', '--port', port], {
      cwd: tmpdir(), encoding: 'utf8', env: { ...process.env, ...env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    });
    assert.equal(out.trim(), `added c ${c.root}`);
    await waitFor(async () => (await health()).repositories.find((r) => r.name === 'c')?.main);
    assert.equal((await health()).repositories.find((r) => r.name === 'c')!.main!.sha, shaOf(c));
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit');
  }
  assert.equal(existsSync(join(env.state, 'daemon.pid')), false);
});
