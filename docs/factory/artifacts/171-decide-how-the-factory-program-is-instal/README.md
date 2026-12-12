# How the factory program is installed and updated without a checkout (#171)

Status: Accepted

## Context

**What must be decided.** How the factory program reaches a machine whose user has only run `npx skills add corgeeks/msnow-skills` (project or `-g`), and the one step that updates it. The program is the `factory/` package: the CLI (`factory/src/cli/main.ts`), the daemon (`factory/src/daemon/main.ts`), the prompts (`factory/src/daemon/prompts/*.md`), the omp safety extension (`factory/src/daemon/safety-extension.ts`) and the built UI (`factory/ui/dist`).

**Why now.** The only install path today is a msnow-skills checkout: `npm ci`, `build:ui`, `npm link` (`README.md:162-171`), and the update is `git pull` plus both builds again (`README.md:318-328`). The skill tells the agent to use `factory` on PATH or `node <factory-checkout>/factory/src/cli/main.ts` (`skills/software-factory/SKILL.md:16`), so a skill-only user has no program to call. D-56 already lets the package live outside the target repo (`docs/factory/architecture.md:733-737`). What is missing is a way to get it there.

**Constraints, each checked by running it (Node v24.16.0, 2026-12-11):**

| # | Claim | Result | Evidence |
|---|---|---|---|
| a | Node ≥ 24.15 will not strip types from `.ts` files under `node_modules`, so an npm package of the sources needs a compile step | **Verified** | `node /tmp/f171/node_modules/p/i.ts` → `Error [ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING]: Stripping types is currently unsupported for files under node_modules`, exit 1. The same file at `/tmp/f171/i.ts` printed `1`, exit 0. End to end: I set `name`/`version` on a copy of `factory/package.json` (no `version` today, and `"private": true` at `factory/package.json:3`), ran `npm pack`, then `npm i -g --prefix /tmp/f171/g fpkg-0.0.1.tgz`. That linked `bin/fpkg -> ../lib/node_modules/fpkg/src/cli/main.ts`, and running the bin threw the same `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` for `.../node_modules/fpkg/src/cli/main.ts`. |
| a′ | A plain `tsc` emit is not enough on its own | **Verified** | `npx tsc -p tsconfig.json --noEmit false --rootDir src --outDir dist --rewriteRelativeImportExtensions` (TS 7.0.2) rewrites `import` specifiers to `.js`, but the `new URL(...)` string literals stay as written: `dist/cli/main.js:810` still points at `'../daemon/main.ts'`, `dist/daemon/omp.js:26` at `'./safety-extension.ts'`, and `dist/cli/import.js:15` at `'../../../skills/prd/...'`. `tsc` copies no `.md`: `ls dist/daemon/prompts` → `No such file or directory`. |
| b | `ui/dist` is gitignored, and `build:ui` runs `npm ci`, the tests and a vite build in `factory/ui` | **Verified** | `git check-ignore -v --no-index factory/ui/dist/index.html` → `factory/.gitignore:2:ui/dist/`. `git ls-files factory/ui/dist \| wc -l` → `0`. Ran `npm run build:ui` in `factory/` (this worktree, warm npm cache, 9 s), exit 0. Its output shows the three steps of `factory/package.json:15`: `> npm --prefix ui ci && npm --prefix ui test && npm --prefix ui run build`, `added 516 packages`, then `node --test 'src/**/*.test.ts'` (`npm test` in `factory/ui` → `ℹ tests 22`, `ℹ pass 22`, `ℹ fail 0`), then `vite build` → `✓ built in 907ms`. After it, `du -sh factory/ui/dist factory/ui/node_modules` → `6.6M`, `481M`. |
| c | `factory import` reads `skills/prd/scripts/lib/yq-compat.sh` by a path relative to the package | **Verified** | `factory/src/cli/import.ts:24`: `new URL('../../../skills/prd/scripts/lib/yq-compat.sh', import.meta.url)`. In a script, I extracted `tar -cf - factory/src factory/package.json skills/prd/scripts/lib` to `/tmp/f171v/layout`. There, `node --input-type=module -e "const {buildImportBatch}=await import('./factory/src/cli/import.ts'); const b=buildImportBatch('<repo>/factory/test/fixtures/prd/umbrella','<repo>'); console.log('items='+b.length, …)"` → `items=9 [ 'Umbrella', 'Child A' ]`, exit 0. The same call from `/tmp/f171v/bare` (the same tar without `skills/prd/scripts/lib`) → `Error: _: line 1: /tmp/f171v/bare/skills/prd/scripts/lib/yq-compat.sh: No such file or directory`, exit 1. From the `tsc` output at `/tmp/f171/pkg/dist` (fact a′) → `…/tmp/f171/skills/prd/scripts/lib/yq-compat.sh: No such file or directory`. |
| d | `npx skills` copies only the skill folder and has `npx skills update`, so the skill and the program can be at different versions | **Verified** for a project install, for its update, and for a `-g` install. **Not exercised:** a `-g` update that changes files. | skills 1.10.1, run with `HOME=/tmp/f171d/home` in an empty git repo. **Project, default mode:** `npx -y skills@1.10.1 add corgeeks/msnow-skills -s software-factory -s prd -a claude-code -y` wrote only `.claude/skills/{prd,software-factory}/**` and `skills-lock.json`. The lock pins each skill to a `commit` and a `computedHash`. The same with `--copy` (run earlier) wrote the same set. **Global:** `add … -g -s software-factory -a claude-code -y` wrote only `~/.claude/skills/software-factory/SKILL.md` and `~/.agents/.skill-lock.json`. **Update:** I set the project lock's `software-factory` to `computedHash: "0"`, `commit: "e598a3f"` and overwrote its `SKILL.md`. `npx -y skills@1.10.1 update -y` → `✓ Updated software-factory`, exit 0. The only files newer than a marker were `.agents/skills/software-factory/SKILL.md` and `skills-lock.json`, and `.claude/skills/software-factory` became a symlink to `../../.agents/skills/software-factory`. `update -g -y` with a current lock → `All global skills are up to date`. No run wrote a `factory/` anywhere. The prd skill's `scripts/lib/yq-compat.sh` is copied only when the user picks the prd skill, and its path depends on the agent and the scope. |
| e | Prompts and the safety extension are loaded by a path relative to `import.meta.url` | **Verified by running it** for the prompts, `packageDir`, `uiDir` and the safety extension. **Verified from the source only** for the daemon entry. | From the `/tmp/f171v/layout` copy (fact c), `node --input-type=module -e "const p=await import('./factory/src/daemon/paths.ts'); const r=p.resolvePaths('<repo>'); console.log(…); await import('./factory/src/daemon/prompts.ts')"` → `packageDir=/tmp/f171v/layout/factory/ uiDir=/tmp/f171v/layout/factory/ui/dist`, and the prompts loaded, exit 0. Next, I deleted `prompts/executor.md` in the `/tmp/f171v/bare` copy only, with the repo intact. `await import('/tmp/f171v/bare/factory/src/daemon/prompts.ts')` → `Error: ENOENT: no such file or directory, open '/tmp/f171v/bare/factory/src/daemon/prompts/executor.md'`, exit 1. **Safety extension** (`factory/src/daemon/omp.ts:60`, `fileURLToPath(new URL('./safety-extension.ts', import.meta.url))`, passed to omp as `-e` at `:78`): I extracted `tar -cf - --exclude='*.test.ts' factory/src factory/package.json skills/prd/scripts/lib` to `/tmp/f171e/layout` and called that copy's `runSession` with `command: ['sh', '-c', 'printf "%s\n" "$@" > /tmp/f171e/args.txt', 'sh']` in place of omp, which records the arguments the daemon would pass. The last one was `/tmp/f171e/layout/factory/src/daemon/safety-extension.ts`. Then `FACTORY_SAFETY='{"role":"executor","ctx":{},"log":"/tmp/f171e/log.jsonl"}' omp --mode rpc --no-ui --no-extensions -e /tmp/f171e/layout/factory/src/daemon/safety-extension.ts </dev/null` (omp 19.4.1) → exit 0, and the extension wrote `{"type":"loaded"}` to its log, the line the daemon waits for before it prompts a session. The daemon entry (`factory/src/cli/main.ts:734`, `new URL('../daemon/main.ts', import.meta.url)`) uses the same call. I did not run `factory daemon` from the copy, because the session policy here refuses the `factory` CLI. |

