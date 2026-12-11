# ADR: Which optional code-intelligence tools do msnow-skills factory sessions use? (#167)

Status: Accepted

## Context

**What must be decided.** D-16 says "graphify and codebase-memory-mcp; language servers via omp" and defers wiring to sf11 (`docs/factory/architecture.md:536-539`, roadmap row at `:966`). Nothing was ever measured against this repository. Before the next sibling item installs anything or edits `.mcp.json` / `.factory/config.json`, decide which of these tools the planner, builder and reviewer sessions may use, and why. If this ADR is accepted, its decision-log entry supersedes D-16 and D-16 gets a `_Superseded by D-167_` line. This draft only proposes; it changes nothing outside this folder.

**What the repository is.** 123 `.ts`/`.tsx` files under `factory/` (`git ls-files` equivalent: `find factory -name '*.ts' -o -name '*.tsx'`, excluding `node_modules`), plus `docs/factory/architecture.md` (1023 lines, 242,938 bytes: `wc`). Sessions already have omp's language servers (out of scope here) and `grep`/`read`.

**How a tool could reach a session.**
- Every session runs omp in a worktree `.factory/worktrees/<item>-<n>` (`factory/src/daemon/worktrees.ts:14`).
- omp reads MCP servers from project `.mcp.json` / `mcp.json` and the user's `~/.omp/agent/mcp.json` (`omp://mcp-config.md:19-31`). The committed `.mcp.json` today holds only `shadcn` (`.mcp.json:1-8`). The user file on this workstation holds only `untitledui` (`~/.omp/agent/mcp.json`).
- Session profiles add `extensions`, `skills` and an `append` file by node, item type and project; `.factory/config.local.json` (gitignored, `.factory/.gitignore`: `*.local.*`) adds per-user profiles (`architecture.md:165`, D-129 at `:846-849`). Profile text goes into the prompt, not the system prompt. Skills are only an instruction line that "is followed only if the model obeys" (`:849`).

**What happens when the tool is absent (measured).** In a scratch directory I committed an `.mcp.json` naming `codebase-memory-mcp` (not on PATH: `which codebase-memory-mcp` prints nothing). omp started the session anyway and printed:
`Warning: MCP server "ghost" failed to connect: spawnRaw codebase-memory-mcp: No such file or directory (os error 2); its tools are unavailable for this run.`
This matches omp's documented behaviour: "Server cannot start or connect: error recorded for that server; … others continue" (`omp://mcp-runtime-lifecycle.md`, Failure modes). So a committed entry for a missing server costs a warning per session, not a failure. Caveat: I did not check whether the factory's RPC mode (`--mode rpc --no-ui`, `architecture.md:358`) treats that warning differently; the next sibling should check once.

