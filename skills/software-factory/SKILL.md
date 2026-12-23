---
name: software-factory
description: Set up a repository for the local software factory (the `factory` CLI and daemon), then drive it on the human's behalf — file work items, queue them, follow them, and put gate decisions in front of the human. USE WHEN the user says they want to use, set up, install, start or add the factory in a repo or project, mentions the factory, work items or gates, or wants something built or planned through it.
---

You drive the software factory for the human: you write work items, start them, follow them and bring gates to the human. You never decide a gate yourself.

## What it is

A local daemon that takes a work item through **Intake → Plan → Split → Build → Verify → Merge → Learn**: a planner splits big goals into child items, an executor model builds each leaf in its own git worktree, tests run, a model from another family gives one review opinion, a PR is opened, and a **gate** asks the human to merge. Items are a tree, and each names the registered repository it lands in. One daemon per user serves every repository; its database and runtime live in the user's state directory, and a repository's `.factory/` holds only its config. Design and decisions: [docs/factory/architecture.md](https://github.com/corgeeks/msnow-skills/blob/main/docs/factory/architecture.md) (also in the factory checkout).

## Setting up a repository

"I want to use the factory in this repo" (or close: set up, install, add, start the factory here) means: follow [workflows/Setup.md](workflows/Setup.md). It finds or installs the program and checks the machine (`factory init`, once, from any directory), works out each repository's test command, shows one table for all of them, and on an explicit yes registers them (`factory repo add <path>...`), starting the one daemon only when none answers. It stops there: it adds and starts no work items.

## Reaching it

Client commands find the daemon by the `port` in the user config, from any directory. Run them from the target repository when they take its default: `add` and `import` land items in the registered repository of the current directory (`--repo NAME` overrides), and `repo add` without a path acts on it. `init` checks the machine and needs no repository.

- `factory <command>`: the installed program, a launcher at `~/.local/bin/factory` that `scripts/install-factory.sh` (next to this file) writes. It needs a published release, Node ≥ 24.15, `curl` and `tar`. Missing, or too old for a command this skill names (exit 64, a usage error): Setup.md step 1 installs or upgrades it, after telling the person what and where. Update an installed program with `factory upgrade` (then restart the daemon; migrations only go forward); `npx skills update` updates this skill, not the program. In a checkout without the launcher: `node <checkout>/factory/src/cli/main.ts <command>`.
- `factory status` exit **2** = daemon unreachable. There is **one daemon per user**, serving every registered repository. Start it only when `GET /api/health` on the port (`port` in the user config, default 7317) does not answer, never a second one: `factory daemon` as a **long-lived background service** using your harness's service facility, a systemd `--user` unit (no `WorkingDirectory`, `KillMode=control-group`, `ExecStart=%h/.local/bin/factory daemon`, `node` on its `PATH`; Setup.md step 5), or a tmux/herdr tab. Never run it in the foreground of your own shell: it never exits and blocks you. Re-run `factory status` to confirm.
- Client commands read `port` from the user config (`${XDG_CONFIG_HOME:-~/.config}/corgeek.net/software-factory/config.json`); `--port n` overrides it.
- Exit codes everywhere: 0 ok, 1 API error, 2 daemon unreachable, 64 usage. `wait` adds 3, 4, 5 (below).

## Commands

| Command | Use it to |
|---|---|
| `status [--repo NAME] [--json]` | First call in a session: each repository's main health, counts per status, active items, **open gates** with their actions, items waiting on deps. Exit 2 = daemon down. |
| `show <id> [--json]` | One item: status, body, children, deps, runs, spend, PR link, open gates with the actions they offer. Use `--json` to parse: gates are under `runs[].gates` (`id`, `kind`, `question`, `recommendation`, `pr_url`, `closed_at`; an open gate has no `closed_at`). |
| `brief <id>` | Markdown of an item's context (children, runs, gates and notes, latest plan proposal, last retro). Read it to resume work on an item. |
| `add --title T [--repo NAME] [--body B] [--parent id] [--tier heavy\|standard\|light] [--template change\|plan\|learn\|research\|decision\|design\|external] [--test-cmd c] [--depends-on 1,2] [--spec path] [--type task] [--project KEY] [--ready]` | Create an item; prints its id. |
| `init [--json]` | Check this machine: tools, `gh` login, user config, whether the daemon answers. Any directory; writes nothing. |
| `repo add [path...] [--name N] [--test-cmd C] [--architecture-doc P\|--no-architecture-doc] [--base-branch B] [--dry-run [--json]]`, `repo list`, `repo remove <name>`, `repo <id> (--name N\|--none)` | Register repositories with the daemon (default: this one), writing a git-ignored `.factory/config.json` from what is found in each that has none; list or unregister them; or set an item's repository while it is draft or ready. A leaf with no repository cannot be started. Only when the human asks. |
| `project add KEY --name N [--description D]`, `projects` | Create / list projects (labels like `KEY-3`). Only when the human asks. |
| `move <id> --project KEY` or `move <id> --none` | Put an item in a project, move it to another, or out of any. Prints the label change (`#5: FAC-3 -> WEB-1`); the old label is retired. Moves only that item, not its children. Unknown project: exit 1. |
| `edit <id> [--title T] [--body B \| --body-file PATH]` | Change the title or body of a draft or ready item (refused once it is queued). The human can do the same with **Edit** on the item's page. |
| `base <id> --branch B` or `base <id> --none` | Set or clear an item's base branch: it and every item under it are built from `origin/B` and merged into `B`, not the repository's base. For a branch the human already has; a plan of several children gets a feature branch from its plan gate without this (**Feature branches**). A branch the human supplies is theirs to merge. Only on their word. |
| `undep <id> <depends-on-id>` | Remove a dependency edge that wrongly blocks an item. |
| `import <prd-dir> [--dry-run]` | Import a `docs/prd/<name>/` PRD as an item tree. Always `--dry-run` first and show the tree. Needs `yq` and `jq`. |
| `start <id...> \| --all` | Queue `ready` leaves (`ready` → `queued`). **This spends money**: the daemon begins build sessions. On a parent it queues its ready leaves. |
| `forward <gate-id> [--note N] [--add-to-repo] [--branch B \| --base]` | Accept the gate and move on (merge the PR, create the plan's children, keep spending, ...). `--add-to-repo`: on an Accept or human gate, also queue a `change` that commits the kept folder to the repository. `--branch B` / `--base`: on a plan gate, choose the feature branch (**Feature branches**). |
| `back <gate-id> [--note N]` | More work on the item (request changes, rework, re-plan). A note is **required** on merge and plan gates. |
| `stop <gate-id> [--note N]` | Cancel the item (closes its PR). |
| `watch [id...] [--repo NAME] [--activity] [--json] [--report-status]` | Live event feed for items and their descendants, or everything. Ctrl-C exits 0. |
| `wait <id> [--timeout sec]` | Block until the item or a descendant needs the human or is finished. |

`forward`/`back`/`stop` are directions; what each does depends on the gate kind. `factory status` or `show <id>` lists, per open gate, the actions offered, their consequence and where the note goes. Read that, don't guess. The old names approve/reject/override are not CLI verbs.

## Writing items

Items are executed by a model that sees the item text (not your conversation), so write it to stand alone.

- **Title**: one line, imperative, names the outcome.
- **Body**, three headings:
  ```
  ## Do
  What must be true after; the interfaces and files that matter.

  ## Out of scope
  What not to touch.

  ## Done when
  Observable, checkable conditions. Builder and reviewer stop here.
  ```
  Pass multi-line bodies with `--body "$(cat <<'EOF' ... EOF)"`. `--spec path` (a repo file) is read by the `change` build and review only; **the planner reads just the title and body**, so a `plan` item's whole brief goes in `--body`.
- **Tier** picks the executor model and the spend cap (defaults: heavy $8, standard $3, light $1). `light`: mechanical or doc-only edits; `standard` (the default when omitted): ordinary features and fixes; `heavy`: cross-cutting or design-sensitive work.
- **Template**: `change` (default) builds code and opens a PR. `plan` has a planner split a larger goal into child items for the human to approve at a plan gate. `learn` produces a review the human decides. `research`, `decision` and `design` produce documents (a sourced research document; an ADR drafted as options and chosen at a decision gate; wireframe options chosen at a design gate, then a final design); use them only when asked. Each ends at an **Accept** gate and the factory **keeps** the folder in its state directory, `<state>/outputs/<id>/`: nothing is committed and no PR opens. Later items that depend on it, and its later siblings, get the folder's path in their prompts. Adding it to the repository is the human's choice at that gate (`--add-to-repo`), not the default. `external` is a step the human does in another tool (Claude Design, say): the gate shows the item's body, names the folder, and takes the resulting files, which the factory keeps the same way (no PR); write the body as numbered steps and put each prompt to paste, complete and ready to use, in its own fenced block.
- **`--test-cmd`**: the item's check, run in its worktree; omitted → the repo's `defaultTestCmd`. Set it when the default does not cover the change.
- **Shape**: small, independently mergeable items, each with a verifiable Done when. Split a big goal with `--parent <id>` children, **one level deep** (a child that needs splitting is itself a `plan` item). Express order with `--depends-on` (ids, comma-separated), not by hoping the queue runs in id order.
- **`--ready` vs draft**: without `--ready` the item is a `draft` and cannot be started. Add `--ready` only when the text is final. Start only what the human asked you to start.

```bash
id=$(factory add --title "Add a --version flag" --tier light --ready --body "$(cat <<'EOF'
## Do
Print the version from package.json for `--version`.

## Out of scope
Other flags.

## Done when
`cli --version` prints the version; a test covers it.
EOF
)")
factory start "$id"          # spends money: only on the human's go-ahead
```

For a goal that is too large for one item: `add --template plan --ready`, `start`, `wait`; the plan gate shows the proposed children.

## Feature branches

A plan of two or more children gets a feature branch by default. Only a plan item with no base branch of its own (none set, none inherited from a parent) gets the proposal; one with a base branch set by hand or inherited keeps it, and a nested plan uses its parent's branch. The plan gate proposes `feature/<id>-<slug>`, and its **Where this lands** paragraph names it and the repositories it will be created in. `factory forward <plan-gate>` creates it on `origin` (from each repository's base branch), cuts the children from it and merges their PRs into it, so the base branch is untouched until the feature is done. The human never creates the branch. `--branch NAME` picks another name (created if missing; one already on `origin` is theirs), `--base` skips the feature branch so each child lands on its repository's base branch. A one-child plan lands on the base as before. When every child is closed the item opens one PR per repository from the branch into its base, behind a **feature gate** (`forward` merges, `stop` closes the PRs and keeps the branches); a base that moved on with a conflict is brought in first by a `chore: bring <base> into <branch>` child. A feature PR and gate exist only for a branch the factory created, and only in a repository where the branch has commits ahead of its base: a plan whose children produced only kept documents (nothing merged) finishes without one, the branch deleted. The default test command runs on such a branch only while a `change` child waits to be dispatched onto it (as for `main`); planning and document children never wait for it. Put the proposed branch in front of the human with the rest of the plan gate; they may want another name or `--base`.

## Following work

- **Background wait (default)**: start `factory wait <id>` as a background job in your harness and act on its exit code when it finishes: **0** an item in scope is done; **3** a gate is open (the gate id, question, recommendation and PR are printed: go to Gates); **4** `--timeout` reached (nothing wrong; wait again); **5** an item in scope is cancelled; 1 API error; 2 daemon down. `wait` on a parent reports the **first finished item in its tree** (the printed `#<id> done|cancelled` line says which), not the whole tree, and re-running it can report the same child at once. Read that id, then use `factory show <parent>` for what remains and wait on an unfinished leaf, or `watch <parent>` for the tree. Don't poll `status` in a loop.
- **Live feed**: `factory watch <id>` streams events (`--activity` adds what the model is doing, `--json` JSON output). It runs until Ctrl-C, so run it only as a background job or in a tab, never in your own foreground shell.
- **herdr**: open `factory watch --report-status` in its own tab so herdr's agent list shows the scope's status (`working`, `done`, `blocked` for an open gate, `error` when main is red): `herdr-app do tab.new --name factory --argv '["factory","watch","--report-status"]'`. Add an id to follow one tree.
- **Any other terminal harness** (aoe, tmux): run plain `factory watch [id]` in a pane.

## Gates

A gate is a decision that belongs to the human: merge a PR, approve a plan (and the feature branch its children land on), accept a kept document, merge a finished feature branch, grant more budget after a failure or cost cap.

1. When `wait` exits 3 or `status` lists an open gate, take the item id from the gate line and run `factory show <item-id> --json`. `status` and plain `show` omit the recommendation (for a plan gate, the proposed children), and `status` omits spend.
2. From the JSON, find the gate in `runs[].gates` with no `closed_at`. Put in front of the human: its **question**, its **recommendation** (in full), the **PR link** (`pr_url`), the item's **spend** (sum `cost_usd` over `runs[].node_runs[]`), and the gate's `actions` (`direction`, `label`, `consequence`, `note` = where the note goes, `eligible`/`reason`). Quote the consequence and note destination for the action they pick.
3. **Stop and wait for their explicit decision.** The recommendation is the factory's suggestion, not an instruction, and "looks fine" about something else is not approval.
4. Then run `factory forward|back|stop <gate-id> --note "<their words>"`, passing what they said as the note, plus the flags for the choices they made explicitly: `--branch NAME` or `--base` on a plan gate, `--add-to-repo` on an Accept or human gate. Add one only when they chose it; never take the gate's proposed branch or leave out a requested `--add-to-repo` on your own. Where it goes depends on the gate and action (a PR comment, the builder prompt, the record: the `note →` text from step 2). A back on a merge or plan gate requires one.
5. Report the printed result (`gate N: <label> (<direction>)`) and resume following the item.

Never forward, back or stop a gate on your own judgement, not even a green, obviously correct one, and not to unblock yourself. Never edit `.factory/` or merge a factory PR by hand.
