# Work Items page as collapsible sections with progress (#164): final design

Wireframe: `wireframe.html` (static, drawn from `factory/test/ui-seed.ts`; ids assume batch order `prd`=#1 … `b1`=#15). The options draft stays in `option-1.html` and `option-2.html`.

## Chosen design

**Option 1: the top-level item is the section, nested items are indented rows.** Human's note (design gate, Choose): "Option 1 is my choice". No other feedback, so the draft's answers to the open owner questions stand unless changed below.

The five answers, as built:

1. **Section** = a depth-0 row of `treeRows` (`factory/ui/src/lib/item-tree.ts:57`), whatever the filters: no parent on `/`; on `/projects/$key`, a parent outside the project (D-90); with Show parents off, a match whose ancestors are all unshown (they fail the filters, or are closed while done is off). With Show parents on, those ancestors stay as context rows, so the section is the top-level ancestor. So searching `#6` with Show parents off makes #6 Flaky test a one-row section of its own, with its own status badge and progress `0/1`. The section's progress, in every case, counts its header item's whole subtree in the scoped item list, unfiltered. A childless root is a one-row section (header only, no chevron). No `Standalone items` section, no project sections.
2. **Buckets**: active = `active`, `blocked`; next = `queued`, `ready`; backlog = `draft`; closed = `done`, `cancelled`. A section's bucket is its header item's status; a header that does not match the filters (a context header, below) ranks by the best bucket among its shown rows, so open work never sorts after backlog under a closed or draft ancestor. Order at every depth: bucket, then `work_items.priority` DESC, then the `sort`/`dir` params (id asc by default). Closed sections come after backlog and show only with `?done=true` or a Status filter that selects `done` or `cancelled`.
3. **Progress** = done leaves over leaves in the whole subtree, cancelled leaves left out, counted over the whole section whatever the filters or the done switch hide. A childless root is its own leaf (`0/1`, `1/1`). Drawn as a bar plus the text `3/8 done`. `0/0` draws an empty bar and `0/0 done`.
4. **Nesting** = indented rows as the tree is today (`0.5 + depth × 1.25` rem); a nested parent row shows a plain `n/m` count, no bar.
5. **Collapse and done**: active-bucket sections start expanded, next and backlog start collapsed, in memory only. `Show done` switch writes `?done=true` (absent when off). When the Status filter selects `done` or `cancelled`, closed rows show regardless, and the switch is drawn on and disabled, with the hint `set by Status filter`, so it never contradicts the list; clearing the Status filter returns it to its URL value. Turning the switch off with no such Status filter hides closed rows again. `type`, `status`, `project`, `q`, `parents`, `sort`, `dir` keep their meaning. A section is shown when at least one of its rows matches (with Show parents, a non-matching ancestor with a matching descendant stays as a muted context row, and a non-matching top-level ancestor is a muted context header, tagged `(context)`, with its true whole-subtree progress; this includes a closed ancestor of an open match, whose badge reads `done`). A section with no shown row beneath its header has no chevron, like a childless one.

Changed from the option, and why:

- **A filter expands the sections it shows.** The draft left them at their bucket default, so a `q` match inside a collapsed backlog section showed only a closed header: the search result was hidden. While any of `type`, `status`, `project`, `q` is set, every shown section defaults to expanded. A user's own chevron toggle (kept per root id in memory) wins over any default, and clearing the filters returns un-toggled sections to their bucket default.
- **Sort control reads `Then sort by`.** Bucket and priority rank first, so `sort`/`dir` only orders ties; the old label `Sort by` would promise more. An explicit sort does not override the buckets (the draft's open question, answered: no, because the owner asked for active, next, backlog order). The URL param names are unchanged.
- **Closed rows keep a date, open rows drop both.** The draft dropped Opened and Closed. Now a closed row (visible only with done shown) ends with `closed 2026-12-10`; Opened goes (it is on the item page). This keeps `sort=closed` explicable.
- **Muted context rows say so.** A non-matching ancestor row (Show parents) is muted and italic, and has the text `(context)` after the title (visible and read by screen readers), because grey alone is a colour-only cue.
- **Done-hidden line** reads `n done items hidden`: closed rows hidden only by the switch being off (they match type, project and search), at the end of an expanded section. Not shown while a Status filter is set, because then the filter decides which statuses show.
- **Roots stated for every mode.** The draft defined sections only by parentless items; the build must use `treeRows` depth-0 rows, which also covers Show parents off and filtered lists (see 1 above).
- **Added frames**: `/projects/OPS` (D-90 roots), Status = done with the disabled switch, and the loading, error and empty states.

Not chosen: **Option 2** (nested collapsible blocks, synthetic `Standalone items` section, everything collapsed): more state and clicks, a synthetic section with no status that sorts last whatever its members' status, and a nesting rule that departs from `treeRows`. Standalone grouping can be added later without touching the rest, if loose one-row sections multiply.

## Routes and components

Routes (both exist, unchanged): `/` (`factory/ui/src/routes/index.tsx:17`) and `/projects/$key` (`factory/ui/src/routes/projects_.$key.tsx:35`). Both render `ItemsView` (`factory/ui/src/components/items/items-view.tsx:17`) and read items from `api.items()` (refetched on `item.created`/`item.updated`, `items-view.tsx:18`). No daemon or API change: `ItemSummary` already has `status`, `priority`, `parent_id`, `project_key`, `open_deps`, `closed_at` (`factory/src/shared/types.ts:27`).

| Piece | Status | Data it shows |
|---|---|---|
| `ItemsView` filter bar (`items-view.tsx:28-59`) | exists, extended | Type, Status, Project (hidden under `/projects/$key`), Search, `Then sort by` (relabelled), Show parents, and a new `Show done` switch (same `Switch` as Show parents, `components/ui/switch.tsx`) writing `?done=true`. The filter bar stays an `Inline` that wraps. |
| `ItemsSearch` / `validateItemsSearch` (`factory/ui/src/lib/items-search.ts:7`, `:21`) | exists, extended | New `done?: true`, stored `undefined` when off so it stays out of the URL, like `parents`. |
| `treeRows`, `itemMatcher`, `itemLabel` (`factory/ui/src/lib/item-tree.ts:57`, `:15`, `:11`) | exists, reused | Roots, depth, `matched`. The new ordering (bucket, priority DESC, then sort) replaces the sibling comparator at every depth. `itemMatcher` additionally rejects `done`/`cancelled` unless done is shown or Status selects them. |
| `ItemTree` (`components/items/item-tree.tsx:14`) | exists, replaced | Today a `Table` of `treeRows`. Becomes the list of sections: groups `treeRows` output by root, in order. |
| `ItemSection` | new | One root: header and, when expanded, its rows. |
| `SectionHeader` | new | Chevron button (hidden for a childless section), `#id KEY-n`, type, title link (an `h2`), `StatusBadge`, `ProgressBar`. |
| `ProgressBar` | new | Neutral grey bar plus label `n/m done`. The same fraction as the `n/m` count on nested parents. |
| Item row | new, replaces the `TableRow` (`item-tree.tsx:27-41`) | `#id KEY-n`, type, title link indented by depth, `n/m` for a parent, `StatusBadge` (`components/status-badge.tsx:32`), `Blocked by` count (`blocked by n`, from `open_deps`), `closed <date>` for closed rows. |
| `Surface` (`components/layout.tsx:27`) | exists, reused | One per section, on the `surface-sunken` canvas (`docs/factory/ui-design.md:33`). |
| `lib/section-progress` (pure) | new | `progress(root, items)`: done and total leaves in the subtree, cancelled excluded. Unit-testable without the DOM. |

Collapse state: a `Map<rootId, boolean>` in `ItemsView`, not in the URL. Default for a section without an entry: expanded if its bucket is active, or any filter is set; else collapsed. A childless section has no state.

Progress edge cases: a parent with only cancelled children has 0 leaves and shows `0/0 done`; a done root with open children keeps its done status and shows its true fraction.

## States

| Screen or component | Loading | Empty | Error | What the user can do |
|---|---|---|---|---|
| Items page (`/`, `/projects/$key`) | Filter bar live; five skeleton rows (`Skeleton`, as today at `items-view.tsx:59`). Existing sections stay on screen while a refetch runs (no skeleton on refetch). | Filtered: `No items match.` plus `Clear filters` link (keeps `parents`, `sort`, `dir`; as today). No filters but every item closed and done off: `No open items.` plus a `Show done` link. No items at all: `No items.` | `Failed to load items: <message>` (`role="alert"`). Filter bar stays; changing a filter does not retry. The next `item.*` event refetches. | Change filters, clear them, show done. |
| Section | n/a (items load as one) | Section whose subtree has no shown rows (only the header matches): header only, no chevron. Closed rows hidden by done: footer `n done items hidden`. | n/a | Toggle the chevron; follow the title link to `/items/$id`. |
| Progress bar | n/a | `0/0 done`: empty track, text only. | n/a | Read-only. |
| `/projects/$key` | As the page. | As the page, scoped to the project. | Unknown key: `Project not found` (existing, `projects_.$key.tsx`). | As the page, minus the Project filter. |

## Accessibility

- **Keyboard path and focus order**: filter bar controls in document order (Type, Status, Project when shown, Search, Then sort by key and direction, Show parents, Show done); then per section: the chevron button, the title link, then each row's title link in tree order. A collapsed section's rows are removed from the DOM, so they are not tab stops; a collapsed list is one chevron and one link per section. Enter and Space on the chevron toggle; focus stays on the chevron after the toggle. No custom roving focus or arrow-key model.
- **Landmarks and structure**: each section is a `<section aria-labelledby>` pointing at its title `h2` (headings are the quick-nav path for screen readers). Rows are a nested `<ul>`: list nesting conveys depth, so no `aria-level` and no colour or indent alone. Indent is visual only.
- **Chevron**: a `<button>` with `aria-expanded` and `aria-controls` the rows' list id, accessible name `Collapse <title>` / `Expand <title>` (the glyph is `aria-hidden`). Target at least 24 by 24 CSS px at every width (WCAG 2.2 SC 2.5.8, as drawn); the title link beside it is a second, larger target.
- **Progress bar**: `role="progressbar"`, `aria-valuemin=0`, `aria-valuemax=<leaves>`, `aria-valuenow=<done>`, `aria-valuetext="3 of 8 done"`, labelled by the section title. The visible `3/8 done` text is always there. At `0/0` the track is `aria-hidden` and the text remains (a progressbar with max 0 is invalid). A nested `n/m` count is plain text (`1/7`), preceded by a visually hidden `done:`.
- **Colour never carries meaning alone**: status stays a text badge in the HMI palette (`docs/factory/ui-design.md:56-61`, `TONE` in `status-badge.tsx:9`). The bar fill is neutral grey on a bordered track, so it reads as a length at any colour vision. A context row is muted, italic and marked `(context)`. `blocked by n` is text.
- **Contrast**: body, muted and label text at least 4.5:1 on `surface` and `surface-sunken` in light and dark (`--muted-foreground` is tuned for that, `ui-design.md:72`). The bar track border and fill, and the chevron border, at least 3:1 against their background (WCAG 1.4.11).
- **Show done**: a `Switch` with a visible label, the same pattern as Show parents; its state is also the URL. When a Status filter selects `done` or `cancelled`, the switch is checked and `aria-disabled`, with the visible hint `set by Status filter` as its description (`aria-describedby`), so a user who cannot turn it off is told why; the footer `n done items hidden` is not shown.
- **Focus visibility**: the existing ring (`focus-visible:ring-3 ring-ring/50`, as on the title link in `item-tree.tsx:32`) on the chevron and links.
- **Live updates**: `item.updated` refetches rows in place; no `aria-live` region (a progress change is not announced; the user reads it on demand). Toggle state survives a refetch because it is keyed by root id.
- **Motion**: none required. Expand and collapse are instant; if an animation is added it is under `motion-safe:` and under 150 ms. The bar fill has no transition.
- **320 px**: no horizontal scroll. The filter bar wraps; a section header is three lines (chevron, id and type; title; badge, bar and label), as drawn; the bar is 90 px and the label never wraps off. Rows are two lines: id, type and badge, then title and the dependency/closed text. Text uses relative units, so 200% zoom reflows the same way.
