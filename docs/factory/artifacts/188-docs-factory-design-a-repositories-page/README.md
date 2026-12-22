# Repositories page (#188): final design

A page that lists every registered repository with the state of its main branch, its work and its settings. It replaces the one-pill-per-repository row in the app header.

Files in this folder:

- **Images**, one PNG per artboard, exported from the design canvas.
- **Sources** of the same artboards, as `.dc.html` files, and `canvas.json`, their layout on the canvas. They hold the exact text, sizes and colours drawn.

| Image | Source |
|---|---|
| `A · 15 repositories.png` | `Main.dc.html` |
| `A · 15 repositories, dark.png` | `A-Dark.dc.html` |
| `A · 2 repositories.png` | `A-Two.dc.html` |
| `A · No repositories yet.png` | `A-Empty.dc.html` |
| `A · Phone, 320px.png` | `A-Phone.dc.html` |
| `A · One repository, its own page.png` | `A-Repository.dc.html` |
| `B · 15 repositories.png` | `B-Fifteen.dc.html` |
| `B · 15 repositories, dark.png` | `B-Dark.dc.html` |
| `B · 2 repositories.png` | `B-Two.dc.html` |
| `B · No repositories yet.png` | `B-Empty.dc.html` |
| `B · Phone, 320px.png` | `B-Phone.dc.html` |
| `Header · all is well.png` | `Header-Clear.dc.html` |
| `Header · 2 of 15 need attention.png` | `Header-Attention.dc.html` |

The repositories, commits, times and counts in the images are invented sample data.

## Chosen design

**A mix: direction A's table, with direction B's rows that expand in place.** Human's choice: "A's table, B's expanding rows". No single image draws the mix; build it from two:

- **The table** is `A · 15 repositories.png` (dark: `A · 15 repositories, dark.png`). One plain table, like the Projects page. Red and down repositories are the first rows, then the rest by name. There are no groups and no red-bordered box.
- **The expanded row** takes its content from the open `api` row in `B · 15 repositories.png` (dark: `B · 15 repositories, dark.png`): three groups side by side, "Main branch", "Work items" and "Settings · read-only". It opens under the table row, across all columns.

Why this mix:

- A table matches the Projects page and stays compact with many repositories: one row is about 56px.
- A red or down row says what is wrong and what to do in its Main cell, so nothing has to be opened to act on it.
- Settings are looked at rarely, so they sit behind the row and need no page or route of their own.

What is not built from the drawings:

- **`A · One repository, its own page.png`**: the page per repository is dropped. Its three groups are the expanded row.
- **The groups "Needs attention" and "No action needed"** in `B · 15 repositories.png`, and the red callout inside B's open red and down rows. The Main cell of the table already carries that text.
- **`B · 2 repositories.png`, `B · No repositories yet.png`, `B · Phone, 320px.png`**: use `A · 2 repositories.png`, `A · No repositories yet.png` and `A · Phone, 320px.png`. `B · Phone, 320px.png` is still the reference for how the three groups stack in an expanded row at 320px.

Changed along the way, before the choice:

- The sidebar is 256px wide so the "2 need attention" badge fits beside "Repositories".
- The gate badge reads "1 gate waiting", not "1 gate waiting for you", so it fits its column.
- Table columns are 27% Repository, 35% Main, 20% Work items, 18% In progress.
- "Folder" was added as the first row of the Settings group.

Decisions made for the mix, not drawn anywhere (assumptions, open to change):

- Every row is closed when the page loads, red and down too.
- Which rows are open is component state. It is not kept in the URL.
- The repository name is the label of the row's expand button. It is no longer a link.
- Times are drawn as "12 min ago". The app has only `formatTime` (`factory/ui/src/lib/format.ts`), which gives a full local date and time; use it unless a relative format is added.

## Routes and components