Other facts the options rely on:

- **No runtime npm dependencies.** `factory/package.json` has only `devDependencies`. Every bare import specifier in a non-test file under `factory/src` is a Node builtin: `grep -rhoE "from '[^'.][^']*'|import\('[^'.][^']*'\)" factory/src --include=*.ts --exclude=*.test.ts | sort | uniq -c` lists only `node:` modules (`node:child_process`, `node:crypto`, `node:events`, `node:fs`, `node:fs/promises`, `node:http`, `node:net`, `node:os`, `node:path`, `node:sqlite`, `node:timers/promises`, `node:url`, `node:util`). SQLite is `node:sqlite`. A copy of `factory/src` plus `ui/dist` runs as it is, with no `npm install`.
- **No version exists yet.** `factory/package.json` has no `version`, `factory/src/cli/main.ts` has no `--version`, `git tag` lists nothing, and `gh release list -R corgeeks/msnow-skills` is empty (`gh repo view … --json visibility,latestRelease` → `{"latestRelease":null,"visibility":"PUBLIC"}`). Release tags are meant to be `factory-vX.Y.Z` (`README.md:334-345`).
- **`touches_factory`.** `factory/src/daemon/template-change.ts:294-300` returns false when `packageDir` is outside the target repo. Then the retro never prints the restart hint (`docs/factory/architecture.md:214`, D-35 at `:631-634`).
- **Repository weight.** `.factory/factory.db` is committed (shared mode) and is 16 MB. `git count-objects -vH` → `size-pack: 31.94 MiB`. The tracked tree is 18 MB, of which `factory/src` + `skills/prd/scripts/lib` + `factory/package.json` are 1.1 MB.
- **npm trusted publishing** needs npm CLI ≥ 11.5.1, Node ≥ 22.14 and a GitHub-hosted runner with `id-token: write`. It is set up in the package's settings on npmjs.com (<https://docs.npmjs.com/trusted-publishers/>). `npm view @corgeeks/factory` → `E404`, so no such package exists yet. [INFERENCE] The settings page needs an existing package, so the first publish (and creating the `@corgeeks` npm org, if it is free) is a manual step with a maintainer's npm login.
- Every option below installs one program per user, shared by all repositories. Each repository still runs its own daemon on its own port (`skills/software-factory/SKILL.md`, "Reaching it"). The DB migrations are forward-only (`README.md:328`), so after an upgrade every repository's DB moves forward the next time its daemon starts, and no option can roll back past that.

