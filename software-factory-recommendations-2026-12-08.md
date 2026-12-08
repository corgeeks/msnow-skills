# software-factory: recommended changes (2026-12-08)

This file describes the next set of changes to `factory`: the problem each one solves, the reasoning, and the approach. It is written to be picked up cold in a new session. Each change that alters a recorded decision needs a new entry in `docs/factory/architecture.md`, in the same PR.

## Summary

| # | Change | Priority |
|---|---|---|
| 1 | Enforce a per-role safety policy on every session | P0 |
| 2 | Stop pushing state commits to `main` by default | P0 |
| 3 | Route models by work profile and evidence, not static tiers | P1 |
| 4 | Make the plan a validated contract | P1 |
| 5 | Let an executor report a blocking question | P2 |
| 6 | Add a triage recommendation before failure gates | P2 |
| 7 | Compute retro flags and collect executor postscripts | P2 |
| 8 | Add model experiments and per-criterion review verdicts | P3 |
| 9 | Optionally wait for repository checks before merge | P3 |
| 10 | Serialize merges that touch configured paths | P3 |

Section 11 lists what stays unchanged and why.

---

## 1. Enforce a per-role safety policy on every session (P0)

**Problem.** Executors run with `--approval-mode yolo`, as the local user, with no sandbox. Yolo mode makes approval prompts fail closed, but it denies nothing by policy. An executor can push branches, merge PRs, call the `factory` CLI (and approve its own gate), edit `.factory/`, read credential files, install tools globally, and call any network host. The reviewer is contained only after the fact: the daemon reverts the worktree when the reviewer has changed it.

**Reasoning.** Sessions run unattended, so the agent is the main threat model, not an outside attacker. The goal is a guard against unintended actions by a cooperative agent. A sandbox is a stronger second layer. A policy that is enforced in code takes effect even when the model ignores its instructions.

**Approach.**

1. Ship a factory-owned omp extension that applies a deny policy for each node role. The daemon loads it on every session by default, through the same `-e <path>` mechanism that session profiles use. It is not an opt-in profile. Before building it, verify that an omp extension can veto a tool call before the call runs.
2. Policy for all roles:
   - deny `factory *` and any HTTP call to the daemon's port;
   - deny `git push`, `gh pr *`, `gh api` writes and `git worktree *`, because the daemon owns every remote and worktree operation;
   - deny writes under `.factory/`, except the run's `artifacts_dir`;
   - deny reads of `.env*`, `~/.config/gh`, `~/.ssh` and other credential files;
   - deny package-manager installs outside the worktree (global installs, system package managers);
   - deny HTTP clients to hosts that are not on an allowlist (package registries, documentation).
3. Additional policy for `review`, `plan` and `propose`: deny every file write and every commit. Containment then becomes preventive. The existing revert stays as a backstop.
4. Deny omp's interactive question tool. Section 5 gives the executor a structured way to ask.
5. The policy judges each command in its unwrapped form as well (`env … cmd`, `sh -c`, `npx`, `bunx` and similar wrappers). Each denial returns a reason the model can act on.
6. Unit-test the policy against a table of commands, each with its expected allow or deny and the reason.
7. Optional second layer: run the omp child in an OS sandbox (`bwrap` on Linux, `sandbox-exec` on macOS) with write access only to the worktree, the session directory and `artifacts_dir`. Record the choice as a decision.
8. Remove "executors are not sandboxed" from the open-risks table only after the extension ships.

## 2. Stop pushing state commits to `main` by default (P0)

**Problem.** By default the daemon pushes `factory: state` snapshots of the DB directly to `main`. The README tells users to turn off branch protection on `main`. A committed DB in a public repository makes item bodies, run output and gate notes public. Two clones produce DB snapshots that git cannot merge.

**Reasoning.** Turning off branch protection costs more than shared state is worth. It also prevents factory use in any repository that protects `main`.

**Approach.**

1. Make personal mode (`git.commitState: false`) the default.
2. For users who want shared state, push snapshots to a dedicated orphan branch (for example `factory/state`), not to `main`.
3. Update the README branch-protection section. `main` then needs only "no required reviews". Section 9 also removes the need to turn off required checks.

