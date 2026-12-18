import { mkdirSync, realpathSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { parseArgs } from 'node:util';
import { loadRepoConfig, loadUserConfig } from '../shared/config.ts';
import type { Config } from '../shared/types.ts';
import { createBus } from './bus.ts';
import { openDb } from './db.ts';
import { createForge } from './forge.ts';
import { createEngine } from './engine.ts';
import { createQueue } from './git.ts';
import { createApiServer } from './http.ts';
import { acquireInstanceLock, installSignalHandlers, onShutdown } from './lifecycle.ts';
import { killAllSessions, runSession } from './omp.ts';
import { mainWorktreeRoot, resolvePaths, unignoredLocalConfig, userConfigFile } from './paths.ts';
import { createStore } from './store.ts';
import * as worktrees from './worktrees.ts';

const { values } = parseArgs({ options: { root: { type: 'string' }, port: { type: 'string' } } });
const paths = resolvePaths(values.root);
// Clients and `factory init` use the repo's main worktree (D-173); a daemon in a linked worktree would read another config than they write and check.
const mainRoot = mainWorktreeRoot(paths.root);
if (realpathSync(mainRoot) !== realpathSync(paths.root)) {
  console.error(`factory: ${paths.root} is a linked worktree of ${mainRoot}. Start the daemon from the main worktree: cd ${mainRoot}`);
  process.exit(1);
}
const unignored = unignoredLocalConfig(paths.root, paths.localConfig);
if (unignored) {
  console.error(unignored);
  process.exit(1);
}
// The user config (port, roles, caps, loop) and the repository's own settings (D-175).
let config: Config;
try {
  config = { ...loadUserConfig(userConfigFile()), ...loadRepoConfig(paths.configFile, paths.localConfig) };
} catch (e) {
  console.error(`factory: ${(e as Error).message}`);
  process.exit(1);
}
const port = values.port !== undefined ? Number(values.port) : config.port;

mkdirSync(paths.liveDir, { recursive: true });

const db = openDb(paths.liveDb);
const bus = createBus();
const store = createStore(db, bus);
let engine: ReturnType<typeof createEngine> | undefined; // the server is up (instance lock) before the engine exists
const server = createApiServer({ store, bus, uiDir: paths.uiDir, root: paths.root, maxParallel: config.loop.maxParallel, config, artifactsDir: paths.artifactsDir, mainDir: paths.mainWorktree, mainHealth: () => engine?.mainHealth() });

// Take the instance lock before touching shared state: a losing second daemon must not reset .factory/main.
try {
  await acquireInstanceLock(server, port);
} catch (e) {
  console.error((e as Error).message);
  db.close();
  process.exit(1);
}

const queue = createQueue();
const forge = createForge({ root: paths.root, mainWorktree: paths.mainWorktree, queue, baseBranch: config.git.baseBranch });
try {
  await forge.ensureMainWorktree();
} catch (e) {
  console.error(`factory: cannot prepare ${paths.mainWorktree}: ${(e as Error).message}`);
  server.close();
  db.close();
  process.exit(1);
}
onShutdown(() => killAllSessions());
installSignalHandlers({ server, db });
engine = createEngine({ store, bus, config: { ...config, port: (server.address() as AddressInfo).port }, paths, runSession, worktrees, forge });
onShutdown(() => engine!.stop());
console.log(`factory daemon listening on http://127.0.0.1:${(server.address() as AddressInfo).port} (root ${paths.root})`);
await engine.start();
