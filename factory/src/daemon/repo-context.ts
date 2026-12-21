import { statSync } from 'node:fs';
import { join } from 'node:path';
import { loadRepoConfig } from '../shared/config.ts';
import type { Config, MachineConfig } from '../shared/types.ts';
import { createForge, type Forge } from './forge.ts';
import { createQueue } from './git.ts';
import { repoPaths, resolvePaths, unignoredLocalConfig } from './paths.ts';

/** What one registered repository is served with (D-175): the user config ⊕ its own config, its paths, and a forge with its own git queue. */
export interface RepoSetup {
  config: Config;
  paths: { root: string; packageDir: string; sessionsDir: string; artifactsDir: string; stateDir: string; worktreesDir: string };
  forge: Forge;
  /** Its main worktree in the state directory (`repos/<name>/main`): the base branch's tip, which gate views and item outputs read. */
  mainDir: string;
}

/** Builds a repository's setup and prepares its main worktree (`repos/<name>/main`); throws with the reason when the repository cannot be served. */
export async function openRepository(repo: { name: string; path: string }, o: { stateDir: string; machine: MachineConfig; packageDir: string; ghCommand?: string[] }): Promise<RepoSetup> {
  if (!statSync(repo.path, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${repo.path} is not a directory`);
  const f = resolvePaths(repo.path);
  const unignored = unignoredLocalConfig(f.root, f.localConfig);
  if (unignored) throw new Error(unignored);
  const config: Config = { ...o.machine, ...loadRepoConfig(f.configFile, f.localConfig) };
  const rp = repoPaths(o.stateDir, repo.name);
  const forge = createForge({ root: f.root, mainWorktree: rp.main, queue: createQueue(), baseBranch: config.git.baseBranch, ...(o.ghCommand && { ghCommand: o.ghCommand }) });
  await forge.ensureMainWorktree();
  return {
    config, forge, mainDir: rp.main,
    paths: { root: f.root, packageDir: o.packageDir, sessionsDir: rp.sessionsDir, worktreesDir: rp.worktreesDir, artifactsDir: join(o.stateDir, 'artifacts'), stateDir: o.stateDir },
  };
}
