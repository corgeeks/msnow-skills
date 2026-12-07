# software-factory: evaluation and next stage (2026-12-06)

This file compares the implementation of `software-factory` against its plan and defines the next stage of work. It is written to be picked up cold in a new session.

Inputs:

- Plan: `software-factory.md`, `software-factory-feedback-round-1.md`
- Design and decision log: `docs/factory/architecture.md` (decisions D-01 … D-151)
- Code: `factory/src`, `factory/ui`
- Database: `.factory/live/factory.db` (schema v6, last event 2026-12-05T02:51Z, read-only queries)

The daemon was not running when this was written.

## 1. The goal being measured against

Compose a system from existing parts:

- agent harnesses: pi, omp, freehand, claude-cli
- orchestrators: herdr, aoe
- models: frontier, hosted, and localhost, through a gateway such as openllm or bifrost

and add a planning and review layer on top: a powered-up PRD skill that helps the user do more planning and decision making, and records product, design and architectural decisions.

Acceptance example: "I want to make an app in `../the-three-towers` to design items, gear, classes, and encounters that I can use to design and plan game progression." The factory should help agents research the existing code and start several DAGs and sub-DAGs whose steps include architectural decisions (Electron? C++? Tauri with gpui?), design decisions (user expectations, user stories) and system decisions (local storage, runtime database).

Learning: the kinds of DAGs and workflows should change over time as each repo or system evolves.

## 2. Verdict

The factory today is a working code-change pipeline (build → test → review → PR → merge gate → merge → retro) with a tracker UI. The planning, decision and learning layer that is the goal is mostly unbuilt, and the queue that would build it is stalled.

The acceptance example would fail today. The planner would return one level of code-PR children: no research step, no decision gate with options, no user stories, no sub-DAGs of different kinds.

## 3. Plan vs. implementation

