# Setting up repositories for the factory

Use this when the person says "I want to use the factory in this repo" or close to it ("set up the factory here", "add these repositories to the factory"). There are two separate steps:

- **The machine, once:** the program, its prerequisites and the one daemon (`factory init` checks them, from any directory).
- **Each repository:** `factory repo add <path>...`, one or many at a time.

It stops there. There is **one daemon per user**, serving every repository: another repository needs only `factory repo add`, never a daemon of its own.

**Consent rule.** Read-only commands need no asking: `factory --version`, `factory init`, `factory repo add … --dry-run`, `factory repo list`, `git status`, `gh api` GET calls. Before anything that changes something (installing the program, `factory repo add`, a protection change, starting the daemon, restarting a running one), say what will change and where, and wait for an explicit yes. Installing has its own yes; step 4 collects one yes for everything after it, for all the repositories together. Anything the person has not agreed to, you do not do.

**Questions.** Ask once, for all the repositories, in step 4. Never ask about them one by one. Everything you can find out yourself, find out. Never ask the person to run a command you can run.

**Stop means stop.** Whenever this file says stop: report what you found, what the person can do, and end your turn. Do not install, fix, force or route around it.

## 1. Find the factory program

```bash
command -v factory          # the executable that runs; note its path
factory init --json         # checks this machine; run it from anywhere, it writes nothing
```

- **`factory init` prints JSON** (exit 0 or 1): the program is new enough. Go to step 2 with that output.
- **Exit 64 (a usage error):** the program is older than this workflow. Upgrade (below) and run it again. If it is still 64, no release has what this workflow needs yet: say which version `factory --version` prints and stop. When the version you upgraded from is below 0.2.0, it ran one daemon per repository: point the person at the README's "Cut-over" section, and do not start a daemon while an old one runs.
- **`command -v` finds nothing:** if the installer's launcher exists but is not on `PATH` (`ls "${XDG_BIN_HOME:-$HOME/.local/bin}/factory"`), tell the person to add that directory to `PATH` in their shell profile and stop. Do not edit their profile. Otherwise install (below).
- **Anything else** (a broken launcher): show the exact output and the path. If the path is the installer's launcher (`<bin>/factory`), run the install below, which rewrites it. If it is anywhere else (an `npm link`, another install), the two would shadow each other depending on `PATH`: say so and **stop** so the person chooses.

**Install or upgrade.** Work out the real locations first, honouring overrides: data `${XDG_DATA_HOME:-$HOME/.local/share}/msnow-factory`, launcher directory `${XDG_BIN_HOME:-$HOME/.local/bin}` (an installed launcher also exports `FACTORY_DATA_DIR` and `FACTORY_BIN_DIR`; `factory upgrade` uses those). Then tell the person, using those resolved paths, and wait for a yes:

> I'll install the factory program. It downloads the newest published release from github.com (checked against its `SHA256SUMS`), unpacks it to `<data>/<version>/`, and writes a launcher at `<bin>/factory`. It uses your GitHub login, if you have one, only to list the releases. It needs `curl`, `tar` and Node ≥ 24.15.

Then, where `<skill-dir>` is the directory this skill was installed to (the one holding `SKILL.md`):

```bash
bash <skill-dir>/scripts/install-factory.sh        # first install
factory upgrade                                    # program installed, too old
```

The repository is public, so no login is needed, but GitHub allows few API requests an hour without one. The script sends `GH_TOKEN`, `GITHUB_TOKEN` or the `gh auth login` token to `api.github.com` when it finds one. A 403 without a login is that limit: the person runs `gh auth login` (the factory needs it anyway), then run the script again.

An upgrade affects every repository: the running daemon keeps its old files until restarted, and database migrations only go forward. Say so, and do not restart a running daemon yourself: that interrupts every repository's runs. Restart it only on the person's yes.

If the installer fails for another reason (no Node ≥ 24.15, no `curl`, no published release, a hash mismatch, no network), show its message, say what it needs, and **stop**. After it succeeds, start this step again; if `factory` is not found, the installer printed that its directory is not on `PATH`: relay that and stop.

## 2. Read the machine check

