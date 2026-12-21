import type { Server } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

let stateLock: DatabaseSync | undefined; // held for the process lifetime; the OS drops the lock when the process ends, however it ends

/**
 * D-185: one daemon owns a state directory, whatever port it binds. The lock is SQLite's exclusive lock on `<dir>/daemon.lock`
 * (`locking_mode=EXCLUSIVE`: never released while the connection is open), taken before the database is opened; a crashed owner leaves no stale lock.
 */
export function acquireStateLock(dir: string): void {
  const lock = new DatabaseSync(join(dir, 'daemon.lock'));
  try {
    lock.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
  } catch (e) {
    lock.close();
    throw new Error(`another daemon owns ${dir} (${(e as Error).message})`);
  }
  stateLock = lock;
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
