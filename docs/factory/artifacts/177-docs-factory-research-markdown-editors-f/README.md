# Markdown editors for the factory UI, in React and in Rust (gpui) (#177)

Status: Research. Recommends; decides nothing. Versions, star counts and dates are as fetched on 2026-12-13.

## Question

The factory UI edits Markdown in two plain `Textarea`s: the item body (`factory/ui/src/routes/items.$id.tsx:59`, monospace) and the gate note (`factory/ui/src/components/runs/gate-card.tsx:85`). Which full Markdown editor could replace them in the current React UI, and how would each choice carry over if the UI later moves to Rust with gpui?

An answer has to settle:

1. **Round trip.** Does text that is loaded and saved come back unchanged, and if not, does it still render the same? The body is one document that `remarkDoneWhen` splits into Description and Acceptance Criteria (D-85, `docs/factory/architecture.md:778`); gate notes are read back by the daemon (learn-gate `route <n> committed|personal|skip` lines, `gate-card.tsx:86-90`).
2. **Fit:** source mode, lazy loading, shadcn/Tailwind theming in light and dark, keyboard use and accessibility, licence, maintenance, React 19.
3. **Which React option to use now**, and whether a plain editor with the existing preview is enough.
4. **What gpui and gpui-kit have for Markdown editing and rendering**, how mature, what we would build.
5. **Which React choice makes a later move to Rust easier or harder.**

Out of scope, as the item says: changing UI code, adding a dependency, deciding the Rust migration.

## Findings

Method. *Measured* means run in scratch directories under `/tmp`; nothing was added to this repository. Everything is reproducible from this folder: `roundtrip/` (corpus, one adapter per editor, `package.json` with pinned versions, `results/*.txt`) and `bundle-size/` (entry files, `vbuild.mjs`, `package.json`, `bundle-raw.txt`). MDXEditor has its own `roundtrip/mdxeditor/` because it needs its own `lexical`. Steps: `npm i` in the folder, then `node run.mjs ./rt-<editor>.mjs` (MDXEditor: `TUNED=1 node run.mjs ./rt-mdxeditor.mjs` for the tuned row; no `TUNED` for the default row; `rt-mdxeditor-nohtml.mjs` with `TUNED=1` for the suppress-HTML row), and `node vbuild.mjs` (needs `vite` and `@vitejs/plugin-react`, which I installed beside the entries; they are not in the pinned `package.json`, so add them at Vite 8).

### F1. What the UI does today (the constraints an editor must meet)

- The body `Textarea` is plain text in and out. The save sends only what changed: `body !== item.body` decides `dirty` and the PATCH (`items.$id.tsx:37-38`). An unedited body is never re-sent, so a lossy editor only damages a body the user edited. An edit, though, re-serialises the whole document unless the editor preserves untouched blocks (F2).
- The gate note is `note.trim()` before it is sent (`gate-card.tsx:75`). A missing final newline is therefore harmless there; it is not for the body, which is compared byte for byte.
- Rendering is `react-markdown` with `remark-gfm`, plus `remarkDoneWhen` on the item page (`factory/ui/src/components/markdown.tsx:106`, `:123`). Raw HTML is escaped and `rehype-raw` must never be added (`markdown.tsx:7`). Mermaid is loaded with `import('mermaid')` (`markdown.tsx:35`, D-58 at `architecture.md:748`).
- A saved gate note is rendered `inert` (`gate-card.tsx:161`), as is a learn-gate recommendation (`:152`), so opening a page fetches nothing from a URL in the text (`architecture.md:889`). An editor preview must keep that: no image fetches, no raw HTML, no Mermaid for stored text.
- UI stack: Vite 8, React 19, Tailwind 4, shadcn `base-nova`, tokens in `src/index.css`, dark mode is the `.dark` class (`@custom-variant dark (&:is(.dark *))`). `factory/ui/dist` is served statically (`docs/factory/artifacts/171-decide-how-the-factory-program-is-instal/README.md`, fact b). The repository is MIT (`LICENSE.md`).

### F2. Round trip, measured