## 3. Route models by work profile and evidence (P1)

**Problem.** Model choice is a static map from `tier` (`heavy`, `standard`, `light`) to a model, plus a map from model family to reviewer. The tier is set by hand or by the planner, and nothing records whether it was right. A model can be replaced only by editing config. Task-level model hints are ignored.

**Reasoning.** Three questions are mixed together today, and they should be kept apart:

- *what kind of work this is*, which is a property of the item;
- *which model is best at that kind of work now*, which is a ranked list that changes as models come and go;
- *how well that choice worked*, which is evidence the factory already records.

When the planner must score the item on explicit dimensions, it has to state why a step needs a given strength. Ranked lists allow a model to be replaced in one place. Every execution fact is already in SQLite, so the evidence costs nothing to collect.

**Approach.**

1. **Profile vector.** Add `profile_vector` to `work_items`: six dimensions, each scored 0–2.

   | Dimension | Meaning |
   |---|---|
   | `latitude` | how much the output defines behaviour or design |
   | `blast` | how much breaks if it is wrong |
   | `state` | concurrency, locking, state machines |
   | `ambiguity` | open decisions left at implementation time |
   | `no_pattern` | no prior art in the repo to copy |
   | `integration` | how many boundaries it crosses |

   `parsePlan` requires the vector on every child, and `factory add` takes `--vector` or `--profile`.
2. **Profiles.** An ordered threshold table maps a vector to a profile. The first matching rule wins, and the last rule is the default. Example:

   | Rule | Condition | Profile |
   |---|---|---|
   | 1 | `state >= 2` | `state-machine-code` |
   | 2 | `latitude >= 2 or blast >= 2` | `judgment-prose` |
   | 3 | `ambiguity >= 2` | `judgment-prose` |
   | 4 | `no_pattern >= 1 or state >= 1 or ambiguity >= 1 or integration >= 2` | `spec-driven-code` |
   | 5 | `*` | `outline-to-docs` |

   The `review`, `plan`, `propose`, `research` and `triage` roles are assigned a profile by role, never by vector.
3. **Ranked lists.** Add a committed routing file (`.factory/routing.json`, or markdown with a fixed schema) that holds the threshold table and one ranked list of models per profile. Each entry carries price, strengths and known failure modes. Parse and validate it strictly, as `config.json` is.
4. **Clean cutover.** Replace `tier` with `profile` through a migration. Map the old tiers to the nearest profiles once. Do not keep `tier` as an alias.
5. **Resolve at node start.** The model is resolved when a node starts, not when the item is planned. The first available model in the profile's list wins. A model marked unavailable until a given time is skipped, and the next model in the list is used. Record `profile`, `rank` and `model` in `node_runs`.
6. **Cross-family review from the list.** The reviewer is the highest-ranked model in the `review` list whose family differs from the author's. This replaces `roles.reviewer`. Startup validation becomes: the `review` list holds at least two families.
7. **Precedents as a view.** A SQL view over `node_runs`, `runs`, `retros` and `gates` gives one row per execution: profile, vector, model, rank, build attempts, review rounds, `changes` verdicts, overrides, cost, duration and retro flags (section 7). Show it in the UI and include it in the `learn` digest.
8. **Re-ranking through the learn gate.** Add a `routing` proposal kind to the learn loop, targeting the routing file. A re-rank is then a gated, reviewed change like any other committed learning. No new learning mechanism is needed.
9. **Catalog refresh.** A `factory routing refresh` command reads omp's list of available models. It adds unknown models to an unranked section of the routing file and never ranks them itself. It marks a ranked model deprecated when the model is no longer available. If a successor exists (same provider and name, a higher version), the successor takes the deprecated model's rank, with a note.
10. **Cost caps by profile.** Key `caps.itemCostUsd` by profile instead of tier.

## 4. Make the plan a validated contract (P1)

**Problem.** The `plan` template proposes one level of children as JSON: title, body, tier, template, test command, dependencies. It does not require research, interfaces or a plan review. That works for small goals. It cannot produce the decision-heavy DAGs a large feature needs, such as choices of architecture, design and storage before any code is written.