Each of `checks[]` in the `factory init --json` output has `name`, `ok`, `detail`, `fix` and `optional`. For each with `ok: false` and no `optional` (Node, `git`, `omp`, `gh` and its login, the user config, a port held by something else), tell the person what is missing and its `fix`, then **stop**. Do not install the tool or log in for them.

- `yq` and `jq` are optional (only `factory import` needs them): one line if missing.
- `daemon`: `ok` means the one daemon answers; use it and never start a second. `ok: false` with `optional` means none answers: step 5 starts it. `gave no answer` means the port is held by a daemon too busy to answer, or by another program: run `factory init --json` again after a minute, up to three times, and never start a second daemon. Any other `ok: false` without `optional` means something else holds the port, or a daemon of a release before 0.2.0 (README, "Cut-over"): **stop**.

## 3. Look at the repositories

Take the repositories the person named: this one, a list, or every repository in a directory. Leave out those `factory repo list` already shows (when the daemon answers). Use each one's **main checkout**, not a linked worktree. Any branch will do, and uncommitted work is no obstacle: nothing is committed.

```bash
factory repo add <path>... --dry-run --json
```

It writes nothing and prints one report per path: `checks[]` as above, `config` (the `defaultTestCmd`, `architectureDoc` and `baseBranch` it would use), `facts`, and `changes[]`, the files it would write with their contents.

**Settle the test command yourself.** It is the check each code change, and the base branch before one starts, runs in a **fresh worktree** (nothing installed yet), so it must install what it needs. It must finish **within 10 minutes**, or it is killed and counts as failed: when a repository's own rules or CI show that the full suite is long (hours, sharded jobs, an integration or end-to-end stage), choose its quick checks (build, lint, unit tests) and say so in the table; the full suite stays with CI. Planning, research, decisions and designs never run it. `config.defaultTestCmd` is a guess from files such as `package.json` and lockfiles. The repository's own rules win: read its `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, `README.md` and CI workflows for how its tests run, and use that when it differs. Do not run it to find out. For many repositories, do this for all of them before you say anything.

Then sort them:

- **Already configured** (`facts.existing` has `config.json`): its config is kept as it is. Do not change it unless the person asks.
- **Cannot be added yet:** a check other than `test command` has `ok: false`. Keep its `fix`. It does not hold up the others; with only this repository to set up, stop here.
- **Left from a release before 0.2.0** (`facts.existing` has `live/`, `main/`, `worktrees/`, `sessions/`, `artifacts/` or `factory.db`): an old per-repository daemon may still run. Leave it out and point at the README's "Cut-over". Delete nothing yourself.
- **No test command:** neither the check nor the repository's rules give one. This is the only case where you ask for one, in step 4.
- **Base branch:** `main` unless the config says otherwise. When `facts.currentBranch` is another branch **and** the work they want done depends on it, suggest `--base-branch <branch>`: items are then cut from it and merged into it, and nothing reaches `main` until the person merges it.
- **Protection:** when `facts.baseProtection` says `branch protection on` or reports rulesets other than `no rulesets` or `rulesets unknown`. The factory merges PRs with `gh pr merge --squash`, so required reviews, required status checks, push restrictions or rulesets make merges fail. Offer to turn it off, saying what that means: anyone with write access can push to that branch without review.
   - Before asking, read the real settings: `gh api repos/<owner>/<repo>/branches/<base>/protection` and, for rulesets, `gh api repos/<owner>/<repo>/rulesets` then `gh api repos/<owner>/<repo>/rulesets/<id>` for each id that `gh api repos/<owner>/<repo>/rules/branches/<base>` reports (that call lists effective rules only, not scope).
   - A ruleset whose `conditions.ref_name` covers other branches than the base branch, or whose `source_type` is `Organization` or `Enterprise`, cannot be switched off for that branch alone from here. Do not disable it: tell the person which ruleset it is and that they must edit its scope or ask the owner, and leave that repository out.
   - If `facts.baseProtection` says `unknown`, say you could not read it, and that if a merge is rejected later, this is the likely cause.
   - If they decline the change while protection is on, say that merges will fail, and go on only if they still want to.

## 4. One table, one yes

Show every repository in one table, and ask once:

| Repository | Test command | Where it comes from | Design doc | Base branch |
|---|---|---|---|---|

Mark the rows that need an answer (no test command, protection on, a base branch to choose). List separately the ones that cannot be added and why. Then say, once for all of them:

- **Files.** Each new repository gets `.factory/config.json` (those values) and `.factory/.gitignore` (`*`, so git ignores the whole folder). No commit or push is made.
- **Registration:** a row in the daemon's database in `${XDG_STATE_HOME:-~/.local/state}/corgeek.net/software-factory/`.
- **The protection changes**, if any: the exact calls (`gh api -X DELETE …/branches/<base>/protection`; for each ruleset that applies to that branch alone, `gh api -X PUT …/rulesets/<id> -F enforcement=disabled`), the ruleset ids and names, and the current settings you read, so they can recreate them.
- **The daemon**, only when none answers: one `factory daemon` for the user, as a long-lived background service. Say how (the harness's service facility, a `systemd --user` unit at `~/.config/systemd/user/factory.service`, or a tmux/herdr tab), any file it creates, and that it keeps running until stopped.

Ask: "Go ahead with all of this, or change any row?" **Proceed only on an explicit yes.** Silence, or "sounds fine" about one part, is not a yes. A changed row needs no second round: apply it and go on, unless it adds something they have not agreed to.

## 5. Start the daemon, only when none answers

Run `factory init --json` again now, whatever step 2 found: the answer may have changed. If the daemon answers, go to step 6.

Otherwise start the one daemon, from any directory, as a **long-lived background service**, the way step 4 said. Never in your foreground shell. A systemd `--user` unit, `~/.config/systemd/user/factory.service`, has **no `WorkingDirectory`** (the daemon serves every repository from the state directory) and `KillMode=control-group` (so a stop also reaches the omp sessions it spawned):

```ini
[Unit]
Description=Software factory daemon

