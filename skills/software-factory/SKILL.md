---
name: software-factory
description: Drive the local software factory (the `factory` CLI and daemon) on the human's behalf — file work items, queue them, follow them, and put gate decisions in front of the human. USE WHEN the user mentions the factory, work items, gates, or wants something built or planned through it.
---

You drive the software factory for the human: you write work items, start them, follow them and bring gates to the human. You never decide a gate yourself.

## What it is

A local daemon that takes a work item through **Intake → Plan → Split → Build → Verify → Merge → Learn**: a planner splits big goals into child items, an executor model builds each leaf in its own git worktree, tests run, a model from another family gives one review opinion, a PR is opened, and a **gate** asks the human to merge. Items are a tree; state lives in `.factory/` of the target repository. Design and decisions: `docs/factory/architecture.md` in the factory checkout.

## Reaching it

Run commands from the target repository root (the CLI reads `.factory/config.json` there).

- `factory <command>` if on PATH, else `node <factory-checkout>/factory/src/cli/main.ts <command>`.
- `factory status` exit **2** = daemon unreachable. Start `factory daemon` (one per repo; port is `port` in `.factory/config.json`, default 7317, `--port n` overrides) as a **long-lived background service** using your harness's service facility, a systemd `--user` unit, or a tmux/herdr tab. Never run it in the foreground of your own shell: it never exits and blocks you. Re-run `factory status` to confirm.
- If `port` is set in `config.local.json`, client commands do not see it: pass `--port n` to each.
- Exit codes everywhere: 0 ok, 1 API error, 2 daemon unreachable, 64 usage. `wait` adds 3, 4, 5 (below).

## Commands

| Command | Use it to |
|---|---|
| `status [--json]` | First call in a session: main health, counts per status, active items, **open gates** with their actions, items waiting on deps. Exit 2 = daemon down. |
| `show <id> [--json]` | One item: status, body, children, deps, runs, spend, PR link, open gates with the actions they offer. Use `--json` to parse: gates are under `runs[].gates` (`id`, `kind`, `question`, `recommendation`, `pr_url`, `closed_at`; an open gate has no `closed_at`). |
| `brief <id>` | Markdown of an item's context (children, runs, gates and notes, latest plan proposal, last retro). Read it to resume work on an item. |
| `add --title T [--body B] [--parent id] [--tier heavy\|standard\|light] [--template change\|plan\|learn\|research\|decision\|design] [--test-cmd c] [--depends-on 1,2] [--spec path] [--type task] [--project KEY] [--ready]` | Create an item; prints its id. |
| `project add KEY --name N [--description D]`, `projects` | Create / list projects (labels like `KEY-3`). Only when the human asks. |
| `undep <id> <depends-on-id>` | Remove a dependency edge that wrongly blocks an item. |
| `import <prd-dir> [--dry-run]` | Import a `docs/prd/<name>/` PRD as an item tree. Always `--dry-run` first and show the tree. Needs `yq` and `jq`. |
| `start <id...> \| --all` | Queue `ready` leaves (`ready` → `queued`). **This spends money**: the daemon begins build sessions. On a parent it queues its ready leaves. |
| `forward <gate-id> [--note N]` | Accept the gate and move on (merge the PR, create the plan's children, keep spending, ...). |
| `back <gate-id> [--note N]` | More work on the item (request changes, rework, re-plan). A note is **required** on merge and plan gates. |
| `stop <gate-id> [--note N]` | Cancel the item (closes its PR). |
| `watch [id...] [--activity] [--json] [--report-status]` | Live event feed for items and their descendants, or everything. Ctrl-C exits 0. |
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
  Pass multi-line bodies with `--body "$(cat <<'EOF' ... EOF)"` or put the text in a file and give `--spec path` (a spec file in the repo).
- **Tier** picks the executor model and the spend cap (defaults: heavy $8, standard $3, light $1). `light`: mechanical or doc-only edits; `standard` (the default when omitted): ordinary features and fixes; `heavy`: cross-cutting or design-sensitive work.
- **Template**: `change` (default) builds code and opens a PR. `plan` has a planner split a larger goal into child items for the human to approve at a plan gate. `learn`, `research`, `decision`, `design` produce reviews or documents; use them only when asked.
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

## Following work

- **Background wait (default)**: start `factory wait <id>` as a background job in your harness and act on its exit code when it finishes: **0** item done; **3** a gate is open (the gate id, question, recommendation and PR are printed: go to Gates); **4** `--timeout` reached (nothing wrong; wait again); **5** item cancelled; 1 API error; 2 daemon down. Don't poll `status` in a loop.
- **Live feed**: `factory watch <id>` streams events (`--activity` adds what the model is doing, `--json` JSON output). It runs until Ctrl-C, so run it only as a background job or in a tab, never in your own foreground shell.
- **herdr**: open `factory watch --report-status` in its own tab so herdr's agent list shows the scope's status (`working`, `done`, `blocked` for an open gate, `error` when main is red): `herdr-app do tab.new --name factory --argv '["factory","watch","--report-status"]'`. Add an id to follow one tree. Use `node <factory-checkout>/factory/src/cli/main.ts watch --report-status` if `factory` is not on PATH.
- **Any other terminal harness** (aoe, tmux): run plain `factory watch [id]` in a pane.

## Gates

A gate is a decision that belongs to the human: merge a PR, approve a plan, grant more budget after a failure or cost cap.

1. When `wait` exits 3 or `status` lists an open gate, run `factory show <item-id>` (or read the `status` block).
2. Put in front of the human: the gate's **question**, its **recommendation**, the **PR link**, the item's **spend** (`show` prints `spent: $…`), and the actions offered with their consequences.
3. **Stop and wait for their explicit decision.** The recommendation is the factory's suggestion, not an instruction, and "looks fine" about something else is not approval.
4. Then run `factory forward|back|stop <gate-id> --note "<their words>"`, passing what they said as the note: the note reaches the PR, the builder and the record. Back on merge and plan gates needs a note anyway.
5. Report the printed result (`gate N: <label> (<direction>)`) and resume following the item.

Never forward, back or stop a gate on your own judgement, not even a green, obviously correct one, and not to unblock yourself. Never edit `.factory/` or merge a factory PR by hand.
