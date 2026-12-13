import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installDirs, link, LinkRefused, unlink } from './link.ts';

function setup() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'factory-link-')));
  const d = { data: join(dir, 'data dir', 'msnow-factory'), bin: join(dir, "bin $x'y") };
  // A checkout whose CLI prints where it runs from, and two installed releases.
  const checkout = (name: string) => {
    const root = join(dir, name);
    mkdirSync(join(root, 'factory', 'src', 'cli'), { recursive: true });
    writeFileSync(join(root, 'factory', 'src', 'cli', 'main.ts'), `console.log(${JSON.stringify(name)}, process.env.FACTORY_DATA_DIR === ${JSON.stringify(d.data)});\n`);
    return root;
  };
  const release = (v: string) => {
    mkdirSync(join(d.data, v, 'factory', 'src', 'cli'), { recursive: true });
    writeFileSync(join(d.data, v, 'factory', 'src', 'cli', 'main.ts'), `console.log(${JSON.stringify(v)});\n`);
  };
  const run = () => spawnSync(join(d.bin, 'factory'), [], { encoding: 'utf8' }).stdout.trim();
  return { dir, d, checkout, release, run, [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }) };
}

test('link on a machine with no install writes the launcher, and the launcher runs the checkout', () => {
  using s = setup();
  const a = s.checkout('a');
  const lines = link(a, s.d);
  assert.equal(lines[0], `factory now runs from ${a}`);
  assert.match(lines.join('\n'), /wrote the launcher .*factory.*not on PATH/);
  assert.match(lines.join('\n'), /the UI is not built there: npm ci --prefix /);
  assert.equal(readlinkSync(join(s.d.data, 'current')), a);
  assert.equal(s.run(), 'a true'); // paths with a space, `$` and `'` survive the launcher
  // A second link moves it and leaves the launcher alone.
  const b = s.checkout('b');
  mkdirSync(join(b, 'factory', 'ui', 'dist'), { recursive: true });
  writeFileSync(join(b, 'factory', 'ui', 'dist', 'index.html'), '');
  const before = readFileSync(join(s.d.bin, 'factory'), 'utf8');
  const again = link(b, s.d);
  assert.equal(again[0], `factory now runs from ${b} (was ${a})`);
  assert.doesNotMatch(again.join('\n'), /wrote the launcher|not built/);
  assert.equal(readFileSync(join(s.d.bin, 'factory'), 'utf8'), before);
  assert.equal(s.run(), 'b true');
});

test('unlink goes back to the newest installed release; link over an install keeps the releases', () => {
  using s = setup();
  for (const v of ['0.9.0', '0.10.0', '0.2.5']) s.release(v);
  link(s.checkout('a'), s.d);
  assert.equal(s.run(), 'a true');
  assert.deepEqual(unlink(s.d).slice(0, 1), [`factory now runs the installed release 0.10.0 (was linked to ${join(s.dir, 'a')})`]);
  assert.equal(readlinkSync(join(s.d.data, 'current')), '0.10.0'); // relative, as the installer writes it
  assert.equal(s.run(), '0.10.0');
  assert.deepEqual(unlink(s.d), ['factory already runs the installed release 0.10.0; nothing to unlink']);
});

test('link and unlink refuse what they cannot do, and change nothing', () => {
  using s = setup();
  assert.throws(() => link(join(s.dir, 'missing'), s.d), LinkRefused);
  mkdirSync(join(s.dir, 'empty'));
  assert.throws(() => link(join(s.dir, 'empty'), s.d), /is not a msnow-skills checkout/);
  assert.throws(() => unlink(s.d), /nothing is installed or linked/);
  const a = s.checkout('a');
  link(a, s.d);
  assert.throws(() => unlink(s.d), /no installed release .* to go back to.*the link to .* is unchanged/);
  assert.equal(readlinkSync(join(s.d.data, 'current')), a);
});

test('installDirs follows the launcher exports, then the XDG variables, then the defaults', () => {
  assert.deepEqual(installDirs({ FACTORY_DATA_DIR: '/d', FACTORY_BIN_DIR: '/b', XDG_DATA_HOME: '/x' }), { data: '/d', bin: '/b' });
  assert.deepEqual(installDirs({ XDG_DATA_HOME: '/x', XDG_BIN_HOME: '/xb' }), { data: '/x/msnow-factory', bin: '/xb' });
  assert.match(installDirs({}).data, /\/\.local\/share\/msnow-factory$/);
});
