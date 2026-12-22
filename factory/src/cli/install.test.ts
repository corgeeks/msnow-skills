import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../../skills/software-factory/scripts/install-factory.sh', import.meta.url));

/** Runs the bootstrap with a stub curl that refuses the token `bad` and lists no releases, and a stub gh; returns its requests (`url` or `url <- header`). */
function requests(env: Record<string, string>, ghToken?: string): string[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-install-'));
  const log = path.join(dir, 'log');
  const script = (name: string, body: string) => fs.writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  script('gh', ghToken ? `echo ${ghToken}` : 'exit 1');
  script('curl', `header= url= out=
while (($#)); do case $1 in -H) [[ $2 == @- ]] && header=$(cat); shift 2 ;; -o) out=$2; shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac; done
echo "$url\${header:+ <- $header}" >>'${log}'
[[ $header != *bad ]] || exit 22
echo '[]' >"$out"`);
  const { GH_TOKEN: _a, GITHUB_TOKEN: _b, FACTORY_RELEASES_API: _c, ...clean } = process.env;
  const r = spawnSync('bash', [SCRIPT], { encoding: 'utf8', env: { ...clean, HOME: dir, PATH: `${dir}${path.delimiter}${process.env.PATH}`, ...env } });
  assert.match(r.stderr, /no published factory release/);
  return fs.readFileSync(log, 'utf8').trim().split('\n');
}

const URL_ = 'https://api.github.com/repos/corgeeks/msnow-skills/releases?per_page=100';

test('the installer lists releases with the GitHub login when there is one, and without it when there is none or it is refused', () => {
  assert.deepEqual(requests({}, 'fromgh'), [`${URL_} <- Authorization: Bearer fromgh`]);
  assert.deepEqual(requests({ GH_TOKEN: 'fromenv' }, 'fromgh'), [`${URL_} <- Authorization: Bearer fromenv`]);
  assert.deepEqual(requests({}), [URL_]);
  assert.deepEqual(requests({}, 'bad'), [`${URL_} <- Authorization: Bearer bad`, URL_]);
});

test('the installer never sends the token to another host', () => {
  assert.deepEqual(requests({ FACTORY_RELEASES_API: 'http://127.0.0.1:9/releases', GH_TOKEN: 'secret' }, 'fromgh'), ['http://127.0.0.1:9/releases?per_page=100']);
});