**Route.** New file `factory/ui/src/routes/repositories.tsx`, `createFileRoute('/repositories')`, written like `factory/ui/src/routes/projects.tsx`: a `Stack space="200"` with `<h1 className="text-2xl font-semibold">Repositories</h1>`, a summary line, then the table. `routeTree.gen.ts` is generated. No `/repositories/$name` route.

- **Summary line** under the title, muted: "15 repositories · 2 need attention · 11 green · 2 unchecked". With nothing red or down and one state only: "2 repositories · all green" (`A · 2 repositories.png`).
- **Order**: red and down first, by name; then all others by name (`localeCompare`).
- **Read-only**: no buttons to add or remove a repository.

**Table columns** (`A · 15 repositories.png`):

| Column | Content |
|---|---|
| Repository | Expand button (chevron and name, semi-bold); under it the folder path, small, monospace, muted |
| Main | State badge, then commit (7 characters) and check time. Red and down add the reason and a "What to do:" line; see States |
| Work items | Link "53 work items" to the Work items page filtered to this repository; under it the counts by status, muted: "1 active · 1 blocked · 3 queued · 48 done" (zero counts left out, `cancelled` left out) |
| In progress | Badges "2 running" (progress tone) and "1 gate waiting" (attention tone). Neither: the text "Nothing running", muted |

- **Work items link**: `<Link to="/" search={{ repository: [name], done: true }}>`. `repository` and `done` are existing search parameters (`factory/ui/src/lib/items-search.ts`); `done: true` makes the list match the count, which includes done items.
- **Expanded row**: a second `<tr>` right after the repository's row, holding one cell with `colSpan` over all columns. Inside it the three groups in a grid, `repeat(auto-fit, minmax(224px, 1fr))`, gap 24px by 32px, each a small muted heading over label and value pairs:
  - **Main branch**: State, Commit, Checked.
  - **Work items**: one line per status with a count above zero, then "Runs in progress" and "Gates waiting", then the link "View 53 work items" (same target as above).
  - **Settings · read-only**: Folder, Base branch, Test command, Design document. Values are monospace and wrap anywhere; a test command can run to several lines.

**Sidebar**, `factory/ui/src/components/app-sidebar.tsx` (changed). Add a fifth entry after Gates: "Repositories", `<Link to="/repositories" />`, active when the path is `/repositories`, with a lucide icon such as `FolderGit2`. While any repository is red or down, add a `SidebarMenuBadge` in the abnormal tone reading "2 need attention" (`Header · 2 of 15 need attention.png`); otherwise no badge (`Header · all is well.png`).

**Header**, `factory/ui/src/components/main-health.tsx` (changed), mounted in `factory/ui/src/routes/__root.tsx` (unchanged).

- `MainHealthIndicator` no longer draws one badge per repository. While no repository is red or down, and while health is loading or failed, it renders nothing (`Header · all is well.png`).
- Otherwise it renders one link at the right of the header, in the abnormal tone: "2 of 15 repositories need attention", to `/repositories` (`Header · 2 of 15 need attention.png`). Keep `ml-auto` and `data-testid="main-health"`.
- `RepositoryMainBadge` in the same file stays: `factory/ui/src/routes/running.tsx` uses it.
- "Needs attention" means `main?.status === 'red' || error !== undefined`, the same test `RepositoryMainBadge` calls `abnormal`. Put it in one shared function.

**Reused as they are:**

