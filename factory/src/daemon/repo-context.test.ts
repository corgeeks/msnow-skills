import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_CONFIG } from '../shared/config.ts';
import { git } from './git.ts';
import { openRepository } from './repo-context.ts';
import { makeRepos } from '../../test/fixtures/git-repos.ts';

test('a registered path that is no longer a main worktree stays down, even inside another repository', async (t) => {
  const r = makeRepos();
  t.after(() => rmSync(r.dir, { recursive: true, force: true }));
  const o = { stateDir: join(r.dir, 'state'), machine: structuredClone(DEFAULT_CONFIG), packageDir: r.root };
  const nested = join(realpathSync(r.root), 'nested');
  git(r.dir, ['clone', '-q', r.origin, nested]);
  await openRepository({ name: 'nested', path: nested }, o);
  rmSync(join(nested, '.git'), { recursive: true }); // the checkout is gone; its directory, inside root, remains
  await assert.rejects(openRepository({ name: 'nested', path: nested }, o), { message: `${nested} is not the main worktree of a git repository` });
  mkdirSync(join(r.dir, 'plain'));
  await assert.rejects(openRepository({ name: 'plain', path: join(r.dir, 'plain') }, o), /is not the main worktree/);
});
