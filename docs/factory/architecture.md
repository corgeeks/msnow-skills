# Software factory: architecture and decision log

A living design doc. Read it before you change the daemon, CLI, or UI, and update it in the same PR when you change something it describes. The planner (sf8) and the learn gate (sf10) read and update it too. Where this doc and the code disagree, the code wins: fix the doc.

## 1. Purpose and scope

The factory is a local system that runs SDLC loops as DAGs: **Intake → Plan → Split → Build → Verify → Merge → Learn**. A human briefs and approves; a planner (a model) plans; the orchestrator (the daemon, not a model) runs the plan; executors (models) build one step each. Loops nest: a loop can spawn child loops whose output is a decision, a doc, a wireframe, or code.

**v0 does:**
- Runs three loop templates (dispatched through a template registry, D-49): `change` (build → test → review → PR → merge gate → merge → retro), `plan` (planner session → plan gate → child items, section 5a) and `learn` (learner session → cross-family challenge → learn gate → personal learnings and `change` children, section 5b).
- Stores work items, deps, runs, node runs, gates, events, and retros in one SQLite DB, committed to `main` as `.factory/factory.db` (default). With `git.commitState: false` (personal mode, D-60) the daemon writes no new snapshots: `.factory/live/factory.db` is the only up-to-date copy. A snapshot already tracked on `origin/main` stays there and in Git history, but goes stale.
- Imports YAML PRDs (`factory import`) and takes ad-hoc items (`factory add`).
- Dispatches explicitly started (`factory start`) items as their deps finish, at most `loop.maxParallel` at a time.
- Serves a React UI with live updates over SSE. The UI reads and decides gates (approve, reject, override with a note, D-54); it makes no other mutation.

**v0 does not:** review plans across model families, edit proposals inside the plan gate, produce non-code deliverables (gate artifacts are review material only, D-112), apply retro learnings without a decided `learn` gate (D-130c) or start learn runs automatically, mutate anything from the UI except gate decisions, configure gates per node, restart itself after a self-merge, or use any harness other than omp. One user, one workstation, localhost only, GitHub only. Those are the v1 backlog (section 9).

## 2. Process model

```mermaid
flowchart LR
  you[You] -->|grill/plan| omp[omp + prd skill]
  you -->|status/approve| cli[factory CLI]
  you -->|browse| ui[React UI]
  omp -->|import / add| api
  cli --> api
  ui -->|REST + SSE| api
  subgraph daemon[factory daemon · 127.0.0.1]
    api[HTTP API] --> engine[Loop engine]
    engine --> store[(live SQLite)]
    engine --> runner[Session runner]
    engine --> forge[Git + GitHub forge]
  end
  runner -->|omp --mode rpc| wt1[worktree A]
  runner -->|omp --mode rpc| wt2[worktree B]
  forge -->|gh / git| gh[(GitHub)]
  forge -->|snapshot + commit| mainwt[.factory/main]
```

