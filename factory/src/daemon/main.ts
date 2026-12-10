import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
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
import { resolvePaths, unignoredLocalConfig } from './paths.ts';
import { createStateCommitter, seedFromStateBranch, STATE_BRANCH } from './state-commit.ts';
import { createStore } from './store.ts';
import * as worktrees from './worktrees.ts';

const { values } = parseArgs({ options: { root: { type: 'string' }, port: { type: 'string' } } });
const paths = resolvePaths(values.root);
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
    // Inspect the commit just fetched (FETCH_HEAD), not the local origin/main ref, which a fetch refspec may leave stale. Empty output from a successful ls-tree means the path is absent.
    git(paths.root, ['fetch', 'origin', 'main']);
    tracked = git(paths.root, ['ls-tree', '--name-only', 'FETCH_HEAD', '--', '.factory/factory.db']);
  } catch (e) {
    console.error(`factory: cannot check origin/main for .factory/factory.db: ${(e as Error).message}`);
    process.exit(1);
  }
  if (tracked) {
    console.error('factory: git.commitState is false and origin/main has .factory/factory.db, but this checkout has none. Pull it first (git pull), then start again.');
    process.exit(1);
  }
}

mkdirSync(paths.liveDir, { recursive: true });
if (!existsSync(paths.liveDb)) {
  // Shared mode seeds from the state branch (D-159); a snapshot tracked on main predates it and is only the fallback.
  let seeded = false;
  if (config.git.commitState) {
    try {
      seeded = seedFromStateBranch(paths.root, paths.liveDb);
    } catch (e) {
      console.error(`factory: cannot read ${STATE_BRANCH} from origin: ${(e as Error).message}`);
      process.exit(1);
    }
  }
  if (!seeded && existsSync(paths.committedDb)) copyFileSync(paths.committedDb, paths.liveDb);
}

const db = openDb(paths.liveDb);
const bus = createBus();
const store = createStore(db, bus);
let engine: ReturnType<typeof createEngine> | undefined; // the server is up (instance lock) before the engine exists
const server = createApiServer({ store, bus, uiDir: paths.uiDir, root: paths.root, artifactsDir: paths.artifactsDir, mainHealth: () => engine?.mainHealth() });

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
const forge = createForge({ root: paths.root, mainWorktree: paths.mainWorktree, queue });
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
  prefix: config.git.stateCommitPrefix, debounceSec: config.git.stateCommitDebounceSec, enabled: config.git.commitState,
});
onShutdown(async () => { committer.stop(); await committer.flush('shutdown'); });
onShutdown(() => killAllSessions());
installSignalHandlers({ server, db });
engine = createEngine({ store, bus, config, paths, runSession, worktrees, forge, committer });
onShutdown(() => engine!.stop());
console.log(`factory daemon listening on http://127.0.0.1:${(server.address() as AddressInfo).port} (root ${paths.root})`);
await engine.start();