## Options

### Option 1: npm package, compiled, published from CI

A scoped package (for example `@corgeeks/factory`) that contains compiled JS, the prompts, the safety extension, a prebuilt `ui/dist` and a copy of `yq-compat.sh`. CI publishes it on each `factory-v*` tag.

- **Install from a bare machine:** install Node ≥ 24.15, then `npm i -g @corgeeks/factory`. `omp`, `gh`, `git` (and `yq`/`jq` for import) are prerequisites as today.
- **Update:** `npm i -g @corgeeks/factory@latest`, then restart each daemon (D-35).
- **Several repositories:** one global install per Node prefix. With nvm or fnm each Node version has its own global prefix, so `factory` disappears when the user switches Node versions.
- **How the skill finds it and checks the version:** `command -v factory`, then `factory --version` (to be added; the npm `version` field becomes the source) compared with a minimum that SKILL.md states.
- **CI / credentials:** a publish workflow with `id-token: write` and trusted publishing configured on npmjs.com, an npm org that owns the scope, and a manual first publish ([INFERENCE] above). Provenance comes automatically (npm docs above).
- **Network at install:** `registry.npmjs.org` only. With no runtime dependencies it downloads one tarball.
- **`factory import`:** breaks as it stands (fact c: the compiled copy fails). The package must carry `yq-compat.sh`, and `import.ts:24` must point at the packaged copy.
- **`touches_factory` / D-56:** the package lives in the global `node_modules`, outside any repository, so the value is always false. D-56's line "`factory import` still reads the prd skill from the factory checkout" has to change.

Pros:
- The standard Node distribution channel. `npm` does the versioning, the bin shim, `@latest` and provenance.
- Install and update are each one familiar command.

Cons:
- A build step that the checkout does not have (fact a). Besides `tsc`, it needs source changes for the literals `tsc` does not rewrite (`main.ts:656`, `omp.ts:60`, `import.ts:24`), plus copying the prompts, the UI and `yq-compat.sh` (fact a′). Shipped JS would differ from the `.ts` that CI tests, so a packed-install smoke test is also needed.
- New accounts and setup: an npm org or scope, trusted publishing, and a manual first publish.
- On nvm or fnm the global bin follows the active Node version.
- On a system Node, `npm i -g` usually needs root or a user-prefix setting.

### Option 2: bootstrap script clones a pinned tag and builds locally

