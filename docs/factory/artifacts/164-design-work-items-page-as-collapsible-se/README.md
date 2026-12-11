# Work Items page as collapsible sections with progress (#164)

## Problem and constraints

The Work Items page is one flat table: a tree of every item, done ones included, ordered by id (or by the `sort`/`dir` params). Nothing says how far a PRD or feature has got, and finished work buries the open work. The owner's sketch: a filter bar on top; below it full-width sections, each with a title and a progress bar; sections collapse to title and bar and expand to rows; done items are hidden unless asked for; sections and rows run active, then next, then backlog.

What the design must fit:

- **Two routes, one component.** `/` and `/projects/$key` both render `ItemsView` (`factory/ui/src/components/items/items-view.tsx:17`). With `project` set, the Project filter is hidden and the list is scoped to that project (`items-view.tsx:31`, `:61`). An item whose parent is outside the project is a root there (D-90, `docs/factory/architecture.md:450`, `:966`).
- **Roots are defined by `treeRows`** (`factory/ui/src/lib/item-tree.ts:57`): an item hangs off its nearest *shown* ancestor, so with Show parents off a match can become a root. Sections must use the same notion of root. Matching is `itemMatcher` (`item-tree.ts:15`); with Show parents on, a match keeps its ancestors as muted rows (`item-tree.ts:46`, `item-tree.tsx:32`).
- **Existing URL contract**: `type`, `status`, `project`, `q`, `parents`, `sort`, `dir`, defaults stored as `undefined` so they stay out of the URL (`factory/ui/src/lib/items-search.ts:7`, `:21`). The new `done` param follows that rule (`?done=true` only when on). `ItemSummary` already carries `priority` and `open_deps` (`factory/src/shared/types.ts:27`, `:77`), so the daemon and API need no change.
- **Today's row** is ID with `KEY-n`, Type, Title (indented `0.5 + depth × 1.25` rem), Status badge, Opened, Closed, Blocked by (`factory/ui/src/components/items/item-tree.tsx:27-41`). The filter bar is an `Inline` that wraps (`items-view.tsx:28`).
- **UI foundations** (`docs/factory/ui-design.md`): a container sits one level above what it is on (`:16`), so each section is a `Surface` on the `surface-sunken` canvas (`:33`); spacing from the `Stack`/`Inline` scale (`:20-35`); grey canvas, colour only for states that need a person, and colour never carries meaning alone (`:56-61`). So: the bar always has a text label (`3/8 done`) and `role="progressbar"` with `aria-valuenow`; the fill is neutral grey (progress is normal, not a state); the chevron button has `aria-expanded`; status stays a text badge.
- **Out of scope**: any change to `factory/ui/src`, the daemon or the API; new dependencies; the Running and Gates pages. This item only draws.

### Seed data the wireframes use