Corpus: 45 cases, one feature each (`roundtrip/corpus.mjs`): ATX and setext headings, `-`/`*` bullets, tight and loose lists, `1. 1. 1.`, task lists, GFM tables (padded, aligned), backtick/tilde/indented code, a mermaid fence, links, autolinks, reference links, footnotes, escapes, hard breaks, inline and block HTML, `Done when` as heading and as bold paragraph, blank-line runs, CRLF, one realistic item body, plus two Factory-specific fixtures: `xref_across_done_when` (a `[ref]` and a `[^1]` used before and after the `## Done when` marker, defined once at the end: D-85's document-wide references) and `learn_route_lines` (the `route <n> …` lines mixed with free text, as consecutive lines of one paragraph). Each editor loads the string and serialises it, headless in jsdom, through its own Markdown pipeline.

Three scores, kept separate: **bytes** = exact equality; **ignoring final newline** = equal once trailing newlines are removed from both (useful for gate notes, which are trimmed, `gate-card.tsx:75`; not valid for bodies); **same HTML** = both strings rendered with `remark-parse` + `remark-gfm` + `remark-rehype`, the UI's pipeline. "Same HTML" is blind to raw HTML because the UI escapes it (`markdown.tsx:7`) and does not run `remarkDoneWhen`, Mermaid or the daemon's route parser; the two Factory fixtures are my proxy for those.

| Editor and configuration | Bytes (of 45) | Ignoring final newline | Same HTML | Errors | What breaks (`roundtrip/results/<editor>.txt`) |
|---|---|---|---|---|---|
| CodeMirror 6 (`@codemirror/state` 6.7.6; a document with no parsing) | 44 | 44 | 45 | 0 | Only CRLF → LF; a `<textarea>` does the same (jsdom: `textarea.value = 'a\r\n\r\nb\r\n'` reads `"a\n\nb\n"`; not run in a browser). |
| **Milkdown Crepe 7.25.0 with `preserveSource: true`**, no edit | **45** | 45 | 45 | 0 | Nothing. Its docs: "`getMarkdown` … give that markdown back for as long as the content is the same. After an edit, only the blocks that changed are written again" (https://github.com/Milkdown/milkdown/blob/v7.25.0/docs/api/crepe.md, "Builder Configuration"). Off by default. |
| Milkdown 7.25.0 `@milkdown/kit` commonmark+gfm, default serializer | 29 | 30 | 45 | 0 | Setext → ATX, `1. 1. 1.` → `1. 2. 3.`, table padding, tilde and indented code → backtick fence, reference links inlined (so the `[ref]:` definition is dropped), `---` → `***`, trailing-space hard break → backslash, blank-line runs collapsed, CRLF. None changes rendering. |
| remark-stringify defaults (baseline for mdast pipelines) | 23 | 24 | 45 | 0 | Formatting rewrites only. |
| MDXEditor 4.6.3, default | 1 | 17 | 34 | **4** | Fails to load (editor stays empty): `<https://…>` autolinks (the MDX parser reads `<` as JSX), and reference links (`reflink_only`, `xref_across_done_when`: `Parsing of the following markdown structure failed: linkReference`). Rewrites that change rendering: footnotes escaped (`Text\[^1]`), loose list tightened, indented code becomes a paragraph, both hard-break forms lost, a list item given a checkbox in the realistic body. |
| MDXEditor, `toMarkdownOptions` set to `-`, `*`, `` ` `` | 1 | 21 | 34 | 4 | Same semantic breaks; only bullet and emphasis style are recoverable. |
| MDXEditor, `suppressHtmlProcessing` | 1 | 20 | 34 | 5 | Autolink loads, but inline and block HTML now fail too (`structure failed: html`); reference links still fail. |
| Tiptap 3.35.2 + `@tiptap/markdown` (Beta; StarterKit, TableKit, TaskList) | 1 | 20 | 38 | 0 | Footnote and `[^1]` escaped (breaks them), loose list tightened, tables re-padded, `<kbd>`/`<details>` text flattened, `&lt;` entities. Image and HTML extensions were not loaded, so the lost image is a harness limit. |
| BlockNote 0.57.1 (`tryParseMarkdownToBlocks` → `blocksToMarkdownLossy`) | 13 | 14 | 33 | 0 | Soft line breaks become `\` hard breaks, so `learn_route_lines` renders differently (every `route` line gains a trailing backslash); table cells padded to 10 characters; link `title` dropped; `~~~` → `` ```text ``. Its docs call the conversion lossy. |
| Plate 53.5.8 (`@platejs/markdown` + remark-gfm; list/table/code plugins **not** registered) | 15 | 15 | 28 | 0 | **Inconclusive:** lists and the footnote definition come back empty because I did not register the node plugins. Also made `learn_route_lines` `\`-terminated. |
| Lexical 0.54.0 `@lexical/markdown` `TRANSFORMERS`, headless | 1 | 24 | 30 | 0 | Not MDXEditor's pipeline (MDXEditor serialises through mdast). Task brackets escaped (`[ &#93;`), `<` as `&#60;`, `[ref&#93;:` definitions broken, footnotes broken. |

What an edit does. The no-edit row above is the "saved without edits" case the item names; Factory never re-sends an unedited body (F1), so for the body what matters is the *edited* case. I ran Crepe once on a body with a setext heading, a table, a `~~~` fence, a two-space hard break and a `[r]:` definition, inserted one block, and read `getMarkdown()` (`roundtrip/edit-crepe.mjs`, `results/crepe-edit.txt`). With `preserveSource: true` every untouched block kept its source spelling (setext, `~~~`, the hard break, the definition); with the default it rewrote the setext heading, the fence and the hard break and **dropped the unused `[r]:` definition**. That is one body and one kind of edit, not a corpus: how far preservation holds for edits inside a block or a list is unmeasured.

Reading it:

- **Only two configurations returned the author's bytes on a no-edit save: a plain source editor and Crepe with `preserveSource`.** Every other WYSIWYG configuration rewrote formatting. The best of those, Milkdown's default serializer, never changed rendering in this corpus.
- **MDXEditor's failures are semantic, not only cosmetic.** Footnotes (protected by D-85), hard breaks, indented code and loose lists change what renders; autolinks and reference links make the document fail to load. MDXEditor's docs say a parse failure leaves the editor empty and recommend source mode as the escape hatch (https://mdxeditor.dev/editor/docs/error-handling). Reference definitions are among the constructs D-85 names as the reason for keeping the body one document (`architecture.md:778`); here they are an error in the default editor.
- MDXEditor's `onChange(markdown, initialMarkdownNormalize)` flags load-time normalisation (https://mdxeditor.dev/editor/api/interfaces/MDXEditorProps), and `trim` defaults to true, so a form can avoid a false "dirty"; any real edit rewrites the whole document.
- I did not sample stored bodies, so the *frequency* of the failing constructs is unknown.

### F3. Per-editor facts for the React track

Package facts from `npm view <pkg> version license peerDependencies time.modified` and the GitHub API, all 2026-12-13; downloads are npm last-week (`https://api.npmjs.org/downloads/point/last-week/<pkg>`). "Open issues" is GitHub's `open_issues_count`, which includes pull requests. Star and push values were read for the repos listed; I did not cross-check them against a second source.

| | Licence | Maintenance | React 19 | Source/raw mode | Theming |
|---|---|---|---|---|---|
| **MDXEditor** 4.6.3 | MIT | pushed 2026-12-11; 3,733★; 83 open issues+PRs; 2.05M/wk; releases 4.6.1–4.6.3 on 2026-12-04/06/11 (https://github.com/mdx-editor/editor/releases) | peer `react >=18 \|\| >=19` | Yes: `diffSourcePlugin` toggles to a CodeMirror source view or a diff, keeping the raw text unparsed (https://mdxeditor.dev/editor/docs/diff-source) | Radix-colour CSS variables on `.mdxeditor`; `dark-theme` class for dark; public class names (https://mdxeditor.dev/editor/docs/theming). Not shadcn tokens: a hand mapping. |
| **Milkdown** 7.25.0 (Crepe) | MIT | pushed 2026-12-13; 12,134★; 22 open; 0.91M/wk | `@milkdown/react` peer `react *` | None among Crepe's features (`ai, block-edit, code-mirror, cursor, image-block, latex, link-tooltip, list-item, mdx, placeholder, table, toolbar, top-bar`; https://github.com/Milkdown/milkdown/tree/main/packages/crepe/src/feature); a source toggle would be ours | Crepe ships its own CSS; kit is headless. Crepe depends on `vue`, `katex`, `dompurify`, `codemirror` (`npm view @milkdown/crepe dependencies`). |
| **Tiptap** 3.35.2 | MIT | pushed 2026-12-13; 39,292★; 918 open; 8.8M/wk (`@tiptap/markdown`) | `@tiptap/react` peer includes `^19` | None. Markdown extension is **Beta**, "may have edge cases" (https://tiptap.dev/docs/editor/markdown); MarkedJS parser | Headless; shadcn tokens apply directly |
| **Lexical** 0.54.0 | MIT | `meta/lexical` pushed 2026-12-12; 24,094★; 10.4M/wk | `@lexical/react` peer `react >=18.x` | None; `@lexical/markdown` converts text↔nodes (https://lexical.dev/docs/packages/lexical-markdown) | Headless |
| **BlockNote** 0.57.1 | `@blocknote/core` MPL-2.0; `@blocknote/xl-multi-column` GPL-3.0 OR PROPRIETARY | pushed 2026-12-11; 10,446★; 174 open; 1.35M/wk | peer `^18 \|\| ^19`; `@blocknote/shadcn` peer `tailwindcss ^4.1.12` | None; Markdown import/export only, "lossy", "a minimal Markdown parser/serializer" for a subset (https://www.blocknotejs.org/docs/foundations/supported-formats) | Has a shadcn UI package (not measured; F4 used Mantine) |
| **Plate** 53.5.8 | MIT | pushed 2026-12-13; 16,750★; 18 open; 0.92M/wk | peer `react >=18` | None built in | shadcn-registry components; `@platejs/markdown` is remark based. Not evaluated beyond the harness. |
| **CodeMirror 6** | MIT | `@codemirror/view` 6.44.3, npm modified 2026-12-10; 27.7M/wk. Development has moved to https://code.haverbeke.berlin (https://codemirror.net/); the GitHub `codemirror/view` mirror is archived (API `archived: true`, last push 2026-04-15) but npm releases continue | no React dependency; `@uiw/react-codemirror` 4.25.14 peer `react >=17`, or a hand-written wrapper | It is the source editor; `@codemirror/lang-markdown` 6.5.3 highlights Markdown | Themes are CSS-in-JS and can use CSS variables; its default look is light, and a dark look needs an explicit theme or `EditorView.theme(..., {dark: true})` tied to the `.dark` class [INFERENCE: not built here]. |
| **React Markdown Kit editor** 0.2.0 | MIT | npm modified 2026-09-28 | peer `react >=18` | Rich, source and preview modes per its docs | Own CSS. Vendor claims 22/22 byte-identical no-op saves on its own corpus and that MDXEditor has no published corpus (https://reactmarkdownkit.com/compare/mdxeditor). **Not run by me and a young single-vendor project; I excluded it from the corpus for time.** |

`@uiw/react-md-editor` 4.2.7 (MIT, textarea + preview, 1.19M/wk) also exists; not pursued.

### F4. Bundle size, measured (estimates for these entries)

Production builds with Vite 8 of the minimal entry files in `bundle-size/entries/`, gzipped with Node's zlib; raw output in `bundle-size/bundle-raw.txt`. "Initial" is the entry plus its static imports, which is what a lazy `import()` of the editor loads first. These are **estimates for the specific entries**, not the factory's own build, and the entries are not equal in feature set (BlockNote uses Mantine, not its shadcn package; Plate, Lexical and Tiptap have fewer features than MDXEditor's set; the CodeMirror entry has GFM Markdown via `markdownLanguage`, history, keymaps, wrapping, highlighting and no toolbar). Subtract 66 KB (`react-dom`, already in the app) from React-based rows.

| Entry | Initial JS gz | Further lazy chunks gz |
|---|---|---|
| baseline (react-dom only) | 66 KB | 0 |
| CodeMirror 6 + GFM Markdown, minimal | 171 KB (no React) | 0 |
| CodeMirror 6 + `basicSetup` (adds folding, search, completion, etc.) | 205 KB | 0 |
| Lexical rich text + markdown + list + table | 183 KB | 0 |
| Tiptap StarterKit + Markdown + Table + TaskList | 226 KB | 0 |
| Plate (basic nodes, list, table, code block, markdown) | 375 KB | 0 |
| BlockNote + Mantine | 369 KB | 1,013 KB |
| Milkdown Crepe, default features | 470 KB | 475 KB |
| MDXEditor, headings/lists/quote/table/link/code + CodeMirror code blocks + diff/source | 500 KB | 394 KB (113 files, language modes) |

Cross-checks: Bundlephobia lists `@mdxeditor/editor` 4.6.3 at 573.6 kB min+gzip, 57 dependencies (https://bundlephobia.com/package/@mdxeditor/editor); a vendor measured 163 KB gz for a smaller MDXEditor entry (v4.2.5, https://reactmarkdownkit.com/compare/mdxeditor). Order of magnitude agrees; I do not claim the ranking is stable across configurations. All are client DOM components, so each can be loaded with `import()` like mermaid (`markdown.tsx:35`) [INFERENCE: measured as chunk splitting, not run in the app]. I did not test trimming `lang-markdown`'s embedded-language imports.

### F5. Keyboard and accessibility

Documented behaviour, separated from untested behaviour. I ran no screen reader on anything.

- **CodeMirror 6.** Claims "Works well with screen readers and keyboard-only users" (https://codemirror.net/). Tab is unbound by default to avoid a keyboard trap; Escape then Tab works if `indentWithTab` is added (https://codemirror.net/examples/tab/). `EditorView.announce` writes `aria-live=polite` text (https://codemirror.net/docs/ref/). Untested.
- **Lexical.** Tab follows normal focus order by default; the optional `TabIndentationExtension` takes Tab, and Escape then blurs the editor so Tab leaves; toolbar focus is opt-in (https://lexical.dev/docs/concepts/keyboard-accessibility).
- **Tiptap.** "We don't provide an interface, so it's up to you to make sure that the editor is accessible"; the guide lists Tab into the editor, Alt+F10 to the toolbar, arrows within it, and a VoiceOver caveat (https://tiptap.dev/docs/guides/accessibility).
- **MDXEditor.** Open issue #544 "Improve accessibility" (https://github.com/mdx-editor/editor/issues/544); dialog naming fixed in PR #981 (https://github.com/mdx-editor/editor/pull/981).
- **BlockNote.** Keyboard gaps tracked in issues #2854 and #3208 (cited by the reviewer; I did not open them).
- **Milkdown (Crepe), Plate.** Reported by the reviewer as documenting toolbar accessible names, shortcuts and focus management; I did not read those pages. Treat as unverified here.
- **Factory dark mode.** None of these follows `.dark` by default; each needs an explicit mapping from shadcn tokens (MDXEditor: `dark-theme` class; CodeMirror: a dark theme extension).

### F6. Security surface

- MDXEditor 4.6.3 (2026-12-11) "stop HTML in markdown from running script in the editor" (https://github.com/mdx-editor/editor/releases); its props expose `allowedUnsafeHtmlTags` (https://mdxeditor.dev/editor/api/interfaces/MDXEditorProps) and it renders HTML nodes as editable elements (https://mdxeditor.dev/editor/docs/html-support).
- Stored text can come from agents, and the viewer escapes HTML and refuses to fetch images in notes on purpose (F1). A WYSIWYG surface with HTML or image support is a second rendering path held to a different rule. A source editor shows text; the preview is the existing `Markdown` component with the existing `inert` choice.

### F7. Rust track: gpui and gpui-kit

A read-only sub-agent gathered most of this on 2026-12-13; I re-fetched the crates.io facts and re-read the README limits of the third-party editor myself. Not built or run.

**What "gpui-kit" is.** `longbridge/gpui-kit` is the renamed `longbridge/gpui-component` (same repo id 814684486, https://api.github.com/repos/longbridge/gpui-kit; crates.io lists `gpui-component`'s repository as `https://github.com/longbridge/gpui-kit`). Three layers: `gpui-kit` (one dependency for apps), `gpui-base` (unstyled behaviour), `gpui-component` (styled, "60+ components") (https://github.com/longbridge/gpui-kit). Not Zed's `gpui` and not the `gpui-fast` fork. Apache-2.0. v0.13.0 released 2026-12-07, last push 2026-12-13, 22,383★ (GitHub API). **Released dependency:** `gpui-kit` 0.13.0 depends on `gpui-pre =0.3.16`, `gpui-fast ^0.1.22` (https://crates.io/api/v1/crates/gpui-kit/0.13.0/dependencies); the `main` manifest pins official `gpui = "=0.3.0"` (https://raw.githubusercontent.com/longbridge/gpui-kit/main/Cargo.toml). The two differ: what you get from crates.io today is a `gpui-pre` snapshot. Official `gpui` 0.3.0 is on crates.io (updated 2026-12-09, 747,540 downloads) and is "pre-1.0 … releases can include breaking API changes" (https://github.com/zed-industries/gpui).

| Need | What exists | Source |
|---|---|---|
| Source editing | `Input` (one line), `Textarea` (multi-line, soft wrap, auto-grow), `Editor` (source code: line numbers, folding, tree-sitter or syntect highlighting, LSP hooks, undo/redo, IME, multi-cursor). `tree-sitter-markdown` is a feature. | https://gpui-kit.com/component/editor, https://gpui-kit.com/component/textarea, https://crates.io/api/v1/crates/gpui-component |
| Rendering | `TextView`: Markdown and simple HTML; links, images, lists, tables, code blocks, selection, copy; task-list checkboxes; frontmatter opt-in; block/inline plugins; source-range mapping. Parser: **wooorm's `markdown` crate (markdown-rs)**; `gpui-base` 0.13.0 depends on `markdown ^1.0.0` and `html5ever ^0.27` (https://crates.io/api/v1/crates/gpui-base/0.13.0/dependencies). The v0.13.0 source, with an opt-in `.mdx()`, the MDX expression and JSX constructs (`crates/base/src/text/markdown_ext.rs` L278-L307 at tag v0.13.0; I read the file and confirm `mdx_jsx_flow`/`mdx_expression_*` are set only when `enable_mdx`). It parses them; it does not execute components (reviewer's reading; I did not trace the renderer). | https://gpui-kit.com/base/text-view, https://github.com/longbridge/gpui-kit/blob/v0.13.0/crates/base/src/text/markdown_ext.rs |
| Mermaid | Nothing built in; only "custom blocks such as diagrams" via plugins. Whether a plugin exists: unknown. | https://gpui-kit.com/base/text-view |
| WYSIWYG | **Not in gpui-kit.** An older DeepWiki snapshot lists "serving as a full Markdown editor (use `InputState` for editing)" as a non-goal. | https://deepwiki.com/longbridge/gpui-component/11.2-markdown-rendering |
| Inert preview | **Not inert by default.** `TextView` renders supported raw HTML and loads HTTP(S) images (https://gpui-kit.com/component/text-view, "Images"; `gpui-base` depends on `gpui-pre-reqwest-client`). Turning raw HTML off (`raw_html(false)`) does not stop ordinary Markdown images, so an image policy would be ours. | same, plus the dependency list above |
| Theming | JSON themes (12 light, ~25 dark, system mode); `TextViewStyle::from_theme` | https://gpui-kit.com/docs/, https://github.com/longbridge/gpui-kit/blob/main/.theme-schema.json |
| Accessibility | AccessKit in gpui: macOS, Windows UIA, Linux AT-SPI (Wayland and X11); `Input` exposes role, name, value; `Editor`'s text-run tree: unknown; docs warn a headless tree test "cannot prove what a screen reader announces". Open `area:accessibility` bugs. | https://gpui.rs/docs/app/accessibility/, https://gpui-kit.com/docs/accessibility, https://github.com/zed-industries/gpui/labels/area%3Aaccessibility |

**Third-party WYSIWYG on gpui-kit.** `gpui-kit-markdown-editor` 0.6.0 (Apache-2.0, 29★, 1,008 downloads, first published 2026-10-21): block WYSIWYG with headings, lists, task lists, quotes, code, tables, links, IME, undo/redo. README limits: "Empty paragraphs have no Markdown form and disappear on save; list tightness can change once on the first save"; accessibility is "one multi-line text input", screen-reader behaviour unverified; no `source_offset` mapping (https://github.com/wabzqem/gpui-kit-markdown-editor). Velotype (https://github.com/manyougz/velotype): Apache-2.0, 678★, WYSIWYG and source modes on `gpui-pre` 0.3.9, self-described early, IME work pending. Others (aster, crabmd, markforge, vellum, moeka, zorite-editor) not read.

**Zed's own crates.** `markdown`, `markdown_preview`, `editor`, `language`, `multi_buffer`, `text`, `rope`, `mermaid_render` are each `license = "GPL-3.0-or-later"` in their `Cargo.toml` (e.g. https://raw.githubusercontent.com/zed-industries/zed/main/crates/markdown/Cargo.toml) and inherit `publish.workspace`, which the sub-agent did not resolve; I take it as not published (same-name registry packages would be unrelated) [INFERENCE].
- `crates/markdown`: rendering only (no editing seen); `pulldown-cmark` 0.13 with tables, footnotes, strikethrough, task lists; Mermaid via `mermaid_render` and `merman` (`crates/markdown/src/parser.rs`, `crates/mermaid_render/Cargo.toml`).
- `crates/markdown_preview`: preview of an editor buffer with scroll sync; depends on `editor`, `project`, `workspace`, `db`.
- `crates/editor`: Zed's real editor with `single_line`, `multi_line`, `auto_height` constructors (`editor.rs` ~L1804-1880) but depends on `project`, `workspace`, `language`, `lsp`, `client`, `db`, `dap`, `git`, `rpc`, `task` and more. Whether it builds outside Zed's workspace: unknown.
- **Licence consequence.** The repository is MIT. A distributed binary that links GPL-3.0-or-later Zed crates would have to be offered under GPL-3.0 terms as a combined work; the existing MIT source is not relicensed by that. The Apache-2.0 `gpui`/`gpui-kit` stack does not impose this.

**Round trip in Rust.** `pulldown-cmark-to-cmark` re-emits an event stream and is not byte-lossless ("adjacent lists use different markers, multiline headings use setext syntax, and fences are sized automatically"); it can reuse source spelling when given ranges (https://raw.githubusercontent.com/Byron/pulldown-cmark-to-cmark/main/README.md). `markdown-rs` documents `to_html` and `to_mdast` with positions; I found no mdast→Markdown writer in its README (https://raw.githubusercontent.com/wooorm/markdown-rs/main/readme.md). `comrak` has `format_commonmark` (https://docs.rs/comrak/1.4.0/comrak/fn.format_commonmark.html); whether it preserves source spelling is not stated; unknown. The source-range approach Crepe's `preserveSource` uses (F2) is a pattern a Rust editor could copy with `markdown-rs` positions; none ships.

**Platform.** gpui runs natively on macOS, Windows, Linux (Wayland, X11) and in the browser as WebAssembly (https://github.com/zed-industries/gpui, https://gpui.rs/docs/platforms/web/). gpui-kit labels its web build "Showcase only" and "has not validated WebAssembly as a mature distribution path"; the gallery `.wasm` is 29.8 MB (9.0 MB gzipped) with syntect; it paints to a canvas, so there are no DOM semantics (https://gpui-kit.com/docs/webassembly). A gpui UI is a native app or a heavy canvas page, not the static DOM SPA the daemon serves today.

## Options and implications

**A0. Keep the textarea, add the existing preview beside it.** No dependency, exact text, already the Rust shape (a plain text control plus `TextView`). Costs: no highlighting, no list continuation, no tab or Enter commands. For a short gate note this is probably enough; it is the baseline the others have to beat. For long bodies (the realistic fixture is ~25 lines) highlighting and list editing earn their cost.

**A. CodeMirror 6 source editor + preview, lazy-loaded.** Exact text (44/45; CRLF only, as a textarea does). Dialect is whatever `react-markdown` + `remark-gfm` render, so no second dialect; footnotes, mermaid fences, `Done when` and `route` lines are what the author typed. About 171 KB gz lazy (F4). Costs: no WYSIWYG; we build theming (shadcn tokens, a `.dark` theme) and any toolbar; accessibility is documented but untested (F5). The preview must be the real `Markdown` component with `inert` for notes (F1), not a new renderer.

**B. Milkdown Crepe with `preserveSource: true`, WYSIWYG.** The one rich editor measured to return no-edit text byte-for-byte (45/45) and to keep untouched blocks after an edit (one case). Costs: Vue dependency and about 470 KB gz initial + 475 KB lazy; no source mode (ours to add, and with `preserveSource` a source toggle could hand back the same string); edited blocks are rewritten; its own CSS rather than shadcn tokens; its image-block and latex features load URLs and need switching off for stored text [INFERENCE from the feature list]. Preservation after in-block edits and nested lists is unmeasured. Rust: stored text stays plain CommonMark/GFM; the UI does not port.

**C. MDXEditor, WYSIWYG with a source toggle.** Matches the item's starting point and has the only built-in source/diff mode. Measured here: autolinks and reference links fail to load, footnotes, hard breaks, indented code and loose lists change meaning (F2); 500 KB + 394 KB gz; Radix theming; HTML-aware surface (F6). A source toggle recovers a failed load but only after the author sees an empty editor. Rust: its dialect is MDX parsed by `mdast-util-mdx-jsx`; a body saved through it is still a Markdown string, and the risk is persisted MDX-isms (JSX, `{}` expressions, escapes like `\<`) that the Rust renderer only handles with `.mdx()` on and that `react-markdown` does not handle at all.

**D. Tiptap, Lexical, Plate, BlockNote.** A document model with Markdown on the edge. Tiptap's Markdown is Beta; BlockNote's is lossy by design and flattened the `route` lines; Plate and Lexical are toolkits. None has a source mode. Not worth it for a body that must survive a save.

**E. React Markdown Kit editor.** The one other rich editor whose vendor claims byte-identical no-op saves. Unrun, single vendor, 0.2.0. A candidate for a follow-up measurement against the same corpus before any rich-text decision.

**Hybrid.** A first; if rich editing is requested, add B behind a "Rich" tab, keeping the source tab as the format of record.

What would carry over to Rust, by choice:

| Choice | What is stored | Carries over | Must be rebuilt in Rust |
|---|---|---|---|
| A0 / A | Plain Markdown, author's bytes | All text; same source+preview shape as gpui-kit `Textarea`/`Editor` + `TextView` | `inert` preview policy (no images, no raw HTML), D-85 document-wide references and the `Done when` split, Mermaid, accessibility checks |
| B | Plain Markdown; unedited blocks keep their spelling, edited ones are remark-normalised | Text | WYSIWYG UI (only young third-party gpui options); same inert/D-85/Mermaid list |
| C | A Markdown string that may contain MDX-isms and escapes | Text that avoids them; `.mdx()` can parse them in `TextView` | Same list, plus deciding whether MDX is part of the dialect |

The deciding factor for a later move is the persisted dialect, not the editor: keep the stored text CommonMark/GFM (what `remark-gfm` renders, what `markdown-rs` parses by default) and every row above ports, with the same four rebuild items. Licence and platform constrain a Rust UI more than the editor choice does (Zed's editor and markdown crates are GPL; gpui's browser build is a canvas showcase).

## Confidence and unknowns

| Finding | Confidence | Why |
|---|---|---|
| F1 repo facts | High | Read from the cited files. |
| F2 scores | High for what ran; medium for generalising | Real packages, headless in jsdom, scripts and raw output saved. A synthetic 45-case corpus, not stored factory bodies; browser selection, paste and IME untested. Plate and Tiptap lacked plugins in my harness (their numbers are floors); MDXEditor ran with the plugin set in `rt-mdxeditor.mjs` (no directive, JSX or admonition plugins). Crepe's preservation after an edit is one case. |
| F2 "textarea normalises CRLF" | Medium | Shown in jsdom, not a browser. |
| F3 licences, versions, peers | High | `npm view`, same day. Stars, pushes and issue counts: read once from the GitHub API, not re-verified; issue counts include PRs. |
| F4 sizes | Medium-low | Estimates for unequal entries; order of magnitude only. |
| F5 accessibility | Low | Documentation read for CodeMirror, Lexical, Tiptap, MDXEditor; none tested; Crepe, Plate, BlockNote items rest on the reviewer's pointers. |
| F6 security | Medium | One release note and API docs; no exploit run. |
| F7 gpui | Medium | Vendor docs, crates.io, one source file read; not built. The `TextView` inert/image behaviour and MDX non-execution come from docs and a reviewer's reading, not from running it. |

Unknowns: how often autolinks, reference links, footnotes or hard breaks occur in stored bodies; Crepe `preserveSource` behaviour for in-block and list edits, and whether its Vue and `katex` weight can be cut; how Crepe, Tiptap, Lexical, Plate and CodeMirror behave with a real screen reader; React Markdown Kit's actual round trip; whether Zed's `editor`/`markdown` crates build outside Zed; whether any gpui `TextView` plugin renders Mermaid; `Editor`'s accessibility tree; comrak's source preservation; whether `lang-markdown`'s embedded-language imports can be trimmed.

## Recommendation

For the item body: **a lazy-loaded CodeMirror 6 Markdown source editor with the existing `Markdown` component as live preview** (`acceptance` on the item page, `inert` for notes). For gate notes: **keep the textarea and add the same preview** (A0), since a short note with a route-line grammar gains little from an editor and loses if a tool rewrites its lines.

It rests on:

1. **F2.** Source editing returns the author's bytes (44/45, the difference being what a textarea does anyway); every rich option except Crepe with `preserveSource` rewrote formatting, and BlockNote and Plate rewrote the `route` lines. MDXEditor, the starting point, also changed rendering and failed to load autolinks and reference links.
2. **F1 and D-85/D-58.** The body is one document with document-wide references, and notes are parsed by the daemon; the preview being the real renderer means mermaid, `inert` and the split behave as after save, with no second dialect.
3. **F4, F6.** About 171 KB gz lazy against 470-500 KB; no editing surface renders HTML or images from stored text.
4. **F7.** A source control plus `TextView` exists in gpui-kit today (Apache-2.0, active); WYSIWYG there is a young third-party crate that drops empty paragraphs. Plain stored Markdown keeps the move free of editor lock-in; the Rust work list is the inert policy, D-85 references, the split and Mermaid.

If rich editing is a hard requirement, take **Milkdown Crepe with `preserveSource: true`** (F2, F3), source tab as the format of record, not MDXEditor, and measure its edit-path preservation on real bodies first. I would not adopt MDXEditor without accepting the load failures and semantic rewrites above.

Before building: sample stored item bodies and gate notes against the corpus (the frequency question), test CodeMirror with a screen reader in the `.dark` theme, and run React Markdown Kit through the same corpus if rich editing stays on the table.
