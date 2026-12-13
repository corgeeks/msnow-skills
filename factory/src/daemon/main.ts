import { copyFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { parseArgs } from 'node:util';
import { loadConfig } from '../shared/config.ts';
import { createBus } from './bus.ts';
import { openDb } from './db.ts';
import { createForge } from './forge.ts';
import { createEngine, validateReviewerMapping } from './engine.ts';
import { createQueue, git } from './git.ts';
import { createApiServer } from './http.ts';
import { acquireInstanceLock, installSignalHandlers, onShutdown } from './lifecycle.ts';
import { killAllSessions, runSession } from './omp.ts';
import { mainWorktreeRoot, resolvePaths, unignoredLocalConfig } from './paths.ts';
import { createStateCommitter } from './state-commit.ts';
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
const config = loadConfig(paths.configFile, paths.localConfig);
const port = values.port !== undefined ? Number(values.port) : config.port;

// Personal mode never creates an empty DB over a snapshot the user hasn't pulled: that would be the only copy, silently forked.
if (!config.git.commitState && !existsSync(paths.liveDb) && !existsSync(paths.committedDb)) {
  let tracked: string;
  try {
    // Inspect the commit just fetched (FETCH_HEAD), not the local remote-tracking ref, which a fetch refspec may leave stale. Empty output from a successful ls-tree means the path is absent.
    git(paths.root, ['fetch', 'origin', config.git.baseBranch]);
    tracked = git(paths.root, ['ls-tree', '--name-only', 'FETCH_HEAD', '--', '.factory/factory.db']);
  } catch (e) {
    console.error(`factory: cannot check origin/${config.git.baseBranch} for .factory/factory.db: ${(e as Error).message}`);
    process.exit(1);
  }
  if (tracked) {
    console.error(`factory: git.commitState is false and origin/${config.git.baseBranch} has .factory/factory.db, but this checkout has none. Pull it first (git pull), then start again.`);
    process.exit(1);
  }
}

mkdirSync(paths.liveDir, { recursive: true });
if (!existsSync(paths.liveDb) && existsSync(paths.committedDb)) copyFileSync(paths.committedDb, paths.liveDb);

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

try {
  validateReviewerMapping(config);
} catch (e) {
  console.error((e as Error).message);
  server.close();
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
const committer = createStateCommitter({
  db, bus, queue, mainWorktree: paths.mainWorktree,
  prefix: config.git.stateCommitPrefix, debounceSec: config.git.stateCommitDebounceSec, enabled: config.git.commitState, baseBranch: config.git.baseBranch,
});
onShutdown(async () => { committer.stop(); await committer.flush('shutdown'); });
onShutdown(() => killAllSessions());
installSignalHandlers({ server, db });
engine = createEngine({ store, bus, config: { ...config, port: (server.address() as AddressInfo).port }, paths, runSession, worktrees, forge, committer });
onShutdown(() => engine!.stop());
console.log(`factory daemon listening on http://127.0.0.1:${(server.address() as AddressInfo).port} (root ${paths.root})`);
await engine.start();