| Process | What it is |
|---------|-----------|
| `factory daemon` | One Node process per target repo (`npm run daemon --prefix factory` or `factory daemon`, run from the target repo; the factory package may live in that repo or elsewhere, D-56). Binding `127.0.0.1:<port>` (default 7317) **is** the single-instance lock; there is no pidfile. Serves `/api/*` JSON (two exceptions: `GET /api/items/:id/brief` is `text/markdown`, and `GET /api/artifacts/:id` serves the stored blob with its own MIME type, D-112), `/events` SSE, and the factory package's `ui/dist` (resolved from the package, not the repo root) with SPA fallback. The only process that opens the live DB. |
| `factory` CLI | Thin HTTP client: `daemon`, `status`, `show`, `brief`, `add` (`--project KEY`), `project add KEY --name N [--description D]`, `projects`, `import`, `start`, `approve`, `reject`, `watch [id...] [--activity] [--json] [--report-status]` (follows `/events`, scoped to the items and their descendants, reconnects with `?after=<last seq>`; sequenced events only, activity frames are not replayed; `--report-status` writes the scope's herdr status as OSC 7501 on a terminal, D-96), `wait <id> [--timeout sec]` (D-95). `status` and `show` print `KEY-n` beside `#id` for items in a project. Never touches the DB or git. Exit codes: 1 API or import error, 2 daemon unreachable, 64 usage; `wait` also 0 item done, 3 gate open, 4 timeout, 5 item cancelled. |
| UI | Vite + React SPA in `factory/ui`. Reads REST snapshots, then follows one shared `EventSource('/events')`. Its only mutating request is the gate decision (`POST /api/gates/:id/decision`, D-54). Top-level tabs: Work items, Running (live active runs, queue, main health), Gates. |
| omp sessions | `omp --mode rpc` children of the daemon, one per build, review, or plan node, in the item's worktree. Spawned `detached` so a process-group kill reaches grandchildren. |

**Startup order** (`main.ts`): resolve paths → **ignore guard** (read-only `git check-ignore -q` on `config.local.json`, only when it exists; refuses to start if it is unignored) → load config → seed `live/factory.db` from the committed DB if missing → open DB, bus, store, HTTP server → **acquire the instance lock** → validate the reviewer mapping → `forge.ensureMainWorktree()` → create the state committer → register shutdown hooks → create the engine → `engine.start()`. The lock comes before `ensureMainWorktree` so that a losing second daemon never resets `.factory/main`.

**Shutdown** (SIGTERM/SIGINT): hooks run in reverse registration order under a shared 10 s grace deadline: `engine.stop()` (stop dispatching; it does not wait for in-flight runs) → `killAllSessions()` (SIGTERM to every live executor group) → committer `stop()` + `flush('shutdown')`. A hook error is logged and the rest still run. After `engine.stop()`, runs stop writing state, so sessions killed at shutdown re-run on restart instead of counting as failed builds. No systemd unit ships; a `--user` unit with `KillMode=control-group` is an optional backstop.

**SSE**: each persisted event's `id:` is its `seq`; `Last-Event-ID` (or `?after=<seq>`) replays missed events. Executor tool calls stream as `event: activity` frames with no `id`; they are never persisted.

**HTTP API** (`http.ts`): `GET /api/health` (`{ok, pid, schemaVersion, main}`; `main` is `{sha, status: green|red, checked_at}` or `null` before the first check), `GET /api/projects` (each project with `counts`, item counts by status), `POST /api/projects` (`{key, name, description?}`; 400 if `key` does not match `PROJECT_KEY` or `name` is missing, 409 if the key exists), `GET|POST /api/items`, `POST /api/items/batch` (idempotent on `source_ref`), `GET|PATCH /api/items/:id`, `POST /api/items/:id/deps` (cycle-checked), `DELETE /api/items/:id/deps/:depends_on_id` (404 if the edge is absent), `GET /api/runs`, `GET /api/runs/active` (every `pending|running|paused` run as `RunDetail & {item}`, by id), `GET /api/runs/:id`, `GET /api/gates`, `GET /api/artifacts/:id` (the stored bytes of a gate artifact, D-112; binary, served with its stored MIME type; `GET /api/gates` and `GET /api/runs/:id` list each gate's `artifacts`), `POST /api/gates/:id/decision`, `GET /api/events`, and `GET /api/items/:id/brief` (a `text/markdown` response rather than JSON, D-59). Item create, batch and PATCH accept `project_key` (an unknown project → 404; PATCH `null` clears it); items return `project_key` and `project_seq`. Bodies over 1 MiB get `413 too_large` and the connection is closed. PATCH applies field updates, then the CAS status transition; the two are not atomic.

## 3. Git topology

| Path | Tracked? | Owner | Purpose |
|------|----------|-------|---------|
| `.factory/factory.db` | committed (default); with `git.commitState: false` the daemon writes no new snapshots | daemon (via snapshot) | Source of truth, shared by clones. Personal mode (D-60): the live DB is the only up-to-date copy; a snapshot already tracked on `origin/main` stays there but goes stale, and startup refuses to run if it exists only on `origin/main` (pull first) |
| `.factory/config.json` | committed | human | Port, role→model map, caps, loop limits, state-commit settings (`git.stateCommitPrefix` `factory: state`, `git.stateCommitDebounceSec` 60, `git.commitState` `true`), default test command, architecture doc path |
| `.factory/config.local.json` | gitignored (`*.local.*` in `.factory/.gitignore`) | human | Per-user overlay on `config.json` (D-128). Same keys and strict rules. At startup, if the entry exists (a dangling symlink counts) the daemon runs `git check-ignore -q` at the repo root and refuses to start when git does not ignore it; the file must be untracked and matched by an ignore rule (`.factory/.gitignore`, `.git/info/exclude`, global excludes) that no later `!` rule negates; git does not report an already tracked or staged file as ignored, so a tracked overlay is refused even when `*.local.*` is present (run `git rm --cached .factory/config.local.json`) |
| `.factory/main/` | gitignored | daemon | Worktree at **detached HEAD = `origin/main`**. Your checkout already has `main` checked out, and a branch can be checked out in only one worktree. Pushes go out as `git push origin HEAD:main`. |
| `.factory/live/` | gitignored | daemon | Live WAL DB (`factory.db`, `-wal`, `-shm`) |
| `.factory/worktrees/<item>-<attempt>/` | gitignored | executor | `git worktree add --lock -b factory/<item>-<attempt> <path> <base>`, where `base` is the SHA that passed the main-health check (D-46), never a moving `origin/main` |
| `.factory/sessions/` | gitignored | omp | Full transcripts (`--session-dir`); the DB stores only the path |
| `.factory/artifacts/` | gitignored | daemon | Gate artifacts (D-112): `blobs/<sha256>` (content-addressed) and `runs/<run_id>/` (staging dir the agent writes review material into) |
| `.factory/config.local.json`, `.factory/learnings.local.md` | gitignored (this repo's `.factory/.gitignore`; other target repos must ignore both too) | user | Per-user config overlay and personal learnings (D-129). Both can carry personal guidance or extension paths that other clones would then load, so an ordinary `git add -A` must not pick them up. |

- **One git queue.** Every fetch, sync, push, merge, and state commit goes through one in-process FIFO (`createQueue` in `git.ts`; a failed job does not break the chain). Executors only commit on their own branch; the daemon pushes branches. The user's checkout is never modified: only `fetch`, `worktree` admin commands, `gh`, and the read-only `git check-ignore` of the startup ignore guard (D-128) run at the repo root. You `git pull` to see the factory's work.
- **HTTPS to GitHub.** `git()` in `git.ts` runs every git child with `gitRemoteEnv()`: `git@github.com:` is rewritten to `https://github.com/` and `gh auth git-credential` supplies the token. Unattended fetch and push never touch the SSH agent (D-45).
- **Snapshot and commit** (`state-commit.ts`). Milestone events (run created, run reaches `completed|failed|cancelled`, PR number set, gate opened/closed, retro recorded) are batched with a 60 s debounce. A merge flushes immediately (`merged #<id>`), and so does shutdown. One flush, inside the queue: fetch, `reset --hard origin/main`, `clean -fd` in `.factory/main`; `VACUUM INTO` a temp file, set `journal_mode=DELETE`, rename it over `.factory/main/.factory/factory.db`; `PRAGMA integrity_check`; stage; skip if nothing changed; commit `factory: state (<milestones, ≤200 chars>)`; `push origin HEAD:main`. A rejected push that matches `non-fast-forward|[rejected]|fetch first|incorrect old value` is retried once from the fetch. On failure the batch stays pending for the next flush.
- **Seeding.** On startup, if `live/factory.db` is missing, it is copied from the committed file. This holds in personal mode too, so it is the migration path from committed to personal.
- **Personal mode** (`git.commitState: false`, D-60). `main.ts` passes `enabled: false` to `createStateCommitter`, which returns a no-op: milestone, merge and shutdown flushes commit and push nothing, and the daemon writes no `factory.db` in `.factory/main`. `.factory/main` is still maintained for merges and the main-health check, and still checks out whatever `.factory/factory.db` is tracked on `origin/main`; that file is not touched or updated. **Pull first:** startup seeds the live DB only from the user's checkout (`<root>/.factory/factory.db`, copied when `live/factory.db` is missing). If neither exists but `origin/main` tracks `.factory/factory.db`, the daemon refuses to start with a message to pull, rather than silently creating an empty DB. Ignoring the file in `.gitignore` neither untracks it nor removes it from history (migrating off a tracked snapshot means `git rm --cached` and a commit, by you).
- **Unsigned factory commits.** Every daemon commit (state commits and executor-branch commits via `commitAll`) uses `DAEMON_COMMIT_FLAGS` from `git.ts`: identity `factory <factory@localhost>` and `-c commit.gpgsign=false`. Executor commits reach `main` only through GitHub's squash merge, which GitHub signs, so only `factory: state` commits land on `main` unsigned. Human commits keep normal signing.

## 4. Data model (as implemented)

Source: `factory/src/daemon/db.ts` (the `MIGRATIONS` array; one entry per migration, `gate_artifacts` is v6) and `factory/src/shared/types.ts`. Patterns borrowed from Archon: CAS status updates (`UPDATE … WHERE status = ?`, then check one row changed, else `ConflictError`), an append-only events log, durable gates. Status columns change only through store CAS helpers. Timestamps are ISO-8601 UTC strings with milliseconds.

| Table | Columns | Notes |
|-------|---------|-------|
| `meta` | `key` PK, `value` | `schema_version` row = number of applied migrations. Forward-only; `openDb` migrates to `MIGRATIONS.length`. |
| `projects` | `key` TEXT PK CHECK `GLOB '[A-Z]*'`, `name`, `description` (default `''`), `last_seq` INT default 0, `created_at` (migration v5) | Key format `^[A-Z][A-Z0-9]{1,9}$` (`PROJECT_KEY` in `types.ts`) is validated by the HTTP layer; the CHECK only guards the first letter. `last_seq` is the highest `project_seq` ever issued in the project. No rename or delete. |
| `work_items` | `id` INTEGER PK, `parent_id` → work_items, `type` (default `task`), `title`, `body` (default `''`), `spec_path`, `tier` CHECK `heavy\|standard\|light`, `test_cmd`, `priority` INT default 0, `template` default `change` (migration v3), `status` (default `draft`), `source_ref` UNIQUE, `created_at` (the opened time), `updated_at`, `closed_at` (migration v4), `project_key` → projects, `project_seq` INT (migration v5) | Generic tree; `type` is a free label. IDs are plain integers. `source_ref` makes import idempotent. Null `test_cmd` → `config.defaultTestCmd`; null `tier` → `standard`. `template` has no CHECK: allowed values are `TEMPLATES` in `types.ts`, validated by the HTTP layer and `factory add --template` (unknown → 400 `bad_request`). Partial UNIQUE index `work_items_project_seq` on (`project_key`, `project_seq`) where `project_key` is not null; see **Projects** below. |
| `item_deps` | `item_id`, `depends_on_id` (both → work_items, CASCADE) | PK on the pair; CHECK no self-edge; cycles rejected by the store. |
| `runs` | `id`, `item_id`, `template`, `attempt`, `status` (default `pending`), `branch`, `worktree`, `pr_number`, `pr_url`, `head_sha`, `cost_usd` default 0, `started_at`, `ended_at` | UNIQUE (`item_id`, `attempt`). `cost_usd` = sum of its node runs. `head_sha`: the PR head for `change`; the SHA the planner read for `plan` (its containment target). |
| `node_runs` | `id`, `run_id` (CASCADE), `node`, `iteration` default 1, `status` (default `pending`), `model`, `session_file`, `cost_usd`, `output`, `profiles` (JSON array of applied session profile names, D-129; migration v7), `started_at`, `ended_at` | UNIQUE (`run_id`, `node`, `iteration`). `output` is text or JSON (see section 5). |
| `gates` | `id`, `run_id` (CASCADE), `node`, `kind`, `question`, `recommendation`, `opened_at`, `closed_at`, `decision` CHECK `approve\|reject\|override`, `note` | `kind` is free text; v0 uses `merge`, `failure`, `plan`, and `learn` (section 5b). Partial index `gates_open` on open gates. |
| `gate_artifacts` | `id`, `gate_id` (CASCADE), `name`, `mime`, `size`, `sha256` (migration v6) | UNIQUE (`gate_id`, `name`). Rows only; the bytes live in `.factory/artifacts/blobs/<sha256>` (D-112). `GateWithPr.artifacts` is filled by `listGates` with one extra query. |
| `events` | `seq` INTEGER PK AUTOINCREMENT, `item_id`, `run_id`, `node`, `type`, `data` JSON (default `{}`), `at` | SSE source. One event per mutation, published after the outermost commit. |
| `retros` | `run_id` PK (CASCADE), `failures` JSON array, `findings` JSON array, `rework_count`, `cost_usd`, `duration_s`, `notes` | `notes` carries the restart hint. |

| Enum | Values |
|------|--------|
| `ItemStatus` | `draft`, `ready`, `queued`, `active`, `blocked`, `done`, `cancelled` |
| `RunStatus` | `pending`, `running`, `paused`, `completed`, `failed`, `cancelled` |
| `NodeStatus` | `pending`, `running`, `completed`, `failed`, `skipped` (`skipped` is unused in v0) |
| `Tier` | `heavy`, `standard`, `light` |
| `GateDecision` | `approve`, `reject`, `override` (failure gates only) |
| `EventType` | `item.created`, `item.updated`, `run.created`, `run.updated`, `project.created` (item/run-less; data is the project row), `node.updated`, `gate.opened`, `gate.closed`, `retro.recorded`, `main.red`, `main.green` (item/run-less; data `{sha, exit_code, output}` / `{sha}`; `main.green` fires on the first green check and on red→green) (there is no `node.created`; `addDep` emits `item.updated` with `{depends_on}`) |

**Item lifecycle:** `draft → ready` (import/add) → `queued` (`factory start`) → `active` (dispatched) → `done` on merge, `ready` on merge-gate reject (try again later), `blocked` while a failure or plan gate is open, `cancelled` on failure-gate reject. A `plan` item goes back to `ready` on plan-gate approve (now a container with `ready` children) or reject. Containers (items with children) are never dispatched; the engine rolls them up: all children `done|cancelled` → `done`; any child `active|queued|blocked` → `active`.

**Opened and closed:** there is no opened column; `created_at` is the opened time. `closed_at` (migration v4, `work_items.closed_at TEXT`) is the closed time and is NULL otherwise. It is set on two paths, and only these. Creation: `insertItem`'s `INSERT`, shared by `createItem` and `createItemsBatch`, sets it to now when the initial status is `done` or `cancelled`. Transitions: `transitionItem`'s CAS `UPDATE` sets it to now when `from` ≠ `to` and `to` is `done` or `cancelled` (this covers engine roll-up; a `done`↔`cancelled` move re-stamps it). It is cleared only by a transition from `done` or `cancelled` to a non-closed status (`draft`, `ready`, `queued`, `active`, `blocked`). A same-status write (`from` = `status`, e.g. `PATCH {"from":"done","status":"done"}`) keeps the existing `closed_at`. The v4 migration backfilled existing `done`/`cancelled` rows from the latest `item.updated` event whose `data.status` equals the item's status and whose `data.from` differs (same-status events are skipped), else `updated_at`; `updated_at` is used only by that backfill.

**Projects:** an item's label is `KEY-n` (`project_key`-`project_seq`); without a project both columns are NULL. The id stays the identity (D-63). `insertItem` assigns `project_seq` by bumping the project's `last_seq` (`UPDATE projects SET last_seq = last_seq + 1 … RETURNING last_seq`) inside the creating transaction, so keys are never reused: after `FAC-1` moves out of an otherwise empty project, the next item there is `FAC-2`; an unknown key is a 404. An item created with `project_key` null or absent inherits its parent's (an explicit `''` is an unknown project, as in single create and PATCH): `createItem` reads `parent_id`'s project (covers `factory add --parent`); `createItemsBatch` (import, `POST /api/items/batch`) follows `parent_ref` within the batch (in any order and to any depth, iteratively with a per-ref cache; a pre-existing parent's project is read from the DB, and an item skipped as a repeat of an earlier `source_ref` in the batch resolves to that earlier item), and items without `parent_ref` take `parentId`'s, which only the plan and learn gates pass (their children inherit the plan or learn item's project); import passes none, so its top-level items take only their own `project_key`. Batch refs live in prototype-free maps, so a ref such as `__proto__` is an ordinary ref. `updateItem` with a different `project_key` assigns that project's next seq (the item does not keep its old number, and the old project does not reissue it); `null` clears both; the same key keeps the label, while the PATCH's other fields still persist and `item.updated` is still emitted.

**Drift from the original sketch, resolved in favour of the code:** `meta` is a key/value table, not `meta(schema_version)`; `node_runs` and `gates` have surrogate `id` keys; `work_items` gained `priority` and `runs` gained `pr_url`; the `queued` item status was added for explicit start; `events.seq` is `AUTOINCREMENT`.

## 5. The `change` loop

```mermaid
flowchart LR
  build[build<br/>executor @ tier model] --> test{test_cmd<br/>exit 0?}
  test -- no, attempts left --> build
  test -- yes --> review[review<br/>other-family model]
  review -- changes, rounds left --> build
  review -- approve --> pr[push + gh pr create<br/>+ verdict comment]
  pr --> gate{{merge gate<br/>factory approve}}
  gate -- approve --> merge[gh pr merge --squash<br/>--match-head-commit]
  merge --> retro[retro record]
  test -- exhausted --> fail{{failure gate}}
  review -- exhausted --> fail
  fail -- approve --> build
  fail -- reject --> retro
  gate -- reject --> retro
```

`runChange` (`template-change.ts`) is re-entrant: all state lives in the store. Each loop iteration reads the run, its node runs, and gates, asks the pure `nextStep()` for the next step (first matching rule wins), and executes it. It returns when the run is terminal or waiting on an open gate.

| Node | Rule | Success when | `output` |
|------|------|--------------|----------|
| `build` | omp session (with the matching session profiles, D-129) at `roles.executor[tier]`; prompt from `prompts/executor.md` with the previous iteration's failure output, review findings, and the human notes from every closed gate in the run (same ordered section as the reviewer prompt, each with its gate decision). The daemon then `commitAll`s as `factory: #<id> <title>`. | session `completed` **and** ≥ 1 commit ahead of `origin/main` | `{"head_sha"}` on success; else the failure reason |
| `test` | `sh -c <test_cmd>` in the worktree, own process group, 10 min timeout. The default `test_cmd` is `npm ci --prefix factory --prefer-offline --no-audit --no-fund && npm test --prefix factory && npm run typecheck --prefix factory` (D-48). | exit 0 | JSON `{exit, head_sha, tail}`: `head_sha` is the worktree HEAD sampled **before** the command runs, `tail` the last 200 lines. Consumers read the fields (never parse stdout); a row without `head_sha` (older format) is not override-eligible. |
| `review` | omp session (with the matching session profiles, D-129) at `roles.reviewer[<author family>]`; prompt from `prompts/reviewer.md` with the diff `origin/main...HEAD`, test output, and the human notes from every closed gate in the run (identical ordered section to the executor prompt, each with its gate decision; these override the item body where they conflict). Later rounds also include the previous review's findings (both severities, numbered) and `git diff <pre_sha>..HEAD`, the change made since that review; the first round gets neither, nor does any round of a run whose first completed review lacks the `rules: "D-106"` marker or whose previous review lacks a `pre_sha` (reviews written before D-106). The prompt then states: (a) each previous blocking finding is checked against the current code and the human notes, and re-raised as blocking citing its number if unresolved; (b) a new blocking finding is allowed only for a regression introduced by the changes since that review or an unmet human-note instruction; (c) anything else newly noticed is advisory; (d) a previous advisory stays advisory (D-106); (e) a finding that asks only for a documentation change (wording, accuracy or completeness, no code change) is advisory, including a previous blocking finding of that kind, which is listed again as advisory with its number; an unmet human-note instruction is not covered (D-154). The verdict is `{verdict, findings: [{severity: "blocking"\|"advisory", text}]}`: the verdict is criteria-based (D-151): the reviewer records each **Do** item and **Done when** criterion as met or unmet with evidence (a PRD-imported task's **Acceptance Criteria** count as Done when), and checks that the diff breaks no existing behaviour or tests and stays inside **Out of scope**. *Blocking* is exactly one of: a Do item not done, a Done when criterion unmet, the diff breaks existing behaviour or tests, or the diff adds a security or data-loss defect on a path real use reaches; each blocking finding names the criterion or broken behaviour. When `architectureDoc` is non-null, a statement in that doc that the diff makes false, about behavior, an interface, the data model, or a decision the diff changes, is blocking (D-44). These definitions apply in full to the first round; in later rounds rules (a)-(d) override them, so a problem that predates the changes since the previous review and is first noticed then is advisory, except an unmet human-note instruction, which rule (b) keeps blocking. *Advisory* is everything else: robustness against inputs or environments the spec does not mention, error-message wording, style, follow-ups, doc wording that is imprecise or incomplete but not false, docs about behavior the diff does not change, backlog or module-map polish, and problems the diff did not cause (defects in untouched code, fixes needing work outside the item), which are written as `Follow-up: …` (D-105); a regression or security or data-loss defect the diff causes stays blocking, including one that comes from the diff exposing unchanged code on a real-use path, even if undoing it touches an excluded area: the offending change is narrowed or removed. The branch being behind `origin/main`, decision numbers or other text taken on main since the cut, and merge conflicts are not findings; mergeability is handled at merge. The reviewer reports every unmet criterion in the round, one finding per root cause. `parseVerdict` returns `changes` iff ≥ 1 finding is blocking (advisory-only `changes` → `approve`; `approve` with a blocking finding → `changes`); plain-string findings from older verdicts count as blocking. | always `completed`; the verdict decides. Unparseable or failed session → `changes` (blocking finding). | `{"pre_sha","rules","verdict","findings"}` |
| `pr` | push `--force-with-lease`, `gh pr create` (body: item body, spec, test tail, review), then the verdict as a PR comment. After an override (below) the body and comment are instead the `## Overridden by the human` section, and the push is of the tested SHA. Advisory findings from every review round (including rounds that triggered rework) are listed in both under `### Advisory (not blocking)` for the human at the merge gate; only blocking findings go back to the executor on rework. `pr_number`/`pr_url`/`head_sha` are stored right after create so a re-run never opens a duplicate. | | PR URL |
| `merge_gate` | opens a `merge` gate; run → `paused`; node stays `running` until decided | approve | |
| `merge` | `gh pr merge --squash --match-head-commit <head_sha>` (skipped if already `MERGED`), wait ≤ 30 s for `MERGED`, sync `.factory/main`. Finalize then commits item `done`, run `completed`, and the retro in one transaction, and only afterwards deletes the remote branch and removes the worktree + local branch. | | `{"touches_factory"}` |
| `retro` | `computeRetro` (pure) over the node runs; `findings` keeps both kinds from every review, each prefixed `[blocking]` or `[advisory]` | | |

**Code decides when work is done.** `prompt_result.status:"completed"` only means the session ended. Success is tests exiting 0, the branch having a new commit, and the parsed reviewer verdict being `approve` (no blocking finding; an advisory-only `changes` response proceeds).

**Config merge order.** `loadConfig(config.json, config.local.json)`: defaults, then the committed file, then the local file if present. Each file is validated alone with the strict rules (unknown keys and wrong types are rejected; the error names the file), for keys and types only; the range checks (tier caps greater than 0) run once, in `parseConfig` on the merged result, so a local value can fix an invalid committed one. A failing cap is attributed to the file that supplied the effective value (the local file if it sets that tier, else the committed one). Objects merge key by key, and the committed and local `roles.reviewer` maps merge with each other; scalars and arrays in the local file replace the committed value. Exception: a supplied `roles.reviewer` map (committed, local, or both merged) replaces the default map instead of merging into it. Read errors other than a missing file name the file too.

**Budgets** (`.factory/config.json`):

| Setting | Default | Meaning |
|---------|---------|---------|
| `caps.sessionMinutes` | 30 | Daemon-owned wall clock per session; on expiry it sends `abort`, then SIGKILLs after 15 s. |
| `caps.sessionCostUsd` | 5 | Passed as `--max-cost`; a `cost_cap` error fails the build. |
| `caps.itemCostUsd` | `{heavy: 8, standard: 3, light: 1}` | Per-tier map (D-53); the item's tier picks the cap, a null tier is `standard`. Total spend across all of an item's runs (`SUM(node_runs.cost_usd)` over those runs). At or above the effective cap, a `build`, `review` or `plan` is replaced by a cost gate (below). Each tier must be a finite number > 0; unknown tiers and the old single-number form are rejected. |
| `loop.maxBuildAttempts` | 3 | Counts only iterations where build or test failed. |
| `loop.maxReviewRounds` | 3 | Counts only `changes` verdicts. When it is reached the review failure gate is final: it cannot be approved for another round (D-154). |
| `loop.maxParallel` | 2 | Max runs in `running` state. |
| `git.commitState` | `true` | Boolean only. `false` is personal mode (D-60): the state committer is a no-op and the live DB is the only up-to-date copy. |
| `architectureDoc` | `docs/factory/architecture.md` | Repo-relative path the executor, reviewer, planner and learner prompts point at (`{{#architecture_doc}}` sections). A non-empty string or `null`; `null` omits those sentences (the planner's step 1 becomes "Read the code this item touches"). |
| `sessions` | `[]` | Session profiles (D-129): `{name, match: {nodes?, types?, projects?}, skills?, extensions?, append?}`. See **Session profiles** below. |

**Session profiles (D-129).** `sessions` in `.factory/config.json` lists profiles that add skills, extensions and persona text to omp sessions. A profile applies to a node run when every matcher it gives holds: `nodes` contains the node name (`build`, `review`, `plan`, `propose`), `types` the item's `work_items.type`, `projects` its `project_key` (an item without a project matches no `projects` list); a missing matcher matches anything. `extensions` and `append` are paths, repo-relative (to the repo root, not the worktree) or absolute. Profile names are unique, only the known fields are allowed and every list holds strings only (validated explicitly; `merge` does not look into arrays). `.factory/config.local.json` (per user, uncommitted) is laid over the committed file; its `sessions` are appended after the committed ones instead of replacing them, so repo and user profiles both apply. `resolveProfiles` (`profiles.ts`, pure) returns the matching profiles in order, their de-duplicated skills and extensions, and the ordered append paths. `runKit.session(item, node, …)` builds one profile text of a `Read skill://<name> before you start; follow it.` line per skill, each append file under a `## <profile name>` heading, and `.factory/learnings.local.md` (repo root, optional) under `## Personal learnings`, which stays last. The text is put ahead of the node's prompt, after a one-line introduction and inside `<session-profile>` … `</session-profile>`; a session with no profile text gets the prompt unchanged. Each extension goes to omp as `-e <path>`. The text is not passed as `--append-system-prompt`: that flag replaces omp's own `APPEND_SYSTEM.md` discovery, and the daemon does not read, copy or locate that file, so whatever guidance omp finds for the session cwd applies as it would without profiles. The text is capped at 64 KiB; when cut it ends with `[session profile text truncated at 64 KiB]`. Personal learnings and personas overriding project ones is intended. A missing append or extension path throws, which fails the node (D-41). An extension is a readable regular file (a named pipe or device fails the node) or a readable directory. What a directory holds is not checked: besides extension entries it can be a resource-only package (for example only `skills/<name>/SKILL.md`), which omp's `omp-plugins` provider loads from explicit `-e` roots; a directory omp cannot load anything from starts omp without effect, since omp swallows load failures. The applied profile names are the first activity line of the node (`profiles: a, b`; only if some profile matched) and are recorded as a JSON array in `node_runs.profiles` (`[]` if none matched) before the session starts, so a late subscriber, or someone conducting a retro, reads them from the node-run details; the automated retro (`computeRetro`) does not use them. `.factory/config.local.json` and `.factory/learnings.local.md` are per-user and must be gitignored (done in this repo's `.factory/.gitignore`; add both to the equivalent ignore file of any other target repo). Files are read asynchronously and only up to the remaining 64 KiB budget; every append path is still opened, so an unreadable one past the cutoff fails the node.

**Gate artifacts (D-112).** Before every build session the daemon creates `.factory/artifacts/runs/<run_id>/` and passes its absolute path to `prompts/executor.md` as `artifacts_dir`; the agent puts review material there (never committed). Right before every gate the template opens (merge, failure, cost), the run's staging dir is ingested and the files become the gate's `artifacts`; the merge gate also attaches `git diff origin/main...<run.head_sha>` (the persisted PR head the merge is pinned to, not the checkout's HEAD) as `changes.diff` (read through a bounded reader; truncated at a line boundary so the file, final `# diff truncated` line included, is at most 2 MiB). The diff is written to `runs/<run_id>/changes.diff` (exclusive temp file + rename, replacing a file or symlink the agent left under that name, so a planted symlink is replaced, never written through; if a directory sits at that path the rename fails, the directory is left untouched and only the in-memory copy is attached; a staged copy stays there while the gate is open) and is also handed to `ingest` from memory, which stores it first, so it always fits the 50-file and 100 MiB caps and survives a staging dir the agent left unlistable or unwritable (a failed staging write is logged, not fatal); the staged copy of that name is not read again. An artifact store root that cannot be searched yields an `Artifacts skipped: (artifact store) (unreadable: EACCES)` notice instead of failing the run. Skipped files are appended to the recommendation as `Artifacts skipped: <name> (<reason>)`; the name is shown on one line (control characters as `\u{..}`), and on plan gates, the only gates whose recommendation renders as Markdown, it is a code span (delimiter longer than any backtick run in the name) so it is never turned into a link or formatting. `finalize` and `merge_reject` remove the staging dir and the worktree as independent best-effort steps (a failing staging removal is logged and does not skip worktree cleanup). The staging path is absolute (`--root` is resolved), because the session's cwd is the worktree.

**Gates.** A `failure` gate opens on the node that exhausted its budget (item → `blocked`, run → `paused`). Its recommendation is `reject` plus the reason: the latest review's findings (`[severity] text`), the latest test's exit line and last 20 output lines, or the latest build's error, then the worktree path. Approve raises that limit by one more full budget (limit × (1 + approvals)); counters are never reset. A review failure gate is the exception (D-154): its question ends `The review budget is final: override to go to the merge gate with the last tested commit, or reject.`, and `POST /api/gates/:id/decision` answers 400 to `approve` on it (a cost gate on the `review` node, and build and test failure gates, still take `approve`); the UI gate card shows no Approve button there. Approvals recorded before D-154 still count towards a run's limit. Reject → item `cancelled`, run `failed`, then retro. A `merge` gate approve → merge → item `done`, run `completed`, and retro in one transaction, then the state commit (only when `git.commitState` is `true`; personal mode skips it), then remote branch deletion, then worktree + local branch removal. Reject → close the PR with the note (only if still open), then one transaction: run `cancelled`, item back to `ready` (left alone if no longer `active`, e.g. `done` after the PR was merged on GitHub), retro; only afterwards remote branch deletion, then worktree + local branch removal. Cleanup steps each re-check for a stop first. Gates are decided via `factory approve|reject|override <gate> [--note]` or from the UI gate card (D-54), both `POST /api/gates/:id/decision`; `gate.closed` relaunches the paused run.

**Cost gate.** `nextStep` wraps its result: when it would start a `build` or `review` and the item's spend (`SUM(node_runs.cost_usd)` over all its runs — the single source of truth; `runs.cost_usd` is a derived total and is not read for the cap) is ≥ the effective cap (the item's tier cap `caps.itemCostUsd[tier]`, or, once a cost gate has been approved, the spend that gate was opened at + the tier cap — D-53), it returns `open_cost_gate` instead. That opens a `failure` gate on the node about to run, question `Item #<id> has spent $<x> (cap $<cap>). Continue?`, recommendation the findings of the run's latest completed review (else "inspect worktree"); item → `blocked`, run → `paused`. There is no schema change: a cost gate is a `failure` gate whose question starts with `Item #<id> has spent $`, and the spend at the gate is read back from that question (`$<x>`; the highest one among the item's approved cost gates, across every run, wins), so approving leaves exactly one tier cap of headroom above that spend. They do not count toward the `maxBuildAttempts`/`maxReviewRounds` budgets. Approve resumes the build or review; reject takes the normal failure-gate reject path (item `cancelled`, run `failed`). `factory show` prints the item's total spend.

Spend and cap are compared rounded to whole micro-dollars (`Math.round(usd × 1e6)`), at comparison time only, so float drift cannot miss the cap; each `caps.itemCostUsd` tier accepts any finite value > 0. Each session's reported cost is written to its node row and `runs.cost_usd` right after the session returns, before any fallible Git work, so a later failure cannot lose it. A rejected cost gate wins over an interrupted node left by restart recovery (run `failed`, item `cancelled`, retro). `override` is a 400 on a cost gate, on a plan gate, and on any gate whose node is `build` (build-budget): only review/test-budget gates are eligible.

**Failure-gate override.** A third decision for a `failure` gate that opened only on judgment-call review findings: skip the retry and judge the PR at the merge gate. Eligibility is one rule: the run's **latest** `test` node is `completed` and its recorded `head_sha` equals `refs/heads/<run.branch>`; older builds and tests are never searched. `POST /api/gates/:id/decision` checks it before closing the gate, returning 400 for a non-`failure` gate, a cost gate, a build-budget gate (`gate.node` must be `review` or `test`), a latest test that failed or has no `head_sha`, or a moved branch (all before the closed-gate 409). On `override` the state machine continues at `pr` for exactly that SHA: item `blocked → active`, run `paused → running`, push `<head_sha>:refs/heads/<branch>`, `gh pr create`, then `prState.headRefOid` must equal `head_sha`; a mismatch throws (the stop check runs right after `prState` returns, so nothing is posted after a stop), so the `pr` node fails through the normal node-error path (run `failed`, retro, item `ready`). The PR body and comment record that the human overrode the gate, the note, and every finding (blocking and advisory) of the latest review, plus advisories from earlier review rounds (as on the normal path); the merge gate's recommendation says the review gate was overridden. An override does not count as an approval toward the retry budgets. Out of scope: test commands that mutate git state, adversarial stdout, and remote-branch races beyond the `headRefOid` check (the worktree is daemon-owned and trusted).

**Restart recovery** (`engine.start()`): `git worktree prune`; for each `running` run, every `running` node run becomes `failed` with output `interrupted by daemon restart` (status and output in one transaction, so a crash during recovery cannot leave a failed row without the marker), and the run is relaunched. `nextStep` re-runs an interrupted row in place (`failed → running`) without costing an attempt; an interrupted `build` gets the "resuming" executor prompt; an interrupted `merge_gate` is revived. `paused` runs whose latest gate is already closed are relaunched too. Steps are idempotent: status changes are skipped when already reached, `closePr`/`mergePr` are guarded by `prState`, worktree removal only runs if the dir exists.

**Reviewer containment.** The reviewer runs in the same worktree but must not change it. Before the session the daemon records `pre_sha` (on a re-run: the stored `pre_sha`, else the build's `head_sha`, because recovery overwrites the review row's output). After the session, if the tree is dirty or HEAD moved, it runs `git reset --hard <pre_sha>` + clean and adds the finding `reviewer modified the worktree (reverted)`.

**Dispatch** (`engine.ts`): a tick runs on every `item.updated`, `gate.closed`, or `run.updated` event and every 5 s; ticks never overlap (a request during a tick runs exactly one more). Each tick first calls `checkMain` (D-46), which returns the green SHA or nothing; a red main, or a check that throws, dispatches nothing. Eligibility and free slots are read **after** the check: `queued` items whose deps are all `done`, without children, ordered by `priority DESC, id ASC`, up to the free slots. Before the check, eligibility is sampled only to tell `checkMain` whether anything is dispatchable (a green main is not re-fetched when nothing is). Each item transitions `queued → active` (CAS; a conflict skips the item), gets a worktree from the checked SHA (never a moving `origin/main`), then a run created with `template: item.template` and set `running`. A dispatch error puts the item back to `queued`. The run launches `RUNNERS[run.template]` (also on restart recovery and after a gate closes); at most one runner per run per process. A `ConflictError` abandons the current step and is never retried blindly.

**Unexpected node errors.** Any other throw (not a `ConflictError`, not a stop; a stop is checked first) fails fast, in one store transaction: the node → `failed` with output `{"error": "<message>"}` (non-Error throws via `String(e)`; if that throws, `unknown error`), a retro whose `notes` is `node <name> errored: <message>`, the item → `ready` if it is `active`, or `blocked` with no open gate on the run (its gate was already decided, so nothing else would unblock it; `releaseItem` in `run-kit.ts`), else left alone, and the run → `failed` last (from `running` or `paused`, e.g. a failed merge rejection also fails its `merge_gate` node), which frees the `maxParallel` slot. Nothing is retried. Steps that write several rows are single transactions: opening a failure gate (item → `blocked`, gate, run → `paused`), opening the merge gate, finalizing a merge (item `done`, run `completed`, retro), and a merge rejection (`merge_gate` → `failed`, run `cancelled`, item `ready`, retro); so an error in the retro write fails the run through the rule above. Destructive cleanup (remote branch, then worktree and local branch) runs only after the outcome is committed, so an error before it keeps the worktree and branch; an error in the cleanup itself leaves the run terminal and is logged (a retro is recorded if missing). `factory start <id>` only queues the item (`ready → queued`); dispatch later creates the new run (attempt n+1) and its worktree from the SHA that passed the main-health check, like any other attempt, and only when main is green and a slot is free. If the engine is stopping, nothing is written and restart recovery handles the run.

**Main health.** Every tick calls `checkMain`, which fetches origin **at most once per 60 s of monotonic time** (`performance.now()` by default, injectable as `clock`; `mainPollMs`; between fetches the cached result is reused). Wall time is used only for `checked_at`. It skips the fetch on ticks where nothing is dispatchable and main is green (red keeps polling at the 60 s rate so `main.green` fires). A due check calls `forge.withMain(fn, due)`: inside the queue, `due` makes the interval decision and stamps the fetch time right before the fetch, so a queue delay or a failed fetch (including before any result is cached) cannot cause a second fetch within 60 s; if due, it syncs `.factory/main` to `origin/main`, then runs `config.defaultTestCmd` there (env as the test node, `gitSigningOffEnv()`) **once per SHA**, cached in memory with its exit code (a number, or `timeout`/signal name) and output tail. A SHA whose `git diff --name-only --no-renames` from the last checked SHA lists exactly `.factory/factory.db` reuses that result without running the command. An empty diff, or a failed diff (e.g. the SHA is missing from the clone), is not state-only: the command runs. **Events** (D-98, D-88): `main.red` (sha, exit code, last 50 output lines) fires on each transition from green or unknown to red, and `main.green` (sha) on each transition from red or unknown to green, so the first green check publishes it too (a UI that saw `main: null` refetches). Both fire whether the result is fresh or a cache hit, so main returning to a previously tested red SHA publishes `main.red` again from the cached exit code and output. A re-check that leaves the status unchanged (same red SHA, or a different red SHA such as a `factory.db`-only commit) publishes nothing. Red dispatches nothing; the next due fetch that sees a new `origin/main` rechecks. The green SHA is the dispatch base. `stop()` kills the check's process group so the queue is released before shutdown proceeds. An uncaught git failure during the check (fetch or sync) throws, so the tick dispatches nothing; a failed state-only diff is caught and does not abort dispatch. In-flight runs are unaffected. `factory status` prints `main: <status> @ <sha>` first.

**Main-health install.** The check's `npm ci` writes only `.factory/main/factory/node_modules`, which is gitignored. With the current manifest and lockfile the install leaves tracked files unchanged, and the state commit's `clean -fd` (no `-x`) keeps the ignored `node_modules`. `npm ci` runs only when the default command executes for a newly tested SHA; cached results (same SHA, `factory.db`-only changes) run no `npm ci`.

**Self-modification.** If a merged diff touches the factory package (`git diff --quiet origin/main...HEAD -- ':(literal)<package dir relative to the repo root>'` exits 1; the whole diff when the package is the repo root; always false when the package is outside the repo, D-56), the merge output records `touches_factory: true`, and the retro writes the hint `daemon code changed on main — restart the daemon to pick it up` to `notes` and the log. The daemon does not restart itself; restart it by hand after pulling.

**Shared run kit** (`run-kit.ts`): every template uses `runKit(ctx)` (node-run begin/end with the failing node tracked as `cur`, a new node row inserted and set `running` in one transaction so a crash never leaves a `pending` row recovery would skip, CAS status setters, one-transaction `atomic`, the session runner that persists spend first, reviewer-style `contain`, the cost gate, retro writing) and `drive()`, the re-entrant loop (read rows → pure `nextStep` → execute; returns on `wait`/`open_*`) with the fail-fast handler above.

## 5a. The `plan` loop

```mermaid
flowchart LR
  plan[plan<br/>planner @ executor.heavy] --> gate{{plan gate<br/>factory approve}}
  plan -- invalid plan / session error --> failed[run failed, item ready]
  gate -- approve --> kids[children created, item ready<br/>run completed + retro]
  gate -- reject --> cancel[run cancelled, item ready<br/>+ retro]
  kids --> clean[best-effort: remove worktree + local branch]
  cancel --> clean
```

`runPlan` (`template-plan.ts`) has the same shape as `runChange`: pure `nextStep`, re-entrant, all state in the store, driven by `drive()`. A `plan` item proposes **one level** of children (D-51); a child may itself be `plan`, so nesting is free.

| Node | Rule | `output` |
|------|------|----------|
| `plan` | Cost gate first (same rule as `build`/`review`, gate on node `plan`). omp session (with the matching session profiles, D-129; a missing append or extension file throws before omp starts, so the node fails per D-41) at `roles.executor.heavy` in the item's worktree (on the checked `origin/main` SHA); prompt from `prompts/planner.md` with the item title/body, its ancestors' titles/bodies (root first; a repeated ancestor id, i.e. a `parent_id` cycle, throws before the session), the human notes (with decision) of every closed gate on **all** of the item's runs, oldest first (`store.listItemGates`), and the instruction to read the code this item touches (always) and the configured architecture doc (only when `architectureDoc` is non-null). Containment exactly like the reviewer: `pre_sha` is recorded on the node and as `runs.head_sha` (restart recovery overwrites the node's output); after the session, a dirty tree or moved HEAD is reset `--hard` to it + clean. A session that is not `completed`, or text `parsePlan` rejects, throws → node `failed`, run `failed`, item `ready` (D-41). | the parsed plan `{summary, children}` (+ `reverted: true` if containment fired) |
| `plan_gate` | Opens a `plan` gate, question `Approve plan for #<id> <title> (<n> children)?`, recommendation the plan as markdown (summary, then a numbered list: title, tier, template, deps as list numbers, full body), plus the planner's staged artifacts (D-112). One transaction: item → `blocked`, gate, run → `paused`. The node stays `running` until decided; an interrupted one is revived. | |
| `retro` | `computeRetro` over the node runs, no findings | |

**Plan output.** The planner's final text must hold one JSON object (the last fenced `json` block, else the outermost braces): `{summary: string, children: [{title, body, tier: heavy|standard|light, template: change|plan, test_cmd?: string, depends_on: number[]}]}`, `depends_on` being 0-based indexes into `children`. `parsePlan` (pure) requires ≥ 1 child, non-empty title and body, a known tier and template, a non-empty `test_cmd` if present, an explicit `depends_on` array on every child (missing or `null` is rejected, never read as "no deps"), integer indexes in range and not self, and no cycles; duplicates are dropped and unknown fields ignored.

**Plan profiles.** The `plan` session also gets the matching session profiles (node `plan`; D-129, section 5) and the personal learnings file.

**Plan artifacts.** The planner session gets the same `artifacts_dir` (`prompts/planner.md`; the staging dir is outside the worktree, so containment does not touch it). The plan gate ingests it like any gate; plan cleanup removes the staging dir with the worktree.

**Plan gate.** Approve → one transaction (the outcome commits first): the `plan_gate` node completes, the children are created under the item via `createItemsBatch(items, parentId)` (status `ready`, refs `"0".."n-1"`, deps mapped from indexes to the new ids), item `blocked → ready` (a container now; roll-up takes over), run `paused → completed`, retro. Reject → one transaction: `plan_gate` node `failed`, run `cancelled`, item `ready`, retro. Only then are the worktree and local branch removed, best-effort (nothing is pushed and no PR is opened; D-50, D-52): a cleanup failure is logged and ignored, and a crash before cleanup finishes may leave a worktree or branch, but the committed run is terminal and is not relaunched. A stop before the commit leaves the run `paused` behind its closed gate, so recovery finishes it; children are only ever created by the one transaction. If that transaction fails, the run fails (D-41) and the item, `blocked` behind a closed gate, goes back to `ready`. Re-planning is a new attempt (`factory start`); its prompt carries the rejected gate's note. `override` is a 400 (not a `failure` gate). Children are not queued automatically.

**Re-plans and the brief.** A re-plan prompt also gets a `Previous proposal (attempt N)` section: the markdown of the most recent completed `plan` node on an *earlier* run of the item (`lastProposal`), with that run's plan-gate decision and note. Only that one proposal is included, to bound context; older ones stay reachable through `GET /api/runs/:id` (the brief renders only the latest proposal). The planner revises rather than restarts; D-50 re-plan semantics are unchanged. `renderBrief` (`brief.ts`) renders a selection of the item's context as markdown: item, ancestors' titles, children with status and deps, runs (attempt, template, status, cost), every gate on the item (kind, decision, note, times), the latest plan proposal with its gate decision, and the last retro's notes and findings. `GET /api/items/:id/brief` returns it as `text/markdown`; `factory brief <id>` prints it, so a human can resume a planning session in a harness days later. The brief carries no transcripts; omp still writes those to `.factory/sessions/` (section 3), and the DB stores only the path.

**Data flow.** Item (+ ancestors, + all gate notes, + previous proposal) → planner prompt → final text → `parsePlan` → `node_runs.output` (plan JSON) → gate recommendation (markdown) → on approve, `work_items` + `item_deps` rows under the item.

## 5b. The `learn` loop

```mermaid
flowchart LR
  propose[propose<br/>learner @ executor.heavy<br/>digest of last 30 terminal runs] --> challenge[challenge<br/>reviewer of the other family<br/>verdict per proposal] --> gate{{learn gate<br/>route lines in the note}}
  propose -- invalid output / session error --> failed[run failed, item ready]
  challenge -- invalid output / session error --> failed
  gate -- approve --> personal[personal: append to .factory/learnings.local.md]
  personal --> kids[committed: ready change children<br/>item ready or done, run completed + retro]
  gate -- reject --> cancel[run cancelled, item ready<br/>+ retro, nothing written]
```

`runLearn` (`template-learn.ts`) has the shape of `runPlan`: pure `nextStep`, re-entrant, driven by `drive()` (D-41). A `learn` item's body is the learning question; an empty body asks for a general review. `factory add --template learn` creates one. Nothing a learner proposes is applied without a decided `learn` gate (D-130c).

| Node | Rule | `output` |
|------|------|----------|
| `propose` | Cost gate first (gate on node `propose`). omp session (with the matching session profiles, D-129; node name `propose`) at `roles.executor.heavy` in the item's worktree, with the planner's read-only containment (reset to the run's `head_sha` if the tree is dirty or HEAD moved; the gate notes the revert). Prompt from `prompts/learner.md` with the item title, the question, the architecture doc path (when non-null), `artifacts_dir` (D-112), and `renderLearnDigest(store, {limit: 30})` (`learn.ts`): the last 30 terminal runs, newest first, each with item id/title/template/tier, run status, retro rework/cost/duration/failures/findings/notes, and every gate on the run with decision and note; free text is one line, cut at 500 characters. The window is fixed. The session may research the web and must cite sources as `source` evidence. | The parsed proposals (JSON), plus `reverted: true` if containment reverted anything |
| `challenge` | Cost gate first (gate on node `challenge`). omp session (profiles as for `propose`; node name `challenge`) at `roles.reviewer[<family of the model recorded on the completed `propose` row>]` (never today's `executor.heavy`: it may have changed since; always a different family: `validateReviewerMapping` refuses a reviewer of its executor's own family at startup, D-13, and the node fails before launching if the mapped reviewer is of the proposer's family), in the item's worktree, with the same read-only containment as `propose` (reset to the run's `head_sha`; the gate notes the revert). Prompt from `prompts/challenger.md` with the item title, the numbered proposals as JSON, the digest the learner was given (stored in the `propose` row's output, so a run that ended meanwhile cannot shift the evidence; a row from before that falls back to `renderLearnDigest(store, {limit: 30})`) and the architecture doc path (when non-null): test each claim against the evidence and the code, look for counter-evidence and missing data, judge whether the stated confidence is justified. `parseChallenge` (pure) requires exactly one verdict per proposal number; anything else fails the run (D-41). | `{verdicts: [{n, verdict: support\|weaken\|refute, reasons: string[], missing_evidence: string[], confidence: low\|medium\|high}]}` (plus `reverted`) |
| `learn_gate` | Opens a `learn` gate, question `Apply learnings for #<id> <title> (<n> proposals)?`, recommendation `learnMarkdown` plus staged artifacts: the summary, then each numbered proposal with its default route, confidence, kind, audience, unknowns (`none stated` when empty), targets, the change, its evidence, and the challenger's verdict, reasons, missing evidence and both confidences (a proposal whose two confidences differ is flagged `differs`, with the effective one); a `run`/`item`/`gate` ref that is not a number of an existing row is marked `(not found)`; a footer gives the note grammar. One transaction: item → `blocked`, gate, run → `paused`. The node stays `running` until decided; an interrupted one is revived. | |
| `retro` | `computeRetro` over the node runs, no findings | |

**Learn output.** One JSON object (the last fenced `json` block, else the outermost braces): `{summary, proposals: [{title, kind: process|prompt|convention|template|preference, audience: team|me, targets: string[], change: markdown, evidence: [{kind: run|item|gate|source, ref, quote?}], confidence: low|medium|high, unknowns: string[]}]}`. `parseLearn` (pure) requires ≥ 1 proposal, non-empty title and change, ≥ 1 evidence entry with a known kind and a non-empty ref (a `source` ref must be an http(s) URL), a known kind, audience and confidence, an `unknowns` array of strings, and `targets` that are repo-relative (not absolute, POSIX or Windows, not Windows drive-relative like `C:x.md`, no NUL byte), contain no `..` segment and are not under `.factory/`. Duplicate targets are dropped, unknown fields ignored. An invalid output fails the run (D-41) without a gate.

**Routes (D-130a, D-131).** `routeOf(p, v)` with the proposal's challenge verdict `v`: `refute` → `skip`; else effective confidence (the lower of the proposer's and the challenger's) `low` → `ask`; audience `me` → `personal`; audience `team` with ≥ 1 target → `committed`; else `ask`. The human sets a route with note lines `route <n> committed|personal|skip` (case-insensitive, `#<n>` accepted, the last line for a number wins; any other line is free text). `resolveRoutes` (pure) applies them. `POST /api/gates/:id/decision` checks an approve on an open `learn` gate before the gate closes, like the override check: an `ask` left unresolved is 400 `unresolved_route` listing the numbers; a number that is not a proposal, or `committed` on a proposal without targets, is 400 `bad_request`. `override` on a learn gate is 400 (override is for failure gates only).

**Learn gate.** Approve: first, every `personal` proposal is appended to `<repo>/.factory/learnings.local.md` (D-130b) as a block between `<!-- factory-learning gate=<id> n=<n> -->` and `<!-- /factory-learning gate=<id> n=<n> -->`; a block that is already complete (its start marker line, then its end marker line) is skipped, so a relaunch does not duplicate one. The file is never written in place: the old content plus the new blocks go to a temp file beside it (`learnings.local.<random>.tmp`, created exclusively, synced), which replaces the file by rename. A crash therefore leaves the old file or the new one, never part of a block; a short write throws and leaves the old file; and nothing already in the file is ever removed, so notes the user added, or a block they cut short by hand, stay (a missing block is added after them). If git does not ignore that path (`git check-ignore`), or the file or `.factory` is a symlink or not a regular file (the read uses `O_NOFOLLOW`), the node fails (D-41) and nothing is written. Then one transaction: `learn_gate` completes; one `ready` (not queued) `change` child per `committed` proposal via `createItemsBatch` under the item (no deps), title `Learn: <title>`, tier `standard`, type `learning`, body **Do:** apply the change to the targets and record the decision as a D-NN entry in `architectureDoc` (or `docs/adr/NNNN-<slug>.md` when it is null) citing the evidence, **Out of scope:** files outside the targets and the decision record, **Done when:** the default test command passes; item `blocked → ready` if children were created, else `→ done`; run `completed`; retro. Reject: one transaction, run `cancelled`, item `ready`, retro; nothing is written. Cleanup (staging dir, worktree, local branch) is best-effort after the outcome (D-52). `skip` proposals are dropped. The proposals stay in `node_runs.output`, so the record of what was proposed and decided follows D-60 with the rest of the DB.

**Data flow.** Item question + digest of the last 30 terminal runs → learner prompt → final text → `parseLearn` → `node_runs.output` → challenger prompt → `parseChallenge` → `node_runs.output` → gate recommendation → on approve, personal blocks in the gitignored file and `work_items` children for committed proposals.

## 6. Execution facts

Verified locally on omp 19.1.0 and Node 24.16; keep them unless re-verified.

| Area | Fact |
|------|------|
| omp RPC | NDJSON over stdio. Wait for `{"type":"ready"}` (30 s grace), then send `prompt`. It is acknowledged by a `response`; the outcome is `prompt_result{status: completed\|aborted\|error, error.code}`. After it, send `get_state` (`data.sessionFile`) and `get_session_stats` (`data.cost`, USD), then close stdin. Drain stdout continuously; ignore unknown frames and unparseable lines. `tool_execution_start` frames become activity lines; the last assistant `message_end` is the final text. |
| omp flags | `--mode rpc --no-ui --approval-mode yolo --model <m> --cwd <wt> --session-dir .factory/sessions --max-cost <usd>`, plus, from session profiles (D-129), one `-e <abs path>` per distinct extension of the matching profiles (normalized to an absolute path, so `ext.ts` and `/repo/./ext.ts` are one; de-duplicated, first seen first; none if no matching profile lists one). Profile text (skill lines, persona files, personal learnings) is part of the prompt, not a flag: the daemon never passes `--append-system-prompt`, which would replace omp's own `APPEND_SYSTEM.md` discovery. `yolo` makes approval prompts fail closed instead of hanging. Spawned `detached`; kill is by process group. |
| `--max-time` | **Never used.** On expiry it ends with `status:"completed"` and no signal that time ran out. The runner's own timer is the only timeout (`SessionStatus` `timeout`). |
| `cost_cap` | `--max-cost` yields `prompt_result.status:"error"`, `error.code:"cost_cap"`, and can overshoot by one request. Mapped to `SessionStatus` `cost_cap`, which fails the build. |
| gh | Always pass `--title` and `--body-file` (written to a temp file); `GH_PROMPT_DISABLED=1`. Merge with `gh pr merge <n> --squash --match-head-commit <sha>`. **Never** `--delete-branch` (worktree-removal bugs, cli/cli#14537); the daemon removes the worktree and branches after `MERGED`. The repo runs CI (`ci.yml`) and CodeQL (`codeql.yml`), but the daemon neither waits for nor gates on their checks; the merge gate is the human's. Read `gh pr view --json number,state,mergeable,mergeStateStatus,headRefOid,statusCheckRollup` (the `checks` count is recorded, never gated on), retrying up to 5× while `mergeable` is `UNKNOWN`. |
| git worktrees | Create with `--lock`; `git worktree prune` on startup and before re-adding `.factory/main`. Only the daemon fetches. Linked worktrees share refs, packed-refs, and config, so those operations go through the one queue. Removal: `unlock`, `remove --force`, `branch -D`; idempotent (a path git does not know is skipped, a registered worktree whose dir is gone is still removed, an absent branch is skipped). |
| Signing | The user's global 1Password SSH signer hangs or fails unattended, so every factory commit passes `-c commit.gpgsign=false` (`DAEMON_COMMIT_FLAGS`). Test fixtures set the same in their temp repos. |
| Remote transport | The daemon reaches GitHub over HTTPS with the gh token (`gitRemoteEnv()`, D-45), never SSH; the 1Password SSH agent refuses without a present human. The user's remote URL is untouched. |
| node:sqlite | `DatabaseSync` with WAL and `foreign_keys=ON`, `BEGIN IMMEDIATE` transactions with nested SAVEPOINTs. `VACUUM INTO` works (SQLite 3.53). No experimental warning since v24.15. |
| TypeScript | Node type stripping, no build step: erasable syntax only (no `enum`, runtime `namespace`, parameter properties), `.ts` import extensions, `import type`. `tsc` only type-checks. TypeScript 7 no longer auto-includes `@types`, so `tsconfig.json` sets `"types": ["node"]`. Run tests with the explicit glob `node --test 'src/**/*.test.ts'`; the default glob also runs every `.ts` under `test/`. |
| Tests | `node:test` + `node:assert/strict`, temp dirs, port 0, offline: `test/fakes/fake-omp.ts`, `test/fakes/fake-gh.ts`, a bare `origin` + user clone fixture. `omp.live.test.ts` runs only with `FACTORY_LIVE_OMP=1` (haiku, $0.05). The default test command installs devDeps with `npm ci`, runs `npm test`, then `npm run typecheck`, because worktrees have no `node_modules`. The UI build is not part of it; the UI is verified by build, typecheck, and a browser check against `test/ui-seed.ts`. |

## 7. Module map

`factory/src/shared/`

| File | Owns |
|------|------|
| `types.ts` | The domain contract: status enums, `TEMPLATES`/`Template`, row types, API payload types, `Config`. |
| `config.ts` | `DEFAULT_CONFIG` and strict config parsing (unknown keys rejected; `roles.reviewer` is an open map; `sessions` validated explicitly); `loadConfig` skips a missing file: a missing committed file does not stop an existing `config.local.json` (D-128) from overlaying the defaults, a missing local file leaves the committed values in effect, and defaults alone are returned only when neither file exists. The local file's `sessions` are appended to the committed ones instead of replacing them, and profile names must be unique across both (D-129). |

`factory/src/daemon/`

| File | Owns |
|------|------|
| `main.ts` | Entrypoint: wiring, startup order, shutdown hook order. |
| `paths.ts` | Resolves repo root (`git rev-parse --show-toplevel`) and every `.factory/` path. `uiDir` and `packageDir` come from the factory package's own location, not the repo root. |
| `lifecycle.ts` | Port-bind instance lock, shutdown hook registry with shared grace deadline, signal handlers. |
| `db.ts` | Schema migrations, `openDb`, `tx` (savepoint nesting), `snapshot` (`VACUUM INTO`). |
| `store.ts` | Typed data access: CAS transitions, cycle-checked deps, dispatch query, active-run listing, batch import, projects and per-project seq, one event per mutation after commit. |
| `bus.ts` | In-process pub/sub for persisted events plus the transient activity channel. |
| `brief.ts` | `renderBrief(store, itemId)`: the item's markdown brief (item, ancestors, children + deps, runs, every gate, latest plan proposal, last retro); served by `GET /api/items/:id/brief`, printed by `factory brief`. |
| `learn.ts` | `renderLearnDigest(store, {limit})`: markdown digest of the last terminal runs (item, retro, gate decisions and notes) for the learner prompt. |
| `http.ts` | `node:http` API routes with hand validation, error mapping, SSE with replay, static UI with SPA fallback. |
| `git.ts` | `git()` exec helper with `GitError`, the FIFO `Queue`, `DAEMON_COMMIT_FLAGS`. |
| `worktrees.ts` | Executor worktree create/remove/prune/list and per-worktree commit, HEAD, ahead-count, clean, reset helpers. |
| `forge.ts` | `.factory/main` upkeep, fetch/sync, `withMain` (sync, then run a function against `.factory/main` inside the queue), branch push/delete, and all `gh` PR operations. |
| `state-commit.ts` | Debounced milestone snapshots of the DB committed and pushed to `main`. |
| `omp.ts` | omp RPC session runner, timeouts, live-pid registry, `killAllSessions`. |
| `prompts.ts` | Renders `prompts/executor.md`, `prompts/reviewer.md`, `prompts/planner.md`, and `prompts/learner.md` (`{{var}}`, `{{#var}}` sections); parses the reviewer verdict. |
| `prompts/executor.md` | Build prompt (ported from the prd skill's worker prompt, without status bookkeeping). |
| `prompts/reviewer.md` | Read-only review prompt ending in a JSON verdict block. |
| `prompts/planner.md` | Planner prompt, read-only except for the staging dir `artifacts_dir` (D-112): one level of PR-sized children with Do / Out of scope / Done when bodies, ending in a JSON plan block. |
| `prompts/learner.md` | Learner prompt, read-only except for `artifacts_dir`: the question, the run digest, web research with cited sources, ending in a JSON block of evidence-backed proposals. |
| `profiles.ts` | `resolveProfiles` (pure): the session profiles matching a node, item type and project, with their skills, extensions and append paths (D-129). |
| `run-kit.ts` | Shared by every template: `runKit` (per-run node/status/transaction/session/containment/cost-gate/retro helpers), `drive` (re-entrant loop + fail-fast, D-41), cost-cap math, `humanNotes`. |
| `template-change.ts` | The `change` loop: pure `nextStep` plus re-entrant `runChange`. |
| `template-plan.ts` | The `plan` loop: pure `parsePlan`, `planMarkdown`, `nextStep`, plus re-entrant `runPlan`. |
| `template-learn.ts` | The `learn` loop: pure `parseLearn`, `routeOf`, `resolveRoutes`, `learnMarkdown`, `childBody`, `nextStep`; `appendPersonal` (marker-deduplicated append to the personal learnings file); re-entrant `runLearn`. |
| `engine.ts` | Template registry `RUNNERS: Record<Template, Runner>` (`EngineDeps.runners` overrides it in tests), dispatch scheduler, container roll-up, gate resume, restart recovery, reviewer-mapping validation. |
| `retro.ts` | Pure `computeRetro` from a finished run's rows. |

`factory/src/cli/`

| File | Owns |
|------|------|
| `main.ts` | The `factory` bin: argument parsing, commands, usage, exit codes; `daemon` spawns the daemon. |
| `client.ts` | Fetch-based API client (`get` JSON, `text` for the brief) with `ApiError` / `DaemonUnreachableError`. |
| `import.ts` | `buildImportBatch`: YAML PRD (ordinary or umbrella) → ordered `BatchItem[]` via the prd skill's `yq-compat.sh`. |

`factory/ui/src/`

| File | Owns |
|------|------|
| `lib/api.ts` | Typed GET paths and `fetchJson`; `postJson` and `decideGate` (the UI's only mutation, D-54); re-exports shared types and, at runtime, `isCostGate`. |
| `lib/events.ts` | Shared `EventSource` and `useResource` / activity hooks that refetch on events. |
| `lib/format.ts` | Cost and time formatting. |
| `lib/templates.ts` | Static workflow graphs for `change` and `plan`, mirroring sections 5 and 5a; `learn` and unknown templates have none. |
| `lib/status-colors.ts` | Node status colors shared by the graph and the trace; `awaiting` (amber) marks a node with an open gate. |
| `components/flow/flow-graph.tsx` | Read-only `@xyflow/react` DAG: own longest-path layered layout (back edges dashed, ignored by layout), optional per-node `href`, `compact` mode (smaller boxes and spacing, same text size). |
| `components/runs/trace.tsx` | Run waterfall: one row per node run, bar offset/width relative to the run's start..end (or now), clamping rows outside it; running rows ignore `ended_at` and tick each second. |
| `lib/utils.ts` | shadcn `cn` re-export. |
| `components/layout.tsx` | `Stack`, `Inline` (fixed `space` scale) and `Surface` (titled container); see `ui-design.md`. |
| `components/main-health.tsx` | Header indicator, shown only while `main` is red in `GET /api/health`: abnormal tone, labeled `main red · dispatch blocked`. |
| `components/status-badge.tsx` | `StatusBadge` and the HMI `TONE` palette, shared with gate decision badges. |
| `index.css` | Theme tokens, including the `surface-sunken` / `surface` / `surface-raised` / `surface-overlay` elevation colors. |
| `routes/__root.tsx` | App shell: sidebar layout, tooltip provider, sunken canvas. |
| `routes/index.tsx` | Work-item tree with URL-held filters (multiselect `type`/`status`, `q`), `parents` switch and `sort`/`dir` (D-62). Closed = the persisted `work_items.closed_at` (D-57) served by `GET /api/items`; same-status writes and body edits do not move it. With `parents` off, matches attach to their nearest shown ancestor, so siblings sort together at every depth. |
| `components/items/issue-table.tsx` | `IssueTable`: id, title link, type, status, template, updated; used for deps, dependents and children. |
| `routes/items.$id.tsx` | Item detail: sunken page of `Surface`s (title, metadata, description with acceptance criteria, deps, dependents, children, runs). The body renders as one Markdown document; `remarkDoneWhen` (`lib/done-when.ts`, item page only) wraps the first `Done when` marker in document order (a depth-2 heading with text `Done when`, or a paragraph led by bold `Done when:`) and everything after it, up to the end of the document, in a `section` styled as the acceptance-criteria surface. Only root-level blocks are markers: one inside a list, blockquote, footnote or code never matches; without a marker the section reads `No acceptance criteria stated` (D-85). |
| `routes/runs.$id.tsx` | Run detail: header, workflow graph (latest node status, `×n` = number of node runs of that node, amber `awaiting decision` on a node with an open gate), trace, gates, live activity. |
| `routes/running.tsx` | Running tab: one `Surface` per active run (item, run, template, status, elapsed, cost, current node, compact template `FlowGraph` with live node status, a link to each open gate's card on `/runs/<id>#gate-<gate id>`, which the run page scrolls to), the `queued` items in dispatch order with their undone deps, and the main-health badge from `/api/health` (red main blocks dispatch). Refetches on `run.*`, `node.updated`, `gate.*`, `item.updated`, `main.*`. |
| `routes/gates.tsx` | Open and recently closed gates with selectable approve/reject commands. A `plan` gate's recommendation renders as scrollable markdown. |

## 8. Decision log

Decision-log entries are named after the work item that makes them: `D-<item id>`, or `D-<item id>a`, `D-<item id>b` when one item makes several. Existing entries D-01…D-63 keep their numbers.

### D-01 Build, don't adopt Archon
- Context: Archon has DAG workflows, SQLite, worktrees, GitHub flow.
- Decision: Build our own; Archon (and ai-software-factory) are idea references only.
- Consequences: We own the enterprise SDLC review UX (JIRA-like tracking, interactive planning, design loops).

### D-02 Single user, user-less, local
- Context: Single-user, team, or shared server?
- Decision: One user on a workstation; no auth or user model; the DB and docs are committed and shared by clones.
- Consequences: The daemon listens on localhost only. Inbound/remote services are out of scope.

### D-03 v1 definition of done: the factory builds itself
- Context: Small loop first, big loop first, or both?
- Decision: Both kinds of loop, nested; the first target is the factory itself.
- Consequences: v1 is done when the factory plans, builds, verifies, merges, and learns from a change to itself.

### D-04 Committed SQLite, single writer
- Context: Text files, committed SQLite (single or multi-writer), or a SQL dump.
- Decision: A committed SQLite DB is the source of truth; only the daemon writes it; worktrees never do.
- Consequences: A binary DB can't be merged; two daemons on two clones will conflict. Accepted for single-user use.

### D-05 Monorepo
- Context: New repo or this repo?
- Decision: `msnow-skills` holds `skills/` plus `factory/`.
- Consequences: The factory can import from the prd skill (e.g. `yq-compat.sh`).

### D-06 Local daemon with CLI and harness clients
- Context: On-demand CLI, harness-driven, or daemon?
- Decision: A daemon runs the DAGs and serves the UI; the CLI and omp are HTTP clients.
- Consequences: Only the daemon touches the DB and git.

### D-07 Configurable gates, human defaults
- Context: Approve every step, the plan only, or configurable?
- Decision: Gates are configurable per node; defaults are plan, merge, reviewer disagreement, and repeated check failure.
- Consequences: v0 hard-codes merge and failure gates; per-node config is sf12. `gates.kind` is free text so it needs no migration.

### D-08 Bootstrap through the prd skill
- Context: How does the factory build itself before it exists?
- Decision: The YAML prd skill builds v0; then the rest is imported and the factory builds it; the YAML PRDs are retired.
- Consequences: See D-34.

### D-09 Hybrid DAGs from templates
- Context: Fixed templates, planner-generated graphs, or hybrid?
- Decision: A template library the planner composes and nests, approved at the plan gate.
- Consequences: v0 has one template, `change`; the library and planner are sf8.

### D-10 Generic work-item tree
- Context: Fixed hierarchy levels or a generic tree?
- Decision: A tree with a free `type` label; JIRA mapping happens at sync time.
- Consequences: `work_items.parent_id` + `type`; containers roll up from children.

### D-11 GitHub only
- Context: Which integrations in v1?
- Decision: GitHub via `gh`; no JIRA or Confluence.
- Consequences: All forge code is in `forge.ts`.

### D-12 omp RPC, one worktree per task
- Context: omp directly, aoe, or multi-harness?
- Decision: The daemon drives `omp --mode rpc` directly, one git worktree per run.
- Consequences: Claude Code, Codex, and session managers are out of scope for v1.

### D-13 Static model routing, cross-family review
- Context: Static config, dynamic discovery, or one model?
- Decision: A static role/tier map in config; every change gets one reviewer from a different model family than the author.
- Consequences: `validateReviewerMapping` refuses to start if an executor family has no reviewer, or if its reviewer is of the same family (D-131).

### D-14 Learn: retro record plus gated knowledge edits
- Context: Metrics only, gated proposals, or auto-applied edits?
- Decision: A retro row in the DB, plus proposed edits to ADRs, conventions, templates, and prompts, approved at a gate; the planner reads them.
- Consequences: Proposals come from the `learn` template (section 5b, D-130a–c): a learner session reads a digest of recent retros and gate notes, a `learn` gate decides each proposal's route, committed ones become `change` items and personal ones go to the gitignored personal learnings file, which every session reads (D-129).

### D-15 Planning happens in the harness
- Context: Harness, UI chat, or both?
- Decision: Grilling and planning happen in omp through the skill; the UI is for navigation, review, and approval.
- Consequences: The UI has no chat surface.

### D-16 Deterministic tooling
- Context: Which code-intelligence tools?
- Decision: graphify and codebase-memory-mcp; language servers via omp.
- Consequences: Wiring them in is sf11.

### D-17 TypeScript on Node with `better-sqlite3`
- Context: TS/Bun, TS/Node, Python, or Go/Rust?
- Decision: TypeScript on Node with a React UI, originally on `better-sqlite3`.
- Consequences: Superseded by D-24 for the driver.

### D-18 Umbrella PRD: plan v0 only
- Context: How much to plan in YAML when the factory takes over after v0?
- Decision: L0–L3 (sf0–sf6) fully planned; L4 (sf7–sf12) as stubs gated by `plan_after_prior`, never planned in YAML.
- Consequences: L4 is imported as the factory's first backlog.

### D-19 v0 scope
- Context: Smallest v0 that runs one loop on itself.
- Decision: CLI loop with one hard-coded template, import-based planning, plus a minimal read-only React UI.
- Consequences: No planner, no plan gate, no UI mutations in v0. (Amended by D-54: the UI now decides gates.)

### D-20 Dedicated daemon worktree for `main`
- Context: Where does the daemon commit the DB and merge?
- Decision: A gitignored worktree `.factory/main`, detached at `origin/main`; DB commits and merges serialized through one queue; the user's checkout is never touched.
- Consequences: Pushes are `HEAD:main`; you `git pull` to see factory work.

### D-21 Merge through a PR
- Context: PR + `factory approve`, local squash, or approve on GitHub?
- Decision: Push the branch, open a PR with `gh`, post the review verdict as a comment; on `factory approve`, `gh pr merge --squash`, sync, commit the DB, push.
- Consequences: The daemon does not wait for or gate on CI checks; the human's merge gate decides. Required status checks must not be enabled in branch protection, or `gh pr merge` fails. `--match-head-commit` guards against late pushes.

### D-22 Unattended executor permissions
- Context: How much permission and spend do executors get?
- Decision: `--approval-mode yolo` in the worktree, capped per session (30 min, $5); a cap hit is a failed attempt.
- Consequences: The worktree is not a sandbox; the agent runs as the local user. Accepted. Time cap mechanism changed by D-29.

### D-23 Model roster
- Context: Which model fills each role?
- Decision: Planner and heavy = `anthropic/claude-opus-5-5`; standard = `anthropic/claude-sonnet-5-5`; light = `anthropic/claude-haiku-5-5`; anthropic authors are reviewed by `openai-codex/gpt-6.2-sol`, openai-codex authors by `anthropic/claude-opus-5-5`.
- Consequences: The shared roster lives in `.factory/config.json`; change it there to change the repository default for everyone. One person's own model choices go in the gitignored `.factory/config.local.json` overlay instead (D-128).

### D-24 `node:sqlite` instead of `better-sqlite3`
- Context: Node 24's built-in `node:sqlite` is RC since v24.15, warning-free on v24.16, `VACUUM INTO` works.
- Decision: Use `node:sqlite`; `engines.node >= 24.15`.
- Consequences: Zero runtime dependencies for daemon and CLI. Supersedes the driver in D-17.

### D-25 One `package.json`
- Context: Single package or npm workspaces?
- Decision: One npm package in `factory/` holding daemon, CLI, shared, and `ui/`; tests on `node:test`.
- Consequences: Superseded by D-33.

### D-26 Plain integer item IDs
- Context: JIRA-style keys, integers, or ULIDs?
- Decision: Plain integers, no prefix.
- Consequences: Branches are `factory/<id>-<attempt>`, PR titles `#<id> <title>`. Amended by D-63: projects add a `KEY-n` label beside the id.

### D-27 Explicit start, bounded parallelism
- Context: When does a ready item start, and how many run at once?
- Decision: `factory start <id…|--all>` moves `ready → queued`; the engine dispatches each queued item when its deps are `done`, at most `loop.maxParallel` (2) at a time.
- Consequences: Adds the `queued` item status. `start` validates every target before patching any.

### D-28 Live activity is transient
- Context: Show live executor activity? Persist it?
- Decision: Tool-call lines over SSE as `event: activity` with no `id`, never persisted.
- Consequences: Activity missed while disconnected is lost; replay covers persisted events only.

### D-29 Daemon-owned session timeout
- Context: omp's `--max-time` reports `completed` on expiry.
- Decision: Never pass `--max-time`; the runner's own timer sends `abort`, then kills the group.
- Consequences: Timeouts are distinguishable (`SessionStatus` `timeout`).

### D-30 State commit cadence
- Context: Commit the DB at every milestone, only after merges, or debounced?
- Decision: Milestones debounced by 60 s, plus immediately after every merge (and at shutdown); prefix `factory: state`.
- Consequences: `main` gets a steady stream of unsigned `factory: state` commits; pull before pushing.

### D-31 Reuse the skill's YAML layer for import
- Context: Add an npm YAML parser or reuse yq?
- Decision: Reuse `skills/prd/scripts/lib/yq-compat.sh` (yq + jq are already required).
- Consequences: No dependency; the importer becomes obsolete once YAML PRDs are retired.

### D-32 shadcn/ui + TanStack Router
- Context: Which UI kit and router?
- Decision: shadcn/ui (its MCP registered in `.mcp.json`) on Tailwind v4, TanStack Router with file-based routes, npm, default style.
- Consequences: Uses the History API; the Navigation API (Baseline 2026) is not used directly.

### D-33 Separate UI package
- Context: shadcn and Vite expect the UI to have its own `package.json`.
- Decision: `factory/ui` is its own private devDependencies-only package, built by `npm run build:ui --prefix factory`; no workspaces.
- Consequences: Supersedes D-25. The UI has its own `tsconfig.json` (DOM, `react-jsx`, bundler resolution, `@/*` alias).

### D-34 Unsigned factory commits
- Context: The global 1Password SSH signer fails unattended.
- Decision: Factory commits are unsigned via `DAEMON_COMMIT_FLAGS`. The v0 build branch was unsigned through a branch-scoped `includeIf` that was removed after merge.
- Consequences: Only `factory: state` commits land on `main` unsigned; executor work is GitHub-signed via squash merge.

### D-35 No automatic self-restart
- Context: Should the daemon restart when merged changes touch `factory/`?
- Decision: No; it logs a restart hint and records it in the retro `notes`.
- Consequences: The running daemon is stale after a self-merge until restarted by hand. Auto-restart is backlog.

### D-36 Land v0 by merge commit
- Context: v0 was on an unpushed feature branch; executors branch from `origin/main`.
- Decision: Push, open a PR, the human merges it with a merge commit to keep per-task history.
- Consequences: v0 had to be on `main` before the first self-hosted loop could run its tests.

### D-37 Plan L4 in the harness
- Context: The planner (sf8) is itself L4.
- Decision: Plan sf7–sf12 in omp and add tasks with `factory add`; no YAML or spec docs; the imported sf7–sf12 stubs are their parents.
- Consequences: Until sf8 lands, the harness conversation is the planner.

### D-38 First self-hosted loop: README
- Context: Which item proves the factory builds itself?
- Decision: "Document the factory in README.md": low code risk, still exercises tests, review, PR, merge, retro, and the state commit.
- Consequences: The factory's own PR owns `README.md`.

### D-39 Retire the YAML PRDs
- Context: Freeze or delete the YAML PRD directory after import?
- Decision: Delete it (git history keeps it); keep `.claude/prd-root`; first extract the architecture and decisions into this doc.
- Consequences: This doc is the design record; update it with the code.

### D-40 Foreground daemon for the cutover
- Context: How does the daemon run during the cutover?
- Decision: In the foreground, as a service of the driving session; a systemd `--user` unit is optional.
- Consequences: Closing the session stops the factory; restart recovery picks runs back up.

### D-41 Unexpected node errors fail the run
- Context: In-place retry of an errored node in a re-entrant state machine kept producing edge cases (#53, #56: 15 review findings in 2 rounds). Without handling, the run stayed `running`, held a dispatch slot, and re-entry hit `UNIQUE(run_id,node,iteration)`.
- Decision: Unexpected node errors fail the run; recovery is a new attempt, never an in-place retry.
- Consequences: A rare error costs a rebuild: `factory start <id>` queues the item again, and dispatch creates attempt n+1 from the checked main SHA when main is green and a slot is free. No retry gates or automatic retries for errors.

### D-42 Reviewer severity
- Decision: Persisted review verdicts are not re-evaluated after severity rules change; runs in flight finish under the rules they started with.

### D-43 Failure-gate override: latest test only
- Context: A failure gate caused by leftover judgment-call review findings offered only retry (another paid round) or reject. An earlier attempt (#53) searched older builds and tests for an eligible SHA and was rejected for complexity.
- Decision: Add `override`, eligible only if the run's latest `test` node passed and its `head_sha` equals the run branch tip; otherwise 400. The test node records `{exit, head_sha, tail}` with `head_sha` sampled before the command. The pr node pushes that exact SHA and checks `headRefOid` after opening the PR.
- Consequences: Never searches history; an ineligible gate still has retry and reject. `gates.decision` CHECK changed by a table-rebuild migration (v2). Existing test rows in the old plain-text format still render in prompts and retros but cannot be overridden.

### D-44 Executor and reviewer keep this doc in sync
- Context: The executor changed prompt behavior described here without updating the doc, which cost a review round (#52, gate 8).
- Decision: `prompts/executor.md` requires a change that alters behavior, interfaces, data model, or decisions in this doc to update the relevant section in the same change, plus a decision-log entry named `D-<item id>` for any design decision. `prompts/reviewer.md` flags changes that make this doc inaccurate.
- Consequences: The doc is checked by prompt rule, not by a tool; a reviewer can miss drift.

### D-45 Daemon reaches GitHub over HTTPS with the gh token
- Context: Unattended runs must not depend on presence. `git fetch origin --prune` over SSH authenticates through the 1Password agent, which refuses when the human is away; #65's merge node failed on this.
- Decision: Every daemon git child gets `gitRemoteEnv()` from `git.ts`, appended to `GIT_CONFIG_COUNT`: `url.https://github.com/.insteadOf=git@github.com:`, `credential.helper=` (reset), `credential.helper=!gh auth git-credential`. The user's checkout and remote URL are unchanged.
- Consequences: Remote auth needs `gh` logged in, not the SSH agent. Only `git@github.com:` remotes are rewritten. Commit signing is unaffected (D-34).

### D-46 Engine checks main health before dispatching
- Context: A commit pushed straight to `main` broke a test; every executor's first build failed on it, burning an attempt each and tempting out-of-scope fixes (#2, #49).
- Decision: The engine tests `origin/main` with `defaultTestCmd` in `.factory/main`, once per SHA, inside the forge queue after a sync, fetching at most once per 60 s. It is a best-effort guard: a check-vs-dispatch race is accepted (worktrees are pinned to the tested SHA, so an executor never starts from an untested commit; worst case is pre-#51 behavior). Red blocks all dispatch and emits `main.red` (on status transitions; see D-98); a `factory.db`-only SHA reuses the previous result.
- Consequences: State commits and merges wait in the queue while main is tested. Red main stays red until someone pushes a fix; per-item `test_cmd` is not checked. Only dispatch is gated; a run already in flight finishes.

### D-47 Main-health fetch interval on a monotonic clock
- Context: #51 throttled origin fetches with `Date.now()`. A wall-clock step (NTP correction, manual change) could fire the 60 s throttle early or hold it for far longer.
- Decision: The interval uses `performance.now()`, injectable as `EngineDeps.clock`. Wall time (ISO) is kept only for `checked_at`.
- Consequences: Throttle timing ignores wall-clock changes. `checked_at` can still jump with the clock.
### D-48 Default test command installs deps and typechecks
- Context: The default test command was `npm test --prefix factory` only. Worktrees have no `node_modules`, so `tsc` never ran, and a TS2339 test bug reached main (#62, fixed in #70).
- Decision: `defaultTestCmd` is `npm ci --prefix factory --prefer-offline --no-audit --no-fund && npm test --prefix factory && npm run typecheck --prefix factory`. Each worktree and `.factory/main` installs its own devDeps, so a PR that changes `package.json` is tested against its own deps. `node_modules` is gitignored and survives the state commit's `clean -fd`.
- Consequences: `npm ci` runs only when the default command actually executes: a test node with no per-item `test_cmd`, or a main-health check of a newly tested SHA. Main-health reuses cached results for already-checked SHAs and state-only changes, so those run no `npm ci`. A per-item `test_cmd` replaces the whole command (no `npm ci`, `npm test`, or typecheck unless it spells them out). The UI build/typecheck is not in the default.

### D-49 Template registry keyed by `work_items.template`
- Context: The engine hard-coded `runChange`. D-09's template library needs dispatch by template, starting with the item's choice.
- Decision: `work_items.template` (TEXT NOT NULL DEFAULT `'change'`, no CHECK) names the template. `TEMPLATES` (`['change', 'plan'] as const` since D-50, plus `'learn'` since D-130) and `Template` in `types.ts` are the allowed set, validated in app code. The engine creates the run with `template: item.template` and launches `RUNNERS[run.template]`. `factory add --template` and `factory show` expose it.
- Consequences: Adding a template = extend `TEMPLATES` and `RUNNERS`; no migration. A run whose template has no own `RUNNERS` entry (inherited keys such as `toString` do not count) is logged and failed on launch or recovery in one transaction, following D-41: item → `ready` via `releaseItem` (`active`, or `blocked` behind an already decided gate; an open gate keeps it `blocked`), `ended_at` set, a retro whose `notes` is `unsupported template '<t>'`, then run → `failed` last, so it frees its slot instead of staying `running`. `runs.template` stays free text.

### D-50 Plan gate
- Context: sf8 needs a human checkpoint between a planner's proposal and the work items it creates; a bad split is cheap to reject before children exist and expensive after.
- Decision: A `plan` run ends at a `plan` gate whose recommendation is the full proposal as markdown. Approve creates every child (`ready`, deps mapped) under the item, item → `ready`, run → `completed`, and retro in one transaction; reject cancels the run and readies the item. Both then remove the worktree and local branch best-effort (a failure is logged, never fails the run; a leaked worktree/branch on failure or crash is accepted as cosmetic); nothing is pushed. `override` does not apply. Re-planning is a new attempt whose prompt carries all earlier gate notes on the item (`listItemGates`). Shared run plumbing moved into `run-kit.ts` so both templates use one driver and one fail-fast path.
- Consequences: Proposals cannot be edited in the gate; the human rejects with a note and re-plans. Children are not queued automatically. A malformed plan fails the run (D-41) rather than opening a gate.

### D-51 One-level planning
- Context: A planner that emits a whole tree at once produces deep, speculative leaves that go stale before they run.
- Decision: A planner proposes only the item's direct children. A child that is itself too broad for one PR gets template `plan`, and is planned when it is started, with its ancestors' titles and bodies as context.
- Consequences: Each level gets its own plan gate and fresh code context. Deep trees cost one planner session per `plan` node.

### D-52 Plan cleanup after the outcome (amended by #73)
- Context: A removal that throws (e.g. permission denied) before the outcome transaction failed the run (D-41) and lost the human's decision: no children, run not cancelled, gate closed and not retryable.
- Decision: On a plan gate decision the outcome (children, item, run, retro) commits in one transaction first; then the worktree and local branch are removed best-effort. `removeWorktree` is idempotent: it tolerates an unknown path, removes a registered worktree whose dir is gone, and skips an absent branch.
- Consequences: A cleanup failure or a crash after the commit leaks the worktree/branch (cosmetic; no retry mechanism). A stop before the commit leaves the run `paused` behind its closed gate, so recovery finishes it; the transaction alone creates children, so they are never duplicated. The `change` template likewise cleans up after its merge/reject commit.

### D-53 Per-tier item cap; approval grants one tier cap above the spend at the gate
- Context: #68: one heavy (opus) session cost $4.00 against the single $2 `caps.itemCostUsd`, so the gate opened before review; spend ($4.0009) already exceeded cap × 2, so approving opened a second gate immediately. `caps.sessionCostUsd` ($5) above the item cap made every heavy item gate before review.
- Decision: `caps.itemCostUsd` is a map `{heavy: 8, standard: 3, light: 1}` that replaces the number; the gate uses the item's tier (null → standard). The effective cap is `spend at the latest approved cost gate + tier cap` (no approval: the tier cap). The spend at a gate is parsed from its question (`has spent $<x> (cap`), which already carries it exactly (whole micro-dollars), so no schema change. Comparison is in whole micro-dollars and the tier cap counts as at least 1 micro-dollar, so an accepted sub-micro-dollar cap (e.g. `1e-7`) still gives strictly positive headroom: approval always lets one more session start instead of reopening the gate on the same rounded spend.
- Consequences: An approval always lets the next session start, whatever the overshoot; it stops being a fixed multiple of the cap. The question wording is now load-bearing (`costGateSpend` throws on an unreadable one). A tier cap below $0.000001 behaves as $0.000001. Per-session caps by tier remain out of scope.

### D-54 UI gate decisions behind a mutation guard
- Context: #80: gates could only be decided from the CLI, so the UI was a place to see a pending gate but not act on it. A browser that can POST to `127.0.0.1` can also be driven by any web page the user visits (a cross-site form or `fetch` with `text/plain` needs no CORS preflight), so enabling UI mutations without a guard would allow drive-by approval.
- Decision: The gate card (`/gates`, `/runs/:id`) shows a note box with Approve and Reject (inline confirmation), plus Override on `failure` gates at `review` or `test` (not cost gates: `isCostGate`; the daemon refuses it); the CLI commands stay in a collapsed disclosure. It posts to the existing decision endpoint, shows the server's error message inline, and updates through the existing SSE refetch. The daemon rejects every `POST`/`PATCH`/`DELETE` request (the guard runs before path dispatch, so it covers every path, not just `/api`) unless `Content-Type` is `application/json` (415 `unsupported_media_type`) and, when an `Origin` header is present, it equals `http://127.0.0.1:<port>` or `http://localhost:<port>` for the daemon's own port, built with `new URL(...).origin` (port 80 is omitted, as browsers do) (403 `forbidden_origin`). Requests without `Origin` (the CLI, harness) pass.
- Consequences: Any local process without a browser can still call the API (single-user localhost, D-02). A page served from another local port is refused. Clients must send JSON content-type even on bodiless `DELETE`. Gate options, artifacts, approver kinds, plan editing in the gate, and other UI mutations stay out of scope.

### D-55 UI elevation surfaces and HMI status palette
- Context: The UI was white-on-white with many status hues, so nothing stood out.
- Decision: Four elevation tokens (`surface-sunken`, `surface`, `surface-raised`, `surface-overlay`) with a grey canvas; `Stack`/`Inline`/`Surface` primitives on a fixed spacing scale; status colors follow HP-HMI: grey normal, blue-grey in progress, amber needs a human (`blocked`, `paused`, open gate), red abnormal (`failed`, red `main`, shown in the header as a labeled indicator because it blocks dispatch). Details in [ui-design.md](ui-design.md).
- Consequences: `blocked` changes from red to amber. `--card` maps to `surface-raised`, `--popover` to `surface-overlay`. Light `--destructive` darkens to red-700 so API error text meets AA on the grey canvas. The UI now reads `GET /api/health` (refetched on `main.red`/`main.green`).

### D-56 The daemon runs against any git repo
- Context: #76: the factory assumed its target repo contained `factory/` and `skills/`.
- Decision: The daemon can run against any git repo; the factory package location is independent of the target repo. `uiDir` resolves from the package (`ui/dist`), `touches_factory` is `git diff --quiet origin/main...HEAD -- ':(literal)<package dir relative to the repo root>'` (exit 1 = touched; the whole diff when the package is the repo root; false when outside), and the architecture doc path is the `architectureDoc` config key (default `docs/factory/architecture.md`, `null` to omit). `factory import` still reads the prd skill from the factory checkout.
- Consequences: `defaultTestCmd` still assumes `--prefix factory`; a target repo without it must set its own. No `factory init`. Advisory: `npm run daemon --prefix factory` works only inside a checkout that contains the package (otherwise run the CLI from the factory checkout with the target repo as cwd); the target repo needs `origin/main`, a GitHub remote (the forge uses `gh`), and its own `.gitignore` entries for `.factory/main/`, `.factory/live/`, `.factory/worktrees/`, `.factory/sessions/` and `.factory/artifacts/`.
### D-57 `closed_at` column; opened is `created_at`
- Context: `updated_at` moves on every edit, so it cannot say when an item finished. Items had no close time.
- Decision: `work_items.closed_at` (migration v4) is set to now when an item enters `done` or `cancelled`: in `insertItem`'s `INSERT` for single and batch creation with a closed initial status, and in `transitionItem`'s status CAS for every real transition into a closed status, including engine roll-up and a `done`↔`cancelled` move (which re-stamps it). Only a transition from a closed status to a non-closed status clears it; a same-status write keeps it. The v4 backfill fills existing closed rows from the latest `item.updated` event that moved the item into its current status (`data.status` equals it and `data.from` differs), else `updated_at`. No opened column: `created_at` is the opened time.
- Consequences: `updated_at` is a close-time fallback only inside the v4 backfill, for closed rows with no such event (e.g. pre-v4 rows); rows created or transitioned after v4 never use it. Same-status events are not closes, so the backfill ignores them. Roll-up `closed_at` is asserted by the container roll-up test in `engine.test.ts`; `store.test.ts` covers transitions and creation. Other timestamps are out of scope.

### D-58 Mermaid diagrams in markdown, lazy-loaded
- Context: Plans that change data flow or architecture are easier to review as a diagram than as prose. The planner's diagram reaches the UI in the plan gate's recommendation. The shared `Markdown` component (`components/markdown.tsx`) also renders item bodies, so a diagram there renders the same way.
- Decision: `components/markdown.tsx` renders fenced `mermaid` flowcharts (`flowchart`, `flowchart-v2`, `flowchart-elk`) with `mermaid` (`securityLevel: 'strict'`; theme follows the `dark` class and cannot be overridden by a diagram's frontmatter), loaded with `import('mermaid')` so it is its own chunk and stays out of the main bundle. Other diagram types stay plain code. Mermaid's internal `error` type (what it draws for unrecognized input) counts as a failure. Sources over Mermaid's `maxTextSize` are rejected up front (Mermaid would otherwise draw its own error diagram). A parse or render failure shows the source block with the fixed note `Diagram could not be rendered; showing source.`; Mermaid's error text is never shown, since it can echo the whole source. Raw HTML stays escaped (no rehype-raw). The planner prompt asks for a flowchart when a plan changes data flow or architecture. Only plan-gate recommendations render through the shared `Markdown` renderer; merge and failure gate recommendations stay plain text (`gate-card.tsx`).
- Consequences: Diagram rendering needs the browser; the planner's JSON carries the diagram as an escaped string. Other diagram types and diagram editing are out of scope.

### D-59 Item brief and previous proposal in re-plans
- Context: Planning is iterative across sessions, but a re-plan started from the item body and bare gate notes, and a human resuming in a harness had to reassemble state from several endpoints.
- Decision: `renderBrief` builds one markdown document from the store (no new state); `GET /api/items/:id/brief` serves it and `factory brief <id>` prints it. The planner prompt gets the most recent earlier proposal and its gate decision/note (`lastProposal`), latest only. D-50 semantics are untouched.
- Consequences: No transcript storage or model summaries; the brief is derived on demand, so it never goes stale. A plan node that failed before completing contributes no proposal. Free text in the brief (item body, gate notes, the proposal) is rendered as a fenced block (D-103), so an unclosed code fence in any of them cannot swallow later sections.

### D-60 Personal (uncommitted) factory database (amends D-04, D-30)
- Context: D-04 commits the DB to `main`; a user who wants the factory's history private, or who has several clones, cannot opt out.
- Decision: `git.commitState` (boolean, default `true`). When `false`, the state committer is a no-op (no commit, no push on milestone, merge or shutdown flushes); no new snapshot is written, so the only up-to-date copy of the DB is `.factory/live/factory.db`. A snapshot already tracked on `origin/main` stays tracked and in Git history (and checked out in `.factory/main`); it just goes stale. Startup seeds the live DB from the user's checkout `.factory/factory.db` when `live/factory.db` is missing (the committed→personal migration path). If both are missing but `origin/main` tracks the snapshot, startup refuses with a "pull first" message instead of creating an empty DB. `.factory/main` is still maintained.
- Consequences: The live DB is the only up-to-date copy: back it up yourself (no backup is provided). Adding `.factory/factory.db` to `.gitignore` is the user's job; it only keeps a stray copy from being committed by hand and does not untrack an already tracked file (`git rm --cached`) or purge history. Learn proposals and their gate decisions are DB rows and follow this setting; only the personal learnings file is per-user regardless (D-130b). D-04's "source of truth shared by clones" and D-30's cadence apply only when `commitState` is `true`.

### D-61 Run page graph and trace without extra layout dependencies
- Context: the run page needs the workflow DAG and per-node timing; a graph library normally brings a layout engine.
- Decision: `@xyflow/react` renders the graph; layout is our own longest-path layering (back edges ignored, drawn dashed). Template graphs are static in `lib/templates.ts`, mirroring sections 5 and 5a. The shadcn registry has no trace component, so `Trace` is a hand-built waterfall. Status is always text (a badge in the trace, a label in each graph node), never color alone; below `lg` trace rows stack so model and iteration stay visible at 320px, and model IDs wrap in their cell rather than clip; the graph keeps node text at about 1x and scrolls inside its own region on narrow screens; node output scrolls locally.
- Consequences: a changed template must be updated in `lib/templates.ts` too; an unknown template shows no graph.

### D-62 Work-item list filters, parents switch and sort
- Context: The list had single-value type/status selects and no way to order by time.
- Decision: `type` and `status` are array search params (a legacy `?status=ready` still parses as `['ready']`); `parents` (default on) keeps ancestors of matches visible, muted; `sort` (`id`|`opened`|`closed`|`updated`, default `id`) and `dir` order siblings at every depth. Opened is `created_at`; Closed is `closed_at` from `GET /api/items`, null last. With `parents` off, a match whose parent is hidden attaches to its nearest shown ancestor, else the root.
- Consequences: Filtering and sorting are client-side over the full list; server-side filtering is out of scope.

### D-63 Project keys are per-project labels (amends D-26)
- Context: Items from different efforts share one integer sequence, so a number says nothing about what it belongs to. JIRA-style keys were rejected in D-26 as the identity.
- Decision: `projects(key, name, description, last_seq)` (migration v5) and `work_items.project_key`/`project_seq`. `KEY-n` is a label only: `project_seq` is the project's `last_seq` + 1, bumped in the creating transaction, so keys are never reused (after `FAC-1` moves out of an otherwise empty project the next item is `FAC-2`; a `COALESCE(MAX(project_seq), 0) + 1` rule, as first specified, would reissue `FAC-1` and was dropped); a child without a project inherits its parent's; moving an item assigns the next seq in the target project; null clears both. Keys match `^[A-Z][A-Z0-9]{1,9}$`, checked in app code.
- Consequences: Ids, API paths, branches (`factory/<id>-<attempt>`) and PR titles (`#<id> <title>`) are unchanged. `factory status` and `show` print `KEY-n` beside `#id`. A project's labels can have gaps where items moved away. Renaming or deleting projects, UI and JIRA sync are out of scope.

### D-85 Item body is one Markdown document with a wrapped acceptance-criteria section
- Context: Splitting the body into two Markdown strings broke anything that resolves across the split (reference link definitions with their escapes, GFM footnotes, duplicate footnote anchors), and a regex split matched inside fenced code.
- Decision: The item page renders `item.body` as one document. `remarkDoneWhen` (`ui/src/lib/done-when.ts`, passed only by the item page) finds the first root-level marker: a depth-2 heading whose text is `Done when` (any case), or a paragraph whose first child is bold text `Done when:`. It wraps that block and every later root-level block in a `section` on the `surface` token (distinct from the sunken canvas). Nested blocks (lists, quotes, footnote definitions) and code are never markers. With no marker it appends a section saying `No acceptance criteria stated`.
- Consequences: One parse, so definitions, escapes and footnotes behave exactly as in an unsplit body, and footnote anchors stay unique. The description and criteria are not separate Surfaces. A marker nested in a list or blockquote is ordinary description text. The plugin has no dependencies beyond the `react-markdown` pipeline; its test renders with `react-markdown` and runs in `build:ui` (`npm --prefix ui test`).

### D-101 Decision ids name their work item
- Context: Parallel items branched from the same `main` and each picked the next number, so every decision log merge after the first conflicted in this doc and needed a renumber.
- Decision: New entries are `D-<item id>` (`D-<item id>a`, `D-<item id>b` for several); `prompts/executor.md` renders the item's own id. Existing D-01…D-63 are unchanged.
- Consequences: Every open item's id is above 63, so new ids cannot collide with existing entries, and no entry needs renumbering. Parallel branches can still conflict where they append entries. No tool or lint enforces the scheme.

### D-98 Main-health events on status transitions, cache hits included
- Context: Main health cached one result per SHA and emitted `main.red` only when a red result was first cached for a SHA (a fresh test, or a `factory.db`-only SHA inheriting a red result). Main going red A → green B → red A reused A's cached result, so SSE clients never learned dispatch was blocked again.
- Decision: `main.red` fires on each transition from green or unknown to red, `main.green` on each red → green; both are emitted from the cached result too. No event when the status is unchanged, so a different red SHA (e.g. a `factory.db`-only commit) is silent; `GET /api/health` carries the current SHA. Cache policy and re-running tests on cached SHAs are unchanged.
- Consequences: A red→red SHA change no longer emits `main.red`; a client that needs the new SHA must refetch `/api/health` on the next event or poll. Amends the event wording in D-46.

### D-105 Reviewer scope and severity rules; executor checks every finding
- Context: Runs 28-33: round-2 blockers were out of scope for the item, doc wording, or "merge origin/main", so rework rounds were spent on things the executor could not or should not fix.
- Decision: `prompts/reviewer.md` states: (1) blocking is a correctness, security, data-loss, or spec-violation problem in code or docs the diff adds or changes, fixable within the item's scope; (2) out-of-scope problems are advisory with text starting `Follow-up: `; (3) only when `architectureDoc` is non-null (the rule is omitted from the prompt otherwise), a statement in that doc that the diff makes false (behavior, interface, data model, or a decision the diff changes) is blocking, while wording that is imprecise or incomplete but not false, docs about unchanged behavior, and backlog or module-map polish are advisory; (4) being behind `origin/main`, decision numbers or other text taken on main since the cut, and merge conflicts are not findings; (5) [superseded by D-151: the reviewer reports every unmet criterion in one round, one finding per root cause] the reviewer reports every blocking problem in one round, one finding per root cause. `prompts/executor.md` rework requires going through each finding and each human-notes instruction before committing, with one commit-message line per item saying what changed or why it is obsolete.
- Consequences: Out-of-scope problems reach the human as `Follow-up:` advisories in the PR, and the human files them as items; none are created automatically. D-44 still holds for false doc statements. D-42 still holds: stored verdicts are not re-evaluated. The verdict schema and severity values are unchanged.

### D-106 Later review rounds verify previous findings and the rework diff only
- Context: Runs 28-33 raised new blockers every round because the reviewer had no memory of earlier rounds, and advisories became blockers.
- Decision: the `review` node passes the latest earlier completed review's findings (numbered, with severities) and `git diff <pre_sha>..HEAD` to the reviewer when that review's output has a `pre_sha` and the run's first completed review has the `rules` marker (see Consequences); the earlier review is chosen by `iteration < current`, so a row re-run after a restart still finds it. The first review and legacy rows without `pre_sha` get neither. `prompts/reviewer.md` then states: (a) check each previous blocking finding against the current code and the human notes, and re-raise an unresolved one as blocking citing its number; (b) a new blocking finding only for a defect introduced by the changes since that review, or an unmet human-note instruction, which is blocking even when the gap predates those changes; (c) anything else newly noticed is advisory, including a problem that would have been blocking in the first round; (d) a previous advisory stays advisory. The full `origin/main...HEAD` diff stays in the prompt as context.
- Consequences: A real bug first noticed in round 2+ reaches the human as an advisory at the merge gate. The rules live in the prompt, not in code: nothing checks that blocking findings cite a number, and `parseVerdict` is unchanged. D-42 is unaffected: persisted verdicts are not re-evaluated, and a run in flight at the upgrade finishes under the rules it started with. Each review written by this version records `rules: "D-106"` in its output, and later rounds get the previous-round section only when the run's first completed review carries that marker, so a run whose first review predates this change keeps the first-round prompt for all its reviews.

### D-128 Per-user settings live in a gitignored overlay
- Context: Some settings (port, models, caps, `git.commitState`) are per person; the committed `config.json` is per repo and shared by every clone.
- Decision: `.factory/config.local.json` overlays `config.json` (merge order in section 5, Budgets). `.factory/.gitignore` ignores `*.local.*`, and `main.ts` refuses to start if the local entry exists (checked with `lstat`, so a dangling symlink counts) and `git check-ignore -q`, run at the repo root, reports it unignored (`unignoredLocalConfig` in `paths.ts`). The check passes only if the file is untracked and an ignore rule matches it (`.factory/.gitignore`, `.git/info/exclude`, or global excludes) that no higher-priority `!` rule negates; one refusal message serves every failure: it tells the user to add `*.local.*` to `.factory/.gitignore` (or fix a negating rule) and, if the file is already tracked or staged, to run `git rm --cached` first; it does not distinguish the cases. A dangling `config.local.json` symlink is also a load error naming the overlay path (`loadConfig`), never silently treated as absent, so a personal `git.commitState: false` cannot be dropped.
- Consequences: No new keys. The startup check catches an unignored file when the daemon starts; it does not stop a later `git add -f` or an ignore rule removed after startup. A repo with no effective rule for the file must add one (the shipped rule is `*.local.*` in `.factory/.gitignore`) before using the overlay.

### D-88 Running tab reuses the run-page graph; `main.green` on the first green check
- Context: the Running tab needs a live workflow graph per active run and the main-health state. `main.green` fired only on red→green (D-98), so the first green check did not itself trigger a refetch for a page that loaded `main: null` (unchecked).
- Decision: the tab renders the run page's `FlowGraph` with `compact` (shorter boxes, smaller gaps and canvas padding; box width, text size, textual statuses and local horizontal scroll unchanged) and `workflowNodes` (`lib/templates.ts`), one `Surface` per run, fed by `GET /api/runs/active`. Each open-gate link targets `/runs/$id#gate-<id>` (the gate card on its run page, so the link resolves even past the 100-gate cap of `/api/gates`). The engine also publishes `main.green` on the first green check (unknown → green), extending D-98's transitions.
- Consequences: `main.green` now means "main is known green", not only a recovery; consumers that care about recovery must track the previous state themselves.

### D-112 Gate artifacts: gitignored content-addressed store
- Context: Humans decide gates better with a screenshot, recording, mockup or diagram than with prose, and an agent has nowhere to put one.
- Decision: Artifacts live in `.factory/artifacts/` (gitignored): `blobs/<sha256>` and a per-run staging dir `runs/<run_id>/` the agent writes into (path passed as `artifacts_dir` to the executor and planner prompts). When a template opens a gate, `ingest` (`artifacts.ts`) copies the staging dir's top-level regular files (checked with `lstat`; symlinks and directories skipped, a symlinked staging dir refused, and likewise a symlinked store root (`.factory/artifacts`), `runs` or `blobs` directory: each operation checks only the paths it uses, with `lstat`, and refuses to read, write or delete through a symlink present at check time: staging (creating the dir before a session, writing `changes.diff`) and cleanup check the store root and `runs`; ingest checks the store root, `blobs` and `runs`; serving checks the store root and `blobs`; the check and the later use are separate operations and `O_NOFOLLOW` covers only the final file, so a managed directory replaced by a symlink in between is not defended against (the store is owned by the daemon's user on a single-user workstation, D-02); an unreadable or vanished staging dir yields a skip notice or nothing instead of failing the gate; each file is opened with `O_NOFOLLOW`, validated on the open fd and read at most its `fstat` size) into the blob store via an exclusively created random-named temp file + rename (the temp file is removed if publication fails); an existing blob is reused only if it reads back byte-identical, otherwise (truncated, altered, unreadable, a symlink) it is replaced by the rename, and a directory at the hash path is skipped (`blob path is a directory`) and left untouched, and `openGate` inserts `gate_artifacts` rows (migration v6) in the gate's transaction. Rules: names `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`; extension allowlist (png, jpg/jpeg, gif, webp, svg, mp4, webm, html, md, mmd, diff/patch, txt) mapped to a fixed MIME; at most 20 MiB per file, 50 files and 100 MiB per gate. `GET /api/artifacts/:id` reads only `blobs/<sha256>` (sha validated as 64 lowercase hex) and answers with the stored MIME, `nosniff`, `inline` disposition, an immutable private cache and a CSP `sandbox` (HTML may run inline scripts but cannot load external subresources (the CSP does not stop the document navigating itself); everything else gets no scripts). Unknown id and a missing blob are 404; the latter says `artifact not on this clone`, including when the store root is not a directory (ENOTDIR). The blob is opened with `O_NOFOLLOW` and must be a regular file (a hash-named symlink is a 404; a blob that is missing when opened is a 404, while one unlinked after the open still finishes the response).
- Consequences: Not committed because binaries would bloat history, the plan template pushes no branch or PR (D-50) so there is nothing to carry them, and artifacts must outlive worktree removal. The state committer (`state-commit.ts`, default mode) still snapshots and pushes the DB at gate milestones, so `gate_artifacts` rows are published with it, but it never publishes blob bytes (personal mode, D-60, publishes nothing). A clone without the blob shows the row but cannot serve it. Blobs are never garbage-collected (only `runs/<run_id>` is removed, by plan cleanup, `finalize` and `merge_reject`); a sweep of unreferenced blobs is the upgrade path. No HTTP Range requests: browsers can still seek within the portions of a recording they have already buffered, but the endpoint cannot fetch unbuffered portions on demand. UI rendering, options and approvers are separate work.

### D-103 Brief escapes titles and fences every free-text field
- Context: #91's review showed one unclosed code fence, or a CR-only line break, in an item title, retro note or retro finding turned the rest of `GET /api/items/:id/brief` into a code block. Titles and retro fields were also interpolated unquoted.
- Decision: `renderBrief` renders each title on one line with line breaks turned into spaces and Markdown inline syntax, `#` included, backslash-escaped. It fences the item body, gate notes, the proposal, retro notes and each retro finding as literal code blocks. The fence is one backtick longer than the longest backtick run in the text (minimum three), so no line of the text can close it, and reference definitions in it are not parsed. CRLF and bare CR are normalized to LF first; other whitespace is kept. Each block is built as one string.
- Consequences: Sections, endpoint and included data are unchanged. Free text shows as typed, so a proposal's Markdown markup (bold, lists) appears literally. Retro findings are fenced blocks rather than `- ` list items, and retro notes sit under a `notes:` label on its own line; an empty note renders `notes: -` on that line instead of a fence. Escaping is render-only, so stored titles are not altered. Brief tests parse the output with `markdown-it` (a devDependency) and assert the top-level sections.

### D-151 Done when is the stopping condition for builder and reviewer
- Context: "No blocking problem found" as the definition of done had no end: the reviewer's open-ended "correctness" check found something new each round, and "address every finding" turned each into a requirement beyond the spec (#108: 19 reviews, 9 human retries; #95: 12 reviews; #129: 7; #128: 6). The findings were mostly hardening the spec never asked for.
- Decision: `prompts/reviewer.md` checks the accepted spec: each Do item and Done when criterion is recorded met or unmet with evidence (a PRD-imported task's Acceptance Criteria count as Done when), then existing behaviour or tests and Out of scope are checked. `blocking` is exactly: a Do item not done, a Done when criterion unmet, existing behaviour or tests broken, or a security or data-loss defect added on a path real use reaches. Everything else is `advisory` and reaches the human at the merge gate. The architecture-doc rule and the behind-`origin/main` rule are unchanged; the "Check correctness" catch-all is removed. `prompts/executor.md` rework treats Done when as the stopping condition: it fixes the cited unmet criteria and answers a finding that asks for work beyond Do / Done when (in the same component or not) in the commit message instead of implementing it. If the diff itself broke existing behaviour or tests, or added a security or data-loss defect on a path real use reaches, the builder removes or narrows the offending change rather than adding work to the item.
- Consequences: Supersedes the blocking definition in D-105 (1) and the report-every-blocking-problem instruction in D-105 (5), which becomes report every unmet criterion; D-105's other rules stand. A change the diff itself makes that Out of scope forbids is blocking (the item is not done as specified); a regression or a security or data-loss defect the diff causes is blocking whatever the fix touches and even when the defect sits in code the diff does not touch, as when the diff exposes an unchanged helper on a real-use path (the offending change is narrowed or removed); only a problem the diff did not cause stays a `Follow-up:` advisory. Engine behaviour (`nextStep`, `maxReviewRounds`, gate thresholds, repeat detection) is unchanged; if the 2-round gate still fires often, that is a separate item. Robustness findings outside the spec reach the human as advisories rather than rework. A reviewer can still label a finding blocking wrongly; no code checks it. Stored verdicts are not re-evaluated (D-42).

### D-78 Repo CI and CodeQL are informational
- Context: #78 added CI and CodeQL workflows. The factory's merge gate is already the human's (D-07), and `factory: state` commits must not trigger CI.
- Decision: `ci.yml` (PRs and pushes to `main`, `paths-ignore: .factory/**`) and `codeql.yml` (`javascript-typescript`, PRs, pushes to `main`, weekly) run on the repo. The daemon reads `statusCheckRollup` only as a count and never waits for or gates on it.
- Consequences: Required status checks must stay off in branch protection, or `gh pr merge` fails. A red check is visible on the PR at the merge gate but does not block the daemon.

### D-95 `watch` and `wait` are SSE clients with a seq-first snapshot
- Context: Agent sessions and terminal harnesses cannot see factory progress; only the served UI follows `/events`.
- Decision: `factory watch` and `factory wait` read `/events` with Node `fetch` streaming (`Client.follow` in `cli/client.ts`), no new endpoint or dependency. Both first read the latest event seq (single-event probes of `/api/events?after=N&limit=1`, galloping up then bisecting, so no history is downloaded), then snapshot the scope (the ids plus descendants through `GET /api/items/:id`), then follow from that seq, so nothing between the seq read and the stream is missed. `wait` checks each item's runs for an open gate as that item's detail arrives during the snapshot, so a gate open on the root is reported (3) without waiting on, or failing with, the requests for the rest of the tree; it then checks all known runs again (a replay needs lookups of unrelated items, which must not delay a gate that is already open). The snapshot reads are not atomic, so at startup it then admits the events since that seq (`GET /api/events?after=`, through the same scope check, which adds runs created meanwhile) and re-reads every run in scope for an open gate. The replay runs to a fixed watermark: each pass reads the log's head first (the same probes), then admits every event up to it in pages of 50 (a page of 1000 events with near-1 MiB bodies would exceed Node's string limit), so unrelated writes arriving meanwhile cannot extend a pass, and no event older than the watermark is skipped before a result (entries of the last page past the watermark are not admitted: the next pass or the stream has them) (a run created and a gate opened on the root after thousands of unrelated events are found). A pass re-reads every run in scope for an open gate only if it is pending; two things set that: an in-scope `gate.opened`, or the first terminal item event (`item.updated`/`item.created` with status `done`/`cancelled`) among the events admitted. Events that land during the gate reads are admitted by the next pass, which runs only if one of those two triggers occurred. Once the stream is followed there is no replay: each live in-scope `gate.opened` starts its own read of the run it names, and the first terminal item event starts one read of every known run before a finished result is reported. Every such read is a separate task that retries (`retryTransient`) while the stream keeps being consumed, and the first result wins and ends the stream, so a request that keeps failing (a closed gate's run answering 503, `/api/events` down after a live `done`) cannot hide a later gate or a finished item that another read or frame produces; the failing read only holds back the result that depends on it (a finished item still waits for every known run to be read). A gate that is read open is reported at once. A gate in scope wins over a finished item: that pass also runs before a finished result is accepted from the snapshot, the replay or a live `item.updated`, so a child finishing and a root gate opening in one transaction (terminal event first) still exits 3. Only `item.created` places a new item: by its frame's own `parent_id` (an unrelated root needs no lookup), then by walking unresolved ancestors up through `GET /api/items/:id` (cached; a `parent_id` cycle that never reaches a watched root is out of scope), not by assuming a parent's `item.created` arrives first. Any other event of an item that was never placed (the startup snapshot covers the existing descendants, and a new one has its creation frame first) is out of scope with no lookup (`createItemsBatch` emits in input order, so a grandchild can precede its parent). A creation is placed at once, with no request, when its frame's `parent_id` is null or names an already placed item (the usual case). Otherwise (its parent is not placed yet: an unrelated item under an unwatched parent, or a batch's grandchild before its parent) its events are held and the ancestor walk runs in a background task (`retryTransient`), so no lookup, however slow or failing, delays an event already known to be in scope, and any number of stalled lookups run concurrently instead of one after another (earlier revisions looked up inline, first without a deadline, then with a 2 s one per creation; both let stalled lookups add up and `wait` exit 4 with a gate open). A held item is also placed, without waiting for its own lookup, as soon as the parent named in its creation frame is placed (a batch may emit a grandchild, then its parent, then a sibling): its held events are released then, and `wait` takes the released events into account before it accepts any result, so a sibling finishing cannot win over a released gate. `watch --activity` holds the activity of a run whose `run.created` is held and emits it with the release; activity of runs that turn out to be out of scope is dropped. Held events found in scope come out later, flagged late, possibly after newer events: `watch` output can then be out of seq order for those events, and `wait` handles them whatever its stream position. `wait` can answer before a held event is placed, so a gate on an item whose ancestry stayed unresolvable until then is not seen. `run.created` for an item in scope adds the run. A dropped connection or 5xx reconnects after 500 ms with `?after=<last seq>`; frames at or below the last seq are dropped client-side, so sequenced (persisted) events arrive without duplicates or gaps, but `activity` frames carry no seq and are never persisted or replayed, so `--activity` output omits activity emitted while `watch` was disconnected; a permanent 4xx on `/events` is an `ApiError` (exit 1). `wait` snapshots every scoped run through `GET /api/runs/:id` (not `GET /api/gates?open=1`: that open-only query is uncapped since D-96, while the default gate listing stays capped at 100): an open gate in scope returns 3 at once, even when an item is already finished, because finishing an item does not close its gates. Else the first item in the subtree (root first) that is `done` (exit 0) or `cancelled` (5) ends the wait, in the snapshot and on `item.updated` / `item.created` in the stream; a descendant finishing therefore ends the wait while the root is still active. The stream also ends it on `gate.opened` (3), but only after rereading the run it names through `GET /api/runs/:id`: the lookup is by run, so it reports (with recommendation and PR URL) any gate open on that run, not necessarily the one the event named; if the run has no open gate by then (another client decided it), nothing is reported and `wait` keeps waiting. Exit 3 therefore means a gate was open at lookup time, in the snapshot or in the stream, never merely that `gate.opened` was seen. `--timeout` exits 4 and is rejected (64) above 2147483 s, the longest Node timer; the abort signal reaches every request, so a stalled request cannot outlive it. `watch` prints one physical line per event (line breaks and control characters are escaped; `--json` keeps the raw values); SIGINT exits 0. Before a finished item is reported, `wait` re-reads the runs of every placed item (`GET /api/items/:id`) and checks their gates, because a `run.created` can trail the terminal event of the transaction that also opened its gate. A `--port` above 65535 is a usage error (64): exit 2 is reserved for transport failures. Before `wait` reports a finished item it re-reads the whole subtree (runs and children, adding children whose creation frames have not arrived), so a gate opened on a child created in the same transaction as the terminal event still wins; the result is chosen once (a gate or finished report beats a failed background read that raced it) and printed after the stream ends.
- Consequences: the startup requests (latest seq, scope snapshot, snapshot gate reads) do not retry: a daemon that is down at start, or that disappears during them, is exit 2 (or 1 on an API error). After startup, the SSE loop and the in-stream lookups (item ancestry, run gates; `retryTransient` in `cli/client.ts`: unreachable daemon or 5xx, every 500 ms) retry in background tasks (item ancestry, above; run gates), each holding its own event or result until its lookup succeeds, so a restart mid-lookup loses nothing and the stream is read meanwhile; `watch` stops reading frames while stdout is backed up (it awaits `drain`; Ctrl-C interrupts that wait), so it does not queue live output or a reconnect replay while stdout is slow (it stops reading the socket). One exception: while an item's ancestry is unresolved, the scoped reader keeps that item's persisted frames, and the activity of its runs, in memory (`held`, then `ready` once released) whatever the state of stdout, until the lookup succeeds or the command ends. Memory is bounded only by that item's traffic during the lookup, so a daemon that stays down while a busy unplaced item streams (or many such items) grows the CLI's memory without limit, and a released burst is written to stdout only as fast as the reader drains it. Ctrl-C makes `watch` return 0 and the entry point `process.exit(0)`, because an unflushed stdout write to a full pipe with an idle reader would otherwise keep the process alive; that write is dropped. The daemon's replay loop ignores `res.write()` backpressure and queues frames on its side; that is unchanged here. `watch` retries until Ctrl-C and `wait` until its `--timeout` (without one, forever). A 4xx on a lookup is an `ApiError` (exit 1). Transport failures are classified once in `createClient`: a refused or reset connection and a drop before headers become `DaemonUnreachableError` for every request, and so does a drop or truncation mid-body of a successful `GET`, which needs its body (exit 2 at startup, retried in-stream); only an abort propagates unchanged. A mutation (`POST`, `PATCH`, `DELETE`) whose headers arrived keeps its HTTP status when the body is lost: the daemon has already answered, so `approve`, `undep` and the like still report success on a 2xx (the parsed body is then `null`), as before this change. Finding the latest seq takes about 2·log2(head) single-event requests (midpoints use Number arithmetic: seqs may pass 2^31); a `last_seq` field on an existing endpoint is the cheaper upgrade path. A gate opened and closed within one reconnect gap is not reported by `wait`. A group with an already finished child makes `wait <group>` return 0 or 5 at once, unless a gate is open in scope: a finished child never takes precedence over an open gate (3 wins), including a gate that opened while the snapshot was being read, which `wait` finds by admitting the events up to a watermark before it answers; use the leaf id to wait on one item.

### D-96 `watch --report-status` reports scope status to herdr

Context: herdr lists agents by the OSC 7501 status the terminal reports (payload format from omp's emitter, `packages/coding-agent/src/utils/run-status.ts`). The factory runs in a terminal, so it can show there. Work item 96.

Decision: `watch --report-status` derives one state from a fresh snapshot per event (`/api/health`, `/api/items`, `/api/runs`, `/api/gates?open=1`, which lists every open gate) and writes `state=<s>:app=factory` only when it changes. A scoped watch (`watch <id>`) also refreshes on `main.red` and `main.green`, which carry no item and print nothing. The last known main health is kept while `/api/health` answers `main: null` (a restarted daemon before its first check), so a red main stays `error` until `main.green`; while health is unknown, the persisted `main.red`/`main.green` event itself sets that last known state, so a `main.green` replayed after a daemon restart clears the error even though `/api/health` still answers `main: null`. A known health answer always wins over an event. Precedence: blocked (an open gate on a run in scope) > error (main red) > working (active run in scope) > done (every in-scope item done; an empty scope is idle) > idle. The derivation is a pure function in `factory/src/cli/herdr-status.ts`. Writes happen only when `process.stdout.isTTY`; without a TTY the flag makes no requests.

Consequences: a failed snapshot retries through `retryTransient`, as `wait` does. Known ceiling: a cancelled item never reaches `done`. No `state=clear` is sent on exit; herdr clears the status when the shell returns to the foreground.

### D-129 Session profiles: skills as an instruction, profile text in the prompt
- Context: Skills, extensions, personas and personal learnings had no way into factory sessions; every session ran the same omp defaults.
- Decision: `sessions` profiles (section 5) select by node, item type and project. Skills are applied as an instruction line, not through omp's `--skills`, which only filters skill discovery and would hide every skill not listed. Extensions are `-e <path>`. The skill lines, persona files and `.factory/learnings.local.md` form one text placed ahead of the node's prompt. It is not sent as `--append-system-prompt`: that flag makes omp skip its own `APPEND_SYSTEM.md` discovery, and keeping that file would mean copying omp's discovery rules into the daemon. An earlier revision did that (first found among the cwd's and the user's config bases, by omp version, provider switches, profile and environment) and each review round found another case where the copy and omp disagreed. The committed and local `sessions` arrays are concatenated (committed first), the one key where local does not replace.
- Consequences: A skill is followed only if the model obeys the line; nothing enforces it. An empty path, a missing, unreadable or non-regular extension path (a filesystem preflight before omp spawns, since omp swallows a load failure and a review node would otherwise end as a `changes` verdict; a directory is not inspected, so a resource-only package passes), a missing append file, or an append file that is not a regular file (a named pipe is opened nonblocking and rejected, so it cannot hang before the session timeout) fails the node (D-41); a missing learnings file does not. Personas and learnings reach the model as prompt text, not system prompt, so they may carry less weight than omp's own appended guidance; omp's `APPEND_SYSTEM.md` handling is untouched by profiles on every omp version. The profile text is capped at 64 KiB and cut with a note. The profile names are logged on the node's first (transient, D-28) activity line and stored per node attempt in `node_runs.profiles` (schema v7), which is how a late subscriber or someone conducting a retro finds them; the automated retro does not consume the field. Profile names from the gitignored `config.local.json` are stored there too, so with `git.commitState: true` they reach Git history through the state commit: ignoring the local file keeps its contents private, not its profile names. Append files are read only up to the remaining budget, but every path is checked. Review quorum, writing learnings and `--tools` restriction are not covered.

### D-130a Learn routes: confidence, audience and targets decide; the human resolves the rest
_Amended by D-131: `routeOf` also takes the challenge verdict; `refute` → `skip` first, and the confidence tested for `low` is the lower of the proposer's and the challenger's._
- Context: A learner proposes changes of different reach: team conventions in committed files, one human's preferences, and guesses. Applying them all the same way either commits personal taste or hides team knowledge.
- Decision: `routeOf` (without a challenge, as for gates opened before D-131): `low` confidence → `ask`; audience `me` → `personal`; audience `team` with targets → `committed`; anything else → `ask`. The human overrides or resolves routes with note lines `route <n> committed|personal|skip` on the learn gate. The API refuses an approve that leaves an `ask` (400 `unresolved_route`), names an unknown proposal number, or commits a proposal without targets, before the gate closes.
- Consequences: A low-confidence proposal never takes effect by default. No gate options UI: the grammar lives in the note (gate options are #92). Typos in a route line are free text, so they surface as an unresolved `ask` only if the proposal needed resolving.

### D-130b Personal learnings go to a gitignored file; the record stays in the DB
- Context: Personal proposals must reach that human's sessions without being committed for everyone; D-129 already feeds `.factory/learnings.local.md` into every session.
- Decision: An approved `personal` proposal is appended to `<repo>/.factory/learnings.local.md`, one block per proposal between `<!-- factory-learning gate=<id> n=<n> -->` and `<!-- /factory-learning gate=<id> n=<n> -->`; a complete block is skipped, so relaunches do not duplicate one. The new content replaces the file by rename from a temp file in the same directory, so the write is all or nothing and no existing content is removed. The daemon refuses (fails the node) when `git check-ignore` says the file is not ignored, or when the file or `.factory` is a symlink or not a regular file. Because the file is replaced and not written through, a hard link from that path to another file (a tracked one, say) is broken instead of followed: the other file keeps its content. The proposals and the gate decision stay in the DB (`node_runs.output`, `gates`) and follow D-60 like any other row.
- Consequences: The file is the user's to edit or prune; the daemon only adds blocks. The replace keeps the file's permission bits but gives it a new inode, so other hard links to it stop following it. A `.factory` directory swapped for a symlink between the check and the rename is not defended against (single-user workstation, D-02). With `commitState: true` the proposal text of a personal learning is still published in the DB snapshot; only its application is private. The API does not check the ignore rule: in a target repo without it, an approve with a personal route closes the gate, then the `learn_gate` node fails and the run fails with the item back to `ready` and nothing written; add the rule and start a new learn run.

### D-130c No learning is applied without a gate
- Context: D-14 wants knowledge edits gated; a learner that writes files or creates queued work would bypass that.
- Decision: The learner session is read-only (planner containment). Only an approved `learn` gate writes: the personal file, and `ready` (not queued) `change` children for committed proposals, which go through the normal build, review and merge gates when the human starts them. Reject writes nothing.
- Consequences: A committed learning takes two human decisions (learn gate, then merge gate). Learn runs are started by hand; automatic learn runs are out of scope.

### D-131 A cross-family challenge precedes the learn gate; a refute defaults to skip
- Context: The learner proposes with one model's confidence and its own reading of the evidence. Nothing checked a proposal before the human saw it, so a wrong or overstated one looked as plausible as a good one (D-13 already separates builder and reviewer families for code).
- Decision: A `challenge` node between `propose` and `learn_gate` is required. A reviewer session at `roles.reviewer[<family of roles.executor.heavy>]` (a different family) tests every proposal against the digest and the code and returns `{n, verdict: support|weaken|refute, reasons, missing_evidence, confidence}` per proposal; `parseChallenge` demands exactly one verdict per number and an invalid output fails the run (D-41). The reviewer's family follows the proposer recorded on the `propose` row, not the current `executor.heavy`; a same-family reviewer is refused at startup and again before launch. The learner's digest is persisted in the `propose` output and reused for the challenge. A `refute` makes that proposal's default route `skip`; the effective confidence is the lower of the two sides, and if it is `low` and the route is not `skip`, the route is `ask`. A note line `route <n> …` still overrides. The gate shows the verdict, reasons, missing evidence and both confidences, and flags a proposal whose confidences differ.
- Consequences: One more session per learn run (cost-gated like `propose`). A refuted proposal is dropped unless the human says otherwise; a weakened or downgraded one is put to the human. One reviewer only: a quorum or personas at the gate are #92. A learn gate that was opened before D-131 has no challenge row: it keeps the D-130a routing (a gate approved but not yet applied is applied the same way), while a run with no gate yet runs the challenge before opening one. Proposals from before D-131 carry no digest and may not be from the model their row records, so with no gate they are regenerated (a new `propose` row, iteration + 1) before they are challenged; a `learn_gate` row interrupted before its gate opened is revived only after the challenge has completed.

### D-154 Three review rounds, a final review budget, doc-only findings advisory in later rounds
- Context: After D-106, five runs (70-74) were reviewed under the later-round rules with `maxReviewRounds` 2. One passed in two rounds. In the other four, round 2 raised no unrelated new blocker, but it re-raised earlier findings whose fix left a narrower variant, or flagged a regression from the rework; one run (#132) had a single blocker left, an architecture-doc paragraph. Each of the four opened a failure gate whose only quick answer was "approve another two rounds". Before D-106 the same gate was approved 79 times: the human acted as a retry button.
- Decision: (1) `loop.maxReviewRounds` defaults to 3 (also set in this repo's `.factory/config.json`). (2) The review budget is final: `approve` on an open review failure gate is refused by the API (400) and not offered by the UI; the human overrides (merge gate with the last tested commit, D-43) or rejects (to cancel, or after landing the branch by hand). (3) In later review rounds, rule (e) of `prompts/reviewer.md`: a finding that asks only for a documentation change is advisory, including a previous blocking finding of that kind.
- Consequences: A run costs at most three review rounds; what is left goes to a human once, with the findings attached. Rule (e) narrows D-44 after the first round: a statement in the architecture doc that the diff made false can reach the merge gate as an advisory, where the human sees it in the PR; in the first round D-44 is unchanged. The rule lives in the prompt and nothing in code checks it. Runs paused at a review failure gate when this lands lose the retry too. `store.decideGate` itself still accepts the decision (tests and the engine's own accounting use it); the API is the guard. Build and test failure gates and cost gates are unchanged. Measure against the baseline before D-106 (12 of 60 runs passed the first round, 3.9 rounds on average) and the five runs above; the target is at least half of runs reaching the merge gate without a failure gate over the next 20.

## 9. Open risks and v1 backlog

**Open risks**

| Risk | Detail |
|------|--------|
| Flaky concurrent test hang | `npm test` was seen to hang in `src/daemon/lifecycle.test.ts` when run alongside other work; each file passes alone. |
| Missed SSE updates with many tabs | Browsers cap connections per host; with several SSE tabs open, a tab can stall or miss an update until reload. |
| Stale daemon after a self-merge | A merge touching `factory/` leaves the running daemon on old code until restarted by hand (D-35). |
| Suggested Model not applied | Task-level "Suggested Model" hints were not applied by the harness; the factory routes by `tier` only. |
| Divergent DB across clones | Two daemons on two clones produce unmergeable `factory.db` commits (D-04). |
| Non-atomic PATCH | `PATCH /api/items/:id` updates fields, then transitions status, in two steps. |
| Executors are not sandboxed | `yolo` executors run as the local user (D-22). |

**v1 backlog (L4)**

| Item | Scope |
|------|-------|
| sf7 Review UI and inbox | DAG view, diffs, an inbox of items needing the human. Done: approve/reject/override from the UI (D-54). |
| sf8 Templates and planner | Template library (dependency-update, feature, research, decision, design); the planner composes and nests them; the skill writes items straight to the daemon. Done: the `plan` template and plan gate (section 5a). |
| sf9 Nested loops and artifacts | Loops spawn child loops whose outputs (ADRs, docs, wireframes) are first-class and feed the parent. |
| sf10 Learn gate | Retro proposes edits to committed knowledge behind an approval gate; the planner reads it. Done: the `learn` template, learn gate and personal/committed routing (section 5b, D-130a–c). Open: project-level proposals, automatic learn runs. |
| sf11 Code intelligence | graphify and codebase-memory-mcp in planner context and reviewer impact analysis. |
| sf12 Configurable gates | Per-node gate configuration with the D-07 defaults. |
