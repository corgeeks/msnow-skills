import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GateFolder } from '../shared/types.ts';
import { listArtifactFiles, MAX_FILES, symlinked } from './artifacts.ts';
import { ConflictError, type Store } from './store.ts';
import { humanDir } from './template-change.ts';

// D-124a: the files of an open human gate, which the gate card adds, lists and removes. Every function is synchronous from its check of the
// gate to its write, so a file never lands after the gate was decided and `collect` has read the folder.

/** The folder the gate asks for, in the run's worktree. Throws a ConflictError when the gate takes no files (now). */
function locate(store: Store, gateId: number): { worktree: string; dir: string; path: string } {
  const gate = store.getGate(gateId);
  if (gate.kind !== 'human') throw new ConflictError(`gate ${gateId} takes no files: only a human step does`);
  if (gate.closed_at !== null) throw new ConflictError(`gate ${gateId} is closed`);
  const run = store.getRun(gate.run_id);
  if (!run.worktree || !existsSync(run.worktree)) throw new ConflictError(`the worktree of run ${run.id} is gone`);
  const dir = humanDir(store.listRunGates(run.id), run.worktree, store.getItem(run.item_id));
  // A symlink committed in the repository could send the write outside the worktree.
  const link = symlinked(...dir.split('/').map((_, i, parts) => join(run.worktree!, ...parts.slice(0, i + 1))));
  if (link) throw new ConflictError(`${link} is a symlink; files are not written through it`);
  return { worktree: run.worktree, dir, path: join(run.worktree, dir) };
}

const list = ({ worktree, dir, path }: ReturnType<typeof locate>): GateFolder =>
  ({ dir: path, files: listArtifactFiles(worktree, dir).map((name) => ({ name, size: statSync(join(path, name)).size })) });

export const readGateFolder = (store: Store, gateId: number): GateFolder => list(locate(store, gateId));

/** A plain file name: no path, no control character, not hidden (`.git`, `.gitignore`). */
export const isFileName = (name: string): boolean => /^[^./\\\p{Cc}][^/\\\p{Cc}]*$/u.test(name) && Buffer.byteLength(name) <= 200;

/** Adds a file, or replaces the one of that name. */
export function writeGateFile(store: Store, gateId: number, name: string, data: Buffer): GateFolder {
  const at = locate(store, gateId);
  const target = join(at.path, name);
  const old = lstatSync(target, { throwIfNoEntry: false });
  if (old?.isDirectory()) throw new ConflictError(`${name} is a folder there`);
  if (!old && list(at).files.length >= MAX_FILES) throw new ConflictError(`the folder already has ${MAX_FILES} files`);
  mkdirSync(at.path, { recursive: true });
  // Written beside the worktree, then moved in: a half-written file is never in it, and a symlink of that name is replaced, not followed.
  const tmp = join(dirname(at.worktree), `.upload-${randomUUID()}`);
  try {
    writeFileSync(tmp, data, { flag: 'wx' });
    renameSync(tmp, target);
  } catch (e) { rmSync(tmp, { force: true }); throw e; }
  return list(at);
}

export function removeGateFile(store: Store, gateId: number, name: string): GateFolder {
  const at = locate(store, gateId);
  const target = join(at.path, name);
  if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) throw new ConflictError(`${name} is a folder there`);
  rmSync(target, { force: true });
  return list(at);
}
