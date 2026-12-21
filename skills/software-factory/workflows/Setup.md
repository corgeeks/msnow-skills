# Setting up a repository for the factory

Use this when the person says "I want to use the factory in this repo" or close to it ("set up the factory here", "add the factory to this project"). It takes the repository from nothing to registered with the factory daemon, and starts that daemon only when none answers. It stops there. There is **one daemon per user**, serving every repository: a new repository needs `factory init` and `factory repo add`, never a daemon of its own.

**Consent rule.** Read-only commands need no asking: `factory --version`, `factory init --check`, `factory init --dry-run`, `git status`, `gh api` GET calls. Before anything else that changes something (installing the program, `factory init`, a protection change, starting the daemon, restarting a running one), say what will change and where, and wait for an explicit yes. Step 4 collects one yes for steps 5 and 6. Anything the person has not agreed to, you do not do.

**Questions.** Ask only the choices in step 3. Everything else you find out yourself. Never ask the person to run a command you can run.

**Stop means stop.** Whenever this file says stop: report what you found, what the person can do, and end your turn. Do not install, fix, force or route around it. When they say it is fixed, restart from step 2.

Run everything from the target repository's **main checkout** (not a linked worktree). Any branch will do, and uncommitted work is no obstacle: setup commits nothing and changes no tracked file.

## 1. Find the factory program

```bash
command -v factory          # the executable that runs; note its path
factory --version
```

Read the result, do not guess:

- **Prints `X.Y.Z` (≥ 1.0.0) or `dev`** (a msnow-skills checkout): go to step 2. 1.0.0 is the first release with one daemon per user, `factory repo` and a registering `factory init`.
- **Prints an older `X.Y.Z`:** upgrade (below), then tell the person about the cut-over: a release before 1.0.0 ran one daemon per repository, and the README's "Cut-over" section is how they move to the one daemon. Do not start one yourself while an old daemon runs.
- **`command -v` finds nothing:** if the installer's launcher exists but is not on `PATH` (`ls "${XDG_BIN_HOME:-$HOME/.local/bin}/factory"`), tell the person to add that directory to `PATH` in their shell profile and stop. Do not edit their profile. Otherwise install (below).
- **`command -v` finds a `factory` but `factory --version` fails** (a program from before releases has no `--version` and prints a usage error; a broken launcher prints something else): show the exact output and the path. If the path is the installer's launcher (`<bin>/factory`), run the install below, which rewrites it. If it is anywhere else (an `npm link`, another install), the installer's launcher would shadow or be shadowed depending on `PATH`: say so and **stop** so the person chooses.

**Install or upgrade.** Work out the real locations first, honouring overrides: data `${XDG_DATA_HOME:-$HOME/.local/share}/msnow-factory`, launcher directory `${XDG_BIN_HOME:-$HOME/.local/bin}` (an installed launcher also exports `FACTORY_DATA_DIR` and `FACTORY_BIN_DIR`; `factory upgrade` uses those). Then tell the person, using those resolved paths, and wait for a yes:

> I'll install the factory program. It downloads the newest published release from github.com (checked against its `SHA256SUMS`), unpacks it to `<data>/<version>/`, and writes a launcher at `<bin>/factory`. Nothing is added to this repository. It needs `curl`, `tar` and Node ≥ 24.15.

Then, where `<skill-dir>` is the directory this skill was installed to (the one holding `SKILL.md`):

```bash
bash <skill-dir>/scripts/install-factory.sh        # first install
factory upgrade                                    # program installed, too old
```

An upgrade affects every repository: the running daemon keeps its old files until restarted, and database migrations only go forward. Say so, and do not restart a running daemon yourself: that interrupts every repository's runs. Restart it only on the person's yes.

If the installer fails (no Node ≥ 24.15, no `curl`, **no published release yet**, a hash mismatch, no network), show its message, say what it needs, and **stop**. Do not fetch the program another way. After it succeeds, run `command -v factory` and `factory --version` again and apply the table above; if `factory` is not found, the installer printed that its directory is not on `PATH`: relay that and stop.

## 2. Check the prerequisites

```bash
factory init --check --json
```

Exit 0: every prerequisite is met. Exit 1: some are missing. In the JSON, `checks[]` has `name`, `ok`, `detail`, `fix` and `optional`; `facts` holds what step 3 needs.

For each check with `ok: false` and no `optional`, tell the person what is missing and the `fix` it gives, then **stop**. Do not install the missing tool, log in for them, change their remote, push a branch or work around any of it. The checks:

| Check | Missing means |
|---|---|
| `node` | Node older than the program's `engines` (≥ 24.15). They install it. |
| `git repo` | Not inside a git repository. |
| `origin` | No GitHub HTTPS (or `git@github.com:`) `origin`. |
| `origin/<base>` | The base branch (`main`, or the one given with `--base-branch`) is not pushed to `origin`. |
| `omp` | `omp` is not on PATH. |
| `gh` | `gh` is missing or not logged in (`gh auth login --hostname github.com --git-protocol https`). |

`yq` and `jq` are optional (only `factory import` needs them): mention them in one line if missing, do not stop.

Then check, read-only, and **stop** with the reason if any fails:

- `facts.existing` lists entries under `.factory/`:
  - `config.json` or `config.local.json`: this repository is already set up. Show what exists and **stop**; do not rewrite it with `--force`. Whether it is registered is `factory repo list`.
  - `live/`, `main/`, `worktrees/`, `sessions/`, `artifacts/` or `factory.db`: left by a per-repository daemon of an earlier release, which may still be running and dispatching. Show them and **stop**: the person finishes the README's "Cut-over" first (stop the old daemon, then remove those by hand). Delete nothing yourself.
- **Is a daemon answering?** Read `port` from the user config (`${XDG_CONFIG_HOME:-~/.config}/corgeek.net/software-factory/config.json`; 7317 when the file or the key is absent), then `curl -s http://127.0.0.1:<port>/api/health`. Note the result for steps 4 and 6; it is read-only.
  - JSON with `repositories`: the one factory daemon answers. Use it; **never start a second**.
  - JSON with `root` and no `repositories`: a daemon of an earlier release answers, serving one other repository. **Stop** and point at the README's "Cut-over".
  - Nothing answers: step 6 starts the daemon. If the port is held by something that is not a factory daemon (connection accepted, reply that is not health JSON), report it and **stop**; the person picks another `port` in the user config.

## 3. Ask the person's choices

Ask these together, each with what was found as the suggested answer. Nothing else.

0. **Base branch**, only when `facts.currentBranch` is not `facts.baseBranch`: the branch of `origin` that every item is built from and merged into. Say what each choice means. `main` (the default): items never see work that exists only on `<currentBranch>`, so planning and building against that work would be wrong until it is merged. `<currentBranch>`: items are cut from it and merged into it, and nothing reaches `main` until the person merges the branch themselves. Suggest `<currentBranch>` when the work they want done depends on it. If they pick a branch other than `main`, run `factory init --check --json --base-branch '<branch>'` again and use that report from here on; it must be pushed to `origin` (the `origin/<branch>` check). Pass `--base-branch '<branch>'` to every later `factory init`.
1. **Test command**: the check each item runs in its worktree. Suggest the first of `facts.testCommands`; list the others. If none was found, ask for one.
2. **Design doc**: the planner reads it. Suggest the first of `facts.architectureDocs`, or "none" if empty.
3. **Protection on the base branch**, only when `facts.mainProtection` says `branch protection on` or reports rulesets other than `no rulesets` or `rulesets unknown`. The factory merges PRs with `gh pr merge --squash`, so required reviews, required status checks, push restrictions or rulesets on that branch make merges fail. Ask whether to turn it off, saying what that means: anyone with write access can push to that branch without review. The merge gate is the person's decision, so protection adds nothing the factory does not already enforce for its own merges.
   - Before asking, read the real settings: `gh api repos/<owner>/<repo>/branches/<base>/protection` and, for rulesets, `gh api repos/<owner>/<repo>/rulesets` then `gh api repos/<owner>/<repo>/rulesets/<id>` for each id that `gh api repos/<owner>/<repo>/rules/branches/<base>` reports (that call lists effective rules only, not scope).
   - A ruleset whose `conditions.ref_name` covers other branches than the base branch, or whose `source_type` is `Organization` or `Enterprise`, cannot be switched off for that branch alone from here. Do not disable it: tell the person which ruleset it is and that they must edit its scope or ask the owner, and **stop**.
   - If `facts.mainProtection` says `unknown`, say you could not read it, and that if the push is rejected later, this is the likely cause.
   - If they decline the change while protection is on, say that merges will fail, and go on only if they still want to.

## 4. Dry run, then one yes

```bash
factory init --test-cmd '<cmd>' (--architecture-doc '<path>' | --no-architecture-doc) [--base-branch '<branch>'] --dry-run
```