[Service]
Type=simple
ExecStart=%h/.local/bin/factory daemon
KillMode=control-group
TimeoutStopSec=15s

[Install]
WantedBy=default.target
```

`ExecStart` is the launcher path the installer printed; `node` must be on the unit's `PATH` (`Environment=PATH=…` for a version manager's Node). Then `systemctl --user daemon-reload && systemctl --user enable --now factory`, and `factory init` until its `daemon` check is `ok`. If it does not come up, read its service log (`journalctl --user -u factory`), report it and stop.

## 6. Add the repositories

Together, those whose dry run already has the right values; one call each, those that need a flag:

```bash
factory repo add <path>...
factory repo add <path> --test-cmd '<cmd>' [--architecture-doc '<path>' | --no-architecture-doc] [--base-branch '<branch>'] [--name <name>]
```

Pass the test command and the path as **single-quoted literals** (escape an embedded `'` as `'\''`), never inside double quotes: a command may contain `$`, backticks or `;`. `--name` is for a repository whose directory name is already taken by another.

Each prints `added <name> <path> (test command: …)` once the daemon has fetched and checked it out, which takes a while for a large repository: let the command run, and do not retry it because it is slow. One that fails is reported (exit 1) and the rest go on; running the same command again after it ends is safe. Report the failures at the end; do not retry them differently.

Protection, only if agreed in step 4: run exactly the calls shown there.

Then `factory status` must exit 0 and show a `<name> main:` line for each repository. `main: unchecked` is normal: adding a repository runs no tests, and the daemon tests the base branch only when a code change is queued there. `(down: …)` after the line means the daemon cannot serve that one: report the reason. `main: red`, seen later, means the test command failed or ran over 10 minutes on the base branch, and no code change starts there until it passes (other work does): report it, with the command, as something to correct (`factory repo add <path> --test-cmd '…'`, then a daemon restart).

## 7. Stop

Tell the person: the factory daemon answers on its port (UI at `http://127.0.0.1:<port>`), which repositories it now serves and which were left out and why, that nothing was committed or pushed (the database is personal, in the state directory: back it up), and what changed on GitHub. Say that adding work items is the next step and that starting them spends money. **Do not add or start any work item**, not even a test one. Wait for them to ask; then use "Writing items" in `SKILL.md`.
