# Markdown editors for the factory UI, in React and in Rust (gpui) (#177)

Status: Research. Recommends; decides nothing. Dates are 2026-12-13 (versions and star counts as fetched that day).

## Question

The factory UI edits Markdown in two plain `Textarea`s: the item body (`factory/ui/src/routes/items.$id.tsx:59`, monospace) and the gate note (`factory/ui/src/components/runs/gate-card.tsx:85`). The item asks which full Markdown editor could replace them in the current React UI, and how each choice would carry over if the UI later moves to Rust with gpui.

An answer has to settle five things:

1. **Round trip.** Does a body that is opened and saved come back unchanged? If not, does it at least render the same? The body is one document that `remarkDoneWhen` splits into Description and Acceptance Criteria (D-85, `docs/factory/architecture.md:778`), and gate notes are read back by the daemon (the learn gate's `route <n> committed|personal|skip` lines, `gate-card.tsx:86-90`).
2. **Fit with the UI:** source mode, lazy loading, shadcn/Tailwind theming in light and dark, keyboard use and accessibility, licence, maintenance, React 19.
3. **Which React option to use now.**
4. **What gpui and gpui-kit have for Markdown editing and rendering**, how mature that is, and what we would build.
5. **Which React choice makes a later move to Rust easier or harder.**

Out of scope, as the item says: changing UI code, adding a dependency, deciding the Rust migration.

## Findings

Method. Everything marked *measured* was run in scratch directories under `/tmp` (nothing was added to this repository). The scripts and raw results are in this folder: `roundtrip/` (corpus, one adapter per editor, `results/*.txt`) and `bundle-size/` (one entry file per editor, `vbuild.mjs`). Reproduce with `npm i` of the versions named below, then `node run.mjs ./rt-<editor>.mjs` in `roundtrip/` and `node vbuild.mjs` in `bundle-size/`.

### F1. What the UI does today (the constraints an editor must meet)

- Body editing is a plain `Textarea` with `dirty` computed from the changed fields (`items.$id.tsx:38`, `:59`); gate notes are a plain `Textarea` (`gate-card.tsx:85`). Both are plain text in and out, so what the human types is exactly what is stored and sent.
- Rendering is `react-markdown` with `remark-gfm`, plus `remarkDoneWhen` on the item page (`factory/ui/src/components/markdown.tsx:106`, `:123`). Raw HTML is escaped and `rehype-raw` must never be added (`markdown.tsx:7`). Mermaid is loaded with `import('mermaid')` (`markdown.tsx:35`, D-58 at `architecture.md:748`).
- Stored text is rendered `inert` in places (learn gates and gate notes, `gate-card.tsx:152`, `:161`) so that opening a page fetches nothing from a URL in the text. An editor that renders images or HTML in its own surface would bypass that.
- The UI is Vite 8 + React 19 + Tailwind 4 with shadcn (`factory/ui/package.json`, `components.json` style `base-nova`, tokens in `src/index.css`, dark mode is a `.dark` class: `@custom-variant dark (&:is(.dark *))`). `factory/ui/dist` is served statically by the daemon (`docs/factory/artifacts/171-decide-how-the-factory-program-is-instal/README.md`, fact b).
- The repository is MIT (`LICENSE.md`).

### F2. Round trip, measured

Setup: a 41-case corpus (`roundtrip/corpus.mjs`), one feature per case (ATX and setext headings, `-`/`*` bullets, tight and loose lists, ordered `1. 1. 1.`, task lists, GFM tables including padded and aligned, backtick/tilde/indented code, a mermaid fence, links, reference links and autolinks, footnotes, escapes, hard breaks, inline and block HTML, `Done when` as heading and as bold paragraph, blank-line runs, CRLF, one realistic item body). Each editor loads the string and serialises it, headless in jsdom with the package's own Markdown pipeline. Two scores: **exact** (equal bytes, ignoring only a missing final newline, which several of the serialisers drop) and **same HTML** (both strings rendered with `remark-parse` + `remark-gfm` + `remark-rehype`, the UI's pipeline, then compared). "Same HTML" is blind to raw HTML because the UI escapes it (`markdown.tsx:7`), so HTML loss shows only in the exact score.