**Reasoning.** The quality of a plan limits the quality of what the executors build. Most rework comes from interfaces that were left unstated, from two items that both touch the same code, and from assumptions about existing data that nobody checked. A validator can catch the first two before any code is written. A research step that must finish before the plan gate catches the third.

**Approach.**

1. **Structured body.** Extend the item body's wrapped sections (acceptance criteria exists today) with Interfaces, Do-not-touch, Failure modes, Tests and Done-when. `parsePlan` requires them for `change` children.
   - **Interfaces:** full signatures, types, schemas and CLI flags that the item defines or uses.
   - **Do-not-touch:** paths that another item owns.
   - **Failure modes:** one line for each side-effecting call the item adds, with its handling.
2. **Interface checking.** Add `provides` and `consumes` (interface IDs) to each child. `parsePlan` rejects a `consumes` that is not provided by an item in the child's transitive `depends_on` closure.
3. **Size estimate.** Add an estimated diff size (lines added and deleted) to each child. Record the actual size at merge. A large overrun is an advisory retro flag (section 7), not a merge condition.
4. **Research children.** Add a `research` template. Its session is read-only (section 1), and its output is a markdown note attached to the gate. A `plan` item with research children cannot open its plan gate until they are `done`.
5. **Cross-family plan review.** Before the plan gate opens, a model from the `plan-review` list (section 3) reads the proposal and writes findings. Prefer a model whose family differs from the planner's. The plan gate shows the proposal and the findings together.
6. **Grilling stays in the harness.** Store the answers as gate notes. Re-plans already receive every gate note, so no new storage is needed.

## 5. Let an executor report a blocking question (P2)

**Problem.** An executor can only succeed (a new commit and passing tests) or fail. A real ambiguity, where the item does not decide something, costs a build attempt and produces a generic failure gate.

**Reasoning.** An unattended session cannot ask, and a guess that turns out wrong costs more than a question. The human should get the decision directly, with options and a recommendation, and the question should not count against the build budget.

**Approach.**

1. Add a structured `blocked` result to the executor's final output: `{question, options[], recommendation}`.
2. On that result, the daemon opens a `question` gate. The item is `blocked` and the run `paused`, and no attempt is counted.
3. On approve, the human's note goes to the next build as a gate note, the same as today.
4. Deny the interactive question tool (section 1.4), so that this result is the only way to ask.

## 6. Add a triage recommendation before failure gates (P2)

**Problem.** A failure gate always recommends `reject` and shows the latest findings and test output. The human must read the transcript to choose between another attempt, a rewrite, a split or an override.

**Reasoning.** Most failures fall into a few causes: the item body is underspecified, the item is too large, the model is too weak for the work, the environment is broken, or the finding is a false positive. A read-only model can classify the failure and propose the matching action. The human still decides.

**Approach.**

1. Before a failure gate opens, run an optional `triage` node. It uses the `triage` profile, is read-only (section 1), and has the item, the findings, the test output and the transcript path as input.
2. Its output is one of the following, with reasons:
   - `rerun on <profile>`
   - `split into <children>`
   - `rewrite body`
   - `override`
   - `reject`

   That output becomes the gate's recommendation.
3. Approving a gate that recommends `rerun on <profile>` or `split` applies that action. The other decisions keep their current meaning.

## 7. Compute retro flags and collect executor postscripts (P2)

**Problem.** A retro records failures, findings, rework count, cost and duration. It does not say whether the routing or the size estimate was wrong, and it does not capture what the executor learned.

**Reasoning.** The routing loop (section 3) needs labelled outcomes, and the learn loop needs short, structured input. A flag computed from existing rows is cheap and objective. A short postscript from the executor holds the context that is lost when the session ends.

**Approach.**

1. Add computed flags to `retros`:
   - `MISLABEL`: review rounds above a threshold, or a failure-gate override.
   - `OVERBUDGET`: actual diff size well above the estimate.
   - `UPGRADED`: rerun on a stronger profile.
   - `SPLIT`: split by triage.
2. Add an optional postscript to the executor's final output, with two sections: "Review-driven changes" and "Revisit next time". Store it on the build node. Include it and the flags in the learn digest and the precedents view.

## 8. Add model experiments and per-criterion review verdicts (P3)