| File | Used for |
|---|---|
| `factory/ui/src/components/ui/table.tsx` | `Table`, `TableHeader`, `TableBody`, `TableRow`, `TableHead`, `TableCell`; `Table` already scrolls sideways in a box |
| `factory/ui/src/components/status-badge.tsx` | `TONE`: `normal` for Green and Unchecked, `abnormal` for Red and Down, `progress` for running, `attention` for gates |
| `factory/ui/src/components/ui/badge.tsx` | `Badge variant="outline"` with `border-transparent` and a tone, as `RepositoryMainBadge` does |
| `factory/ui/src/components/layout.tsx` | `Stack`, `Inline` |
| `factory/ui/src/components/ui/skeleton.tsx` | Loading state |
| `factory/ui/src/lib/events.ts` | `useResource(api.health(), { refetchOn: ['main.red', 'main.green', 'repository.created', 'repository.deleted'] })` and `useResource(api.items(), { refetchOn: ['item.created', 'item.updated'] })` |
| `factory/ui/src/lib/active-runs.tsx`, `factory/ui/src/lib/running.ts` | `useActiveRuns()` and `classify()` for runs and gates per repository |
| `factory/ui/src/lib/items-search.ts` | `ITEM_STATUSES` for the order of status counts |
| `factory/ui/src/lib/format.ts` | `formatTime` |

The app's own tokens (`bg-surface`, `bg-surface-sunken`, `text-muted-foreground`, the `TONE` classes, Geist) replace the hex colours in the drawings.

**What the two endpoints return today** (`factory/src/shared/types.ts`):

- `GET /api/health`: per repository `name`, `path`, `main` (`sha`, `status` green or red, `checked_at`; null until first checked) and `error` when down.
- `GET /api/items`: every item with `status` and `repository` (a name, or null). Counts by status per repository are computed in the page. Items with no repository are not shown on this page.

**Fields the design shows that neither endpoint returns:**

| Field shown | Where it is today |
|---|---|
| Base branch | `git.baseBranch` in the repository's `.factory/config.json`; no endpoint returns it per repository |
| Test command | `defaultTestCmd` in the same config; no endpoint returns it |
| Design document | `architectureDoc` in the same config, a path or null; no endpoint returns it |
| Runs in progress | Not in health or items. `GET /api/runs/active` has it: runs with `classify(run) === 'running'`, by `run.item.repository` |
| Gates waiting | Not in health or items. `GET /api/runs/active` has it: gates with `closed_at === null` in each run's `gates`, by `run.item.repository` |
| Time a repository went down ("since 09:42" in `A · 15 repositories.png`) | Returned nowhere. Leave it out unless the daemon starts recording it |

The three settings need a daemon change. A suggestion, not a decision: add `config?: { baseBranch: string; defaultTestCmd: string; architectureDoc: string | null }` to `RepositoryHealth`, absent when the repository is down. Until then the Settings group can show only Folder.

## States

One repository's state comes from its `RepositoryHealth`. Down is checked first.

| State | When | Badge | Main cell | Expanded row, "State" |
|---|---|---|---|---|
| Green | `main.status === 'green'` | "Green", normal tone (grey) | Commit and check time | "Green: its tests passed" |
| Red | `main.status === 'red'` | "Red", abnormal tone (solid red, white text) | Commit and check time, then "Tests failed on main. New code changes are blocked here. Planning and research still run." and "**What to do:** Get the tests passing on main. The next check unblocks code changes." | "Red: its tests failed" |
| Unchecked | `main === null`, no `error` | "Unchecked", normal tone (grey) | "tests run once a code change is queued", muted | "Unchecked: tests run once a code change is queued"; Commit "None yet"; Checked "Not yet" |
| Down | `error !== undefined` | "Down", abnormal tone | "The factory cannot use this repository.", then the `error` text in monospace, such as `config.json: unknown key port`, then a "**What to do:**" line | "Down: not tested" |

- **Green and unchecked look the same weight.** Unchecked is normal: it must not read as a warning, and it does not count toward "need attention".
- **Red and down** are the only rows with colour, and the only ones counted in the header line, the sidebar badge and the summary line.
- **The down "What to do" line** is drawn as "Correct config.json in this repository. It comes back on the next check." That fits a config error only. The `error` can be something else, so build a general line: "Fix the cause named above. The repository comes back on the next check."
- **Not verified**: that the factory checks a red main or a down repository again without a restart. Confirm it in the daemon before shipping both "next check" sentences.