`skills/software-factory/scripts/install-factory.sh` (copied by `npx skills`, fact d) runs `git clone --depth 1 --branch factory-vX.Y.Z https://github.com/corgeeks/msnow-skills` into `${XDG_DATA_HOME:-$HOME/.local/share}/msnow-factory`, then `npm ci --prefix factory` and `npm run build:ui --prefix factory`. It writes a shim `~/.local/bin/factory` → `exec node <dir>/factory/src/cli/main.ts "$@"`.

- **Install from a bare machine:** install Node ≥ 24.15 and `git`, then `bash <skill-dir>/scripts/install-factory.sh`.
- **Update:** `factory upgrade`, a new subcommand that re-runs the script with the newest tag (fetch the tag, check it out, run both builds again), or a re-run of the script. Then restart the daemons.
- **Several repositories:** one clone per user, and the shim is on PATH whatever the Node version.
- **How the skill finds it and checks the version:** `command -v factory`, else the shim `~/.local/bin/factory`. Then `factory --version` (to be added; it prints the version of the checked-out tag, from `git describe --tags --match 'factory-v*'` in the clone) is compared with a minimum that SKILL.md states. Missing program or no `--version`: run the script. Below the minimum: run `factory upgrade`, which fetches the newest `factory-v*` tag, checks it out and runs both builds again, then check `--version` again and stop if it is still too old. The old version survives a failed build only if the script builds in a second clone and swaps it in afterwards; a build in place leaves a half-built clone.
- **CI / credentials:** none beyond pushing a tag. Today's CI already runs the same build (`.github/workflows/ci.yml:30`).
- **Network at install:** github.com for the clone, which carries the whole tree including the 16 MB committed DB. `registry.npmjs.org` for the UI packages (578 entries in `factory/ui/package-lock.json`, 516 installed on linux-x64, 481 MB on disk) plus the factory devDependencies. The UI tests and the vite build run on the user's machine.
- **`factory import`:** works unchanged. The clone has `skills/prd/scripts/lib/yq-compat.sh` at the relative path `import.ts:24` expects (fact c).
- **`touches_factory` / D-56:** the clone is outside every target repository, so the value is always false. D-56 holds as written, because "the factory checkout" is now the managed clone.

Pros:
- The program runs exactly as tested: the same `.ts` sources, no compile step, no changes to the code layout.
- No publishing credentials.

Cons:
- Every install and upgrade runs `npm ci` for 516 packages, the UI tests and a vite build on the user's machine: 9 s here with a warm npm cache, and longer with a cold one (not timed). It needs about 0.5 GB of disk. It depends on the npm registry and on the UI test suite passing on every user machine. A failure there leaves the user with no program, for reasons unrelated to them.
- The clone carries the committed DB and every other file in the repository.
- It needs `git` and the full npm dev toolchain on each user machine.
- No `factory-v*` tag exists yet, so the first release must be cut before this works.

### Option 3: GitHub Release tarball with a prebuilt UI, installed by a skill script

A release workflow runs on each `factory-v*` tag. It runs today's CI checks, builds the UI once, and uploads one asset, `msnow-factory.tar.gz`, with a `SHA256SUMS` file. The tarball keeps the repository layout:

