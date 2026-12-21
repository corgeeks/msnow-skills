import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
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

/** Runs the daemon from a directory outside any repository, with isolated user config and state directories (never the developer's), holding `userConfig` when given. */
async function startDaemon(args = ['--port', '0'], userConfig?: object) {
  const xdg = mkdtempSync(join(tmpdir(), 'factory-xdg-'));
  if (userConfig) {
    mkdirSync(join(xdg, 'corgeek.net/software-factory'), { recursive: true });
    writeFileSync(join(xdg, 'corgeek.net/software-factory/config.json'), JSON.stringify(userConfig));
  }
  const state = mkdtempSync(join(tmpdir(), 'factory-state-'));
  const child = spawn(process.execPath, [MAIN, ...args], { cwd: tmpdir(), stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: state } });
  const [line] = (await once(createInterface({ input: child.stdout! }), 'line')) as [string];
  const m = line.match(/^factory daemon listening on (http:\/\/127\.0\.0\.1:\d+) \(state (.+)\)$/);
  assert.ok(m, line);
  assert.equal(m[2], join(state, 'corgeek.net/software-factory'));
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
  const { child, base } = await startDaemon([], { port });
  assert.equal(base, `http://127.0.0.1:${port}`);
  child.kill('SIGTERM');
  await once(child, 'exit');
});
