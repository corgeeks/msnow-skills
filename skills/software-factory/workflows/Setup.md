# Setting up a repository for the factory

Use this when the person says "I want to use the factory in this repo" or close to it ("set up the factory here", "add the factory to this project"). It takes the repository from nothing to a running daemon and stops there.

**Consent rule.** Read-only commands need no asking: `factory --version`, `factory init --check`, `factory init --dry-run`, `git status`, `gh api` GET calls. Before anything else that changes something (installing the program, `factory init`, a protection change, starting the daemon), say what will change and where, and wait for an explicit yes. Step 4 collects one yes for steps 5 and 6. Anything the person has not agreed to, you do not do.

**Questions.** Ask only the choices in step 3. Everything else you find out yourself. Never ask the person to run a command you can run.

**Stop means stop.** Whenever this file says stop: report what you found, what the person can do, and end your turn. Do not install, fix, force or route around it. When they say it is fixed, restart from step 2.

Run everything from the target repository's **main checkout** (not a linked worktree). Any branch will do, and uncommitted work is no obstacle: setup commits nothing and changes no tracked file.

## 1. Find the factory program

```bash
command -v factory          # the executable that runs; note its path
factory --version
```

Read the result, do not guess:

- **Prints `X.Y.Z` (≥ 0.0.1) or `dev`** (a msnow-skills checkout): go to step 2. No published release predates `factory init`, so any release version qualifies; 0.0.1 is the floor. [INFERENCE: from the release history at the time of writing.]
- **Prints an older `X.Y.Z`:** upgrade (below).
- **`command -v` finds nothing:** if the installer's launcher exists but is not on `PATH` (`ls "${XDG_BIN_HOME:-$HOME/.local/bin}/factory"`), tell the person to add that directory to `PATH` in their shell profile and stop. Do not edit their profile. Otherwise install (below).
- **`command -v` finds a `factory` but `factory --version` fails** (a program from before releases has no `--version` and prints a usage error; a broken launcher prints something else): show the exact output and the path. If the path is the installer's launcher (`<bin>/factory`), run the install below, which rewrites it. If it is anywhere else (an `npm link`, another install), the installer's launcher would shadow or be shadowed depending on `PATH`: say so and **stop** so the person chooses.

**Install or upgrade.** Work out the real locations first, honouring overrides: data `${XDG_DATA_HOME:-$HOME/.local/share}/msnow-factory`, launcher directory `${XDG_BIN_HOME:-$HOME/.local/bin}` (an installed launcher also exports `FACTORY_DATA_DIR` and `FACTORY_BIN_DIR`; `factory upgrade` uses those). Then tell the person, using those resolved paths, and wait for a yes:

> I'll install the factory program. It downloads the newest published release from github.com (checked against its `SHA256SUMS`), unpacks it to `<data>/<version>/`, and writes a launcher at `<bin>/factory`. Nothing is added to this repository. It needs `curl`, `tar` and Node ≥ 24.15.

Then, where `<skill-dir>` is the directory this skill was installed to (the one holding `SKILL.md`):

```bash
bash <skill-dir>/scripts/install-factory.sh        # first install
factory upgrade                                    # program installed, too old
```

An upgrade affects every repository: each running daemon keeps its old files until restarted, and database migrations only go forward. Say so, and do not restart other repositories' daemons yourself.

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

- `facts.existing` contains `config.json`, `factory.db` or any other entry: this repository already has factory config or state. Show what exists and **stop**. Do not rewrite it with `--force` and do not start a daemon on it: a daemon resumes interrupted runs and dispatches queued items, which spends money. The person decides how to proceed.

## 3. Ask the person's choices

Ask these together, each with what was found as the suggested answer. Nothing else.

