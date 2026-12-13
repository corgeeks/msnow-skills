import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * `factory link` and `factory unlink`: run the `factory` on PATH from a msnow-skills checkout, so a change is in use
 * as soon as it is saved, with no release and no upgrade. The launcher is the installer's (D-172): `<bin>/factory`
 * runs `<data>/current/factory/src/cli/main.ts`, and `current` is a symlink. A release install points it at a
 * version directory; a link points it at the checkout.
 */
export interface Dirs { data: string; bin: string }

export class LinkRefused extends Error {}

/** The installer's locations: what an installed launcher exported, else the XDG defaults `install-factory.sh` uses. */
export function installDirs(env: NodeJS.ProcessEnv = process.env): Dirs {
  return {
    data: env.FACTORY_DATA_DIR || join(env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'msnow-factory'),
    bin: env.FACTORY_BIN_DIR || env.XDG_BIN_HOME || join(homedir(), '.local', 'bin'),
  };
}

const lit = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
/** The launcher `install-factory.sh` writes, byte for byte, so either may rewrite the other's. */
const launcher = (d: Dirs) => `#!/bin/sh\nexport FACTORY_DATA_DIR=${lit(d.data)} FACTORY_BIN_DIR=${lit(d.bin)}\nexec node ${lit(d.data)}/current/factory/src/cli/main.ts "$@"\n`;

const VERSION = /^\d+\.\d+\.\d+$/;
const target = (d: Dirs): string | undefined => { try { return readlinkSync(join(d.data, 'current')); } catch { return undefined; } };
/** Replaces `current` in one rename, so a `factory` started meanwhile sees the old target or the new one. */
function point(d: Dirs, to: string): void {
  const tmp = join(d.data, `current.tmp-${process.pid}`);
  rmSync(tmp, { force: true });
  symlinkSync(to, tmp);
  renameSync(tmp, join(d.data, 'current'));
}

/** Points `current` at `checkout` and writes the launcher if there is none. Returns the lines to print. */
export function link(checkout: string, d: Dirs): string[] {
  let root: string;
  try { root = realpathSync(resolve(checkout)); } catch { throw new LinkRefused(`${checkout} does not exist`); }
  if (!existsSync(join(root, 'factory', 'src', 'cli', 'main.ts'))) throw new LinkRefused(`${root} is not a msnow-skills checkout: it has no factory/src/cli/main.ts`);
  const cur = join(d.data, 'current');
  let entry;
  try { entry = lstatSync(cur); } catch { /* none yet */ }
  if (entry && !entry.isSymbolicLink()) throw new LinkRefused(`${cur} is not a symlink; it is not the installer's. Move it away, then link again.`);
  const was = target(d);
  mkdirSync(d.data, { recursive: true });
  point(d, root);
  const lines = [`factory now runs from ${root}${was && was !== root ? ` (was ${was})` : ''}`];
  const shim = join(d.bin, 'factory');
  if (!existsSync(shim)) {
    mkdirSync(d.bin, { recursive: true });
    writeFileSync(shim, launcher(d));
    chmodSync(shim, 0o755);
    lines.push(`wrote the launcher ${shim}${(process.env.PATH ?? '').split(':').includes(d.bin) ? '' : `; ${d.bin} is not on PATH, add it to your shell profile`}`);
  }
  if (!existsSync(join(root, 'factory', 'ui', 'dist', 'index.html'))) lines.push(`the UI is not built there: npm ci --prefix ${lit(join(root, 'factory', 'ui'))} && npm run build:ui --prefix ${lit(join(root, 'factory'))}`);
  lines.push('A running daemon keeps the files it started with: restart each daemon to use the checkout. UI changes need build:ui again; daemon and CLI changes need only the restart.',
    'factory unlink goes back to the installed release.');
  return lines;
}

/** Points `current` back at the newest installed release. Returns the lines to print. */
export function unlink(d: Dirs): string[] {
  const was = target(d);
  if (was === undefined) throw new LinkRefused(`nothing is installed or linked at ${d.data}`);
  if (VERSION.test(was)) return [`factory already runs the installed release ${was}; nothing to unlink`];
  const num = (v: string) => v.split('.').map(Number);
  const versions = readdirSync(d.data, { withFileTypes: true }).filter((e) => e.isDirectory() && VERSION.test(e.name)).map((e) => e.name)
    .sort((a, b) => { const [x, y] = [num(a), num(b)]; return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; });
  const newest = versions.at(-1);
  if (!newest) throw new LinkRefused(`no installed release in ${d.data} to go back to. Install one (bash <software-factory skill>/scripts/install-factory.sh); the link to ${was} is unchanged.`);
  point(d, newest);
  return [`factory now runs the installed release ${newest} (was linked to ${was})`, 'Restart each daemon to use it. factory upgrade fetches a newer release.'];
}