- `factory/package.json` (with the tag's version written in)
- `factory/src/**` (without `*.test.ts`)
- `factory/ui/dist/**`
- `skills/prd/scripts/lib/yq-compat.sh`
- `install-factory.sh`

`skills/software-factory/scripts/install-factory.sh` downloads the asset, checks the hash, and extracts it to `${XDG_DATA_HOME:-$HOME/.local/share}/msnow-factory/<version>/`. It points `current` at that version and writes the shim `${XDG_BIN_HOME:-$HOME/.local/bin}/factory` → `exec node "$DIR/current/factory/src/cli/main.ts" "$@"`.

- **Install from a bare machine:** install Node ≥ 24.15, `curl` and `tar`, then `bash <skill-dir>/scripts/install-factory.sh`. The script refuses to run if Node is below 24.15 or `~/.local/bin` is not on PATH (it prints the line to add).
- **Update:** `factory upgrade`, a new subcommand that runs the `install-factory.sh` shipped in `current`. That script fetches `releases/latest`, installs the new version next to the old one and moves `current`. Re-running the skill's script does the same. Then restart the daemons (D-35).
- **Several repositories:** one install per user. The shim does not depend on the Node version manager.
- **How the skill finds it and checks the version:** `command -v factory`, else `${XDG_DATA_HOME:-$HOME/.local/share}/msnow-factory/current`. `factory --version` (to be added; it reads the version stamped into `factory/package.json`) is compared with a minimum that SKILL.md states. If the program is too old, the skill tells the agent to run `factory upgrade`. This handles the skew in fact d: `npx skills update` moves the skill, and the skill then asks for the program.
- **CI / credentials:** a `factory-release.yml` workflow with `permissions: contents: write`, using the built-in `GITHUB_TOKEN` to run `gh release create`. No npm account and no secrets.
- **Network at install:** github.com and its release-asset CDN only, for one tarball of about 8 MB before compression (1.1 MB of sources plus a 6.6 MB UI). No npm registry, because there are no runtime dependencies.
- **`factory import`:** works unchanged. The tarball keeps `skills/prd/scripts/lib/yq-compat.sh` at the relative path `import.ts:24` expects, and I ran the import from exactly that layout outside `node_modules` (fact c, `items=9`).
- **`touches_factory` / D-56:** the install is outside every target repository, so the value is always false and the restart hint never fires. That is correct for installed users: a merge does not change their program, only `factory upgrade` does. D-56 needs one wording change: `factory import` reads the prd library "from the factory package", which a checkout or a release both provide. Contributors who dogfood from a checkout keep today's behaviour.

Pros:
- No compile step and no code changes to the layout. The released files are the same `.ts` files CI tests, run from outside `node_modules` (facts a and c).
- The UI is built and tested once, in CI, not on each user's machine.
- One small download from GitHub only.
- No new accounts or secrets. It fits the `factory-v*` tag and `gh release create` flow in `README.md:334-345`.
- Versioned directories make an upgrade atomic: `current` flips only after the extract succeeds.

Cons:
- We write and maintain the install and upgrade script (download, hash check, extract, symlink, shim, pruning old versions). npm would give us that for free.
- The `SHA256SUMS` check catches a corrupt download, not a compromised release. Stronger trust (GitHub artifact attestations, verified with `gh attestation verify`) is extra work.
- `releases/latest` breaks if the repository ever publishes a release that is not for the factory. The script must then pin by tag (`releases/download/factory-vX.Y.Z/...`).
- POSIX shell only. No Windows (not a target today).

## Recommendation

**Option 3: a GitHub Release tarball with a prebuilt UI, installed and upgraded by a script.** The evidence:

- Fact a and the packed install show that Option 1 cannot ship the sources as they are, and fact a′ shows that a compile step needs more than `tsc`. Option 3 runs the same `.ts` sources from a directory outside `node_modules`, where Node strips types as it does in the checkout.
- Fact c: the release keeps the repository-relative layout, so `factory import` works with no code change. I ran it from that layout.
- Fact b: the UI needs 516 installed packages (578 in the lockfile) and a test run to build. Option 3 does that once in CI. Option 2 would do it on every user machine and every upgrade.
- There are no runtime dependencies, so the release needs no npm install at all. Option 3's only network dependency is GitHub, where the skill already comes from.
- Credentials: only `GITHUB_TOKEN` with `contents: write`. Option 1 needs an npm org, trusted publishing and a manual first publish.

Option 1 becomes the better choice if the factory gains runtime npm dependencies or has to run on Windows, because npm would then be doing real work.

**Consequences for the build child:**

1. **What to package:** a release workflow `.github/workflows/factory-release.yml`, triggered by pushing a `factory-v*` tag. It runs the CI checks in `.github/workflows/ci.yml:30`, writes the tag's version into `factory/package.json`, and builds `msnow-factory.tar.gz` with `factory/package.json`, `factory/src/**` (without `*.test.ts`), `factory/ui/dist/**`, `skills/prd/scripts/lib/yq-compat.sh` and `install-factory.sh`, all at their repository paths. It uploads that file and `SHA256SUMS` with `gh release create`. Add `factory --version`, which prints `factory/package.json` `version`, or `dev` in a checkout.
2. **Where it installs:** `${XDG_DATA_HOME:-$HOME/.local/share}/msnow-factory/<version>/`, with a `current` symlink and the shim `${XDG_BIN_HOME:-$HOME/.local/bin}/factory`. Keep `current` and the previous version. [INFERENCE] Node resolves the main module's symlinks by default, so a running daemon keeps its own version directory until it is restarted. The systemd unit's `ExecStart` becomes `%h/.local/bin/factory daemon`.
3. **The exact update command:** `factory upgrade`, then restart each repository's daemon. A first install, or a repair, is `bash <skill-dir>/scripts/install-factory.sh`, with an optional `--version X.Y.Z` to pin a version.
4. **Docs:** `skills/software-factory/SKILL.md` "Reaching it" gets the install script, the minimum version and `factory upgrade`. `README.md` sections 2, 5 and 7 describe the release install; the checkout path stays as the contributor path. The architecture doc gets D-171, and D-56's `factory import` sentence changes to "from the factory package".

## Decision

**Option 3: a GitHub Release tarball with a prebuilt UI, installed and upgraded by a script. release-please runs the release process.**

The human's note at the decision gate: "Option 3 is correct. We should use `release-please` to manage the release process itself. I will eventually want to switch from a nodejs package to a compiled rust program; so using the github releases is best."

At a later decision gate the human confirmed that this record stands as written: "Option 3 should already be recorded, we can mark this as done."

This changes the draft's Recommendation in two places:

- **release-please cuts releases. Nobody pushes tags by hand.** The repository gets a release-please manifest config with one package at path `factory`, release type `node` and component `factory`. Its tags then come out as `factory-vX.Y.Z`, the scheme `README.md:334-345` already uses. release-please keeps a release PR open that bumps `factory/package.json` `version` and `factory/CHANGELOG.md`. Merging that PR creates the tag and a **draft** GitHub Release. The same workflow run then builds the assets, uploads and checks them, and only then publishes the release. Installers see only published releases, so a failed build or a partial upload never reaches users. The build has to run in that workflow, because a release created with `GITHUB_TOKEN` does not trigger other workflows (<https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow>). The upload step runs only when the action's path output `factory--release_created` is true, and it reads the tag from `factory--tag_name` (the action prefixes path outputs with `<path>--`, `src/index.ts` `setPathOutput` in googleapis/release-please-action). Because the release PR writes the version into `factory/package.json`, the draft's step "write the tag's version into `factory/package.json`" goes away.
- **The install contract must outlive a change of runtime.** The human plans to replace the Node program with a compiled Rust binary. npm can ship native executables (as per-platform packages), but then every install and upgrade still goes through npm, and npm needs Node on the machine after the program has stopped needing it. A GitHub Release can carry any artifact, and its installer is a release asset like any other. Across the switch, these parts stay fixed:
  - the `factory-vX.Y.Z` tags;
  - the two asset names `install-factory.sh` and `SHA256SUMS`;
  - the versioned install directory and the `current` symlink;
  - the shim `${XDG_BIN_HOME:-$HOME/.local/bin}/factory`;
  - `factory --version` and `factory upgrade`.

  The payload (today `msnow-factory.tar.gz`, later per-target binaries) is named and unpacked by the installer of the same release, so it is not part of the contract. For that to hold, `factory upgrade` must run the installer from the **new** release, not the one under `current`. Otherwise an old installer would try to install a new release whose payload it does not know.

Options 1 and 2 are rejected for the reasons in the Recommendation. Option 1 is also rejected because of the planned Rust switch.

## Consequences

These replace items 1 and 3 of the draft's "Consequences for the build child", and they change item 2 for the systemd unit (point 5 below). Item 4 stands, with the additions below.

**For the build child:**

1. **Release workflow:** `.github/workflows/release.yml`, with `permissions: contents: write, pull-requests: write`. The repository also needs `release-please-config.json` and `.release-please-manifest.json` at its root, and the config sets `"draft": true` and `"force-tag-creation": true`. GitHub creates no tag for a draft release until it is published, and `force-tag-creation` makes release-please create it at once, so its next run still finds the previous release (release-please `schemas/config.json`). The workflow has two triggers that share one set of steps:
   - `on: push` to `main`:
     1. Run `googleapis/release-please-action@v4` with the built-in `GITHUB_TOKEN`.
     2. Stop here unless `factory--release_created` is true. [INFERENCE] The action reports a draft release as created. The build child confirms this on the first release.
   - `on: workflow_dispatch` with a required `tag` input: skip release-please, and resume the steps below for an existing draft release. This is the retry path. Re-running the failed job does not retry the build, because release-please then finds the release already exists and reports nothing created [INFERENCE].
   - Shared steps, for the tag:
     1. Check out the tag.
     2. Run the checks in `.github/workflows/ci.yml:30`, including `build:ui`.
     3. Build `msnow-factory.tar.gz`. It contains `LICENSE.md` (the MIT notice must go with every copy, `LICENSE.md:12-13`), `factory/package.json`, `factory/src/**` (without `*.test.ts`), `factory/ui/dist/**` and `skills/prd/scripts/lib/yq-compat.sh`, all at their repository paths, plus a marker file `factory/RELEASE` that holds the tag. A checkout never has that file (add it to `factory/.gitignore`), so it is what tells a release from a checkout: release-please writes the release version into `factory/package.json` on `main` too, so the `version` field alone cannot.
     4. Upload three assets with `gh release upload "$tag" --clobber`: the tarball, `install-factory.sh` (the full installer, as its own asset) and `SHA256SUMS` covering both files. `--clobber` makes a retry replace a partial upload.
     5. Download the three assets again with `gh release download "$tag"` and run `sha256sum -c SHA256SUMS`.
     6. Only then run `gh release edit "$tag" --draft=false --latest`.

   The workflow never edits a release that is already published. A broken published release is fixed by a new patch release, not by replacing its assets.
2. **Repository setting:** turn on "Allow GitHub Actions to create and approve pull requests" so that `GITHUB_TOKEN` can open the release PR. This needs no secrets and no npm account. When `GITHUB_TOKEN` opens or updates that PR, the `ci.yml` runs it triggers start in an approval-required state, and someone with write access starts them with "Approve workflows to run" (GitHub docs above). Leaving them unapproved is acceptable: repository CI is informational (D-78), and the release job runs the checks itself before it builds.
3. **The subjects on `main` must be Conventional Commits.** release-please computes the bump from `feat`/`fix`/`!` commits that touch `factory/`. Today's `main` subjects (`#170 Move an existing item …`, `factory: state (…)`) are not conventional, so release-please would find nothing to release. A conventional PR title alone does not guarantee a conventional subject on `main`:
   - `gh api repos/corgeeks/msnow-skills` → `"squash_merge_commit_title":"COMMIT_OR_PR_TITLE"`. With that setting, a PR with a single commit is squashed under that commit's own subject (the factory's `factory: #N …`), not under the PR title.
   - The daemon merges with `gh pr merge N --squash --match-head-commit SHA` (`factory/src/daemon/forge.ts:91`) and passes no `--subject`.
   - The repository also allows merge commits and rebase merges (`allow_merge_commit`, `allow_rebase_merge` are `true`). Both put the branch's own commit subjects on `main`.

   The build child therefore has to make three changes:
   - (a) Give the PR title a Conventional Commit type, for example `feat: #170 Move …` or `fix: #170 …` (`openPr`, `forge.ts:81`). No scope is needed: release-please assigns a commit to the `factory` package by the paths it touches, not by its scope.
   - (b) In `mergePr`, pass that title as `--subject "<title> (#N)"`, so the subject on `main` does not depend on a repository setting.
   - (c) For `corgeeks/msnow-skills` only, set the repository to `squash_merge_commit_title=PR_TITLE` and turn off merge commits and rebase merges: `gh api -X PATCH repos/corgeeks/msnow-skills -f squash_merge_commit_title=PR_TITLE -F allow_merge_commit=false -F allow_rebase_merge=false`. Then a PR a human merges in the GitHub UI also lands under its title. This is a choice, not something release-please requires. It supports merge commits and a `BEGIN_COMMIT_OVERRIDE` block in a PR body, but either would leave each human merge to get the subject right by hand, and a missed one silently skips a release.

   (a) and (b) change the daemon for every repository it runs against (D-56). There the title gains a type prefix and the squash subject becomes that title. Nothing in those repositories reads it, and no setting changes there.

   Map the bump rules in `README.md:334-345` onto the types: `feat!` or a `BREAKING CHANGE:` footer is MAJOR, `feat` is MINOR, `fix` is PATCH. The `factory: state (…)` commits touch only `.factory/`, so they stay ignored, which is correct. A `Release-As: X.Y.Z` footer forces a version when needed (for example the first release).