**Safety surface.** `policy.ts` handles `bash`, `write`/`edit`/`ast_edit`, `debug`, `eval`, `ask`, forge tools by name. Every other tool, including MCP tools, reaches `default:`, which only tests `path`/`paths`/`file`/`files`/`cwd` arguments against credential paths (`factory/src/daemon/policy.ts:844-851`). A read-only role (`review`, `plan`, `propose`, `challenge`: `:18`) is stopped from writing only through the tools the policy knows. An MCP tool that writes (for example codebase-memory's `index_repository`, or `persistence: true`, below) is not blocked by the policy.

**Commit behaviour.** The daemon commits whatever is uncommitted with `git add -A` (`worktrees.ts:56-61`). The root `.gitignore` has no `graphify-out` or `.codebase-memory` entry (`git check-ignore -v graphify-out/graph.json .codebase-memory/graph.db.zst` prints nothing, exit 1). An artifact a tool leaves in the worktree would be committed into the item's PR unless it is ignored first.

**Tool facts.**
- *graphify* 0.9.3 is at `~/.local/bin/graphify` (`graphify --version`), with a stdio/HTTP MCP server `~/.local/bin/graphify-mcp` (`graphify-mcp --help`: "Serve a graphify knowledge graph over MCP"). It reads `graphify-out/graph.json`; `graphify update <path>` rebuilds the code part by AST with no LLM. It also warns that its installed skill (0.8.39) is older than the package.
- *codebase-memory-mcp* is a C binary, MIT, 17 MCP tools, installed by `curl … install.sh | bash`, which also edits agent configs (<https://github.com/DeusData/codebase-memory-mcp>, README "Quick Start", "Agent setup"). Indexes live in `${CBM_CACHE_DIR:-~/.cache/codebase-memory-mcp}`, one project per path. "Linked git worktrees are indexed as their own projects by default"; `ignore_worktrees` skips them on automatic paths (README "Auto-Index"). `auto_index` is off by default. `index_repository` writes `.codebase-memory/graph.db.zst` into the repo only with `persistence: true` (default false) (README "Team-Shared Graph Artifact").

## Options

### Option 1: Neither

Sessions keep omp's language servers, `grep`, `read`, and the architecture doc. D-16 is superseded by "no optional code-intelligence tools for now".

Pros
- Zero new surface: nothing to install, no MCP entry, no policy gap, no stray artifact in `git add -A`.
- This repository is small. 123 TS files; the language server answers definitions/references exactly. For `decide`, `grep -rn "decide(" factory/src` lists the 9 files that call it, and omp's `lsp references` does the same by type.
- The architecture doc is already the map: it names every module (`architecture.md:377-406`, the file table) with its decision ids. A graph of 1,782 symbol nodes does not add what that table gives.
- Cheapest to explain to sessions: nothing.

Cons
- Leaves D-16's stated intent (deterministic tooling in planner context and reviewer impact analysis, `:966`) unmet.
- No experiment tells us whether a graph helps on factory work; the answer stays a guess.
- `README.md:50-51`, `DEPENDENCIES.md:68-74` and `skills/prd/workflows/PlanPRD.md:148-149` already tell the PRD skill to use graphify "if available", so the repository already half-promises graphify.

Evidence: policy default branch (`policy.ts:844-851`); file count and doc size above.

### Option 2: graphify only

Use the graph that graphify builds from the code. Make it available per user: a personal session profile in `.factory/config.local.json` with an `append` text naming `graphify query/affected/explain`, and (optionally) a user-level `graphify-mcp` entry in `~/.omp/agent/mcp.json`. Do not commit an MCP entry.

Pros
- Installed already on this workstation (`~/.local/bin/graphify`, `graphify-mcp`), no new binary.
- Cheap per run: in a clean `git archive HEAD` copy of this repository, `graphify update .` took **1.5 s** wall (32 workers) and produced 1782 nodes, 3387 edges, 125 communities, 3.8 MB in `graphify-out/` (`time graphify update .`). Fast enough to rebuild in each fresh worktree; no sharing needed.
- Pure CLI/skill: needs no MCP server, so it does not touch policy `default:`; `graphify query`/`affected`/`explain` only read `graph.json`.
- Already referenced optionally by `skills/prd/workflows/PlanPRD.md:148-149`.

Cons
- Weak on this repository's typical questions. `graphify query "which code decides whether a tool call is allowed for a read-only role"` returned three nodes: the type `Role` in `policy.ts`, `policy.test.ts` and `test/e2e-harness.ts`; it did not name `decide` or `judgeCall`. `graphify affected "decide"` returned three file-level `imports` edges (`policy.test.ts`, `safety-extension.ts`, `omp.ts`); grep finds `decide(` in 9 files including `http.test.ts`, `e2e.test.ts` and four `template-*.test.ts`. The graph is AST-only (no LLM semantic pass without an API key), so on a typed TS repo it is no better than the language server.
- A fresh worktree has no `graph.json`; each session must run `graphify update` (a write into the worktree). The policy does not know `graphify` as a writer (`WRITERS` at `policy.ts:360` lists `rm`, `touch`, `tee` …, not `graphify`), so a read-only role's `graphify update` is not refused: it would write `graphify-out/` into a worktree that plan/review/propose are meant to leave unchanged. Only the prompt could forbid it; a pre-built graph read through `--graph <path>` (`graphify --help`) avoids the write.
- `graphify-out/` is not ignored: a builder that builds it gets 3.8 MB of graph, HTML and cache into the PR through `git add -A` (`worktrees.ts:57`) unless `.gitignore` adds it. (That edit belongs to the next sibling.)
- Staleness: graph built at session start is correct only until the builder edits files; it would need `graphify update` again.
- The installed skill is out of date relative to the package (warning in every command).

Evidence: commands and outputs above; `graphify --help` for `update`, `query`, `affected`, `--graph`.

### Option 3: codebase-memory-mcp only

Install the binary and declare it in the committed `.mcp.json` (like shadcn) so every factory session in every clone sees it, or per user in `~/.omp/agent/mcp.json`.

Pros
- Purpose-built for agents: 17 MCP tools including callers/callees, `detect_changes` (impact of a diff) and search; the README reports "10× lower token use and 2.1× fewer tool calls" on a 31-repo study (<https://arxiv.org/html/2603.27277v1#S4.SS1>; vendor-reported, not checked here). `detect_changes` matches the reviewer's need (impact analysis, `architecture.md:966`).
- Indexing is fast on small repos (Django ~6 s, vendor table, README "Performance"); with `auto_index` the index builds on connect.
- A missing binary is harmless: omp warns and continues (measured above), so a committed entry would not break clones without it.
- Documents are indexed too ("document sections … architecture decisions"), so `architecture.md` becomes searchable by symbol link.

Cons
- Not installed here (`which codebase-memory-mcp`: empty). Installing means `curl | bash`, which also rewrites agent configs and may start a shared daemon (README "Session Coordination Daemon"). That is outside what a repo should do silently, and its installer writes to the user's omp/Claude configs.
- Index is per project path; each worktree is a new path: "Linked git worktrees are indexed as their own projects by default" and each leaves "a permanent index of the same repository" unless `ignore_worktrees` is set (README "Auto-Index"). With `ignore_worktrees` the tool is off for exactly our paths unless `index_worktree=true` is passed. At the factory's rate (one worktree per attempt) `~/.cache/codebase-memory-mcp` grows without bound until someone deletes projects. Not measured here (binary not installed); the cost per run is an index of this small repo, plausibly seconds [INFERENCE from the Django figure].
- Sharing the baseline means committing `.codebase-memory/graph.db.zst` (opt-in `persistence: true`), a binary that changes every commit; the README says to consider LFS. This adds binary churn to this repository's PRs.
- Safety: its MCP tools reach `policy.ts` `default:` unchecked. `index_repository` writes to the cache dir and, with `persistence: true`, into the worktree, even for a plan or review session (`policy.ts:844-851` only tests path-like arguments for credential paths). Since a plan/review would have to index first, it needs the write; the daemon cannot say no without a new policy rule (out of scope here).
- Single-user workstation design (D-02): the daemon and cache are per account, one cache root, and "a genuinely different root is rejected while any CBM process is active" (README "Session Coordination Daemon"). Parallel factory runs share one daemon; version mismatch conflicts would fail sessions.
- On TypeScript it has "Hybrid LSP" type resolution, which is lighter than tsserver; gain over omp's language server on 123 files is unmeasured.

Evidence: README sections cited; `which codebase-memory-mcp` empty; omp missing-server warning.

### Option 4: Both

Use graphify for graph/report orientation and codebase-memory-mcp for call/impact queries.

Pros
- Covers the planner (orientation) and reviewer (impact) cases named by D-16.

Cons
- Carries every con of Options 2 and 3, and the sessions must be told when to use which of two overlapping graph tools plus language servers and grep. D-162 keeps fixed prompt text under 200 words (`architecture.md:140`); two tool-selection rules are a large share of that.
- Two index lifecycles, two stale-graph problems, two artifacts that `git add -A` would commit.
- Nothing measured shows one tool's output complements the other on this repository; the one graphify comparison above shows no gain over grep/LSP.

Evidence: as for Options 2 and 3.

## Recommendation

**Option 1: neither, for now,** with D-16 superseded and the question reopened only if a measured need appears.

Evidence it rests on:
1. On this repository the one tool I could run (graphify) returned less than `grep`/LSP for a policy question and a callers question (Options 2, outputs above). The other tool could not be run here, and its cost per run depends on settings (`ignore_worktrees`, `persistence`) that cut against fresh worktrees.
2. Both tools write into places the factory commits or the policy cannot see: `graphify-out/` and `.codebase-memory/` are not ignored and `commitAll` does `git add -A` (`worktrees.ts:56-61`), and MCP tools bypass the write checks (`policy.ts:844-851`).
3. The architecture doc's module table already serves as the orientation graph for a 123-file repository.

If the human prefers to keep trying one: **Option 2 with a per-user profile (`.factory/config.local.json`) only**, builder node only, nothing committed, `graphify-out/` ignored first. It is installed, rebuilds in 1.5 s, and a missing graphify binary changes nothing for other clones. It would need the sessions to work unchanged when `graphify` is absent, since D-129 profile text is only an instruction.

Open question for the human: is the goal to save tokens on this repository, or to try the tools on a larger target repository? If the latter, this ADR's evidence does not apply (repository size is the deciding factor).

## Decision

**Option 1: neither, for now.** Factory sessions (planner, builder, reviewer) use omp's language servers, `grep`, `read` and `docs/factory/architecture.md`. graphify and codebase-memory-mcp are not wired in. This supersedes D-16.

Human's note at the decision gate: "1, neither for now".

## Consequences

Good
- Nothing to install, no MCP entry, no new session text, nothing for `git add -A` (`worktrees.ts:56-61`) to commit by accident.
- The policy's `default:` branch (`policy.ts:844-851`) is not exposed to tool writes from read-only roles.
- Sessions and clones behave as they do today.

Bad
- D-16's intent (deterministic tooling for planner context and reviewer impact analysis) stays unmet, and no experiment will say whether a graph helps on factory work.
- `README.md:50-51`, `DEPENDENCIES.md:68-74` and `skills/prd/workflows/PlanPRD.md:148-149` still say to use graphify "if available"; that stays optional and per user.

Rules out
- A committed `.mcp.json` entry, a `.factory/config.json` profile, or prompt text for either tool. Users may still run graphify themselves outside the factory profiles; nothing here wires it in.
- The next sibling (installing tools, editing `.mcp.json`, `.factory/config.json`, `.gitignore`) has nothing to do for this decision.

Reopen if a measured need appears (for example a much larger target repository, where the size argument above no longer holds). A new ADR then supersedes this one and must cover the `graphify-out/` / `.codebase-memory/` ignore entries and MCP write policy first.