| Editor (version, adapter) | Exact (of 41) | Same HTML (of 41) | Notable failures (see `roundtrip/results/<editor>.txt`) |
|---|---|---|---|
| CodeMirror 6 (`@codemirror/state` 6.7.6) | 40 | 41 | Only CRLF → LF. A `<textarea>` already does this: jsdom `textarea.value = 'a\r\n\r\nb\r\n'` reads back `"a\n\nb\n"` (jsdom implements the HTML API value; not run in a browser). |
| Milkdown 7.25.0 (`@milkdown/kit`, commonmark + gfm presets, remark-stringify) | 28 | **41** | Setext → ATX, `1. 1. 1.` → `1. 2. 3.`, table padding, tilde and indented code → backtick fence, reference link inlined and `&` escaped, `---` → `***`, trailing-space hard break → backslash, blank-line runs collapsed. None changes rendering. |
| remark-stringify baseline (what remark-based editors build on) | 21 | 41 | 20 formatting rewrites; nothing changes rendering. |
| MDXEditor 4.6.3, default | 16 | 33 | `<https://…>` is an **error**: the MDX parser fails and the editor stays empty (below). `*` bullets for `-`, `***`/`---` swapped, loose lists made tight, footnotes escaped (`Text\[^1]`, so the footnote breaks), hard breaks lost, indented code becomes a paragraph, a task item added to a mixed list in the realistic body. |
| MDXEditor 4.6.3, `toMarkdownOptions` set to `-`, `*`, `` ` `` | 20 | 33 | Same semantic breaks; only bullet and emphasis style are recoverable. |
| MDXEditor, `suppressHtmlProcessing` | 19 | 32 | 3 errors: reference links, inline HTML and block HTML each fail with `Parsing of the following markdown structure failed`. |
| Tiptap 3.35.2 (`@tiptap/markdown` beta, StarterKit + TableKit + TaskList) | 19 | 35 | Footnote escaped, loose list tightened, tables re-padded, `<kbd>` and `<details>` text lost or flattened, `<` rewritten as `&lt;`. Image and HTML extensions were not loaded, so the dropped image is a harness limit. |
| BlockNote 0.57.1 (`tryParseMarkdownToBlocks` → `blocksToMarkdownLossy`) | 13 | 30 | Table cells padded to 10 characters, link `title` dropped, soft wraps turned into `\` hard breaks, `~~~` → `` ```text ``, `<details>` mangled into a list. Its own docs call the conversion lossy. |
| Plate 53.5.8 (`@platejs/markdown`, remark-gfm, no node plugins) | 15 | 26 | Lists come back empty because I did not register list plugins; treat Plate's numbers as **inconclusive**. Other diffs are the same remark-stringify rewrites. |
| Lexical 0.54.0 `@lexical/markdown` (`TRANSFORMERS`, headless) | 23 | 29 | Not MDXEditor's pipeline (MDXEditor serialises via mdast). Task list brackets escaped (`[ &#93;`), `<` escaped as `&#60;`, `***` rule escaped, stray `>` in blockquotes. |

Reading it:

- **Every WYSIWYG option rewrites the Markdown on save.** Only a plain-text source editor is byte-exact. The best WYSIWYG result, Milkdown, rewrites formatting in 13 of 41 cases but never changed the rendering in this corpus.
- **MDXEditor's failures are semantic, not only cosmetic.** Footnotes (which D-85 explicitly protects, `architecture.md:778`), indented code, hard breaks and loose lists change what renders, and `<https://…>` autolinks or reference links make the whole document fail to load. MDXEditor's own docs say a parse failure leaves the editor empty and recommend source mode as the escape hatch (https://mdxeditor.dev/editor/docs/error-handling); the cause is the MDX parser (`mdast-util-mdx-jsx`) reading angle brackets as JSX (same page).
- MDXEditor's `onChange(markdown, initialMarkdownNormalize)` flags the normalisation done on load (https://mdxeditor.dev/editor/api/interfaces/MDXEditorProps), so an editor form can avoid showing a false "dirty". Its `trim` prop defaults to true, trimming the initial text. Any real edit rewrites the whole document.

### F3. Per-editor facts for the React track

Package facts from `npm view` and the GitHub and npm APIs on 2026-12-13; downloads are npm "last-week".

| | Licence | Maintenance (last push; npm downloads/wk) | React 19 | Source/raw mode | Theming |
|---|---|---|---|---|---|
| **MDXEditor** 4.6.3 | MIT | pushed 2026-12-11; 3,733★, 83 issues; 2.05M. releases 4.6.1, 4.6.2, 4.6.3 on 2026-12-04, -06 and -11 (https://github.com/mdx-editor/editor/releases) | peer `react >=18 \|\| >=19` | Yes: `diffSourcePlugin` toggles to a CodeMirror source view or a diff against a prior version; switching keeps the raw text unparsed (https://mdxeditor.dev/editor/docs/diff-source) | Radix-colour CSS variables on `.mdxeditor`; `dark-theme` class flips to dark; public class names for toolbar and content (https://mdxeditor.dev/editor/docs/theming). Not shadcn tokens; they would be mapped by hand. |
| **Milkdown** 7.25.0 (Crepe) | MIT | pushed 2026-12-13; 12,134★, 22 issues; 0.91M (`@milkdown/crepe`) | `@milkdown/react` peer `react *` | None among Crepe's features (`ai, block-edit, code-mirror, cursor, image-block, latex, link-tooltip, list-item, mdx, placeholder, table, toolbar, top-bar`: https://github.com/Milkdown/milkdown/tree/main/packages/crepe/src/feature). Its `code-mirror` feature is for code blocks. A source toggle would be ours. | Crepe ships its own themed CSS; headless `@milkdown/kit` is unstyled. Crepe depends on `vue`, `katex`, `dompurify`, `codemirror` (`npm view @milkdown/crepe dependencies`). |
| **Tiptap** 3.35.2 + `@tiptap/markdown` | MIT | pushed 2026-12-13; 39,292★, 918 issues; 8.8M (`@tiptap/markdown`) | `@tiptap/react` peer includes `^19` | None. The Markdown extension is marked **Beta** and "may have edge cases" (https://tiptap.dev/docs/editor/markdown). Parses with MarkedJS (same page). | Headless: we supply all UI, so shadcn tokens apply directly. |
| **Lexical** 0.54.0 | MIT | meta/lexical pushed 2026-12-12; 24,094★; 10.4M | `@lexical/react` peer `react >=18` | None built in; `@lexical/markdown` converts text↔nodes (https://lexical.dev/docs/packages/lexical-markdown). | Headless; all UI ours. |
| **BlockNote** 0.57.1 | `@blocknote/core` MPL-2.0; `@blocknote/xl-multi-column` GPL-3.0 OR PROPRIETARY (`npm view`) | pushed 2026-12-11; 10,446★, 174 issues; 1.35M | peer `^18 \|\| ^19`; `@blocknote/shadcn` peer `tailwindcss ^4.1.12` | None; Markdown is import/export only and "lossy" by design, a "minimal" parser for a CommonMark+GFM subset (https://www.blocknotejs.org/docs/foundations/supported-formats) | Has a shadcn UI package, so tokens fit well. Block model, not a Markdown model. |
| **Plate** 53.5.8 | MIT (`npm view`) | pushed 2026-12-13; 16,750★, 18 issues; 0.92M | peer `react >=18` | None built in | Plate's UI is distributed as shadcn registry components (design fit; not re-verified today). Markdown via `@platejs/markdown` (remark). |
| **CodeMirror 6** | MIT | `@codemirror/view` published 2026-12-10; 27.7M/wk. Development has moved to https://code.haverbeke.berlin (https://codemirror.net/); the GitHub `codemirror/view` mirror is archived (GitHub API `archived: true`, last push 2026-04-15), but npm releases continue. | Framework-neutral; `@uiw/react-codemirror` 4.25.14 peer `react >=17`; or a short hand-written wrapper. | It **is** the source editor; `@codemirror/lang-markdown` 6.5.3 gives GFM highlighting. | Themes are CSS-in-JS and can read CSS variables, so `var(--background)` etc. apply directly; `dark` follows the `.dark` class. [INFERENCE: not built here.] |

Other options seen and not pursued: `@uiw/react-md-editor` 4.2.7 (MIT, textarea + preview, 1.19M/wk), and `@react-markdown-kit/editor` 0.2.0 (MIT, Lexical-based, claims 22/22 byte-identical on its own corpus; https://reactmarkdownkit.com/compare/mdxeditor; vendor page, not independently run).

### F4. Bundle size, measured

Each editor's minimal configuration, plus the plugins the item needs (headings, lists, quote, table, links, code, source toggle), built with Vite 8 in production mode (`bundle-size/vbuild.mjs`, `bundle-size/entries/`). "Initial" is the entry plus its static imports, gzipped, which is what a lazy `import()` of the editor loads on first use. The `baseline` row is `react-dom` alone (66 KB), already in the app, so subtract it from every React-based row.

| Entry | Initial JS gz | Further lazy chunks gz |
|---|---|---|
| baseline (react-dom only) | 66 KB | 0 |
| CodeMirror 6 + `lang-markdown`, minimal setup | **171 KB** (no React) | 0 |
| CodeMirror 6 + `basicSetup` | 205 KB | 0 |
| Lexical rich text + markdown + list + table | 183 KB | 0 |
| Tiptap StarterKit + Markdown + Table + TaskList | 226 KB | 0 |
| Plate (basic nodes, list, table, code block, markdown) | 375 KB | 0 |
| BlockNote + Mantine | 369 KB | 1,013 KB |
| Milkdown Crepe, default features | 470 KB | 475 KB |
| MDXEditor, plugins above + CodeMirror code blocks + diff/source | 500 KB | 394 KB (113 files; language modes) |

Cross-checks: Bundlephobia gives `@mdxeditor/editor` 4.6.3 as 573.6 kB min+gzip with 57 dependencies, untree-shaken (https://bundlephobia.com/package/@mdxeditor/editor); a third party measured 163 KB gz for a tree-shaken entry of 4.2.5 with fewer plugins and React external (https://reactmarkdownkit.com/compare/mdxeditor). The figures differ because plugins and bundler differ; mine are for a realistic plugin set.

All of them are client-only DOM components, so each can be loaded with `React.lazy` / `import()` like mermaid (`markdown.tsx:35`). The SPA has no server render. [INFERENCE: lazy loading was measured as chunk splitting, not run in the app.] CodeMirror's 171 KB is high for a "small" editor because `lang-markdown` statically imports the HTML, CSS and JavaScript language packages for embedded code (not measured in isolation); a trimmed language set is an optimisation I did not test.

### F5. Keyboard and accessibility

- **CodeMirror 6.** Its home page lists "Works well with screen readers and keyboard-only users" as a feature (https://codemirror.net/). Tab is not bound by default, to avoid a keyboard trap (WCAG), with Escape-then-Tab as the escape hatch if `indentWithTab` is added (https://codemirror.net/docs/ref/#commands.indentWithTab, "Please see the Tab example before using this"). `EditorView.announce` writes `aria-live=polite` announcements (same reference).
- **MDXEditor.** Open accessibility issue #544 "Improve accessibility" (https://github.com/mdx-editor/editor/issues/544) and closed work on dialog names (PR #981, https://github.com/mdx-editor/editor/pull/981). Screen-reader behaviour of the rich surface: not tested; unknown.
- **Milkdown, Tiptap, Lexical, BlockNote, Plate:** I found no accessibility statement and did not test; unknown.

### F6. Security surface

- MDXEditor 4.6.3 (released 2026-12-11) "stop HTML in markdown from running script in the editor" (https://github.com/mdx-editor/editor/releases), and the props expose `allowedUnsafeHtmlTags` because HTML nodes render as editable elements (https://mdxeditor.dev/editor/api/interfaces/MDXEditorProps, https://mdxeditor.dev/editor/docs/html-support). Stored text in the factory can come from agents; the viewer escapes HTML on purpose (`markdown.tsx:7`). A WYSIWYG editor with HTML or image plugins is a second rendering path that must be held to the same rule. A source editor has none: it shows text and the existing `Markdown` component renders the preview.

### F7. Rust track: gpui and gpui-kit

Researched by a read-only sub-agent on 2026-12-13; I re-fetched the crates.io facts below myself (`curl https://crates.io/api/v1/crates/<name>`): `gpui` 0.3.0 (updated 2026-12-09, repo `zed-industries/gpui`, 747,540 downloads), `gpui-component` 0.13.0 (repo `longbridge/gpui-kit`), `gpui-kit` 0.13.0, `gpui-kit-markdown-editor` 0.6.0 (1,008 downloads; README limitations re-read).

**What "gpui-kit" is.** `longbridge/gpui-kit` is the renamed `longbridge/gpui-component` repo (same repo id 814684486 per https://api.github.com/repos/longbridge/gpui-kit; crates.io lists `gpui-component`'s repository as `https://github.com/longbridge/gpui-kit`). It publishes three layers: `gpui-kit` (one dependency for apps), `gpui-base` (unstyled behaviour) and `gpui-component` (styled, "60+ components") (https://github.com/longbridge/gpui-kit, https://crates.io/api/v1/crates/gpui-kit). It is not Zed's `gpui` and not the `gpui-fast` fork. Apache-2.0 (https://gpui-kit.com/docs/). 22,383★, release v0.13.0 on 2026-12-07, last push 2026-12-13 (GitHub API). It pins `gpui = "=0.3.0"` from crates.io (https://raw.githubusercontent.com/longbridge/gpui-kit/main/Cargo.toml); gpui itself is "pre-1.0 … releases can include breaking API changes" (https://github.com/zed-industries/gpui).

**What gpui-kit has for Markdown.**

| Need | What exists | Source |
|---|---|---|
| Source editing | `Input` (one line), `Textarea` (multi-line, soft wrap, auto-grow) and `Editor` (source code: line numbers, folding, tree-sitter or syntect highlighting, LSP hooks, undo/redo, IME, multi-cursor). `tree-sitter-markdown` is a feature. | https://gpui-kit.com/component/editor, https://gpui-kit.com/component/textarea, https://crates.io/api/v1/crates/gpui-component |
| Rendering | `TextView`: Markdown and simple HTML with links, images, lists, tables, code blocks, selection and copy; CommonMark/GFM-compatible, task lists as checkboxes, optional YAML frontmatter, custom block/inline plugins, source-range mapping. Parser is the `markdown` crate with mdast (inferred from `to_mdast` use; not confirmed to be markdown-rs). | https://gpui-kit.com/base/text-view, https://gpui-kit.com/component/text-view, https://deepwiki.com/longbridge/gpui-component/11.2-markdown-rendering |
| Mermaid | Nothing built in; only "custom blocks such as diagrams" via plugins. Unknown whether any plugin exists. | https://gpui-kit.com/base/text-view |
| WYSIWYG Markdown | **Not in gpui-kit.** An older DeepWiki snapshot lists "serving as a full Markdown editor (use `InputState` for editing)" as a non-goal. | https://deepwiki.com/longbridge/gpui-component/11.2-markdown-rendering |
| Theming | JSON themes (12 light, ~25 dark, system mode); `TextViewStyle::from_theme(&theme)` styles rendered Markdown. | https://gpui-kit.com/docs/, https://github.com/longbridge/gpui-kit/blob/main/.theme-schema.json |
| Accessibility | AccessKit integrated into gpui (macOS, Windows UIA, Linux AT-SPI on Wayland and X11); `Input` exposes role, name, value; whether `Editor` exposes a full text-run tree is unknown; the docs warn a headless tree test "cannot prove what a screen reader announces". Open gpui bugs under `area:accessibility`. | https://gpui.rs/docs/app/accessibility/, https://gpui-kit.com/docs/accessibility, https://github.com/zed-industries/gpui/labels/area%3Aaccessibility |

**Third-party WYSIWYG on top of gpui-kit.**

- `gpui-kit-markdown-editor` 0.6.0 (Apache-2.0, 29★, 1,008 downloads, first published 2026-10-21): block-based WYSIWYG with headings, nested and task lists, quotes, fenced code, tables, links, inline marks, IME, undo/redo, input rules, toolbar. README limits (re-read today): "Empty paragraphs have no Markdown form and disappear on save; list tightness can change once on the first save"; accessibility is "one multi-line text input", screen-reader behaviour unverified; no `source_offset` mapping (https://github.com/wabzqem/gpui-kit-markdown-editor).
- Velotype (https://github.com/manyougz/velotype): Apache-2.0, 678★, WYSIWYG and source modes on gpui-pre 0.3.9, self-described early, IME work not done. Several other gpui Markdown apps exist (aster, crabmd, markforge, vellum, moeka, zorite-editor); not read.

**Zed's own crates** (all `GPL-3.0-or-later` per each Cargo.toml: `markdown`, `markdown_preview`, `editor`, `language`, `multi_buffer`, `text`, `rope`, `mermaid_render`; e.g. https://raw.githubusercontent.com/zed-industries/zed/main/crates/markdown/Cargo.toml):

- `crates/markdown` renders only (no editing seen): `pulldown-cmark` 0.13 with tables, footnotes, strikethrough, task lists; Mermaid via `mermaid_render` and the `merman` crate (https://raw.githubusercontent.com/zed-industries/zed/main/crates/markdown/src/parser.rs, `crates/mermaid_render/Cargo.toml`).
- `crates/markdown_preview` previews an editor buffer with scroll sync; depends on `editor`, `project`, `workspace`, `db` (Cargo.toml).
- `crates/editor` is Zed's real editor (single-line, multi-line and `auto_height` constructors) but depends on `project`, `workspace`, `language`, `lsp`, `client`, `db`, `dap`, `git`, `rpc`, `task` and more (Cargo.toml, `editor.rs` lines ~1804-1880). Whether it builds outside Zed's workspace: unknown, not tried.
- Whether any of these is published on crates.io: unknown.
- Licence consequence: this repository is MIT. Linking or copying a GPL-3.0-or-later Zed crate into a distributed factory binary would make that binary GPL-3.0; the Apache-2.0 `gpui`/`gpui-kit` stack does not.

**Round trip in Rust.**

- `pulldown-cmark-to-cmark` re-emits an event stream; it is not byte-lossless ("adjacent lists use different markers, multiline headings use setext syntax, and fences are sized automatically"); it can reuse source spelling when given ranges (https://raw.githubusercontent.com/Byron/pulldown-cmark-to-cmark/main/README.md).
- `markdown-rs` documents `to_html` and `to_mdast` only, with positions; I found no mdast→Markdown serialiser in its README (https://raw.githubusercontent.com/wooorm/markdown-rs/main/readme.md).
- `comrak` has `format_commonmark` (https://docs.rs/comrak/latest/comrak/fn.format_commonmark.html); whether it preserves source spelling is not stated there; unknown.

**Platform.** gpui runs natively on macOS, Windows and Linux (Wayland and X11) and in the browser as WebAssembly (https://github.com/zed-industries/gpui, https://gpui.rs/docs/platforms/web/). gpui-kit labels its browser build "Showcase only" and "has not validated WebAssembly as a mature distribution path"; the gallery `.wasm` is 29.8 MB (9.0 MB gzipped) with syntect; the page is canvas-painted, so accessibility is not DOM semantics (https://gpui-kit.com/docs/webassembly). Threaded builds need cross-origin isolation headers (https://gpui.rs/docs/platforms/web/). So a gpui UI is a native app or a heavy canvas page; it would not be the static DOM SPA the daemon serves from `factory/ui/dist` today.

## Options and implications

**A. CodeMirror 6 source editor with live preview, lazy-loaded (recommended).** Source on one side or in a tab, the existing `Markdown` component (with `acceptance` on the item body, `inert` for learn gates) as the preview.
- Round trip is exact (F2); dialect is whatever `react-markdown` + `remark-gfm` renders, so there is no second Markdown dialect. Footnotes, mermaid fences, the `Done when` marker, `route <n>` lines and escapes are what the author typed.
- Cost: no WYSIWYG; the user sees Markdown. Initial lazy chunk about 171 KB gz (F4). Theming and a toolbar (bold, list, table) are ours to build; `@codemirror/lang-markdown` supplies highlighting and list/Enter continuation commands (not tested).
- Rust: a source editor plus rendered preview is the same shape as gpui-kit `Editor`/`Textarea` + `TextView` (F7). Storage stays plain Markdown. Mermaid and the `Done when` split would need rebuilding on the Rust side regardless of this choice.

**B. Milkdown (Crepe or kit), WYSIWYG.** Best WYSIWYG round trip measured (28/41 exact, 41/41 same HTML), same remark ecosystem as the renderer, MIT, active. Costs: no source mode (ours to build), Crepe pulls Vue and ~470 KB gz initial + 475 KB lazy, formatting is rewritten on any save (setext, table padding, `---`→`***`, tilde fences), and [INFERENCE] a plugin like `remarkDoneWhen` would need its own handling in the editor. Rust: the stored format is remark-normalised Markdown, which is still plain CommonMark/GFM, so storage ports; the editing UI does not (only a young third-party gpui WYSIWYG exists).

**C. MDXEditor, WYSIWYG with source toggle.** Closest to the item's starting point and the only one with a built-in source/diff mode. Measured against it: footnotes break, indented code, hard breaks and loose lists change, `<https://…>` and reference links fail to load (F2), 500 KB gz initial + 394 KB lazy, Radix-colour theming not shadcn tokens, and an HTML-aware editing surface (F6). Rust: its dialect is MDX via mdast; Rust has `markdown-rs` mdast but no verified serialiser, and nothing in gpui reads MDX, so any MDX-only syntax a user types would be stranded.

**D. Tiptap, Lexical, Plate, BlockNote.** All build a document model that Markdown only imports and exports (BlockNote says so outright). Tiptap's Markdown is Beta; BlockNote's is lossy by design; Plate and Lexical are toolkits with more to assemble. Each needs a source mode we would write. None beat Milkdown on round trip in the corpus. Ruled out for a body that must survive a save.

**Hybrid.** Option A first; if a WYSIWYG request later arrives, add Milkdown behind a "Rich" tab with the CodeMirror source tab remaining the saved format of record. That keeps the exact-text path available and limits normalisation to users who opt in.

Effect on a later Rust move:

| Choice | Storage format | What carries over | What must be rebuilt |
|---|---|---|---|
| A. CodeMirror + `Markdown` preview | Plain Markdown, byte-exact | All text; same source+preview shape as gpui-kit `Editor`/`Textarea` + `TextView` | Preview features not in `TextView` (Mermaid, `Done when` split), keyboard and a11y verification |
| B. Milkdown | Remark-normalised CommonMark/GFM | Text; remark-normal form is plain Markdown | The WYSIWYG UI (only young third-party gpui options) |
| C. MDXEditor | MDX-flavoured mdast; can contain JSX/HTML | Text without MDX-only syntax | WYSIWYG UI; MDX handling; the dialect gap |

The Rust migration is more constrained by licence and platform than by the editor: Zed's `editor`/`markdown` crates are GPL (repo is MIT), and the gpui browser path is a canvas showcase (F7). That favours choices that keep the stored text plain Markdown (A, B) and keep the rendering contract in one place.

## Confidence and unknowns

| Finding | Confidence | Why |
|---|---|---|
| F1 repo facts | High | Read from the files cited. |
| F2 round-trip scores | High for what was run; medium for generalising | Real packages, headless in jsdom, scripts saved here. A 41-case synthetic corpus, not real factory bodies. Browser DOM behaviour (selection, paste, IME) not exercised. Plate and Tiptap lacked some plugins in my harness (Plate lists, Tiptap image/HTML), so their numbers are floors, not verdicts. MDXEditor ran with the plugin set listed in `rt-mdxeditor.mjs`; adding more plugins (e.g. its directive or JSX plugins) was not tried. |
| F2 "textarea already normalises CRLF" | Medium | Shown in jsdom, which follows the HTML spec; not run in a real browser. |
| F3 licences, versions, activity, peers | High | `npm view` and GitHub API on the same day. Plate's shadcn-registry packaging and its markdown docs page were not read (the docs URL returned 404/500). |
| F4 bundle sizes | Medium | Vite 8, my plugin sets, gzipped with Node's zlib; not the factory's actual build. Relative order is reliable; absolute sizes will shift with config. |
| F5 accessibility | Low | Only CodeMirror's claims (vendor docs) and MDXEditor's open issue are sourced. I ran no screen reader on any editor. |
| F6 security | Medium | One release note and API docs; no exploit run. |
| F7 gpui facts | Medium | Vendor docs and crates.io/GitHub APIs; a sub-agent gathered most and I re-checked versions and the third-party editor's limitations. Not built or run. |

Unknowns: whether `lang-markdown`'s embedded-language imports can be trimmed (size); CodeMirror's screen-reader behaviour on Markdown with this theme; real factory item bodies' feature mix (how often footnotes, autolinks or reference links appear); whether `markdown` in `gpui-base` is wooorm's markdown-rs; whether `TextView` or any plugin renders Mermaid; whether Zed's `editor`/`markdown` crates build outside Zed or publish to crates.io; comrak's source preservation; how `Editor` behaves with Orca or VoiceOver; gpui-kit browser-served maturity beyond the gallery; Milkdown/Tiptap/Lexical/Plate keyboard and accessibility behaviour.

## Recommendation

Use a **CodeMirror 6 Markdown source editor with a live preview that reuses the existing `Markdown` component**, lazy-loaded, for the item body and the gate note.

It rests on:

1. **F2.** It is the only option that returns the author's text unchanged (40/41, and the one difference already happens in a textarea). Every WYSIWYG option rewrote formatting, and MDXEditor, the item's starting point, also changed rendered meaning (footnotes, indented code, loose lists) and failed to load `<https://…>` and reference links.
2. **F1 and D-85/D-58.** The saved body is one document split by `remarkDoneWhen`; gate notes carry a line grammar the daemon parses. Both depend on exact text. The preview is the real renderer, so mermaid, `inert` and the Description/Acceptance split are identical to what is shown after save, with no second Markdown dialect.
3. **F4 and F6.** The lazy chunk is about 171 KB gz against 500 KB (MDXEditor) or 470 KB (Crepe), and no editing surface renders HTML or images from stored text.
4. **F7.** The Rust equivalent (gpui-kit `Editor`/`Textarea` + `TextView`, Apache-2.0, actively released) exists today; gpui WYSIWYG is a young third-party crate (1,008 downloads) that drops empty paragraphs on save. Storing plain Markdown leaves the Rust move free of any editor lock-in.

If WYSIWYG is a hard requirement, take Milkdown (F2, F3) as a second step behind a "Rich" tab with the source tab as the format of record, not MDXEditor. I would not adopt MDXEditor without accepting the footnote, indented-code, hard-break and autolink failures above.

What this does not settle: real factory bodies were not sampled; running the corpus against 20 or so stored bodies would show which of the measured rewrites would actually fire. Screen-reader testing of the chosen editor is still to do before it ships.
