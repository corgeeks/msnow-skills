# msnow-skills

Agent skills for running features through a full **PRD (Product Requirements
Document)** lifecycle — create, plan, and implement — plus a companion skill for
**breaking a plan down** into smaller units, and one that teaches an agent to drive
the local software factory.

Three skills ship from this repo:

| Skill | What it does |
|-------|--------------|
| **prd** | Create, plan (research + task breakdown), and implement PRDs. Supports **umbrella PRDs** (decompose a large effort into a slate of child PRDs whose progress rolls up to the parent) and is **resilient to interruptions** (an `in-progress` status + log checkpoints let a new session resume a task a previous one left unfinished). |
| **breakdown** | Analyze an existing PRD and recommend — then, on confirmation, apply — splitting oversized tasks into subtasks or decomposing the PRD into an umbrella of child PRDs. |
| **software-factory** | Drive the [software factory](#software-factory) on the human's behalf: reach or start the daemon, write work items, queue and follow them (`wait`, `watch`), and bring gates to the human, deciding none itself. Say "I want to use the factory in this repo" and it installs the program, sets the repository up, registers it with the daemon (starting the daemon if none runs), asking you only for your choices. |

The repo also ships a local software factory that drives work items through build, test, review, PR, and merge; see [Software factory](#software-factory).

## Install

```bash
# installs all three skills (you'll be prompted to choose / confirm)
npx skills add corgeeks/msnow-skills

# install to ~/.claude/skills (global) instead of the project's .claude/skills
npx skills add corgeeks/msnow-skills -g

# install just one
npx skills add corgeeks/msnow-skills --skill prd
npx skills add corgeeks/msnow-skills --skill software-factory
```

`npx skills` is [Vercel Labs' open skills tool](https://github.com/vercel-labs/skills).
It copies each skill (and its `scripts/`, `reference/`, `schemas/`, `hooks/`,
`agents/`) into `.claude/skills/<name>/`. The skills install as siblings, which
is what lets `breakdown` reuse `prd` via `../prd/`.

Install `prd` with `breakdown` — `breakdown` builds on `prd`'s scripts and schema. `software-factory` stands alone.

**To use the software factory in a repository**, install the skill, open your agent in that repository and say:

> I want to use the factory in this repo

The skill installs the factory program if it is missing (telling you what and where first), checks the prerequisites, asks for your choices, shows what will change, and only on your yes sets the repository up, registers it with the factory daemon and, when none is running, starts it. It adds no work items and spends nothing. See [Software factory](#software-factory) for the steps, to do them by hand, and for updating (one place: [Upgrade](#5-upgrade)).

## Requirements

`jq`, `yq` (Go or Python flavor — auto-detected), and `check-jsonschema`. The Exa
MCP server is optional (powers the research step; otherwise the researcher falls
back to web search). See [DEPENDENCIES.md](DEPENDENCIES.md).

### Optional integrations

- **Exa MCP** — automated research during PlanPRD (falls back to web search).
- **graphify** — if the `graphify` codebase-knowledge-graph skill is installed (or a
  `graphify-out/` graph exists in the repo), PlanPRD's "Explore Codebase" step uses
  it to map architecture and file relationships before falling back to Glob/Grep.
  Strictly optional — the workflow runs normally without it.

## Using it

Invoke the skills in conversation — describe what you want and Claude routes to the
right workflow:

- **Create** — "create a PRD for user authentication" → gathers objective,
  motivation, constraints; writes `docs/prd/<name>/PRD.md` (or wherever the
  project has configured PRDs to live — see below).
- **Plan** — "plan the user-authentication PRD" → deep analysis, codebase
  exploration, research (Exa), then a `tasks.yaml` of specced tasks. Decides
  whether the effort should become an **umbrella** of child PRDs.
- **Work** — "work the user-authentication PRD" → resumes any interrupted
  (`in-progress`) tasks first, then dispatches a worker per defined task. For an
  umbrella, it drives the child slate and syncs progress back up.

For an **umbrella PRD**, you drive the whole slate through the parent — "plan the
combat-next PRD" plans its child PRDs level by level (L0 → L1 → …), and "work the
combat-next PRD" implements them — without listing each child by hand. Both open
with a status board (`| Level | PRD | Plan | Work |`) and offer "do the next level"
or "do all". Child progress rolls up to the umbrella automatically.
- **Break down** — "this PRD is too big, break it down" → analysis + a proposed
  decomposition; restructures `tasks.yaml` after you confirm.

PRDs live under `docs/prd/<name>/` in your project by default — a plain,
visible directory, since PRDs are product documentation for the whole team,
not Claude-specific state:

```
docs/prd/<name>/
├── PRD.md            # requirements document
├── tasks.yaml        # task definitions (validated against the schema)
├── research.yaml     # research questions (optional)
├── log.md            # implementation log + resume checkpoints
└── specs/            # one spec file per leaf task
```

The first time you create a PRD in a project, the skill asks where you'd like
them stored (default `docs/prd`) and remembers your answer in
`.claude/prd-root` for every later session. Projects that already have PRDs
under the legacy `.claude/prds/` location keep working there automatically —
nothing to migrate. See `skills/prd/reference/prd-spec.md` and
`skills/prd/workflows/CreatePRD.md` for the full resolution order.

The scripts are also usable directly (paths are relative to the installed skill
directory):

```bash
scripts/list-prds.sh
scripts/task-status.sh <name>
scripts/validate-prd.sh <name>
scripts/umbrella-status.sh <umbrella-name>        # per-child plan/work status board
scripts/init-umbrella-children.sh <umbrella-name> # scaffold child PRDs from leaves
scripts/sync-umbrella.sh <umbrella-name>          # (usually automatic) roll child progress up
```

See `skills/prd/reference/cli-tools.md` for the full list.

## Optional: automatic validation hooks

`scripts/validate-prd.sh` is called inside the workflows, so validation works on a
plain install. If you also want `tasks.yaml` / `research.yaml` validated
automatically on **every** edit (including manual ones), wire the bundled hooks
into your Claude Code `settings.json`.

For a **project** install (`.claude/skills/prd/`):

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Edit|Write",
        "hooks": [
          { "type": "command", "command": "$CLAUDE_PROJECT_DIR/.claude/skills/prd/hooks/validate-tasks.sh" },
          { "type": "command", "command": "$CLAUDE_PROJECT_DIR/.claude/skills/prd/hooks/validate-research.sh" },
          { "type": "command", "command": "$CLAUDE_PROJECT_DIR/.claude/skills/prd/hooks/sync-umbrellas.sh" }
        ]
      }
    ]
  }
}
```

For a **global** install, use the absolute path instead, e.g.
`~/.claude/skills/prd/hooks/validate-tasks.sh`. The hooks degrade gracefully if
`jq`/`yq`/`check-jsonschema` are missing (they skip rather than block).

`sync-umbrellas.sh` is optional: when a child PRD's `tasks.yaml` is edited by hand,
it rolls that progress up into any umbrella that owns the child. Status changes
made through `scripts/update-task-status.sh` (what the workers use) already
roll up on their own, so this hook only covers manual edits.

## Software factory

A local daemon that runs **build → test → review → PR → merge gate → merge → retro** over omp sessions, each task in its own git worktree. This section is a step-by-step guide to running it against an existing repository. Design and decision log: [docs/factory/architecture.md](docs/factory/architecture.md).

The factory program is installed once per user, from a GitHub Release. It is not installed into the repository it works on: that repository only gains a `.factory/` directory of config files. **One daemon per user** serves every repository you register: its database, git worktrees, session transcripts and gate artifacts live in your state directory (`${XDG_STATE_HOME:-~/.local/state}/corgeek.net/software-factory/`), not in any repository, and its machine settings (port, models, caps) in the user config (`${XDG_CONFIG_HOME:-~/.config}/corgeek.net/software-factory/config.json`). The main path is `npx skills add corgeeks/msnow-skills` and then telling your agent "I want to use the factory in this repo"; sections 1 to 4 say what it does, and what to run yourself if you have no agent. (Contributors can run it from a msnow-skills checkout: `factory/` is the daemon and CLI, `factory/ui` the React UI.)

### 1. Prerequisites

- Node ≥ 24.15 and `git`.
- `omp` on `PATH`, with credentials for the model families you configure (the default roster uses Anthropic and OpenAI Codex).
- `gh`, logged in with `gh auth login`. The daemon uses its token for every fetch and push, and for PRs and merges.
- `yq` and `jq`, only for `factory import`.

The target repository needs a GitHub `origin` and a `main` branch pushed to it: executors branch from `origin/main` and PRs target `main`.

### 2. Install

With the skill installed, the agent installs the program when `factory --version` is missing or older than the skill needs, after telling you what it will do. By hand, run the skill's installer. It needs `curl`, `tar` and Node ≥ 24.15, and downloads only from GitHub. No login is needed, but it lists the releases with your GitHub login when there is one (`GH_TOKEN`, `GITHUB_TOKEN` or `gh auth login`), because GitHub allows few API requests an hour without:

```bash
bash <skill-dir>/scripts/install-factory.sh                    # newest release; --version X.Y.Z pins one
factory --version
```

`<skill-dir>` is where `npx skills` put the skill, e.g. `.claude/skills/software-factory` (or `~/.claude/skills/software-factory` with `-g`). The installer unpacks the release to `${XDG_DATA_HOME:-~/.local/share}/msnow-factory/<version>/`, points `current` at it and writes the shim `${XDG_BIN_HOME:-~/.local/bin}/factory`, which it prints; add that directory to `PATH` if it says so. Each release is checked against its `SHA256SUMS`. To update later, see [Upgrade](#5-upgrade).

**From a checkout** (contributors):

```bash
npm ci --prefix factory
npm run build:ui --prefix factory
(cd factory && npm link)           # puts `factory` on PATH; `npm link --prefix factory` would not
```

Without the link, use `node <checkout>/factory/src/cli/main.ts <command>` in place of `factory <command>`. A checkout's `factory --version` prints `dev`.

### 3. Set up the target repository

**With an agent**, say "I want to use the factory in this repo" in the repository's main checkout, on any branch. Setup commits nothing and leaves your working tree as it was. The skill ([`workflows/Setup.md`](skills/software-factory/workflows/Setup.md)):

1. finds the program, or installs or upgrades it as in section 2;
2. runs `factory init`, which checks the machine. For each missing prerequisite (Node, `omp`, `gh` login) it tells you what to do and stops; it installs or works around nothing;
3. runs `factory repo add <path>... --dry-run` on the repositories you named, one or many, and works out each one's test command from its own rules (`AGENTS.md`, `CONTRIBUTING.md`, CI) and files;
4. shows them all in one table (test command, design doc, base branch, protection on `main` if it found any) and asks once. It goes on only on your explicit yes;
5. starts `factory daemon` as a background service, only when none answers;
6. runs `factory repo add`, which writes each config and registers the repository, and, if you agreed, turns protection off with `gh`. Git ignores all of `.factory/` and nothing is committed;
7. stops. It does not add or start work items, which spends money.

**By hand**: there are two steps. `factory init`, once per machine and from any directory, lists every missing prerequisite with the command that fixes it, and says whether the daemon answers. Then, with the daemon running (section 4), register repositories, one or many:

```bash
factory repo add ~/src/api ~/src/web ~/src/tools --dry-run   # each one's checks, test command, design doc, protection, and the files
factory repo add ~/src/api ~/src/web ~/src/tools             # writes the files and registers them
factory repo add ~/src/odd --test-cmd './scripts/check'      # when what it found is not how that repository is tested
```

A repository without `.factory/config.json` gets one from what is found in it: the test command (from `package.json` and its lockfile, a `Makefile`, `Cargo.toml`, `go.mod` or pytest files), the design doc, and `main` as the base branch. One that already has a config keeps it; only the keys you name with a flag change. One that is not ready is reported and skipped, and running the command again is safe. There is nothing to commit.

You can also write `.factory/config.json` in the repository root yourself, before `factory repo add`. Every key is optional and unknown keys are rejected; this example sets every key to its default except two target-specific ones: `defaultTestCmd`, which you must replace with your repository's own check (the default runs this repository's tests), and `architectureDoc` (the default is `docs/factory/architecture.md`, this repository's doc; the example's `docs/architecture.md` stands for your own):

```json
{
  "git": { "baseBranch": "main" },
  "defaultTestCmd": "npm ci --no-audit --no-fund && npm test",
  "architectureDoc": "docs/architecture.md",
  "sessions": []
}
```

- `git` — `baseBranch` (default `main`) is the branch of `origin` that items are built from and merged into.
- `defaultTestCmd` — the test step for a code change (`change` item) without its own `--test-cmd`. Runs in the item's worktree. It is also the check of the base branch itself, which must pass before a code change starts; the daemon runs it only while a code change is waiting, once per commit, for at most two repositories at a time (or `loop.maxParallel`, if higher). Planning, research, decisions and designs never run it and never wait for it. **It is killed after 10 minutes and counts as failed**, so for a repository whose full suite takes longer, use a quick subset (build, lint, unit tests) and leave the full suite to CI.
- `architectureDoc` — repo-relative path of the design doc the planner reads, or `null` for none. The default points at this repository's doc, so set it or `null`.
- `sessions` — optional list of session profiles (skills, extensions, persona text); see [the architecture doc](docs/factory/architecture.md).

`.factory/config.local.json` overlays `config.json` with the same keys and rules, for settings that are yours alone. The daemon refuses to start if that file exists and git does not ignore it.

Machine settings live in the user config, `${XDG_CONFIG_HOME:-~/.config}/corgeek.net/software-factory/config.json`, which every repository shares; a repository config that holds one of them is refused. Every key is optional:

```json
{
  "port": 7317,
  "roles": {
    "planner": "anthropic/claude-opus-5-5",
    "executor": { "heavy": "anthropic/claude-opus-5-5", "standard": "anthropic/claude-sonnet-5-5", "light": "anthropic/claude-haiku-5-5" },
    "reviewer": { "anthropic": "openai-codex/gpt-6.2-sol", "openai-codex": "anthropic/claude-opus-5-5" }
  },
  "caps": { "sessionMinutes": 30, "sessionCostUsd": 5, "itemCostUsd": { "heavy": 8, "standard": 3, "light": 1 } },
  "loop": { "maxBuildAttempts": 3, "maxParallel": 2 }
}
```

- `port` — HTTP/UI port of the one daemon, and where every client command looks for it.
- `roles` — `planner` is parsed but does not select the plan loop's model: the planner session runs at `executor.heavy`, so change that to change the planner. `executor` model per tier (`heavy`, `standard`, `light`); `reviewer` maps an executor's model family to the model that reviews it (an open map). Review always crosses families.
- `caps` — `sessionMinutes` and `sessionCostUsd` limit one omp session; `itemCostUsd` (per tier, each > 0) limits an item's total spend across runs. At the cap the item stops at a cost gate for you to decide.
- `loop` — `maxParallel` runs at once across all repositories (and as many checks of a repository's base branch, but at least two), `maxBuildAttempts` per run.

Create `.factory/.gitignore`. It is one line, `*`: git ignores everything under `.factory/`, the `.gitignore` included, so the factory adds nothing to commit on any branch. If you keep an existing `.gitignore` there instead (it may be committed, as it is in this repository), it needs one line, `*.local.*`, which keeps the per-user overlay and your personal learnings out of commits. Nothing else lives in `.factory/`: the daemon keeps its files in the state directory.

**Base branch and feature branches.** A single item, and a plan of one child, is cut from `origin/main` and its PR merges into `main`. A plan of two or more children gets a **feature branch** by default, and you do not create it. Only a plan item with no base branch of its own (none set, none inherited from a parent) gets the proposal; one with a base branch set by hand or inherited keeps it, and a nested plan uses its parent's branch.

```bash
factory forward <plan-gate>                      # default: create and push feature/<id>-<slug>
factory forward <plan-gate> --branch feat/big    # another name (created if missing)
factory forward <plan-gate> --base               # no feature branch: each child lands on the base branch
```

The plan gate proposes `feature/<id>-<slug>` and its **Where this lands** paragraph names it, the repositories it will be created in, and these choices; the gate card has the same field. **Create children** creates the branch on `origin` from each repository's base branch, cuts the children from it and merges their PRs into it, so `main` is untouched until the feature is done. A nested plan inherits its parent's branch. When every child is closed, the item opens one PR per repository from the branch into its base, behind a **feature gate** that only you decide: **Merge** merges each PR (a merge commit if the repository allows one, else a squash, else a rebase) and deletes the branch; **Close** closes the PRs and keeps the branch. If the base moved on and the merge would conflict, a `chore: bring <base> into <branch>` child is queued first to merge it in and resolve the conflicts. A feature PR and gate exist only for a branch the factory created, and only in a repository where the branch has commits ahead of its base: a plan whose children produced only kept documents (nothing merged) finishes without one, the branch deleted. The default test command runs on such a branch only while a `change` child waits to be dispatched onto it (as for `main`); planning and document children never wait for it. A branch that is already on `origin` when you choose it is yours: no feature PR, no health check, and you merge it.

*A branch you already have, or one item:* give the item a base branch, and it and every item under it are cut from that branch and merged into it, while other items keep landing on `main`:

```bash
factory add --title "feat(factory): big thing" --template plan --base-branch feat/big-thing
factory base 42 --branch feat/big-thing               # or set it on an existing item; --none clears it
```

Children inherit it when they run, so setting it on the parent later covers the children that have not started. It overrides the plan gate's default. The factory neither creates nor merges a branch set this way, and does not test its own health before dispatching onto it; each item's test run still decides.

*For the whole repository:* to run the factory inside a long-lived feature branch, set `"git": { "baseBranch": "feat/big-thing" }` (`factory repo add --base-branch feat/big-thing` writes it; it can also go in `config.local.json` for one clone). Items are then cut from `origin/feat/big-thing`, tested and reviewed against it, and merged into it; the health check follows it too. Nothing reaches `main` until you merge the feature branch yourself. The branch must exist on `origin`. Change the key only while no run is in progress, and restart the daemon.

**The database is personal.** The daemon commits and pushes nothing of its own state; `<state directory>/factory.db` is the only copy, so back it up yourself. Files git already tracks stay tracked until you untrack them (this repository tracks `.factory/config.json` and an old `.factory/factory.db` snapshot; `git rm --cached .factory/factory.db` untracks it). Shared mode, where the daemon committed the database to `main`, was removed (D-175): its three `git` keys (`commit…`/`state…`, named in the error) are rejected as unknown, so delete them from `config.json` and `config.local.json`. History is not imported from the databases of earlier releases: the new one starts empty (see [Cut-over](#cut-over-to-one-daemon-per-user)).

**GitHub access.** The daemon reaches GitHub over HTTPS with the `gh` token, never SSH: `git@github.com:owner/repo` remotes are rewritten to HTTPS for its own git calls only, and your remote URL is untouched (D-45). Use an HTTPS `origin` or that `git@github.com:` shorthand; an `ssh://git@github.com/...` origin is not rewritten and would use SSH. Run `gh auth login`, not an SSH agent setup.