**Problem.** The ranked lists (section 3) start as judgment, and the only evidence comes from the models that are already ranked first. A review verdict names findings, but not which acceptance criterion they fail.

**Reasoning.** A small, controlled share of runs on other models produces evidence for models that are not ranked first. A reviewer that must give a verdict for each acceptance criterion reviews against the item's contract, not only the diff.

**Approach.**

1. **Float.** A config share per profile, for example 10%. That share of nodes resolves to a model other than the first one: the rank-2 model, an unranked model, or a draw seeded per item and weighted toward models with fewer precedents. Mark the row as a float in `node_runs`, so the precedents view can compare float outcomes with the outcomes of the first-ranked model.
2. **Per-criterion verdicts.** The reviewer returns `pass` or `fail` with a reason for each acceptance criterion, in addition to its findings. A `changes` verdict must name at least one failed criterion or one blocking finding.
3. **Shadow runs**, where a second model builds the same item in parallel, are deferred. They double cost and need two branches per item.

## 9. Optionally wait for repository checks before merge (P3)

**Problem.** Repository CI is informational only. The daemon does not wait for checks, and a red check does not stop a merge. Users must turn off required status checks.

**Reasoning.** The factory's own test and review loop is self-contained, and the code decides when work is done. But a local test command cannot catch failures that appear only in CI. When the factory can wait for checks, a repository can keep required checks on.

**Approach.**

1. Add `merge.requireChecks` (default `false`).
2. When it is `true`, the `merge` step waits for `statusCheckRollup` to settle, up to a time limit. A red result opens a failure gate with the failing check names and links.
3. A cancelled check is re-run once before it counts as a failure.

## 10. Serialize merges that touch configured paths (P3)

**Problem.** Some changes cannot merge in parallel, even when each one passes alone. Examples are database migrations with sequential version numbers and generated artifacts that are published on merge.

**Reasoning.** The main-health check catches a broken `main` after the fact. For these paths, the fix is to merge one at a time on the current base.

**Approach.**

1. Add `merge.serialPaths`, a list of globs.
2. An item whose diff touches those paths waits at `merge` while another such run is between `pr` and `merge`, and waits until its branch contains the current `main`.
3. If it is behind `main`, the daemon sends it back to `build` with a rebase instruction. This does not count as a build attempt.

## 11. What stays unchanged

| Function | Why it stays |
|---|---|
| Orchestrator loop | It runs on events plus a short tick, with a pure `nextStep()`, CAS status updates, single-transaction outcomes and idempotent restart recovery. That is simpler and safer than a design that polls and rebuilds its view from outside systems. |
| Session model | Headless `omp --mode rpc` with NDJSON frames, daemon-owned timeouts and process-group kills avoids the failure modes of driving interactive terminal sessions: lost prompts, unanswered dialogs, and stalls that cannot be detected. One small addition: abort a session that streams no tool activity for N minutes, before `caps.sessionMinutes` ends. |
| Human gates | Typed, durable gates with API-checked decisions (override only on a passing test at the branch tip, unresolved learn routes refused) are explicit and easy to audit. Sections 5 and 6 add gate kinds; they replace none. |
| Cost control | Spend caps per session and per item, with a cost gate, are already in place. Only the key changes, from tier to profile (section 3.10). |
| One daemon per repository | The current target workloads are single-repository. Revisit this only when one plan must change two repositories through a shared contract. |
| UI | Gate decisions as the only write action fit the gate model. Add an inbox view that lists open gates, question gates, a red `main` and items stopped at a cost cap, in one place. |

## Order of work

1. Safety extension, policy and tests. Personal mode as the default. (Sections 1, 2.)
2. Routing: migrate `tier` → `profile` and `profile_vector`, routing file, resolution at node start, cross-family review from the list, precedents view. (Section 3.)
3. Plan contract: structured body, `provides`/`consumes`, research children, cross-family plan review. (Section 4.)
4. Question gates and triage recommendations. (Sections 5, 6.)
5. Retro flags and postscripts, then `routing` learn proposals. (Sections 7, 3.8.)
6. Float experiments, per-criterion verdicts, optional required checks, serial merge paths. (Sections 8–10.)