4. **Skill bootstrap and lookup:** `skills/software-factory/scripts/install-factory.sh` is a short bootstrap, not the installer itself. It calls `https://api.github.com/repos/corgeeks/msnow-skills/releases?per_page=100` (unauthenticated: 60 requests an hour per IP address; it sends `Authorization: Bearer $GH_TOKEN` when that is set). That list has only published releases, so drafts are excluded. It picks the newest whose tag starts with `factory-v`, or the one `--version X.Y.Z` names. It does not use `releases/latest`, so a second release-please component later cannot break it. It downloads that release's `install-factory.sh` and `SHA256SUMS` from `github.com/corgeeks/msnow-skills/releases/download/<tag>/` (redirected to GitHub's release-asset host), checks the hash and runs the installer. It needs `bash`, `curl`, `tar`, `sha256sum` (or `shasum -a 256` on macOS) and Node ≥ 24.15. It parses the JSON with `node -e`, so it needs no `jq`. Because every installer comes from the release it installs, the skill's copy (which `npx skills update` moves on its own schedule, fact d) never has to know the payload. SKILL.md "Reaching it" finds the program in this order:
   1. The shim `${XDG_BIN_HOME:-$HOME/.local/bin}/factory` if it exists, else `command -v factory`. The shim comes first so that an older `npm link` from a checkout earlier on PATH cannot shadow an installed release. If `command -v factory` names another file, the skill tells the user which one. It never looks in the `current` directory directly.
   2. That executable's `--version`. It prints the `version` in `factory/package.json` when `factory/RELEASE` exists beside it, and `dev` when it does not (a checkout).
      - If there is no executable, or it does not know `--version` (a checkout from before this build), run the bootstrap.
      - If it prints a version below the minimum that SKILL.md states, run `factory upgrade` through the same executable.
      - If it prints `dev` (a checkout, used by contributors), accept it.
      - After a bootstrap or an upgrade, the skill uses the absolute shim path that the installer prints, not a PATH lookup, and runs its `--version` again. If that is still missing or below the minimum, it stops and reports the installer's output instead of going on.
   3. In the target repository, `factory init --check` (D-173) checks the runtime prerequisites: Node against `engines`, `omp`, `gh` and its auth, the git remote, and `yq`/`jq` for import. A second repository on the same machine follows D-173's port guidance (`factory init --port <first free>`).
