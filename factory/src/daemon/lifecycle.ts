import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

/**
 * D-185: one daemon owns a state directory, whatever port it binds: `<dir>/daemon.pid`, taken before the database is opened and removed on exit.
 * A file whose process is gone (a crash) is taken over.
 */
export function acquireStateLock(dir: string): void {
  const file = join(dir, 'daemon.pid');
  for (;;) {
    try {
      writeFileSync(file, `${process.pid}\n`, { flag: 'wx' });
      process.on('exit', () => rmSync(file, { force: true }));
      return;
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
    const pid = Number.parseInt(readFileSync(file, 'utf8'), 10);
    let alive = false;
    try { alive = pid > 0 && process.kill(pid, 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM'; }
    if (alive) throw new Error(`daemon ${pid} already owns ${dir}`);
    // ponytail: two daemons taking over the same stale file at once can both win; an flock-based lock if that ever matters.
    rmSync(file, { force: true });
  }
}

/** The listening server is the port lock; the state directory has its own (`acquireStateLock`). */
export function acquireInstanceLock(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) =>
      reject(e.code === 'EADDRINUSE' ? new Error(`daemon already running on 127.0.0.1:${port}`) : e));
    server.listen({ port, host: '127.0.0.1' }, () => resolve());
  });
}

type Hook = () => Promise<void> | void;
const hooks: Hook[] = [];

export function onShutdown(fn: Hook): void {
  hooks.push(fn);
}

interface ShutdownOpts { server: Server; db: DatabaseSync; graceMs?: number }
let opts: ShutdownOpts | undefined;
let shuttingDown = false;

/** Stop accepting, run hooks (reverse order) under one shared deadline, close the DB. */
export async function runShutdown(o: ShutdownOpts | undefined = opts): Promise<void> {
  const graceMs = o?.graceMs ?? 10_000;
  o?.server.close();
  o?.server.closeIdleConnections();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((r) => { timer = setTimeout(r, graceMs); });
  const run = (async () => {
    for (const fn of [...hooks].reverse()) {
      try { await fn(); } catch (e) { console.error('shutdown hook failed:', e); }
    }
  })();
  await Promise.race([run, deadline]);
  clearTimeout(timer);
  o?.db.close();
}

export function installSignalHandlers(o: ShutdownOpts): void {
  opts = o;
  const handler = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    runShutdown(o).finally(() => process.exit(0));
  };
  process.on('SIGTERM', handler);
  process.on('SIGINT', handler);
}