**Branch protection.** The daemon merges with `gh pr merge --squash`, and the merge gate is your decision (D-21). Turn off branch protection for `main`: no required reviews, no required status checks, no push restrictions, or merges fail.

### 4. Run it

The agent starts the daemon as a background service, and only when none answers: there is one daemon per user, for every repository. By hand, from any directory:

```bash
curl -s http://127.0.0.1:7317/api/health    # your `port`; JSON with `repositories` means the daemon already runs
factory daemon                              # foreground; Ctrl-C stops it
```

In another shell, register each repository once (section 3):

```bash
factory repo add      # in the target repository, or give one or more paths
factory repo list     # name and path of each registered repository
```

Open <http://127.0.0.1:7317> (or your `port`) for the UI, where you decide gates. Gate decisions work only on the daemon-served UI, not the Vite dev server (D-54). In another shell:

```bash
factory status        # main health per repository, counts, active items, open gates, waiting items
```

`--port n` goes after the command (`factory status --port 7318`) and overrides `port` in the user config. Without it, client commands (`status`, `add`, `start`, `forward`, ...) read `port` from the user config, from any directory: one daemon serves every registered repository. To keep the daemon running, use a systemd `--user` unit (`~/.config/systemd/user/factory.service`). It has **no `WorkingDirectory`** (the daemon needs none) and `KillMode=control-group`, so stopping it also stops the omp sessions it spawned:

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

