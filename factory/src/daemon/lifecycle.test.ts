import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { makeRepos } from '../../test/fixtures/git-repos.ts';
import { git } from './git.ts';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { AddressInfo } from 'node:net';
import { acquireInstanceLock, onShutdown, runShutdown } from './lifecycle.ts';
import { openDb } from './db.ts';
import { createBus } from './bus.ts';
import { createStore } from './store.ts';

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

async function startDaemon(root: string) {
  const child = spawn(process.execPath, [MAIN, '--root', root, '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [line] = (await once(createInterface({ input: child.stdout! }), 'line')) as [string];
  const m = line.match(/^factory daemon listening on (http:\/\/127\.0\.0\.1:\d+) \(root (.+)\)$/);
  assert.ok(m, line);
  return { child, base: m[1] };
}

test('smoke: daemon starts, serves health, exits 0 on SIGTERM', async () => {
  const { root, origin } = makeRepos(); // daemon needs an `origin` to prepare `.factory/main`
  mkdirSync(join(root, '.factory'));
  writeFileSync(join(root, '.factory/config.json'), JSON.stringify({ git: { commitState: true } })); // shared mode: the shutdown flush commits and pushes
  const { child, base } = await startDaemon(root);
  const health = await (await fetch(`${base}/api/health`)).json();
  assert.equal(health.ok, true);
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.ok(existsSync(join(root, '.factory/live/factory.db')));
  assert.equal(git(origin, ['log', '-1', '--format=%s', 'factory/state']), 'factory: state (shutdown)');
  assert.equal(git(origin, ['log', '-1', '--format=%s', 'main']), 'init'); // state never goes to main
});

test('shared mode migration: a checkout behind origin/main seeds from the snapshot tracked there, and the first state commit carries it', async () => {
  const { dir, origin, root } = makeRepos();
  // Another clone pushes the pre-D-159 snapshot to main; `root` never pulls it.
  const other = join(dir, 'other');
  git(dir, ['clone', origin, other]);
  mkdirSync(join(other, '.factory'));
  const db = openDb(join(other, '.factory/factory.db'));
  createStore(db, createBus()).createItem({ title: 'tracked' });
  db.close();
  git(other, ['add', '-f', '.factory/factory.db']);
  git(other, ['-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-m', 'snapshot']);
  git(other, ['push', 'origin', 'main']);
  const mainBefore = git(origin, ['rev-parse', 'main']);
  mkdirSync(join(root, '.factory'));
  writeFileSync(join(root, '.factory/config.json'), JSON.stringify({ git: { commitState: true } }));
  const { child, base } = await startDaemon(root);
  try {
    const items = await (await fetch(`${base}/api/items`)).json();
    assert.deepEqual(items.map((i: { title: string }) => i.title), ['tracked']);
  } finally {
    child.kill('SIGTERM'); // shutdown flush creates factory/state
    await once(child, 'exit');
  }
  assert.equal(git(origin, ['log', '-1', '--format=%s', 'factory/state']), 'factory: state (shutdown)');
  assert.equal(git(origin, ['rev-parse', 'main']), mainBefore);
});

test('shared mode: a fresh clone seeds its live DB from factory/state, not from a snapshot tracked on main', async () => {
  const { dir, origin, root } = makeRepos();
  const shared = JSON.stringify({ git: { commitState: true } });
  // A pre-D-159 snapshot tracked on main: stale once the state branch exists.
  mkdirSync(join(root, '.factory/live'), { recursive: true });
  let db = openDb(join(root, '.factory/factory.db'));
  createStore(db, createBus()).createItem({ title: 'stale' });
  db.close();
  git(root, ['add', '-f', '.factory/factory.db']);
  git(root, ['commit', '-m', 'old snapshot']);
  git(root, ['push', 'origin', 'main']);
  writeFileSync(join(root, '.factory/config.json'), shared);
  db = openDb(join(root, '.factory/live/factory.db'));
  createStore(db, createBus()).createItem({ title: 'current' });
  db.close();
  const mainBefore = git(origin, ['rev-parse', 'main']);
  const a = await startDaemon(root);
  a.child.kill('SIGTERM'); // shutdown flush pushes the state branch
  await once(a.child, 'exit');
  assert.equal(git(origin, ['rev-parse', 'main']), mainBefore);

  const fresh = join(dir, 'fresh');
  git(dir, ['clone', origin, fresh]);
  writeFileSync(join(fresh, '.factory/config.json'), shared);
  const b = await startDaemon(fresh);
  try {
    const items = await (await fetch(`${b.base}/api/items`)).json();
    assert.deepEqual(items.map((i: { title: string }) => i.title), ['current']);
  } finally {
    b.child.kill('SIGTERM');
    await once(b.child, 'exit');
  }
});

test('seeds live DB from committed DB', async () => {
  const { root } = makeRepos();
  mkdirSync(join(root, '.factory'));
  const db = openDb(join(root, '.factory/factory.db'));
  createStore(db, createBus()).createItem({ title: 'seeded' });
  db.close();
  const { child, base } = await startDaemon(root);
  try {
    const items = await (await fetch(`${base}/api/items`)).json();
    assert.deepEqual(items.map((i: { title: string }) => i.title), ['seeded']);
  } finally {
    child.kill('SIGTERM');
    await once(child, 'exit');
  }
});

test('personal mode refuses to start when origin/main tracks a snapshot this stale checkout lacks', async () => {
  const { dir, origin, root } = makeRepos();
  // Another clone pushes the snapshot; `root` never fetched it, so its origin/main ref is stale.
  const other = join(dir, 'other');
  git(dir, ['clone', origin, other]);
  git(other, ['config', 'user.name', 'tester']);
  git(other, ['config', 'user.email', 'tester@localhost']);
  git(other, ['config', 'commit.gpgsign', 'false']);
  mkdirSync(join(other, '.factory'));
  const db = openDb(join(other, '.factory/factory.db'));
  createStore(db, createBus()).createItem({ title: 'tracked' });
  db.close();
  git(other, ['add', '-f', '.factory/factory.db']);
  git(other, ['commit', '-m', 'snapshot']);
  git(other, ['push', 'origin', 'main']);
  mkdirSync(join(root, '.factory'), { recursive: true });
  writeFileSync(join(root, '.factory/config.json'), JSON.stringify({ git: { commitState: false } }));
  const child = spawn(process.execPath, [MAIN, '--root', root, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  child.stderr!.on('data', (d) => { err += d; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 1);
  assert.match(err, /Pull it first/);
  assert.equal(existsSync(join(root, '.factory/live/factory.db')), false);
});

test('personal mode: milestone and shutdown flushes publish nothing and write no snapshot in .factory/main', async () => {
  const { root, origin } = makeRepos();
  mkdirSync(join(root, '.factory/live'), { recursive: true });
  writeFileSync(join(root, '.factory/config.json'), JSON.stringify({ git: { stateCommitDebounceSec: 0.05 } }));
  const db = openDb(join(root, '.factory/live/factory.db'));
  const store = createStore(db, createBus());
  const item = store.createItem({ title: 'p' });
  const run = store.createRun({ item_id: item.id, template: 'change' });
  const gate = store.openGate({ run_id: run.id, node: 'merge', kind: 'k', question: 'q?' });
  db.close();
  const before = git(origin, ['rev-parse', 'main']);
  const { child, base } = await startDaemon(root);
  const res = await fetch(`${base}/api/gates/${gate.id}/decision`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ decision: 'approve' }),
  });
  assert.equal(res.status, 200); // gate.closed is a milestone
  await new Promise((r) => setTimeout(r, 400)); // past the debounce
  child.kill('SIGTERM'); // shutdown flush
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
  assert.equal(git(origin, ['rev-parse', 'main']), before);
  assert.equal(existsSync(join(root, '.factory/main/.factory/factory.db')), false);
});

test('personal mode starts with no snapshot anywhere', async () => {
  const { root } = makeRepos();
  mkdirSync(join(root, '.factory'));
  writeFileSync(join(root, '.factory/config.json'), JSON.stringify({ git: { commitState: false } }));
  const { child } = await startDaemon(root);
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  assert.equal(code, 0);
});
