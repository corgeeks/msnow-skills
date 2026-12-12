# Setting up a repository for the factory

Use this when the person says "I want to use the factory in this repo" or close to it ("set up the factory here", "add the factory to this project"). It takes the repository from nothing to a running daemon and stops there.

**Consent rule.** Read-only commands (`--version`, `init --check`, `init --dry-run`, `git status`) need no asking. Before anything that writes outside this conversation (installing the program, `factory init`, the commit and push, a protection change, starting the daemon), say what will change and where, and wait for an explicit yes. Step 4 collects one yes for steps 5 and 6. Anything the person has not agreed to, you do not do.

**Questions.** Ask only the choices in step 3. Everything else you find out yourself with the commands below. Never ask the person to run a command you can run.

Run everything from the target repository's **main checkout** (not a linked worktree), on the `main` branch.

## 1. Find the factory program

```bash
factory --version
```

- Prints `X.Y.Z` with `X.Y.Z` ≥ **0.0.1**, or `dev` (a msnow-skills checkout on PATH): go to step 2. 0.0.1 is the first release; every release has `factory init`.
- `factory` is not found, or it fails, or it prints an older version (a program from before releases has no `--version`): install or upgrade it.
  1. Check `~/.local/bin/factory` (or `${XDG_BIN_HOME}/factory`). If it exists, the program is installed and only its directory is missing from `PATH`: tell the person the line to add (`export PATH="$HOME/.local/bin:$PATH"` in their shell profile), and stop. Do not edit their profile.
  2. Otherwise tell the person, then wait for a yes:
     > I'll install the factory program. It downloads the newest published release from github.com (checked against its `SHA256SUMS`), unpacks it to `~/.local/share/msnow-factory/<version>/`, and writes a launcher at `~/.local/bin/factory`. Nothing is added to this repository. It needs `curl`, `tar` and Node ≥ 24.15.
  3. Run, where `<skill-dir>` is the directory this skill was installed to (the one holding `SKILL.md`):
     ```bash
     bash <skill-dir>/scripts/install-factory.sh
     ```
     To upgrade a program that is installed but too old, run `factory upgrade` instead, and tell the person first, as above. Upgrading affects every repository's daemon: each keeps running its old files until restarted, and database migrations only go forward. Say so, and do not restart other repositories' daemons yourself.
  4. If the installer fails (no Node ≥ 24.15, no `curl`, no published release, a hash mismatch, no network), show its message, tell the person what it needs, and **stop**. Do not fetch the program another way.
  5. Re-run `factory --version`. If `factory` is still not found, the installer printed that its directory is not on `PATH`: relay it and stop.

## 2. Check the prerequisites

```bash
factory init --check --json
```

Exit 0: every prerequisite is met. Exit 1: some are missing. In the JSON, `checks[]` has `name`, `ok`, `detail`, `fix` and `optional`; `facts` holds what step 3 needs. (Without `--json`, the same is printed for reading.)

For each check with `ok: false` and no `optional`, tell the person what is missing and the `fix` command it gives, then **stop**. Do not install the missing tool, log in for them, change their remote, push a branch or work around any of it. They fix it and say "go on"; you re-run this step. The checks are:

| Check | Missing means |
|---|---|
| `node` | Node older than the program's `engines` (≥ 24.15). They install it. |
| `git repo` | Not inside a git repository. |
| `origin` | No GitHub HTTPS (or `git@github.com:`) `origin`. |
| `origin/main` | `main` is not pushed to `origin`. |
| `omp` | `omp` is not on PATH. |
| `gh` | `gh` is missing or not logged in (`gh auth login --hostname github.com --git-protocol https`). |

`yq` and `jq` are optional (only `factory import` needs them): mention them in one line if missing, do not stop.

Also stop, and say why, if:

- `git branch --show-current` is not `main`, or `git status --short` shows changes in `.factory/`;
- after `git fetch origin main`, `git log origin/main..main` or `git log main..origin/main` is non-empty. The setup commit goes to `origin/main`, and it must neither carry other local commits nor sit behind remote ones.
- `facts.existing` contains `config.json`: this repository already has a factory config. Show it, ask whether to use it as it is (go to step 6) or rewrite it with `--force`. That is the one extra question.

## 3. Ask the person's choices

Ask these together, each with what was found as the suggested answer. Nothing else.

