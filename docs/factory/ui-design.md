# Factory UI design

Foundations for the factory UI (`factory/ui`). Tokens live in `src/index.css`, primitives in `src/components/layout.tsx`, the status palette in `src/components/status-badge.tsx`.

## Elevation

Four surface levels after [Atlassian elevation](https://atlassian.design/foundations/elevation). Higher means closer to the user: lighter in dark mode, and in light mode a ring, with `surface-raised` also getting a subtle shadow. Each is a Tailwind color (`bg-surface-sunken`, `bg-surface`, `bg-surface-raised`, `bg-surface-overlay`).

| Level | Use | Light | Dark |
|-------|-----|-------|------|
| `surface-sunken` | App canvas behind everything | grey | slate-900, the darkest color in dark mode |
| `surface` | Default container (`Surface`) | white | between slate-900 and slate-800 |
| `surface-raised` | Cards on a surface or canvas (`--card`, the `Card` primitive) | white, subtle shadow (`shadow-raised`) | slate-800, no shadow |
| `surface-overlay` | Popovers, menus, dialogs (`--popover`) | white | lighter than slate-800 |

Dark mode uses Tailwind's slate ramp, never black: nothing is darker than slate-900.

Rule: a container sits one level above what it is placed on.

The raised shadow is the `--elevation-raised` token in `src/index.css` (exposed as `shadow-raised`). Dark mode sets it to a transparent shadow: the lighter fill carries the level there.

## Spacing and layout primitives

`Space` is a fixed scale after [Atlassian spacing](https://atlassian.design/foundations/spacing) (token names are Atlassian's; 100 = 8px).

| `space` | px | Tailwind |
|---------|----|----------|
| `050` | 4 | `gap-1` |
| `100` | 8 | `gap-2` |
| `150` | 12 | `gap-3` |
| `200` | 16 | `gap-4` |
| `300` | 24 | `gap-6` |
| `400` | 32 | `gap-8` |

- `Stack`: vertical flex column; `space` (default `100`).
- `Inline`: horizontal flex row; `space`, `align` (`start | center | end | baseline`, default `center`), `wrap` (default `true`).
- `Surface`: rounded container on `surface` with padding and an optional `title` rendered as an `h2`; children are stacked with `space` (default `150`).

Use these instead of ad-hoc `space-y-*` / `gap-*` on pages.

## Gate actions

An open gate card shows one button per eligible action, labelled as below with the direction as secondary text. Each button carries its consequence and where the note goes; those, the stored decisions and the rules are in [Gate actions](architecture.md#5-the-change-loop) (architecture.md, section 5), not here. A back that needs a note (Request changes, Re-plan) stays disabled until the note box has text; Cancel item asks for an inline confirmation.

| Gate class | forward | back | stop |
|---|---|---|---|
| merge | Merge | Request changes | Cancel item |
| failure, review budget | Open PR as-is (only when eligible) | Rework | Cancel item |
| failure, build budget | none | Rework | Cancel item |
| cost | Keep spending | none | Cancel item |
| plan | Create children | Re-plan | Cancel item |
| learn | Apply proposals | none | Cancel item |
| decision | Decide | none | Cancel item |
| design | Choose | none | Cancel item |

The learn gate is outside the architecture table: the daemon sends it no `actions` or `taken`, so its card draws Apply proposals and Cancel item itself, without a consequence or note destination, and a closed learn gate's badge shows the stored decision (`approve`, `reject`).

## Status at a glance (HMI)

The design follows the high-performance HMI approach used for process-control screens, restated for this app:

- **Grey canvas.** The default look is quiet. Most things on screen are normal and should not compete for attention.
- **Color means something.** Color is reserved for states that need a person: amber for attention, red for abnormal. Nothing decorative is colored.
- **Consistent placement.** A status always appears in the same place and form (the badge), so scanning finds it without reading.
- **Glanceable.** A screen answers "is anything wrong, does anything need me?" without clicking. Color never carries meaning alone; the status text stays in every badge.

Palette (`TONE` in `status-badge.tsx`):

| Tone | Statuses |
|------|----------|
| Normal, neutral grey | `draft`, `pending`, `ready`, `queued`, `done`, `completed`, `cancelled`, `skipped`; closed gates (the badge shows the action taken, e.g. `Rework · back`: `Merge`, `Request changes`, `Open PR as-is`, `Rework`, `Keep spending`, `Create children`, `Re-plan`, `Cancel item`, `Apply proposals`) |
| In progress, subtle blue-grey | `active`, `running` |
| Needs a human, amber | `blocked`, `paused`, open gate |
| Abnormal, red | `failed`; red `main` (`main red · dispatch blocked` indicator in the header, from `GET /api/health`) |

Text contrast must be at least WCAG AA (4.5:1) in light and dark mode; `--muted-foreground` and `--destructive` (API error text) are tuned for it on `surface-sunken`.

The main-health indicator (`main-health.tsx`) appears only while `origin/main` is red, because red main blocks all dispatch (D-46) and would otherwise look like an idle factory. It uses the abnormal tone with a text label and refreshes on `main.red`/`main.green` events.

Progress bars (Work items sections, `item-section.tsx`, D-165) are neutral, not a status: a `muted-foreground` fill on a `muted-foreground`-bordered track (at least 3:1 against `surface`), with no tone for complete or stalled. The text label (`3/8 done`) is always beside the bar, so the bar is never the only carrier of the number; a `0/0` bar is decoration (`aria-hidden`) and only the text is read.