`ExecStart` is the shim path the installer printed; from a checkout, use `/usr/bin/env node /path/to/msnow-skills/factory/src/daemon/main.ts`. Either way `node` must be on the unit's `PATH` (add `Environment=PATH=...` for a version manager's Node).

**First small loop.** Add a small, well-specified task as `ready`, queue it, and follow it:

```bash
factory add --title "Add a --version flag" --body "Print the version from package.json. Add a test." --tier light --ready   # prints the item id
factory start <id>        # ready -> queued; the daemon builds, tests, reviews, opens a PR
factory watch <id>        # or: factory wait <id>, which exits 3 when a gate needs you
factory show <id>         # runs, gates, PR link
```

The run stops at a **merge gate** with the PR link. Decide it:

```bash
factory forward <gate-id> --note "ok"             # Merge: squash-merges the PR
factory back <gate-id> --note "rename x to y"     # Request changes: another round on the same PR (note required)
factory stop <gate-id> --note "why"               # Cancel item: closes the PR; the note is posted on it
```

`factory status` (or `show <id>`) lists the actions each open gate offers and what each does; [Gate actions](docs/factory/architecture.md#5-the-change-loop) has the full table.

If build or test exhausts its attempts, a **failure gate** opens: `back` (Rework) grants another full budget and `stop` cancels the item. Review never opens one: the other model family gives one opinion, the builder answers it once, and your merge gate shows both (D-162). At `caps.itemCostUsd` a **cost gate** opens: `forward` (Keep spending) grants one more tier cap of headroom, `stop` cancels the item. Items can wait on others (`add --depends-on 1,2`); `factory undep <id> <depends-on-id>` removes an edge that is blocking one.

**First plan loop.** For a larger goal, let the planner split it:

```bash
factory add --title "Add CSV export" --body "Users export any table as CSV." --template plan --ready
factory start <id>
factory wait <id>         # exits 3 with the plan gate
factory forward <gate-id> # creates the child items as `ready`, and the feature branch for 2+ children
factory start --all       # queue every ready leaf
```

`factory back <gate-id> --note "fewer, smaller children"` on a plan gate re-plans: the next dispatch revises the proposal, given your note and the previous one. `factory brief <id>` prints the item's state as markdown to resume planning in a harness session. A plan of two or more children also proposes its feature branch at this gate (see Base branch and feature branches above).

**Commands** (`factory --help` has the full usage):

- `daemon [--port n]` — run the daemon in the foreground, from any directory.
- `init [--json]` — check this machine, from any directory: Node, `git`, `omp`, `gh` login, the user config, and whether the daemon answers (`yq`/`jq` optional), each missing one with its fix. Writes nothing; exit 1 if a prerequisite is missing.
- `repo add [path...] [--name N] [--test-cmd C] [--architecture-doc PATH | --no-architecture-doc] [--base-branch B] [--dry-run [--json]]` — register repositories with the daemon (default: this one). Each path is a repository's main checkout with a GitHub `origin` and its base branch on it. One without `.factory/config.json` gets one, and a `.factory/.gitignore`, from what is found in it; the flags override that, or change those keys of an existing config (then restart the daemon if the repository was already registered). `--name` (default: the directory name, a safe path segment), `--test-cmd` and `--architecture-doc` take one repository. One that fails a check is reported and skipped, and the exit code is 1; one already registered is not an error; no daemon is exit 2 and writes nothing. `--dry-run` also reports protection on the base branch, needs no daemon and writes nothing. Symlinked `.factory` files are refused. Does not commit or push (D-187a). `repo list [--json]` shows name and path; `repo remove <name>` is refused while the repository has an item that is not done or cancelled.
- `status [--repo NAME] [--json]` — a `<name> main: green|red|unchecked` line per registered repository (`unchecked` until a code change is queued there; `red` holds only code changes), then counts, active items, open gates, waiting items. `--repo` limits the health line and everything else to that repository (an unknown name exits 1). `--json` adds `repositories` (each repository's `main`).
- `show <id> [--json]` — item detail with runs and gates.
- `brief <id>` — markdown brief of an item (children, runs, gates, latest plan proposal, last retro).
- `add --title T [--type TYPE] [--parent id] [--project KEY] [--body BODY] [--spec path] [--tier heavy|standard|light] [--template change|plan|learn] [--test-cmd c] [--depends-on 1,2] [--ready] [--repo NAME]` — create an item; prints its id. `--repo` names the registered repository it lands in; the default is the registered repository of the current directory (none outside one), and a child added with `--parent` takes its parent's.
- `repo <id> (--name N | --none)` — set or clear an item's repository, only while it is draft or ready. `start` refuses a leaf that has none.
- `project add KEY --name N [--description D]`, `projects` — create and list projects (KEY: A–Z, then up to 9 of A–Z or 0–9).
- `move <id> (--project KEY | --none)` — put an item in a project, move it to another, or take it out of any. The item gets the next `KEY-n` in the target project (or none); its old label is retired and never reused, so moving back gives a new number. An unknown project exits 1 with `not_found`. **Only that item moves:** its children keep the project they have. Children take a parent's project only when created, so move each child you want to follow.
- `edit <id> [--title T] [--body B | --body-file PATH]` — change the title or body of a draft or ready item. The item page in the UI has an **Edit** button for the same. Once an item is queued its text is fixed, because a run reads it at every step.
- `base <id> (--branch B | --none)` — set or clear an item's base branch (see Base branch above); `add --base-branch B` sets it on a new item. Its descendants follow; runs already started keep their base.
- `import <prd-dir> [--repo NAME] [--dry-run]` — import a PRD directory as a work-item tree (needs `yq`, `jq`); `--repo` and its default are as for `add`, for the whole batch.
- `start <id...> | --all` — queue ready leaves (`ready` → `queued`).
- `forward <gate-id> [--note N] [--add-to-repo] [--branch B | --base]` — accept and move on: Accept (`forward <accept-gate>`) and Collect files (`forward <human-gate>`) keep the folder, and `--add-to-repo` also queues a change that commits it to the repository; Merge (`forward <merge-gate> --note ok`, or `forward <feature-gate>` for a finished feature branch), Keep spending (`forward <cost-gate>`), Create children (`forward <plan-gate>`; `--branch B` names the feature branch, `--base` uses none), Apply proposals (`forward <learn-gate> --note "route 2 skip"`); on a review failure gate opened before D-162, Open PR as-is when the latest test passed at the branch tip. Per gate kind: [Gate actions](docs/factory/architecture.md#5-the-change-loop).
- `back <gate-id> [--note N]` — more work on the item: Request changes (`back <merge-gate> --note "rename x"`), Rework (`back <failure-gate>`), Re-plan (`back <plan-gate> --note "fewer children"`); a note is required on merge and plan gates.
- `stop <gate-id> [--note N]` — Cancel item (`stop <cost-gate> --note "too big"`); on a learn gate it applies nothing and returns the item to `ready`. [Gate actions](docs/factory/architecture.md#5-the-change-loop).
- `undep <id> <depends-on-id>` — remove a dependency edge.
- `watch [id...] [--repo NAME] [--activity] [--json]` — follow the event stream live for the given items and their descendants, or for everything. `--repo` keeps the events of items in that repository, plus its `main.red`/`main.green` (whose data names the `repository`). Ctrl-C exits 0.
- `wait <id> [--timeout sec]` — block until the item or a descendant needs you or is finished. Exit codes: 0 done, 3 a gate is open (prints it), 4 timeout, 5 cancelled; 1 API or import error, 2 daemon unreachable, 64 usage.

Factory-made commits are unsigned (`commit.gpgsign=false`) and skip the repository's Git hooks (`core.hooksPath=/dev/null`), because an interactive signer or a failing hook can't be answered unattended.

#### Kept documents

What an item produces that is not code stays on this machine, in `<state directory>/outputs/<id>/`: a research item's document, a decision item's ADR or a design item's final design once you **Accept** it, and an `external` item's files once you **Collect files** at its human gate. The human gate's question names that folder; drop, paste or choose files on the gate card, or write them there yourself. Nothing is committed, pushed or opened as a PR. Later items that build on one get the folder's path and files in their prompts, and the item page lists the files and shows its README. Cancel keeps the folder, and a later attempt of the same item finds its files there; only a later Accept or Collect files of that item replaces it. Tick **Add to the repository** when you accept or collect to also queue a `change` item that commits the folder to `docs/factory/artifacts/` through a PR.

Folders already committed under `docs/factory/artifacts/` (#164, #167, #171) stay in the repository: nothing removes them, and the prompts of later items still find them, by their `<id>-` prefix, when the item has no kept folder. A kept folder is found first.

Like the database, the kept folders under `<state directory>/outputs/` exist only on this machine: no clone, CI run or GitHub has them. Back them up by copying `<state directory>/outputs/`, for example `rsync -a ~/.local/state/corgeek.net/software-factory/outputs/ <backup>/outputs/`. To give an item outputs it does not have, such as documents made before the factory kept them, put a folder at `<state directory>/outputs/<id>/`, for example `cp -r <state directory>/kept/188-repositories-page <state directory>/outputs/188`: from then on the item page lists it and the prompts of the items that build on it name it.

**Follow the factory in herdr.** Run `factory watch --report-status` in its own herdr tab. It reports the scope's status (`idle`, `working`, `done`, `blocked` when a gate is open, `error` when a repository's main is red, or the `--repo` one's) to herdr's agent list, once per change. Open it with `herdr-app do tab.new --name factory --argv '["factory","watch","--report-status"]'`, or `node <factory-checkout>/factory/src/cli/main.ts watch --report-status` when `factory` is not on PATH. Add an item id to follow one item's tree. Plain `factory watch` works the same in aoe or tmux; without a terminal, `--report-status` writes nothing.

### 5. Upgrade

This is the one place that describes updating. `npx skills update` updates the skill, not the program; the program updates with `factory upgrade`. The daemon does not restart itself after an update (D-35). With a release install:

```bash
factory upgrade                    # newest published release; --version X.Y.Z installs that one (also a rollback)
```

`factory upgrade` downloads the new release's own installer and runs it: it unpacks the new version next to the old one and moves `current` and the shim to it, keeping the previous version. A running daemon keeps its old files until you restart it. To repair a damaged install, run the skill's `install-factory.sh --version <the installed version>`: it unpacks that release again over the broken copy. In a msnow-skills checkout, update with `git pull`, `npm ci --prefix factory` and `npm run build:ui --prefix factory` instead (`factory upgrade` refuses there).

Then restart the daemon (Ctrl-C and `factory daemon`, or `systemctl --user restart factory`). Database migrations run when the daemon opens its DB and are forward-only: there is no downgrade, so after upgrading do not run an older version against the same DB, including with `factory upgrade --version`.

#### Cut-over to one daemon per user

Releases before 0.2.0 ran one daemon per repository, with a database, `main/`, `worktrees/`, `sessions/` and `artifacts/` under that repository's `.factory/` (D-175). Moving a machine to the one daemon is a one-time cut-over; nothing in it is automatic, and the old history is not imported (the new database starts empty, ids start again, and the old databases stay openable by the releases that wrote them):

1. **Finish or abandon** every in-flight run and open gate on the old daemons (`factory status` against each), merge or close their PRs.
2. **Stop the old daemons and remove their service units** (`systemctl --user disable --now factory-<repo>`, delete the unit files, `systemctl --user daemon-reload`).
3. **Upgrade** the program (above) and move the machine keys that were in a repository's `.factory/config.json` or `config.local.json` (`port`, `roles`, `caps`, `loop`) into the user config, `${XDG_CONFIG_HOME:-~/.config}/corgeek.net/software-factory/config.json`. A repository config that still holds one is refused.
4. **Start the one daemon** (section 4), from any directory.
5. **`factory repo add` each repository**, from its main checkout (it keeps an old `.factory/config.json` as it is).
6. **Remove the old state by hand**, in each repository: `rm -rf .factory/live .factory/main .factory/worktrees .factory/sessions .factory/artifacts`, then `git worktree prune`. In a repository that tracked `.factory/factory.db`, `git rm --cached .factory/factory.db` and commit that.
7. **Clear the old worktrees and branches** before you queue anything: the new database numbers items from 1 again, and a leftover `factory/1-1` branch or worktree makes the first item fail to start. Deleting the directories in step 6 is not enough. The factory creates its worktrees locked, and `git worktree prune` skips locked ones and never deletes branches. In each repository, first save anything you want from them (an unmerged branch, a PR you still need), then `git worktree list`; for every one under `.factory/worktrees` run `git worktree remove --force --force <path>` (the second `--force` overrides the lock), or, if the directory is already gone, `git worktree unlock <path>` and `git worktree prune`. Then delete the abandoned branches, `git branch -D $(git branch --list 'factory/*' --format='%(refname:short)')` after checking the list, and any left on `origin` (`git push origin --delete factory/<id>-<attempt>`) that you no longer need.
**Run from a checkout instead (`factory link`).** When you are changing the factory itself, a release for every change is too slow. Link the `factory` on your PATH to a msnow-skills checkout, and every repository on the machine runs that checkout's code:

```bash
node /path/to/msnow-skills/factory/src/cli/main.ts link   # link the checkout this runs from
factory link /path/to/msnow-skills                        # or, with a factory already on PATH
factory unlink                                            # back to the newest installed release
```

`link` points the installer's `current` at the checkout (and writes the launcher if the machine has none); it downloads and builds nothing. Then restart the daemon. After that a change to the daemon or the CLI needs only a daemon restart, and a change to the UI needs `npm run build:ui --prefix factory` in the checkout. While linked, `factory --version` prints `dev` and `factory upgrade` refuses. The link follows whatever is checked out there, so a branch switch or a half-finished edit is what every repository runs, and a database that a newer checkout has migrated cannot be opened by an older release after `unlink`. The skill files in a target repository are separate: they are the copy `npx skills add` made.


### 6. CI/CD for the target repository

The factory needs none. If the repository already has CI, its check results are shown on the PR at the merge gate, but the daemon never waits for them and a red check does not block it (D-78). Keep required status checks off (see Branch protection).

### 7. Release management

release-please cuts releases (D-171, D-172); nobody tags by hand. It keeps a release PR open that bumps `factory/package.json` and `factory/CHANGELOG.md` from the Conventional Commit subjects on `main` that touch `factory/`: `fix(factory): …` is PATCH, `feat(factory): …` MINOR, `feat(factory)!: …` or a `BREAKING CHANGE:` footer MAJOR (a removed or renamed config key, or a DB migration older versions cannot read). While the version is below 1.0.0 a breaking change is MINOR too (`bump-minor-pre-major`); 1.0.0 comes only from a `Release-As: 1.0.0` footer. Other subjects are not released; a `Release-As: X.Y.Z` footer forces a version.

**Commit subjects.** Every commit subject and every pull request title in this repository is a Conventional Commit header, `type(scope): description`. The types are `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore` and `revert` (`factory` is the daemon's own). Three things hold the rule:

- **Locally:** a commit-msg hook run by [prek](https://prek.j178.dev). Once per clone: `prek install --allow-missing-config` (the flag lets you commit on an older branch that has no `prek.toml`).
- **On GitHub:** the `Commit subject` workflow checks each pull request title, and again when the title is edited.
- **In the factory:** give an item a conventional title (`factory add --title "feat(factory): move an item"`). Its PR is titled `feat(factory): #170 move an item`, and the daemon merges under that title (D-171a). An item titled without a type lands under a subject release-please ignores; fix the PR title on GitHub before you approve the merge gate.

When you merge by hand, check the commit title field of the merge dialog: with the repository's current `squash_merge_commit_title` setting, a single-commit PR lands under its commit's subject, not the PR title (D-171).

Merging the release PR creates the tag `factory-vX.Y.Z` and a draft release. The `Release` workflow then runs the checks and `factory/scripts/release-smoke.sh`, uploads `msnow-factory.tar.gz`, `install-factory.sh` and `SHA256SUMS`, downloads them again to verify, and publishes the release; installers see only published releases. If that run fails, the release stays a draft: fix the cause and run the `Release` workflow by hand ("Run workflow") with the tag. A published release is never changed; fix it with a new patch release.

The repository needs "Allow GitHub Actions to create and approve pull requests" on (Settings → Actions → General) for release-please to open its PR.

## Layout

```
msnow-skills/
├── skills/
│   ├── prd/
│   │   ├── SKILL.md
│   │   ├── workflows/      # CreatePRD, PlanPRD, WorkPRD
│   │   ├── agents/         # prd-worker, prd-researcher (prompt files)
│   │   ├── reference/      # prd-spec, task-spec, log-spec, cli-tools
│   │   ├── schemas/        # tasks.schema.json, research.schema.json
│   │   ├── scripts/        # CLI tools (+ lib/, validate-prd.sh)
│   │   └── hooks/          # optional PostToolUse validators + umbrella auto-sync
│   ├── breakdown/
│   │   ├── SKILL.md
│   │   └── reference/      # heuristics
│   └── software-factory/
│       ├── SKILL.md        # how an agent drives the factory CLI
│       ├── workflows/      # Setup: "I want to use the factory in this repo"
│       └── scripts/        # install-factory.sh: installs or upgrades the factory from a release
├── factory/                # software factory: daemon, CLI, shared types, tests
│   ├── scripts/            # pack-release.sh, release-smoke.sh
│   └── ui/                 # React UI (devDependency-only package)
├── .factory/               # this repository's own config (config.json, .gitignore); the daemon's files live in the state directory
└── docs/factory/
    └── architecture.md     # software factory design and decision log
```

## Credits

Synthesized from [fullykubed/nixos-config](https://github.com/fullykubed/nixos-config/tree/main/modules/common/claude/skills/PRD)
(the PRD skill and scripts) and the umbrella-workflow + interruption-resilience
work from [cc-prd](https://github.com/itzsaga/cc-prd), repackaged as portable,
`npx skills`-installable skills (no Nix, no plugin marketplace).

## License

MIT