Page states:

- **Loading** (health not yet answered): the title, then `<Skeleton className="h-24 w-full" />`, as on Projects. No summary line. The header shows nothing about repositories. Not drawn.
- **Failed to load**: the title, then `<p role="alert" className="text-destructive">Failed to load repositories: {error.message}</p>`, as on Projects. The header shows nothing. Not drawn.
  - If only items or active runs fail, still show the table from health; put "—" in the Work items and In progress cells.
- **No repositories** (`A · No repositories yet.png`): summary line "No repositories yet", then one panel, at most 640px wide:
  - heading "No repositories yet";
  - "Add one or more from a terminal, each by its folder path:";
  - a code block with `factory repo add <path>...`;
  - muted: "This page is read-only. Repositories are added and removed from the command line."
- **Two repositories, both green** (`A · 2 repositories.png`): the same table with two rows; no header line, no sidebar badge.
- **Dark mode** (`A · 15 repositories, dark.png`): slate surfaces, never black; the same badges in the dark variants `TONE` already has.

## Accessibility

**Keyboard**

- Tab order follows the screen: sidebar toggle, the header link when shown, sidebar entries, then row by row: expand button, "work items" link.
- The expand control is a real `<button>` holding the chevron and the name. Enter or Space opens and closes it. Focus stays on the button; the opened content comes next in the Tab order (its "View work items" link).
- The header line and every link are real links (`Link`). Nothing clickable is a `div`.
- Focus is visible on every control: the ring Projects uses (`focus-visible:ring-3 focus-visible:ring-ring/50`).

**What a screen reader hears**

- A table with column headers (`scope="col"`: Repository, Main, Work items, In progress). The Repository cell is the row header (`<th scope="row">`), so each cell is announced with its repository's name.
- The expand button: its name is the repository name, with `aria-expanded` true or false and `aria-controls` pointing at the expanded row. The chevron is `aria-hidden`.
- Every state as a word: "Green", "Red", "Unchecked", "Down", "2 running", "1 gate waiting". No state is carried by colour alone. Do not rely on `title` for any of it.
- The header link reads in full: "2 of 15 repositories need attention". The sidebar entry reads "Repositories, 2 need attention", and carries `aria-current="page"` on this page.
- The load failure is `role="alert"`.
- The nav is labelled ("Main"); the page has one `<h1>`; the group headings in an expanded row are headings.

**Contrast**

- All text must reach WCAG AA, 4.5:1, small muted text included: paths, commits, status counts, column headers. Check `text-muted-foreground` on both `bg-surface` and `bg-surface-sunken`, in light and dark.
- The drawn pairs were chosen to pass and estimated by calculation, not measured with a tool: white on red `#b42318` about 6.6:1; muted `#5a6068` on canvas `#f3f4f5` about 5.8:1. The build uses the app's tokens, so measure those.
- The red badge is solid with white text in both modes. Amber and blue-grey badges use dark text on a light fill in light mode and the reverse in dark mode.

**The 320px layout** (`A · Phone, 320px.png`)

- The sidebar is closed; the toggle in the header opens it. The toggle is 44px square.
- The header line moves to a strip of its own under the header, full width, so it never wraps over the app name.
- The table keeps two columns: Repository 66%, Main 34%. The Work items and In progress columns are hidden; their content moves into the Repository cell, under the path: the reason and "What to do" for red and down, then the badges, then the "work items" link.
- Nothing scrolls sideways at 320px. Long names such as `customer-notifications-service` and long paths wrap anywhere (`overflow-wrap: anywhere`); they are never cut off.
- The Main cell holds the badge, with the commit and time wrapped under it.
- An expanded row spans both columns and its three groups stack in one column, as in `B · Phone, 320px.png`. Long test commands wrap.
- Rows are at least 44px tall, and the expand button fills the width of its cell so it is easy to hit.