1. **Test command**: the check each item runs in its worktree. Suggest the first of `facts.testCommands`; list the others. If none was found, ask for one.
2. **Design doc**: the planner reads it. Suggest the first of `facts.architectureDocs`, or "none" if empty.
3. **State, personal or shared**:
   - **personal** (suggest this): the database stays on this machine, nothing about the factory's work is committed, and the person backs it up.
   - **shared**: the daemon commits its database to `main` as `factory: state` commits, and clones share it.
   - Warn when asking: **a committed database in a public repository is public.** It holds item titles and bodies, run output and every gate note, and switching later does not remove a snapshot already in git history. Check visibility with `gh repo view --json visibility -q .visibility` and say so if the repository is public.
4. **Port**, only if `facts.port.health` is non-null (another factory daemon answers on the default port; its `root` names the repository) or `facts.port.free` is false. Suggest `facts.firstFreePort`. Otherwise do not ask: the default is used.
5. **Branch protection**, only if `facts.mainProtection` says `branch protection on`, or reports rulesets other than `no rulesets` or `rulesets unknown`: the factory pushes state commits straight to `main` and merges PRs with `gh pr merge --squash`, so protection on `main` (required reviews, required status checks, push restrictions, rulesets) makes merges and state commits fail. Ask whether to turn it off. Say what that means: anyone with write access can push to `main` without review. If `facts.mainProtection` says `unknown`, say you could not read it, and that if pushes to `main` are rejected later, this is the cause.

   The merge gate is the person's decision (D-21), so protection adds nothing the factory does not already enforce for its own merges.

If they decline the protection change, say that pushes to `main` and merges will fail while it is on, and go on only if they still want to; step 5 stops if the push is rejected.

## 4. Dry run, then one yes

```bash
factory init --test-cmd "<cmd>" (--architecture-doc <path> | --no-architecture-doc) --state personal|shared [--port <n>] --dry-run
```

It writes nothing. Show the person, exactly:

- **Files** the dry run prints, with their contents: `.factory/config.json`, `.factory/.gitignore`, and (only with a port other than the default) `.factory/config.local.json`, which stays on this machine and is never committed.
- **The commit**: `Set up the software factory`, containing only `.factory/config.json` and `.factory/.gitignore`, pushed to `origin/main` (`<owner>/<repo>`).
- **The protection change**, if agreed: `gh api` calls that remove branch protection on `main` and disable rulesets that apply to it, and the current settings, so they can recreate them. Show the output of `gh api repos/<owner>/<repo>/branches/main/protection` (and of `gh api repos/<owner>/<repo>/rules/branches/main` for rulesets).
- **The daemon**: `factory daemon` started as a long-lived background service in this repository, on its port, how (the harness's service facility, a `systemd --user` unit at `~/.config/systemd/user/factory-<repo>.service`, or a tmux/herdr tab: say which, and any file it creates), and that it keeps running until stopped.

Ask: "Go ahead with all of this?" **Proceed only on an explicit yes.** An answer to a different question, silence, or "sounds fine" about one part is not a yes. If they change anything, run the dry run again.

## 5. Write, commit, push

```bash
factory init <same flags as the dry run>
git add .factory/config.json .factory/.gitignore
git commit -m "Set up the software factory" -- .factory/config.json .factory/.gitignore
```

Protection, only if agreed in step 4, before the push, since protection blocks it:

```bash
gh api -X DELETE repos/<owner>/<repo>/branches/main/protection        # if branch protection is on
gh api -X PUT repos/<owner>/<repo>/rulesets/<id> -F enforcement=disabled   # each ruleset id in `gh api repos/<owner>/<repo>/rules/branches/main` (ruleset_id)
```

A ruleset that belongs to an organization (`ruleset_source_type` is `Organization`) cannot be changed from the repository: tell the person who to ask, and stop.

Then:

```bash
git push origin main
```

If the push is rejected, show the message, leave the local commit, and stop. Never `--force`, never push another branch or open a PR to get around it. If any step fails, report it and stop; do not retry differently.

## 6. Start the daemon

Start `factory daemon` from the repository's main checkout as a **long-lived background service**, the way the step 4 summary said (see "Reaching it" in `SKILL.md`). Never in your foreground shell.

Then confirm:

```bash
factory status                 # exit 0
curl -s http://127.0.0.1:<port>/api/health
```

`<port>` is the port from step 3 (the default 7317 if none). `factory status` exit 2: the daemon is not up, read its service log and report it. In the health JSON, `root` must be this repository's main checkout (`git rev-parse --show-toplevel`). If it is another path, another repository's daemon is on that port: do not use it, report it, and give this repository its own port (item 4 of step 3).

## 7. Stop

Tell the person: the factory is running for this repository on `<port>` (UI at `http://127.0.0.1:<port>`), what was committed and pushed, and what changed on GitHub. Say that adding work items is the next step and that starting them spends money. **Do not add or start any work item**, not even a test one. Wait for them to ask; then use "Writing items" in `SKILL.md`.