Pass the test command and the path as **single-quoted literals** (escape an embedded `'` as `'\''`), never inside double quotes: a discovered command may contain `$`, backticks or `;`.

The dry run writes nothing. Show the person, exactly:

- **Files** the dry run prints, with their contents: `.factory/config.json` and `.factory/.gitignore`. Nothing is written to the user config.
- **Registration.** `factory init` then registers this repository (`factory repo add`): a database row in the daemon's state directory (`${XDG_STATE_HOME:-~/.local/state}/corgeek.net/software-factory/`), nothing in the repository. When no daemon answers, it only prints the `factory daemon` and `factory repo add` commands, which step 6 runs.
- **What git sees.** Nothing. `.factory/.gitignore` is `*`, so git ignores the whole folder, and no commit or push is made.
- **The protection change**, if agreed: the exact calls (`gh api -X DELETE …/branches/<base>/protection`; for each ruleset that applies to that branch alone, `gh api -X PUT …/rulesets/<id> -F enforcement=disabled`), the ruleset ids and names, and the current settings you read, so they can recreate them.
- **The daemon**, only when step 2 found none answering: one `factory daemon` for the user, as a long-lived background service. Say how (the harness's service facility, a `systemd --user` unit at `~/.config/systemd/user/factory.service`, or a tmux/herdr tab), any file it creates, that it serves every repository and keeps running until stopped, and that it starts from any directory. When one already answers, say that it will be used as it is.

Ask: "Go ahead with all of this?" **Proceed only on an explicit yes.** An answer to a different question, silence, or "sounds fine" about one part is not a yes. If they change anything, run the dry run again.

## 5. Write

```bash
factory init <same flags as the dry run, without --dry-run>
```

If a daemon answers, `init` has now registered the repository (it prints `added <name> <path>`; a failed prerequisite check or a refusal is exit 1: report it and stop). If none answers it prints the commands to run, which is step 6.

Protection, only if agreed in step 4: run exactly the calls shown in step 4.

That is all; make no commit. `git status --short -- .factory` must print nothing. If it lists files, the installed program is older than this workflow and wrote a narrower `.gitignore`: leave the files, tell the person `factory upgrade` followed by `factory init … --force` corrects it, and go on.

If any step fails, report it and stop; do not retry differently.

## 6. Start the daemon, only when none answers

**Check again now**, whatever step 2 found: `curl -s http://127.0.0.1:<port>/api/health`. The answer may have changed while the person was deciding. If the factory daemon answers, there is nothing to start (and `init` may have registered the repository with it). If step 2 found one but none answers now, it went away: say so, and start the one daemon only if step 4 asked for it, otherwise ask before starting it. If step 2 found none and step 4 asked for it, start it only when none answers now.

If the factory daemon answers, there is nothing to start: confirm the repository is registered (`factory repo list` shows its path; `init` did it, else run `factory repo add`) and go to step 7.

Otherwise start the one daemon, from any directory, as a **long-lived background service**, the way step 4 said (see "Reaching it" in `SKILL.md`). Never in your foreground shell. A systemd `--user` unit, `~/.config/systemd/user/factory.service`, has **no `WorkingDirectory`** (the daemon serves every repository from the state directory) and `KillMode=control-group` (so a stop also reaches the omp sessions it spawned):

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

`ExecStart` is the launcher path the installer printed; `node` must be on the unit's `PATH` (`Environment=PATH=…` for a version manager's Node). Then `systemctl --user daemon-reload && systemctl --user enable --now factory`.

When the daemon is up, register the repository (`init` only printed the command): `factory repo add` from the repository's main checkout.

Then confirm:

```bash
factory status
curl -s http://127.0.0.1:<port>/api/health
```

`factory status` must exit 0. Exit 2: the daemon is not up; read its service log (`journalctl --user -u factory`) and report it. In the health JSON, `repositories` must list this repository: its `path` equals this repository's main checkout (`git rev-parse --show-toplevel`, symlinks resolved), with no `error`. An `error` means the daemon cannot serve it (a refused `config.local.json`, a bad config key, a failed fetch): report it, and stop.

## 7. Stop

Tell the person: the factory daemon answers on `<port>` (UI at `http://127.0.0.1:<port>`) and serves this repository, which branch it builds from and merges into, that nothing was committed or pushed (the database is personal, in the state directory: back it up), and what changed on GitHub. Say that adding work items is the next step and that starting them spends money. **Do not add or start any work item**, not even a test one. Wait for them to ask; then use "Writing items" in `SKILL.md`.
