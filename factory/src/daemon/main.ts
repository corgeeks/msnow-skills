import { mkdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadUserConfig } from '../shared/config.ts';
import type { MachineConfig } from '../shared/types.ts';
import { createBus } from './bus.ts';
import { openDb } from './db.ts';
import { createEngine } from './engine.ts';
import { createApiServer } from './http.ts';
import { acquireInstanceLock, acquireStateLock, installSignalHandlers, onShutdown } from './lifecycle.ts';
import { killAllSessions, runSession } from './omp.ts';
import { PACKAGE_DIR, UI_DIR, stateDir, userConfigFile } from './paths.ts';
import { openRepository } from './repo-context.ts';
import { createStore } from './store.ts';
import * as worktrees from './worktrees.ts';

// One daemon per user (D-175), started from any directory: every registered repository is served from the state directory.
const { values } = parseArgs({ options: { port: { type: 'string' } } });
let machine: MachineConfig;
try {
  machine = loadUserConfig(userConfigFile()); // also checks the reviewer mapping
} catch (e) {
  console.error(`factory: ${(e as Error).message}`);
  process.exit(1);
}
const state = stateDir();
mkdirSync(state, { recursive: true });
try {
  acquireStateLock(state); // before the database: a second daemon on another port must not open it, nor recover its runs
} catch (e) {
  console.error(`factory: ${(e as Error).message}`);
  process.exit(1);
}

const db = openDb(join(state, 'factory.db'));
const bus = createBus();
const store = createStore(db, bus);
let engine: ReturnType<typeof createEngine> | undefined; // the server is up (instance lock) before the engine exists
const artifactsDir = join(state, 'artifacts');
const server = createApiServer({ store, bus, uiDir: UI_DIR, artifactsDir, maxParallel: machine.loop.maxParallel, config: machine, repos: () => engine });

// Take the instance lock before touching shared state: a losing second daemon must not reset any repository's main worktree.
try {
  await acquireInstanceLock(server, values.port !== undefined ? Number(values.port) : machine.port);
} catch (e) {
  console.error((e as Error).message);
  db.close();
  process.exit(1);
}
const port = (server.address() as AddressInfo).port;
const config = { ...machine, port };
onShutdown(() => killAllSessions());
installSignalHandlers({ server, db });
engine = createEngine({
  store, bus, config, runSession, worktrees,
  openRepository: (repo) => openRepository(repo, { stateDir: state, machine: config, packageDir: PACKAGE_DIR }),
});
onShutdown(() => engine!.stop());
console.log(`factory daemon listening on http://127.0.0.1:${port} (state ${state})`);
await engine.start();