5. **Where it installs:** item 2 of the draft stands, with every reference to the shim written as `${XDG_BIN_HOME:-$HOME/.local/bin}/factory`. A systemd unit does not read `XDG_BIN_HOME`, so the README's unit (`README.md:255`) uses the absolute shim path the installer printed, which is `%h/.local/bin/factory daemon` in the default case.
6. **The exact update command:** `factory upgrade`, then restart each repository's daemon (D-35). `factory upgrade` does what the bootstrap does: it fetches the newest published release's installer and runs it. First install or repair: `bash <skill-dir>/scripts/install-factory.sh [--version X.Y.Z]`.
7. **Docs:** in `README.md`, section 7 becomes "merge the release PR". The manual `git tag` and `gh release create` steps are removed, and the Conventional Commit rule and the retry dispatch are added. Sections 2 and 5 describe the release install and `factory upgrade`, and the checkout stays as the contributor path. `skills/software-factory/SKILL.md` "Reaching it" gets the lookup order above, the minimum version and `factory upgrade`. In `docs/factory/architecture.md`, D-56's `factory import` sentence changes to "from the factory package".

**Good:**

- No npm account, no trusted-publishing setup and no secrets. The only credential is `GITHUB_TOKEN`.
- Users install the same `.ts` files that CI tested, with no compile step (facts a and a′). `factory import` keeps working unchanged (fact c).
- Version bumps, the changelog and the release notes are generated, not typed by hand.
- The switch to Rust becomes an ordinary `factory upgrade`. The release swaps its tarball for per-target binaries (for example `factory-<target-triple>.tar.gz`), and its own installer picks one from `uname -sm`. release-please's release type becomes `rust` (`Cargo.toml`), and Node stops being a prerequisite. The skill and the user's commands do not change.
- A failed release stays a draft that no installer sees, and the dispatch run finishes it.

