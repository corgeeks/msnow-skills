import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { makeRepos } from '../../test/fixtures/git-repos.ts';
import { git } from './git.ts';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { AddressInfo } from 'node:net';
import { acquireInstanceLock, onShutdown, runShutdown } from './lifecycle.ts';
import { openDb } from './db.ts';

const MAIN = join(import.meta.dirname, 'main.ts');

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

/** Runs the daemon with an isolated user config directory (never the developer's), holding `userConfig` when given. */
async function startDaemon(root: string, args = ['--port', '0'], userConfig?: object) {
  const xdg = mkdtempSync(join(tmpdir(), 'factory-xdg-'));
  if (userConfig) {
    mkdirSync(join(xdg, 'corgeek.net/software-factory'), { recursive: true });
    writeFileSync(join(xdg, 'corgeek.net/software-factory/config.json'), JSON.stringify(userConfig));
  }
  const child = spawn(process.execPath, [MAIN, '--root', root, ...args], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, XDG_CONFIG_HOME: xdg } });
  const [line] = (await once(createInterface({ input: child.stdout! }), 'line')) as [string];
  const m = line.match(/^factory daemon listening on (http:\/\/127\.0\.0\.1:\d+) \(root (.+)\)$/);
  assert.ok(m, line);
  return { child, base: m[1] };
}

test('smoke: daemon starts, serves health, exits 0 on SIGTERM', async () => {
  const { root, origin } = makeRepos(); // daemon needs an `origin` to prepare `.factory/main`
  const before = git(origin, ['rev-parse', 'main']);
  const { child, base } = await startDaemon(root);
  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.ok, true);
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.ok(existsSync(join(root, '.factory/live/factory.db')));
  assert.equal(git(origin, ['rev-parse', 'main']), before); // the daemon publishes nothing
});

test('the daemon binds the port of the user config when no --port is given', async () => {
  const { root } = makeRepos();
  const probe = createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  const { child, base } = await startDaemon(root, [], { port });
  assert.equal(base, `http://127.0.0.1:${port}`);
  child.kill('SIGTERM');
  await once(child, 'exit');
});

test('a daemon started in a linked worktree refuses, naming the main worktree (D-173)', async () => {
  const { root } = makeRepos();
  const linked = `${root}-linked`;
  git(root, ['worktree', 'add', '-q', '--detach', linked]);
  const child = spawn(process.execPath, [MAIN, '--root', linked, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr!.on('data', (d) => { err += d; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 1);
  assert.match(err, /is a linked worktree of .*Start the daemon from the main worktree/);
  assert.equal(existsSync(join(linked, '.factory/live')), false);
});