| Planned | State | Evidence |
|---|---|---|
| Core service, SQLite, CLI, React UI | Built | About 6.5k lines of TypeScript in `factory/src`; `change` and `plan` templates |
| Harnesses: pi, omp, freehand, claude-cli | omp only | `factory/src/daemon/omp.ts` spawns `omp --mode rpc`; D-12 puts other harnesses out of scope |
| Orchestrators: herdr, aoe | Not started | D-12 rejected aoe; the only herdr work is #96 (status reporting), queued |
| Models through a gateway, including local | Static map of four models | `.factory/config.json`: Anthropic builds, `openai-codex/gpt-6.2-sol` reviews; no gateway, local models or discovery (D-13) |
| Roles: planner, executor, judges, research | Planner, executor, one reviewer | No research role; quorum approval (#116) is queued |
| Deterministic tools: graphify, codebase-memory-mcp, LSP | Not started | sf11 (#47) is a draft with no code |
| Planning with the user (grill, research, iterate) | Weak | `factory/src/daemon/prompts/planner.md` is one-shot: split the item into one level of children. D-15 leaves grilling to the harness; the skill for that (#97) is unbuilt |
| Big loops from small loops | Planned only | #120–127 (`research`, `decision`, `design`, `external` templates) are `ready`, none started |
| Recording product, design, architecture decisions | Partial | 72 decisions in one 111 KB `architecture.md`; no decision or ADR entity in the database |
| Learning | Records only | 64 retros stored, nothing reads them; learn template (#130–133) is queued behind blocked #129 |
| Projects (INFRA, DESIGN, …) | Backend only | `projects` table has 0 rows; UI (#90) not started |
| Gates as review surfaces | Partial | UI decisions (#80), mermaid (#82), artifact store (#112) merged; artifact rendering, options, approvers (#115–117) queued; action vocabulary (#141–149) ready |
| Dogfood in another repo | Not started | Portability (#76) merged; `../the-three-towers` has no `.factory`; README for it (#79) queued |
| Repo maintenance: licence, dependabot, CI, CodeQL | Not started | #78 is `ready`, never started; no `.github` directory |
| Durable state machine / restate question (feedback item 9) | Never addressed | Appears only inside the feedback text of #75; no item or decision answers it |

## 4. What the database shows

**Items.** 151 in total. Of 66 finished tasks and bugs, 23 were imported already done (built by the prd skill during bootstrap) and 31 were landed by a completed factory run. Nine gate notes say "landed by hand".

**Spend.** $149 total: $47 on runs that completed, $53 on runs that failed, $31 parked in three paused runs, $8 on cancelled runs, $11 on planning. Reviewer sessions cost $59 of the total.

**Review loop.** 235 review sessions; 201 returned "changes", 34 approved. 12 of 60 reviewed runs passed on the first round; the average is 3.9 rounds. `loop.maxReviewRounds` is 2, so each overrun opens a failure gate: 102 review failure gates so far, 79 approved to retry. The human is acting as a retry button.

**Open gates (all failure gates at review, runs paused):**

| Gate | Item | Review rounds | Run cost |
|---|---|---|---|
| 157 | #108 Running tab: one dispatch-blocked badge on red main (light tier) | 22 | $6.44 |
| 155 | #95 CLI: `factory watch`, `factory wait` | 14 | $10.42 |
| 163 | #129 Session profiles: skills, extensions, personas reach omp sessions | 18 | $14.42 |

**Queue.** All 10 queued items wait on something that will not finish by itself:

| Queued | Waiting on |
|---|---|
| #79 README for dogfooding | #78 (`ready`, never started) |
| #96 herdr visibility | #95 (blocked, gate 155) |
| #111 Running page: what is actually running | #118 (draft; superseded by #145) |
| #115 Gate options UI | #113, #114 (both cancelled) |
| #116 Gate approvers | #114 (cancelled) |
| #117 Gate approver UI | #113 (cancelled), #116 |
| #130 learn template | #129 (blocked, gate 163) |
| #131, #132, #133 learn follow-ons | #130 |

**Where the effort went.** Since feedback round 1 (#75), most merged items are UI work: filters, surfaces, graphs, mermaid, timestamps. The three plan items that carry the goal (#92 gates, #93 compose, #94 learn) produced children that are almost all unbuilt.

## 5. Structural gaps

1. **Workflows are code, not data.** `factory/src/daemon/template-change.ts` and `template-plan.ts` are hard-coded state machines. For DAGs to change as a repo evolves, a learn loop needs something it can edit: templates stored as files or rows. Items #120–133 add four more hard-coded templates and do not change this.
2. **The review loop does not converge.** #105 and #151 tightened reviewer scope, yet the three paused runs still reached 14–22 rounds. The planned fix (#102, #106) is unstarted. Every new template will inherit the problem.
3. **The factory builds its own parts rather than composing existing ones.** D-01 and D-12 chose "build our own, omp only". There is no harness, session-backend or model-gateway interface to plug pi, claude-cli, herdr, aoe, bifrost or openllm into.
4. **Planning is one-shot.** There is no interactive planning surface: no questions to the user, no research step, no options to choose between. D-15 delegates this to a harness skill that does not exist yet (#97).
5. **Decisions are prose in one file.** They are not queryable, not linked to the items they came from beyond a naming convention (D-101), and not fed back to the planner in a structured way.

## 6. Next stage

The stage is done when the three-towers prompt in section 1 runs end to end: research output, at least one decision gate with options, a design step, and code items, with every decision recorded.

Work in this order. Steps 1 and 2 are prerequisites; do not start template work before them.

### Step 1. Unstick the queue

- Decide gates 157, 155 and 163: cancel the item, or land the branch by hand. Do not approve another retry. Worktrees are in `.factory/worktrees/108-1`, `95-1`, `129-1`.
- Remove dependencies on cancelled items: `factory undep 115 113`, `undep 115 114`, `undep 116 114`, `undep 117 113`. Check first whether #115–117 still make sense without #113 and #114, or should be cancelled and re-planned under #92.
- Repoint #111 from draft #118 to #145, or drop the dependency.
- Start #78 so #79 can follow.

### Step 2. Make review converge

- Do #102 and #106 (later rounds verify only previous findings and the rework diff).
- Add a hard stop: after N rounds the run ends with the findings attached for the human, with no retry option that restarts the same loop.
- Measure: first-round pass rate (now 12 of 60) and average rounds (now 3.9). Record the target in the item.

### Step 3. Decide the composition questions

These are the user's decisions, each recorded as an ADR. They contradict earlier decisions, so they need an explicit answer before code:

- **Harness seam.** Revisit D-12. Define one interface that omp, pi, claude-cli and freehand can each satisfy.
- **Session backend.** Does the daemon keep spawning sessions itself, or hand that to herdr or aoe?
- **Model gateway.** Revisit D-13. Route through bifrost or openllm so local and hosted models are a config change.
- **Durable state machine.** Answer feedback item 9: keep the hand-written engine, or adopt restate or similar.
- **Templates as data.** Where do workflow definitions live (files in the repo, rows in the database), and what may a learn loop change?

### Step 4. Build the planning layer

- Templates as data, per the step 3 decision.
- `research`, `decision`, `design`, `external` templates (#120–124) on that base, with option selection at gates (#127, #115).
- Planner composes them (#125) and can ask the user questions before proposing a plan (#97, the software-factory skill).
- A decision entity in the database, linked to its item and gate, exported as an ADR file.
- Code intelligence in planner context (#47): graphify, codebase-memory-mcp.

### Step 5. Run the acceptance test

- Set up the factory in `../the-three-towers` (#79 tells you how; fix what it gets wrong).
- Create projects there (AUDIO, ENGINE, UI, SYSTEMS, INFRA) to exercise the empty `projects` table and #90.
- Give it the prompt from section 1. Record where it falls short as work items.

### Step 6. Learning

- Build the learn loop (#130–133) once step 4 exists, so that approved learnings can edit template definitions and session profiles (#129), not only prose.
- Feedback item 5 routing (committed vs. personal) is already partly in place: `git.commitState: false` (#77) and `.factory/config.local.json` (#128).

## 7. How to re-check these numbers

Start the daemon from the repo root with `node factory/src/daemon/main.ts`, then `factory status`. Or query the live database directly:

```bash
DB=.factory/live/factory.db
sqlite3 -readonly -header -column $DB "select type,status,template,count(*) from work_items group by 1,2,3"
sqlite3 -readonly -header -column $DB "select template,status,count(*),round(sum(cost_usd),2) from runs group by 1,2"
sqlite3 -readonly -header -column $DB "select g.id,r.item_id,g.node,g.question from gates g join runs r on r.id=g.run_id where g.closed_at is null"
sqlite3 -readonly -header -column $DB "select json_extract(output,'\$.verdict') v,count(*) from node_runs where node='review' group by 1"
```

Not checked in this evaluation: whether the test suite passes on `main` today, the UI in a browser, and the contents of the three paused branches.