**Bad:**

- We write and maintain the bootstrap and the installer: download, hash check, extract, `current` symlink, shim and pruning old versions.
- `SHA256SUMS` catches a corrupt download, not a compromised release. Signed provenance (`actions/attest-build-provenance`, checked with `gh attestation verify`) remains optional extra work.
- Every subject on `main` that touches `factory/` must follow Conventional Commits. A wrongly typed title produces the wrong bump, or no release at all. This also takes repository settings (no merge commits and no rebase merges) and a daemon change to the merge subject.
- A release takes one more merge (the release PR), and a failed release needs someone to start the dispatch run.
- A change that touches only `skills/prd/scripts/lib/yq-compat.sh` is outside `factory/`, so it does not trigger a release on its own. It ships with the next `factory/` change.
- Installed users always get `touches_factory` = false, so they never see the restart hint. Their program changes only through `factory upgrade`. Contributors running from a checkout keep today's behaviour.
- Rollback is `install-factory.sh --version X.Y.Z`, but DB migrations are forward-only (`README.md:328`). An older program may not be able to read a DB that a newer one has migrated, and only a MAJOR bump warns about that.

**Ruled out:** npm as the distribution channel (Option 1), building on the user's machine (Option 2), tags or releases cut by hand, and an installer that reads the old release's layout to install a new one.