0. **Base branch**, only when `facts.currentBranch` is not `facts.baseBranch`: the branch of `origin` that every item is built from and merged into. Say what each choice means. `main` (the default): items never see work that exists only on `<currentBranch>`, so planning and building against that work would be wrong until it is merged. `<currentBranch>`: items are cut from it and merged into it, and nothing reaches `main` until the person merges the branch themselves. Suggest `<currentBranch>` when the work they want done depends on it. If they pick a branch other than `main`, run `factory init --check --json --base-branch '<branch>'` again and use that report from here on; it must be pushed to `origin` (the `origin/<branch>` check). Pass `--base-branch '<branch>'` to every later `factory init`.
1. **Test command**: the check each item runs in its worktree. Suggest the first of `facts.testCommands`; list the others. If none was found, ask for one.
2. **Design doc**: the planner reads it. Suggest the first of `facts.architectureDocs`, or "none" if empty.
3. **Port**, only when `facts.port.health` is non-null and its `root` is not this repository: another factory daemon answers on the configured port. Suggest `facts.firstFreePort`; if they take it, the port is written to the user config (step 5), not the repository. Other conflicts are not questions: if the port is in use and nothing answers as a factory daemon (`free` false, `health` null), or a daemon for **this** repository already answers, report it and **stop**. Otherwise use the effective port, `facts.port.port`, in every later step; it is not necessarily 7317.
4. **Protection on the base branch**, only when `facts.mainProtection` says `branch protection on` or reports rulesets other than `no rulesets` or `rulesets unknown`. The factory merges PRs with `gh pr merge --squash`, so required reviews, required status checks, push restrictions or rulesets on that branch make merges fail. Ask whether to turn it off, saying what that means: anyone with write access can push to that branch without review. The merge gate is the person's decision, so protection adds nothing the factory does not already enforce for its own merges.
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

- **Files** the dry run prints, with their contents: `.factory/config.json` and `.factory/.gitignore`. If the person chose a port other than the one in `facts.port` (step 3), also the one key to add to the user config, `${XDG_CONFIG_HOME:-~/.config}/corgeek.net/software-factory/config.json` (`init` never writes it; merge it into the file if it exists), so the daemon and every client command use it.
- **What git sees.** Nothing. `.factory/.gitignore` is `*`, so git ignores the whole folder, and no commit or push is made.
- **The protection change**, if agreed: the exact calls (`gh api -X DELETE …/branches/<base>/protection`; for each ruleset that applies to that branch alone, `gh api -X PUT …/rulesets/<id> -F enforcement=disabled`), the ruleset ids and names, and the current settings you read, so they can recreate them.
- **The daemon**: `factory daemon` on the effective port, (no `--port`: it reads the user config) started in this repository as a long-lived background service. Say how (the harness's service facility, a `systemd --user` unit at `~/.config/systemd/user/factory-<repo>.service`, or a tmux/herdr tab) and any file it creates, and that it keeps running until stopped.

Ask: "Go ahead with all of this?" **Proceed only on an explicit yes.** An answer to a different question, silence, or "sounds fine" about one part is not a yes. If they change anything, run the dry run again.

## 5. Write

```bash
factory init <same flags as the dry run, without --dry-run>
```

The port, only if step 4 showed one to add: write `{"port": <n>}` to the user config (create the directory and file, or add the one key to the existing JSON).

Protection, only if agreed in step 4: run exactly the calls shown in step 4.

That is all; make no commit. `git status --short -- .factory` must print nothing. If it lists files, the installed program is older than this workflow and wrote a narrower `.gitignore`: leave the files, tell the person they are untracked and that `factory upgrade` followed by `factory init … --force` corrects it, and go on.

If any step fails, report it and stop; do not retry differently.

## 6. Start the daemon

Start `factory daemon` (no `--port`: it and the client commands below both read the port from the user config) from the repository's main checkout as a **long-lived background service**, the way step 4 said (see "Reaching it" in `SKILL.md`). Never in your foreground shell.

Then confirm, on the effective port:

```bash
factory status
curl -s http://127.0.0.1:<port>/api/health
```

`factory status` must exit 0. Exit 2: the daemon is not up; read its service log and report it. In the health JSON, `root` must equal this repository's main checkout (`git rev-parse --show-toplevel`). If it is another path, another repository's daemon is on that port: do not use it, report it, and stop.

## 7. Stop

Tell the person: the factory is running for this repository on `<port>` (UI at `http://127.0.0.1:<port>`), which branch it builds from and merges into, that nothing was committed or pushed (the database is personal: back it up), and what changed on GitHub. Say that adding work items is the next step and that starting them spends money. **Do not add or start any work item**, not even a test one. Wait for them to ask; then use "Writing items" in `SKILL.md`.
