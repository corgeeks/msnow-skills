import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function resolvePaths(root?: string) {
  root = resolve(root ?? execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()); // absolute: sessions run in other cwds
  const factoryDir = join(root, '.factory');
  const liveDir = join(factoryDir, 'live');
  return {
    root,
    packageDir: fileURLToPath(new URL('../..', import.meta.url)), // the factory package; independent of the target repo
    factoryDir,
    configFile: join(factoryDir, 'config.json'),
    committedDb: join(factoryDir, 'factory.db'),
    liveDir,
    liveDb: join(liveDir, 'factory.db'),
    mainWorktree: join(factoryDir, 'main'),
    worktreesDir: join(factoryDir, 'worktrees'),
    sessionsDir: join(factoryDir, 'sessions'),
    artifactsDir: join(factoryDir, 'artifacts'),
    uiDir: fileURLToPath(new URL('../../ui/dist', import.meta.url)),
  };
}
