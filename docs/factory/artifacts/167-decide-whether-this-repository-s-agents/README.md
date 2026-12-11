# ADR: Which optional code-intelligence tools do msnow-skills factory sessions use? (#167)

Status: Accepted

## Context

**What was decided.** D-16 says "graphify and codebase-memory-mcp; language servers via omp" and defers wiring to sf11 (`docs/factory/architecture.md:536-539`, roadmap row at `:968`). Nothing had been measured against this repository. Before the next sibling item installs anything or edits `.mcp.json` / `.factory/config.json`, this ADR decides which of these tools the planner, builder and reviewer sessions may use, and why. Its decision-log entry (D-167) supersedes D-16.

**What was measured and what was not.** graphify 0.9.3 is installed here, so it was run. codebase-memory-mcp is not installed (`which codebase-memory-mcp` prints nothing, exit 1), so it was *not run*: everything below about it comes from its upstream README (<https://raw.githubusercontent.com/DeusData/codebase-memory-mcp/main/README.md>, fetched 2026-12-11) and is vendor-stated, not verified.

**What the repository is.** 123 `.ts`/`.tsx` files under `factory/` (`git ls-files 'factory/*.ts' 'factory/*.tsx' | wc -l`), plus `docs/factory/architecture.md` (1023 lines, 242,938 bytes at the draft commit `ae0726e`: `git show ae0726e:docs/factory/architecture.md | wc -lc`). Sessions already have omp's language servers (out of scope here) and `grep`/`read`.

**How a tool could reach a session.**
- Every session runs omp in a worktree `.factory/worktrees/<item>-<n>` (`factory/src/daemon/worktrees.ts:14`). Build and review of one run share that worktree (`architecture.md:204`, "The reviewer runs in the same worktree"), so a per-worktree index is built once per run, not once per session; the planner works in the item's worktree.
- omp reads MCP servers from project `.mcp.json` / `mcp.json` and the user's `~/.omp/agent/mcp.json` (`omp://mcp-config.md:19-31`). The committed `.mcp.json` today holds only `shadcn` (`.mcp.json:1-8`). The user file on this workstation holds only `untitledui` (`~/.omp/agent/mcp.json`).
- Session profiles add `extensions`, `skills` and an `append` file by node, item type and project; `.factory/config.local.json` (gitignored, `.factory/.gitignore`: `*.local.*`) adds per-user profiles (`architecture.md:165`, D-129 at `:848-851`). Profile text goes into the prompt, not the system prompt. A skill is only an instruction line, "followed only if the model obeys" (D-129 Consequences).

**What happens when the tool is absent.** Scratch directory `/tmp/mcpghost` (git repo) with `.mcp.json` = `{"mcpServers":{"ghost":{"command":"codebase-memory-mcp","args":[]}}}`; the binary is not on PATH. Three invocations:
- `omp -p "say ok" --no-session` (print mode): stderr `Warning: MCP server "ghost" failed to connect: spawnRaw codebase-memory-mcp: No such file or directory (os error 2); its tools are unavailable for this run.`, model answered `Ok.`, exit 0.
- Same with `OMP_MCP_REQUIRE_READY=1`: same warning plus `Error: MCP servers not ready: ghost`, **exit 1**. omp documents this switch for print mode: "`OMP_MCP_REQUIRE_READY=1` exits 1 instead of warning" (`omp://mcp-runtime-lifecycle.md`, "Discovery and startup"). Nothing under `factory/src` sets it (`grep -rn "REQUIRE_READY\|OMP_MCP" factory/src` is empty), but a user's shell could.
- `omp --mode rpc --no-ui --approval-mode yolo --cwd /tmp/mcpghost` (the factory's flags, `architecture.md:358`) with one `get_state` command on stdin: emitted `ready`, answered `get_state`, exit 0, stderr empty. The output did not show whether the missing server was reported; the RPC session did not fail on it.

So a missing server command does not stop a session in either mode by default. This is per omp's documented failure mode "Server cannot start or connect: error recorded for that server … others continue". Not tested: a model turn inside RPC mode with the entry present.

**Safety surface.** `policy.ts` handles `bash`, `write`/`edit`/`ast_edit`, `debug`, `eval`, `ask` and forge tools by name. Every other tool, including every MCP tool, reaches `default:`, which only tests `path`/`paths`/`file`/`files`/`cwd` arguments against credential paths (`factory/src/daemon/policy.ts:844-851`). Read-only roles are `review`, `plan`, `propose`, `challenge` (`:18`). Three things differ in what a tool's write can do:
- *Policy:* it does not stop an MCP tool from writing, for any role.
- *Containment:* after a plan or review session the daemon resets the worktree to `pre_sha` with `git reset --hard` + clean and records a finding (`architecture.md:204`, `:236`). That undoes writes inside the worktree. It does not undo writes outside it, such as a tool's user-level cache.
- *Builder:* nothing reverts its writes, and the daemon commits whatever is uncommitted with `git add -A` (`worktrees.ts:56-61`). The root `.gitignore` has no `graphify-out` or `.codebase-memory` entry (`git check-ignore -v graphify-out/graph.json .codebase-memory/graph.db.zst` prints nothing, exit 1), so a tool artifact the builder leaves would go into the item's PR.

**Tool facts.**
- *graphify* 0.9.3 is at `~/.local/bin/graphify` (`graphify --version`), with a stdio/HTTP MCP server `~/.local/bin/graphify-mcp` (`graphify-mcp --help`: "Serve a graphify knowledge graph over MCP"). It reads `graphify-out/graph.json`; `graphify update <path>` rebuilds the code part by AST with no LLM, and says "For doc/paper/image changes run /graphify --update in your AI assistant", so `architecture.md` is not in a graph built that way. It warns that its installed skill (0.8.39) is older than the package.
- *codebase-memory-mcp* (README, not run): a C binary, MIT, MCP server. Default install is `curl … install.sh | bash`, which also configures agents; the README documents `--skip-config` ("binary only, no agent setup") and a manual install from release archives (README "Quick Start"). Indexes live in `${CBM_CACHE_DIR:-~/.cache/codebase-memory-mcp}`, one project per path. "Linked git worktrees are indexed as their own projects by default"; `ignore_worktrees` skips them on automatic paths, and then an explicit `index_repository` on a worktree is refused unless `index_worktree=true` (README "Auto-Index"). `auto_index` is off by default; `auto_watch` is on by default: a session's registered projects are watched while that session is connected (README "Auto-Index"). `.codebase-memory/graph.db.zst` is written only when `index_repository` is called with `persistence: true` (default false); once it exists, later indexes refresh it (README "Team-Shared Graph Artifact").

## Options

### Option 1: Neither

Sessions keep omp's language servers, `grep`, `read`, and the architecture doc. D-16 is superseded by "no optional code-intelligence tools for now".

Pros
- No new surface: nothing to install, no new MCP entry, no `.gitignore` edit, no stray artifact for `git add -A` to commit.
- This repository is small. For the symbol `decide` (`policy.ts:855`), omp's `lsp references` returned 5 results in 2 s: the declaration, the import in `safety-extension.ts:3`, the call at `safety-extension.ts:21`, the import in `policy.test.ts:3` and the call at `policy.test.ts:376` (`lsp` `references` on `factory/src/daemon/policy.ts:855`). Plain `grep -rnw decide factory/src` is noisier: 12 files, because `f.decide(...)` in tests and `shared/types.ts` use the same word for gate decisions. The language server separates them.
- `docs/factory/architecture.md` lists the daemon modules in a file table with their decision ids (rows from `:377`), which is the orientation a planner needs for this repository; neither tool replaces reading it, and graphify's AST build does not cover it.
- Cheapest to explain to sessions: nothing.

Cons
- Leaves D-16's stated intent (deterministic tooling in planner context and reviewer impact analysis, `:968`) unmet.
- No experiment tells us whether a graph helps on factory work beyond the two graphify probes below; codebase-memory-mcp stays unmeasured.
- `README.md:50-51`, `DEPENDENCIES.md:68-74` and `skills/prd/workflows/PlanPRD.md:148-149` already tell the PRD skill to use graphify "if available", so the repository half-promises graphify already.

Evidence: LSP result above; policy default branch (`policy.ts:844-851`); file count and doc size in Context.

### Option 2: graphify only

Use the graph that graphify builds from the code. Make it available per user: a personal session profile in `.factory/config.local.json` with an `append` text naming `graphify query/affected/explain`, and (optionally) a user-level `graphify-mcp` entry in `~/.omp/agent/mcp.json`. Do not commit an MCP entry.

Pros
- Installed already on this workstation, no new binary.
- Cheap per run: in a clean `git archive HEAD` copy of this repository, `time graphify update .` took **1.4 s** wall and produced 1794 nodes, 3399 edges, 133 communities, 3.8 MB in `graphify-out/` (`graph.json`, `graph.html`, `GRAPH_REPORT.md`, `manifest.json`, `cache/`). A fresh worktree has no graph, so each worktree that wants one pays this once, and again after the builder edits files.
- Pure CLI/skill: no MCP server, so nothing reaches policy `default:`; `graphify query`/`affected`/`explain` only read `graph.json`.
- Already referenced optionally by `skills/prd/workflows/PlanPRD.md:148-149`.

Cons
- Two probes on this repository, not a general result. (a) `graphify query "which code decides whether a tool call is allowed for a read-only role"` returned three nodes (`Call` in `policy.test.ts`, `Role` in `e2e-harness.ts`, `Role` in `policy.ts`); it did not name `decide` or `judgeCall`. (b) `graphify affected decide` returned `policy.test.ts`, `safety-extension.ts` and `omp.ts` (the last at depth 2, an `imports_from` edge); `graphify explain decide` showed `decide()` at `policy.ts:855` calling `judgeCall()`. So for a known symbol it found the same two files as the language server plus one transitive file, at file level with no call-site lines; a natural-language question missed. Nothing here shows it beating LSP, and nothing shows it losing on larger questions (communities, god nodes).
- Fresh worktrees have no graph; sessions must run `graphify update`, which writes `graphify-out/` into the worktree. The policy does not know `graphify` as a writer (`WRITERS`, `policy.ts:360`, lists `rm`, `touch`, `tee` … not `graphify`), so it is not refused. For plan/review containment resets the tree afterwards (`:204`, `:236`); for the builder nothing does, and `git add -A` would commit 3.8 MB unless `.gitignore` is changed first (that edit belongs to the next sibling). A pre-built graph read with `--graph <path>` (`graphify --help`) avoids the write.
- Staleness: a graph built at session start is correct only until the builder edits files; `graphify update` again.
- The installed skill is older than the package (warning on every command).

Evidence: commands and outputs above; `graphify --help` for `update`, `query`, `affected`, `--graph`.

### Option 3: codebase-memory-mcp only

Install the binary and declare it in the committed `.mcp.json` (like shadcn) so every factory session in every clone sees it, or per user in `~/.omp/agent/mcp.json`. All facts below are from the upstream README; the tool was not run here.

Pros
- Purpose-built for agents: the README lists callers/callees, `detect_changes` (impact of a diff) and search tools, and reports "10× lower token use" and "2.1× fewer tool calls" on a 31-repository study (<https://arxiv.org/html/2603.27277v1#S4.SS1>; vendor-reported, from workloads unlike this repository, not checked). `detect_changes` matches the reviewer's need (impact analysis, `architecture.md:968`).
- Indexing is fast on small repositories by the vendor's table (Django ~6 s, README "Performance").
- A missing binary does not stop a session by default (measured in Context).
- Per the README it indexes documents as well as code, which would cover `architecture.md`; not verified.

Cons
- Not installed here. The default installer edits the user's agent configs; `--skip-config` and a manual install exist (README "Quick Start"), so installing it need not touch omp's or Claude's config. It is still a native binary and, per the README, a shared per-account coordination daemon (README "Session Coordination Daemon").
- Index per project path: each factory worktree is a new path and becomes its own project in `~/.cache/codebase-memory-mcp`; worktrees leave "a permanent index of the same repository" unless `ignore_worktrees` is set, and with it the tool needs `index_worktree=true` for exactly our paths (README "Auto-Index"). The cache is outside the worktree, so plan/review containment does not remove it. Cost per run is one index of this repository per worktree; not measured; by the Django figure plausibly seconds [INFERENCE], and the cache grows by one project per run until someone deletes projects.
- Watching: with `auto_watch` on (default) a session's registered project is watched while that session is connected, then released (README "Auto-Index"), so it is not unbounded background load, but it is background indexing per worktree.
- Sharing a baseline is possible: committing `.codebase-memory/graph.db.zst` lets a fresh clone import it, then index incrementally (README "Team-Shared Graph Artifact"). The README says the artifact is rewritten on each index, including watcher refreshes, and warns that committing every rewrite grew one team's history to ~6 GB; it advises a committed cadence (release, milestone, nightly) or LFS. For the factory that means either no shared baseline, or a deliberate refresh policy; and once the artifact exists, an indexing session refreshes it in the worktree, which the builder's `git add -A` would commit.
- Safety: its MCP tools reach `policy.ts` `default:`, which only tests path-like arguments against credential paths (`:844-851`). `index_repository` writes to the cache dir (outside containment) and, with `persistence: true` or an existing artifact, into the worktree; containment reverts that for plan/review only.
- One version at a time: the README requires all active CBM processes to run the exact same version, build and cache root, and a conflicting process is rejected (README "Session Coordination Daemon"). Parallel factory runs would share one daemon; how omp surfaces a rejected server (tool failure vs session failure) was not tested.
- On TypeScript the README claims "Hybrid LSP" type resolution; its gain over omp's language server on 123 files is unmeasured.

Evidence: README sections cited; `which codebase-memory-mcp` empty; omp missing-server behaviour in Context.

### Option 4: Both

Use graphify for graph/report orientation and codebase-memory-mcp for call/impact queries.

Pros
- Covers the planner (orientation) and reviewer (impact) cases named by D-16.

Cons
- Carries the cons of Options 2 and 3, and the sessions would be told when to use which of two overlapping graph tools plus language servers and `grep`. D-162 keeps fixed prompt text under 200 words (`architecture.md:140`), and profile text rides on top of it.
- Two index lifecycles, two staleness problems, two artifact directories that `git add -A` would commit.
- Only graphify was run, so no evidence either way on whether the two complement each other on this repository.

Evidence: as for Options 2 and 3.

## Recommendation

**Option 1: neither, for now,** with D-16 superseded and the question reopened only if a measured need appears.

Evidence it rests on:
1. The one tool that could be run (graphify) matched the language server at file level on a known symbol and missed on a natural-language question (Option 2). The other could not be run, and its per-run cost depends on settings (`ignore_worktrees`, `persistence`) that cut against fresh worktrees.
2. Both tools write into places the factory commits or the policy cannot see (Context, Safety surface): `graphify-out/` and `.codebase-memory/` are not ignored, and MCP tools bypass the write checks.
3. The architecture doc's module table already orients a planner on a 123-file repository.

If the human prefers to keep trying one: **Option 2 with a per-user profile (`.factory/config.local.json`) only**, builder node only, nothing committed, `graphify-out/` ignored first. It is installed, rebuilds in 1.4 s, and a missing `graphify` binary changes nothing for other clones. Sessions would have to work unchanged when `graphify` is absent, since D-129 profile text is only an instruction.

Open question for the human: is the goal to save tokens on this repository, or to try the tools on a larger target repository? If the latter, this ADR's evidence does not apply (repository size is the deciding factor).

## Decision

**Option 1: neither, for now.** Factory sessions (planner, builder, reviewer) use omp's language servers, `grep`, `read` and `docs/factory/architecture.md`. graphify and codebase-memory-mcp are not wired in by the factory: no committed `.mcp.json` entry, no `.factory/config.json` profile, no prompt text. This supersedes D-16.

Human's note at the decision gate: "1, neither for now".

## Consequences

Good
- Nothing to install, no new MCP entry, no new session text, no new artifact directory for `git add -A` (`worktrees.ts:56-61`) to commit by accident, and no `.gitignore` change needed.
- The factory adds no new tool to the policy's `default:` branch (`policy.ts:844-851`). It does not close that gap: `shadcn` (committed `.mcp.json`) and `untitledui` (user config) are MCP servers whose writes the policy already does not check, and a user can add more in `~/.omp/agent/mcp.json`. Plan/review containment (`architecture.md:204`, `:236`) covers worktree writes by any of them; writes outside the worktree are not covered.
- Sessions and clones behave as they do today.

Bad
- D-16's intent (deterministic tooling for planner context and reviewer impact analysis) stays unmet, and no experiment will say whether a graph helps on factory work. codebase-memory-mcp was assessed from its README only.
- `README.md:50-51`, `DEPENDENCIES.md:68-74` and `skills/prd/workflows/PlanPRD.md:148-149` still say to use graphify "if available". That stays optional and is the user's, outside the factory's profiles.
- The roadmap row sf11 (`architecture.md:968`) is deferred, not delivered.

Rules out
- A committed `.mcp.json` entry, a `.factory/config.json` profile, or factory prompt text for either tool.
- The next sibling (installing tools, editing `.mcp.json`, `.factory/config.json`, `.gitignore`) has nothing to do for this decision.

Reopen if a measured need appears (for example a much larger target repository, where the size argument no longer holds). A new ADR then supersedes this one and must, before any tool is enabled, decide the `graphify-out/` / `.codebase-memory/` ignore entries, MCP write policy for read-only roles, and what text sessions get, and must keep sessions working unchanged when the tool is absent.