From `factory/test/ui-seed.ts:37-56` (ids assume the batch order: `prd`=#1 … `b1`=#15). Roots on `/`:

| Root | Status | Leaves | Done leaves | Bucket |
|---|---|---|---|---|
| #1 Demo PRD (DEMO) → #2 Views → #3 Scaffold (done), #4, #5, #6, #7 (OPS), #12, #13; and #8 Offline sync | active | 8 | 1 | active |
| #9 Review recent runs (OPS) → #10, #11 | blocked | 2 | 0 | active |
| #15 Sidebar flickers on resize | draft | 1 | 0 | backlog |
| #14 Icon options | done | 1 | 1 | closed (hidden) |

The next bucket is empty in the seed (nothing is `queued` or `ready` at the root), so the wireframes show Active then Backlog. All priorities are assumed to be the default 0, so within a bucket the id tie-break decides.

On `/projects/DEMO` the list is scoped: #7 Docs (OPS) drops out, so Demo PRD is `1/7` and Views `1/6`. On `/projects/OPS`, #7 Docs becomes a one-row root (its parent #2 lives in DEMO) and Review recent runs is a section.

### Shared by both options

- **Q2, bucket mapping** (no reason to vary): active = `active`, `blocked`; next = `queued`, `ready`; backlog = `draft`; closed = `done`, `cancelled`, hidden unless `?done=true` or the Status filter selects `done`/`cancelled`. A section's bucket is its top-level item's status (the engine rolls it up). Order: bucket, then `priority` DESC, then the `sort`/`dir` params (id asc by default), at every depth. Visible consequence in the seed: in Views, #5 Runs view (queued) sorts below the blocked #12 and #13. `sort` now only orders items of equal bucket and priority.
- **Q3, progress**: done leaf items over leaf items in the whole subtree, cancelled leaves left out, counted over the whole section even when filters or the done switch hide rows. A childless top-level item is its own leaf (`0/1`, `1/1`). `0/0` (every leaf cancelled) draws an empty bar and `0/0 done`. Always a bar plus the text label.
- **Q5, done and filters**: `Show done` switch writes `?done=true`; Status = `done` or `cancelled` also shows them. Other URL params keep their meaning. A section shows when at least one of its rows matches; a section whose top-level item does not match but a descendant does shows its header muted (Show parents) as today's ancestor rows. Collapse state lives in memory only. An expanded section with hidden done rows ends with a `n done items hidden` line so the missing rows are explained.
- Row columns shrink to ID (`#id KEY-n`), Type, Title, Status badge, Blocked by. Opened and Closed are dropped from the rows (the table header goes with the table); see the owner questions below.

## Options

Both wireframes are static HTML, drawn from the seed: default state, collapsed, show-done, 320px, and (Option 1) a Status filter.

### Option 1: Top-level item is the section, indented rows

Wireframe: `option-1.html`.

1. **Section** = a root as `treeRows` defines it. Each childless root is a one-row section: header only, no chevron, bar `0/1`. Closed roots (#14) appear after Backlog when done is shown.
2. **Buckets** as above; no group headings, the order and the status badge in each header carry it.
3. **Progress** as above, in the section header; a nested parent row (#2 Views) shows a plain `1/7` count, no bar.
4. **Nesting** = indented rows, exactly the tree as it is today, children sorted by the same rule.
5. **Collapse**: active-bucket sections start expanded, next and backlog collapsed (a childless section has nothing to collapse), in memory. Chevron button toggles; the header title stays a link to the item.

What the user does: opens `/`, sees Demo PRD and Review recent runs open, scans bars (`1/8`, `0/2`), collapses what they don't care about, flips Show done to review finished work, filters by Status and keeps seeing whole-section progress.

Pros:
- Smallest change from today: same tree, same `treeRows` roots, same `matched`/muted rows, so filters and `parents` behave as they do now.
- Works unchanged on `/projects/$key`, including D-90 roots.
- Every root is a section, so nothing is hidden in a catch-all; header shape is uniform.
- One expand reveals the whole subtree; no per-block state.

Cons:
- Many childless roots (bugs, research items) become many one-row sections, each with a `0/1` or `1/1` bar that says little; on a repo with 50 loose bugs the page is 50 bars.
- A deep PRD expands into a long indented list; no way to fold Views alone.
- Next and Backlog sections start collapsed, so a user must expand to see `ready` children of a queued feature.

### Option 2: Nested collapsible blocks, Standalone items section, everything collapsed

Wireframe: `option-2.html`.

1. **Section** = a root that has children. Childless roots are gathered into one `Standalone items` section placed last (bar over its members: `0/1`, `1/2` with done shown); inside it, rows keep bucket, priority, sort order. Its position is last whatever the buckets of its members.
2. **Buckets** as above, applied to the sections and to rows at every depth; no headings.
3. **Progress**: bar and label on each section, and on each nested block.
4. **Nesting**: each depth-1 parent (#2 Views) is its own collapsible block with title, bar and `1/7`; leaf items at depth 1 (#8 Offline sync) are plain rows; deeper levels are rows inside the block, indented from it.
5. **Collapse**: all sections and blocks start collapsed, in memory; `Expand all` / `Collapse all` links above the list. Same `?done=true` and Status rules.

What the user does: opens `/` and gets three bars (Demo PRD `1/8`, Review recent runs `0/2`, Standalone items `0/1`), expands one, then expands Views inside it; uses Expand all to read everything.

Pros:
- Compact overview whatever the item count: a handful of bars, loose items out of the way.
- A big PRD can fold at its second level; Views carries its own progress.
- The Standalone section stops one-row sections from multiplying.

Cons:
- Two collapse levels and an Expand/Collapse all control: more state and more clicks; an overview with nothing open shows no active work until clicked, against the owner's "active first".
- Standalone is a synthetic section, not an item: no link, no status badge, and it is last even when a member is `active` (a loose active bug sits below a backlog PRD).
- On `/projects/OPS`, #7 Docs is a root with no children and lands in Standalone while its sibling feature is a section; the rule differs by route data, not by the item.
- Departs from `treeRows` (a block is a depth-1 node, which with Show parents off may be a different node), so the nesting rule needs its own code.

## Open questions for the owner

- Row columns: the tree today shows Opened and Closed dates. The wireframes drop them. Keep a Closed column when done is shown?
- With `sort=opened|closed|updated`, bucket and priority rank first, so the sort only reorders ties. Intended, or should an explicit sort override the buckets?
- Collapse state is memory-only (as asked); it resets on reload and on a filter that changes the section list.

## Recommendation

Option 1. It is the owner's sketch read literally: a root is a section, the tree stays as it is, and the existing rules for roots, matching and `/projects/$key` carry over, so the build is a regrouping of `treeRows` output plus a header and a bar. Starting active sections open keeps active work first, and starting the rest closed gives the overview Option 2 delivers by default. Its weak point is many one-row sections for loose items; if the owner sees that in real data, add Option 2's Standalone section later without changing anything else, since it only changes how childless roots are grouped.
