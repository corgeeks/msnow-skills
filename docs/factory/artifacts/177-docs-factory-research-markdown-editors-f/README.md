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

### The options, as lists

One entry per option, same fields in the same order, so entries compare line by line. Evidence (corpus, method, caveats) is under "Evidence behind the lists" below. "N/45" is the 45-case round-trip corpus run through each editor's own Markdown pipeline with **no edit** (F2); these are probe results on a synthetic corpus, **not** Factory equivalence: the HTML comparison drops raw HTML (the UI shows it as escaped text) and bypasses the `Done when` split, Mermaid and the daemon's `route` parser. Sizes are gzipped JS for minimal entries I built, estimates for those configurations, not Factory's bundle (F4). "Lazy" means loadable with `import()` as `mermaid` is (`factory/ui/src/components/markdown.tsx:35`). "Rust" is what a later move to gpui would have to deal with for that choice: what is stored, and what the renderer must match.

#### React track

**1. MDXEditor 4.6.3** (the starting point)
- Round trip: default config **1/45 bytes**, 17/45 ignoring final newline, **34/45 render the same**, **4 fail to load** (`<https://…>` autolinks; reference links, including the D-85 cross-section case). Footnotes escaped, hard breaks and indented code lost, loose lists tightened. `toMarkdownOptions` fixes only bullet/emphasis style; `suppressHtmlProcessing` fixes autolinks but breaks inline/block HTML and still fails on reference links.
- Source mode: **yes**, `diffSourcePlugin` (source and diff views) (https://mdxeditor.dev/editor/docs/diff-source).
- Bundle / lazy: ~500 KB gz initial + 394 KB lazy chunks; Bundlephobia 573.6 kB min+gzip (https://bundlephobia.com/package/@mdxeditor/editor). Lazy: yes.
- Theming: Radix colour variables on `.mdxeditor`, `dark-theme` class (https://mdxeditor.dev/editor/docs/theming); shadcn mapping by hand.
- Keyboard / a11y: open issue #544 "Improve accessibility"; dialog naming fixed in PR #981. Untested.
- Licence / maintenance / React 19: MIT; pushed 2026-12-11; releases 4.6.1–4.6.3 in the prior two weeks; peer `react >=18 || >=19`.
- Rust: returns a Markdown **string** (not an mdast tree). The migration risk is what the editor writes into that string: escapes (`\[^1]`, `\<`) and MDX-isms are persisted and then render as typed in a GFM renderer. gpui-kit's `TextView` can parse JSX/expressions only with opt-in `.mdx()`.
- Unknown: how often stored bodies contain the failing constructs.

**2. Milkdown Crepe 7.25.0**
- Round trip: default serializer 29/45 bytes (45/45 render the same; drops unused `[r]:` definitions). With **`preserveSource: true`**, 45/45 bytes on no edit. Its docs: `getMarkdown` returns the original while content is unchanged and rewrites only changed blocks after an edit (https://github.com/Milkdown/milkdown/blob/v7.25.0/docs/api/crepe.md). The one edit I ran **inserted a separate paragraph** into a body with a setext heading, table, `~~~` fence, hard break and definition (`roundtrip/results/crepe-edit.txt`), so edits inside a table, a list, or a paragraph that holds references are **untested**, as are mode switches. The tagged serializer can fall back to full serialisation (second opinion; not traced by me).
- Source mode: none in Crepe; ours to add.
- Bundle / lazy: ~470 KB gz initial + 475 KB lazy; depends on `vue`, `katex`, `dompurify`, `codemirror` (`npm view @milkdown/crepe dependencies`). Lazy: yes.
- Theming: ships its own CSS; kit underneath is headless; shadcn mapping by hand.
- Keyboard / a11y: docs list configurable `label` strings for toolbar and block items; whether they are accessible names is unchecked. Untested.
- Licence / maintenance / React 19: MIT; pushed 2026-12-13; 12,134★; `@milkdown/react` peer `react *`.
- Rust: stored text stays Markdown; with `preserveSource` untouched blocks keep their spelling, edited blocks are remark-normalised CommonMark/GFM. Inert policy: disabling Crepe's ImageBlock alone is not a no-fetch policy, since Milkdown's base image node still emits an `img` with the document's URL (second opinion; not checked by me).
- Verdict: **shortlisted, not selected**.

**3. Tiptap 3.35.2 + `@tiptap/markdown` (Beta)**
- Round trip: 1/45 bytes, 20/45 ignoring final newline, 38/45 render the same; footnotes escaped, loose lists tightened, tables re-padded, inline HTML flattened. Image/HTML extensions not loaded in my harness. The Markdown extension is Beta, "may have edge cases" (https://tiptap.dev/docs/editor/markdown).
- Source mode: none.
- Bundle / lazy: ~226 KB gz (StarterKit + Markdown + Table + TaskList); lazy yes.
- Theming: headless; shadcn tokens apply directly.
- Keyboard / a11y: documented: Tab into the editor, Alt+F10 to the toolbar, arrows within it, a VoiceOver caveat, and the host must build an accessible interface (https://tiptap.dev/docs/guides/accessibility). Untested.
- Licence / maintenance / React 19: MIT; pushed 2026-12-13; 39,292★; `@tiptap/react` peer includes `^19`.
- Rust: Markdown string through MarkedJS; also offers ProseMirror JSON, which no Rust reader consumes. Damage (escaped footnotes) is stored and travels to any renderer.

**4. Lexical 0.54.0 (`@lexical/markdown`)**
- Round trip: 1/45 bytes, 24/45 ignoring final newline, 30/45 render the same; task brackets, `<`, reference definitions and footnotes broken. Not MDXEditor's mdast pipeline.
- Source mode: none (https://lexical.dev/docs/packages/lexical-markdown converts text and nodes only).
- Bundle / lazy: ~183 KB gz (rich text + markdown + list + table, no toolbar, no source mode); lazy yes.
- Theming: headless.
- Keyboard / a11y: documented: Tab follows normal focus order unless `TabIndentationExtension` is used; Escape then Tab leaves; toolbar focus is opt-in (https://lexical.dev/docs/concepts/keyboard-accessibility). Untested.
- Licence / maintenance / React 19: MIT; `meta/lexical` pushed 2026-12-12; 24,094★; `@lexical/react` peer `react >=18.x`.
- Rust: Markdown string, or Lexical JSON; as with Tiptap, a toolkit: we write the pipeline.

**5. BlockNote 0.57.1**
- Round trip: 13/45 bytes, 14/45 ignoring final newline, 33/45 render the same; soft breaks become `\` hard breaks (every `route` line gains a backslash), table cells padded, link titles dropped, `~~~` becomes `` ```text ``. Docs call Markdown export lossy (https://www.blocknotejs.org/docs/foundations/supported-formats).
- Source mode: none.
- Bundle / lazy: ~369 KB gz initial + 1,013 KB lazy, **with Mantine UI**; its shadcn package (peer `tailwindcss ^4.1.12`) was not built, so the row is not like-for-like with the others.
- Theming: shadcn package exists; not tried.
- Keyboard / a11y: open issues #2854 ("Add block" side menu not keyboard-usable, opened 2026-06-15) and #3208 (accessibility test suite, 2026-10-16) (GitHub API).
- Licence / maintenance / React 19: `@blocknote/core` MPL-2.0 (`xl-multi-column` GPL-3.0 OR proprietary); pushed 2026-12-11; 10,446★; peer `^18 || ^19`.
- Rust: its docs steer lossless storage to its **JSON** blocks. JSON storage would force a conversion to Markdown later and no Rust reader exists; Markdown storage accepts the lossy export now.

**6. Plate 53.5.8**
- Round trip: **14/45 bytes**, 15/45 ignoring final newline, 28/45 render the same (`roundtrip/results/plate.txt`), measured with list, table and code plugins **not registered**. The result is inconclusive; I cannot call it a floor for a configured editor.
- Source mode: none built in.
- Bundle / lazy: ~375 KB gz (basic nodes, list, table, code block, markdown); lazy yes.
- Theming: shadcn-registry components; closest to our stack.
- Keyboard / a11y: documents per-plugin shortcuts (https://platejs.org/docs/plugin-shortcuts); `/docs/accessibility` returned 404 on 2026-12-13, so no dedicated page was found. Untested.
- Licence / maintenance / React 19: MIT; pushed 2026-12-13; 16,750★; peer `react >=18`.
- Rust: `@platejs/markdown` is remark-based, so Markdown string; Slate JSON is the alternative store.

**7. React Markdown Kit editor 0.2.0**
- Round trip: **not run by me**. Vendor claims 22/22 byte-identical no-op saves on its corpus and a "Round-trip preservation" page (https://reactmarkdownkit.com/compare/mdxeditor). It serialises with `mdast-util-to-markdown` (`npm view @react-markdown-kit/editor dependencies`), the same family as the pipelines that rewrote formatting above, so the claim needs a Factory run before it counts.
- Source mode: **yes**: `rich`, `source` and `preview` modes over the same document (https://reactmarkdownkit.com/docs/editor/basics#three-modes).
- Bundle / lazy: not measured. Dependencies: `lexical ^0.35.0` plus `@lexical/*`; peer `@react-markdown-kit/renderer ^0.1.0`. Lazy: plausible, untested.
- Theming: own CSS; not tried.
- Keyboard / a11y: not documented in the pages I read. Unknown.
- Licence / maintenance / React 19: MIT; npm modified 2026-09-28 (`npm view`); peer `react >=18`; young, single vendor.
- Rust: stores a Markdown string. The peer dependency on its own renderer matters: adopting the editor pulls in a second renderer beside `react-markdown`, whose raw-HTML and image rules are the ones Factory relies on (`markdown.tsx:7`).

**8. `@latentic/live-markdown` 0.7.1**
- Round trip: README says `value` in and `onChange` out are the same string "byte for byte" because there is no intermediate model (https://github.com/getlatentic/live-markdown). **Vendor claim, not run.**
- Source mode: **yes**, `mode="source"` or `"wysiwyg"`; built on CodeMirror 6.
- Bundle / lazy: README claims 67 KB gzipped for the whole surface; not verified. Lazy: plausible.
- Theming: ships a CodeMirror theme; shadcn/`.dark` mapping untested.
- Keyboard / a11y: not documented in the sections I read. Unknown.
- Licence / maintenance / React 19: MIT; npm modified 2026-11-29; peer `react ^18 || ^19`; new project.
- Rust: stores plain Markdown by construction (it edits the text), so the same shape as option 9. It renders Mermaid and images inline in the editor, which needs an inert-policy check before use on stored text.
- Verdict: the most interesting untested candidate: rich display with the source string as the document.

**9. CodeMirror 6 source editor + the existing `Markdown` preview**
- Round trip: **44/45 bytes** (CRLF→LF only, as a `<textarea>` does); 45/45 render the same. A source editor does not parse.
- Source mode: it is the source editor; `@codemirror/lang-markdown` 6.5.3 highlights. No WYSIWYG.
- Bundle / lazy: ~171 KB gz minimal (no React), ~205 KB with `basicSetup`; lazy yes. Not comparable with rows that include React: subtracting the app's 66 KB `react-dom` from the Lexical entry gives ~117 KB, below CodeMirror, and no entry includes stylesheets. So the numbers do not show CodeMirror is smaller than every rich option.
- Theming: CSS-in-JS themes that can use CSS variables; default look is light, so Factory's `.dark` class needs an explicit theme [INFERENCE: not built].
- Keyboard / a11y: site claims screen-reader and keyboard support (https://codemirror.net/); Tab unbound by default, Escape then Tab with `indentWithTab` (https://codemirror.net/examples/tab/); `EditorView.announce` gives `aria-live` text. Untested.
- Licence / maintenance / React 19: MIT; `@codemirror/view` 6.44.3, npm modified 2026-12-10; development moved to https://code.haverbeke.berlin, GitHub mirror archived; no React dependency (`@uiw/react-codemirror` 4.25.14 peer `react >=17`, or a small wrapper).
- Rust: nothing about the editor is stored; same shape as gpui-kit's `Editor` + `TextView`. Preview parity is the renderer's job.

**10. Existing `Textarea` + the existing `Markdown` preview** (baseline)
- Round trip: same as a source editor (jsdom: `textarea.value` normalises CRLF; not run in a browser).
- Source mode: it is source. Bundle: 0 KB added. Theming: already shadcn. Keyboard / a11y: native control.
- Licence: no new dependency; in use today.
- Rust: identical to option 9; maps to gpui-kit `Textarea` + `TextView`.
- Compared with option 9: CodeMirror's case over this is highlighting and list continuation and Tab/Enter commands, **not** better fidelity. For a short gate note that is probably not worth 171 KB; for a long body it may be.

Not examined: `@uiw/react-md-editor` 4.2.7 (MIT, textarea + preview; same shape as option 10).

**React summary** (probe results; vendor-only claims marked)

| Option | Bytes, no edit (of 45) | Renders same | Source mode | Initial gz | Licence | Status |
|---|---|---|---|---|---|---|
| MDXEditor | 1 | 34, 4 load errors | yes | ~500 KB | MIT | rejected on probe |
| Milkdown Crepe, `preserveSource` | 45 (no edit only) | 45 | no | ~470 KB | MIT | shortlist |
| Tiptap | 1 | 38 | no | ~226 KB | MIT | rejected on probe |
| Lexical | 1 | 30 | no | ~183 KB | MIT | rejected on probe |
| BlockNote | 13 | 33 | no | ~369 KB (Mantine) | MPL-2.0 | rejected on probe |
| Plate | 14 (incomplete setup) | 28 | no | ~375 KB | MIT | unmeasured |
| React Markdown Kit | vendor: 22/22 | not run | yes | not measured | MIT | shortlist, to measure |
| live-markdown | vendor: byte-for-byte | not run | yes | vendor: 67 KB | MIT | shortlist, to measure |
| **CodeMirror 6 + preview** | **44** | 45 | is source | ~171 KB | MIT | **recommended for bodies** |
| **Textarea + preview** | 44 | 45 | is source | 0 | n/a | **recommended for notes** |

#### Rust track (gpui, a possible future UI)

**1. gpui (Zed's framework; `gpui` 0.3.0 on crates.io, updated 2026-12-09)**
- Editing/rendering: framework only; no Markdown editor or renderer.
- Maturity: pre-1.0, "releases can include breaking API changes" (https://github.com/zed-industries/gpui). Native on macOS, Windows, Linux; also WebAssembly drawing to a canvas, so no DOM semantics (https://gpui.rs/docs/platforms/web/). gpui-kit labels its web build "Showcase only"; the gallery `.wasm` is 29.8 MB (9.0 MB gzipped) (https://gpui-kit.com/docs/webassembly). A gpui UI is a native app or a heavy canvas page, not the static SPA the daemon serves today.
- Accessibility: AccessKit on macOS, Windows UIA, Linux AT-SPI (https://gpui.rs/docs/app/accessibility/); open `area:accessibility` bugs.
- Licence: Apache-2.0. We build: everything above it.

**2. gpui-kit 0.13.0 (= longbridge's `gpui-component`, renamed)**
- Name: `gpui-kit` is the renamed `gpui-component` (crates.io lists `gpui-component`'s repository as `https://github.com/longbridge/gpui-kit`; the old repo URL redirects). I did not get a fresh GitHub API snapshot in the last review (403), so the repo id, star count (22,383★) and push date are from my earlier read.
- Rendering: `TextView` renders Markdown and simple HTML with markdown-rs, tables, task lists, footnotes, code, images, selection; opt-in `.mdx()` (parses JSX and expressions, does not run React components) (https://github.com/longbridge/gpui-kit/blob/v0.13.0/crates/base/src/text/markdown_ext.rs#L278-L307). Per the second opinion, `TextView` selects GFM and resolves references and footnotes across the whole document, and `TextView::image_source` supports an authoritative image override; I did not re-verify either.
- Source editing: `Textarea` (multi-line, soft wrap), `Editor` (line numbers, folding, tree-sitter highlighting, undo, IME, multi-cursor); `tree-sitter-markdown` feature (https://gpui-kit.com/component/editor, https://gpui-kit.com/component/textarea).
- WYSIWYG: **none**.
- Mermaid: none built in. `gpui-kit-markdown-extras` 0.3.0 ships a `TextView` plugin for formulas and five Mermaid chart types (flowchart, sequence, class, state, gantt); crates.io: 68 downloads, updated 2026-11-11, depends on `gpui-kit ^0.9.0` (not 0.13.0), so it is porting work for a subset, not a drop-in (https://docs.rs/crate/gpui-kit-markdown-extras/0.3.0). `merman` 0.12.4 ("parity-focused, headless Rust implementation of Mermaid", MIT OR Apache-2.0, ~494k downloads, updated 2026-12-12; https://crates.io/crates/merman) is what Zed's `mermaid_render` wraps (`crates/mermaid_render/Cargo.toml`), usable without Zed's GPL wrapper. Fidelity vs mermaid.js: unknown.
- Inert preview: **not inert by default**: raw HTML and HTTP(S) Markdown images are rendered; `raw_html(false)` does not stop images (https://gpui-kit.com/component/text-view#images), so an image policy (or `image_source`) is ours.
- Theming: JSON themes, light and dark, system mode (https://gpui-kit.com/docs/). Accessibility: `Input` exposes role/name/value; `Editor` text tree unknown.
- Maturity: released 2026-12-07; active. Released 0.13.0 depends on `gpui-pre =0.3.16` (https://crates.io/api/v1/crates/gpui-kit/0.13.0/dependencies); `main` pins official `gpui =0.3.0`. Apache-2.0.
- We build: inert/image policy, D-85's `Done when` split over a document-wide reference context, Mermaid wiring, accessibility checks.

**3. gpui-kit WYSIWYG, third party**
- `gpui-kit-markdown-editor` 0.6.0 (Apache-2.0, 29★, ~1,000 downloads, first published 2026-10-21): headings, lists, task lists, quotes, code, tables, links, IME. README: empty paragraphs vanish on save, list tightness can change on first save, accessibility is one multi-line text input and unverified, no `source_offset` mapping (https://github.com/wabzqem/gpui-kit-markdown-editor). Fails a byte-preservation bar.
- Velotype (Apache-2.0, 678★): WYSIWYG + source modes on `gpui-pre` 0.3.9, self-described early, IME pending (https://github.com/manyougz/velotype).
- Others (aster, crabmd, markforge, vellum, moeka, zorite-editor): not read.

**4. Zed's own crates (`markdown`, `markdown_preview`, `editor`, …)**
- `markdown`: rendering only; pulldown-cmark 0.13 (tables, footnotes, strikethrough, task lists); Mermaid via `mermaid_render`/`merman`. `markdown_preview`: preview of an editor buffer with scroll sync. `editor`: Zed's real editor, depending on `project`, `workspace`, `lsp`, `db` and more.
- Licence **GPL-3.0-or-later** per crate `Cargo.toml`; the workspace manifest sets `publish = false` (https://raw.githubusercontent.com/zed-industries/zed/main/Cargo.toml, line 264), so these are not crates.io libraries. Same-name registry packages are unrelated. A distributed binary linking them is a combined work under GPL terms; existing MIT source is not relicensed. Whether they build standalone: unknown.
- Maturity: production, but not offered as a library.

**5. Round-trip tooling in Rust**
- `markdown-rs`: mdast with positions; no mdast→Markdown writer in its README; standalone defaults are CommonMark, so GFM must be selected (https://github.com/wooorm/markdown-rs). `pulldown-cmark-to-cmark`: re-emits an event stream, not byte-lossless (README). `comrak` `format_commonmark` (https://docs.rs/comrak/1.4.0/comrak/fn.format_commonmark.html): source preservation not stated.
- A Crepe-style "keep untouched source ranges" layer would be ours.

**Rust summary**

| Option | Edit surface | Render | Mermaid | Licence | Maturity | We build |
|---|---|---|---|---|---|---|
| gpui-kit `Textarea`/`Editor` + `TextView` | source only | yes | via ported extras plugin or `merman` | Apache-2.0 | active, released | inert/image policy, `Done when` split over document-wide references, Mermaid wiring, a11y checks |
| `gpui-kit-markdown-editor` | WYSIWYG | yes | no | Apache-2.0 | young, lossy | byte-preserving save |
| Zed `editor` + `markdown` | full editor | yes | yes | GPL-3.0+, unpublished | production, not a library | licence decision, extraction |
| own WYSIWYG on gpui | none | n/a | n/a | n/a | n/a | everything |

### Evidence behind the lists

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
| Plate 53.5.8 (`@platejs/markdown` + remark-gfm; list/table/code plugins **not** registered) | 14 | 15 | 28 | 0 | **Inconclusive:** lists and the footnote definition come back empty because I did not register the node plugins. Also made `learn_route_lines` `\`-terminated. |
| Lexical 0.54.0 `@lexical/markdown` `TRANSFORMERS`, headless | 1 | 24 | 30 | 0 | Not MDXEditor's pipeline (MDXEditor serialises through mdast). Task brackets escaped (`[ &#93;`), `<` as `&#60;`, `[ref&#93;:` definitions broken, footnotes broken. |

What an edit does. The no-edit row above is the "saved without edits" case the item names; Factory never re-sends an unedited body (F1), so for the body what matters is the *edited* case. I ran Crepe once on a body with a setext heading, a table, a `~~~` fence, a two-space hard break and a `[r]:` definition, inserted one block, and read `getMarkdown()` (`roundtrip/edit-crepe.mjs`, `results/crepe-edit.txt`). With `preserveSource: true` every untouched block kept its source spelling (setext, `~~~`, the hard break, the definition); with the default it rewrote the setext heading, the fence and the hard break and **dropped the unused `[r]:` definition**. That is one body and one kind of edit, not a corpus: how far preservation holds for edits inside a block or a list is unmeasured.

Reading it:

- **On a no-edit save, two probed configurations returned the author's bytes: a plain source editor and Crepe with `preserveSource`.** Every other probed rich configuration rewrote formatting (React Markdown Kit and live-markdown were not probed; they make the same claim). This is a no-edit result; it does not show that Crepe preserves bytes after edits. The best of those, Milkdown's default serializer, never changed rendering in this corpus.
- **MDXEditor's failures are semantic, not only cosmetic.** Footnotes (protected by D-85), hard breaks, indented code and loose lists change what renders; autolinks and reference links make the document fail to load. MDXEditor's docs say a parse failure leaves the editor empty and recommend source mode as the escape hatch (https://mdxeditor.dev/editor/docs/error-handling). Reference definitions are among the constructs D-85 names as the reason for keeping the body one document (`architecture.md:778`); here they are an error in the default editor.
- MDXEditor's `onChange(markdown, initialMarkdownNormalize)` flags load-time normalisation (https://mdxeditor.dev/editor/api/interfaces/MDXEditorProps), and `trim` defaults to true, so a form can avoid a false "dirty"; any real edit rewrites the whole document.
- I did not sample stored bodies, so the *frequency* of the failing constructs is unknown.

### F4. Bundle size, measured (estimates for these entries)

Production builds with Vite 8 of the minimal entry files in `bundle-size/entries/`, gzipped with Node's zlib; raw output in `bundle-size/bundle-raw.txt`. "Initial" is the entry plus its static imports, which is what a lazy `import()` of the editor loads first. These are **estimates for the specific entries**, not the factory's own build, and the entries are not equal in feature set (BlockNote uses Mantine, not its shadcn package; Plate, Lexical and Tiptap have fewer features than MDXEditor's set; the CodeMirror entry has GFM Markdown via `markdownLanguage`, history, keymaps, wrapping, highlighting and no toolbar). Subtract 66 KB (`react-dom`, already in the app) from React-based rows; that puts the Lexical entry (117 KB) below CodeMirror (171 KB, no React), and no entry includes stylesheets, so the figures do not rank CodeMirror against every rich option.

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

### F6. Security surface

- MDXEditor 4.6.3 (2026-12-11) "stop HTML in markdown from running script in the editor" (https://github.com/mdx-editor/editor/releases); its props expose `allowedUnsafeHtmlTags` (https://mdxeditor.dev/editor/api/interfaces/MDXEditorProps) and it renders HTML nodes as editable elements (https://mdxeditor.dev/editor/docs/html-support).
- Stored text can come from agents, and the viewer escapes HTML and refuses to fetch images in notes on purpose (F1). A WYSIWYG surface with HTML or image support is a second rendering path held to a different rule. A source editor shows text; the preview is the existing `Markdown` component with the existing `inert` choice.

## Options and implications

**A0. Keep the textarea, add the existing preview beside it.** No dependency, exact text, already the Rust shape. Costs: no highlighting, list continuation or Tab/Enter commands. Probably enough for a short gate note; the baseline every other option must beat.

**A. CodeMirror 6 source editor + existing preview, lazy-loaded.** Exact text (44/45, CRLF only). Dialect is whatever `react-markdown` + `remark-gfm` render, so no second dialect and the `Done when` split, Mermaid, `inert` and the `route` parser behave as after save. We build theming (shadcn tokens, a `.dark` theme) and any toolbar. Its case over A0 is highlighting and editing commands, not fidelity. Rust: nothing stored depends on it.

**B. Rich editor over the Markdown string (Crepe with `preserveSource`; React Markdown Kit; live-markdown).** These are the only rich candidates with a documented or claimed path to returning the author's bytes. Only Crepe is measured (no edit: 45/45; one block insertion). Kit and live-markdown are vendor claims. Costs: Crepe is ~470 KB + 475 KB lazy and has no source tab; each brings its own CSS and image/HTML handling that must be made inert for stored text; edits inside tables, lists and reference-bearing paragraphs, mode switching, and dark-mode mapping are unmeasured for all three. Rust: stored text stays Markdown; the WYSIWYG surface does not port (only young third-party gpui editors, one of which drops empty paragraphs).

**C. MDXEditor.** Has a source/diff toggle, but on the probe corpus it failed to load autolinks and reference links and rewrote footnotes, hard breaks, indented code and loose lists (F2). A source toggle recovers a failed load only after the author sees an empty editor.

**D. Tiptap, Lexical, Plate, BlockNote.** A document model with Markdown at the edge; none has a source mode. Tiptap's Markdown is Beta, BlockNote's is lossy by design and rewrote `route` lines, Plate was inconclusive, Lexical is a toolkit.

**What each choice means for a later move to Rust.** The storage question and the renderer question are separate.

| Choice | What is stored | Rust consequence |
|---|---|---|
| A0 / A (textarea, CodeMirror) | The author's text | Nothing editor-specific. Maps to gpui-kit `Textarea`/`Editor` + `TextView`. |
| Crepe (`preserveSource`) | Markdown; untouched blocks keep spelling, edited blocks are normalised CommonMark/GFM | Text ports. Editor UI does not. Image policy needed in the editor and in `TextView`. |
| Kit, live-markdown | Markdown string (Kit via `mdast-util-to-markdown`; live-markdown edits the text itself, per vendors) | Text ports if the claims hold. Kit also adds its own renderer beside `react-markdown`. |
| MDXEditor | Markdown string that may contain escapes and MDX-isms | Only the persisted MDX-isms matter; `TextView` parses JSX only with `.mdx()`; `react-markdown` here does not. |
| Tiptap, Lexical, Plate | Markdown string (damage travels); or editor JSON | JSON has no Rust reader; Markdown inherits whatever the editor mangled. |
| BlockNote | Markdown (lossy) or BlockNote JSON (lossless per its docs) | Choosing JSON requires a conversion later and a Rust reader; choosing Markdown accepts loss now. |

The dialect matters at the renderer: standalone `markdown-rs` defaults to CommonMark, so Factory's GFM, footnotes and document-wide references (D-85) must be selected and preserved in context while presenting the `Done when` split. Per the second opinion gpui-kit already selects GFM and resolves references across the document; I did not verify it. The gpui work list for any choice: inert preview (raw HTML and images), D-85 split, Mermaid (ported extras plugin or `merman`), accessibility checks. Licence and platform constrain a Rust UI more than the editor choice (Zed's editor and markdown crates are GPL and unpublished; gpui's browser build is a canvas showcase).

## Confidence and unknowns

| Finding | Confidence | Why |
|---|---|---|
| Repo facts (F1) | High | Read from the cited files. |
| Round-trip scores (F2) | High for what ran; low for Factory equivalence | Headless jsdom runs with saved scripts and raw outputs, which I and the second opinion inspected but did not independently rerun. Synthetic corpus, not stored bodies. HTML score drops raw HTML and skips `Done when`, Mermaid and `route` parsing. No-edit only, except one Crepe insertion. |
| Plate numbers | Low | 14/45, incomplete plugin setup. |
| Crepe edit preservation | Low | One paragraph insertion; serializer fallback and in-block edits untested. |
| Kit and live-markdown claims | Low | Vendor docs only. |
| Licences, versions, peers | High | `npm view`, `crates.io` API, same day. Stars, pushes: read once from GitHub API; issue counts include PRs. |
| Bundle sizes | Medium-low | Estimates for unequal entries, no CSS; order of magnitude only. |
| Accessibility | Low | Documentation and issue titles only; no screen reader run on anything. |
| gpui-kit facts | Medium | Docs, crates.io, one source file; not built. Rename corroborated by crates.io metadata and redirect; fresh GitHub API call returned 403. GFM, reference resolution and `image_source` rest on the second opinion. |
| Zed crates | Medium-high | GPL per `Cargo.toml`; `publish = false` in the workspace manifest. Standalone build unknown. |

Unknowns: frequency of autolinks, reference links, footnotes and hard breaks in stored bodies; Crepe `preserveSource` on in-block and list edits and mode switches; Kit and live-markdown round trip, size, accessibility and inertness on Factory content; any rich editor's behaviour with a screen reader; whether `lang-markdown` embedded imports can be trimmed; Mermaid fidelity of `merman` and the extras plugin; `Editor`'s accessibility tree in gpui; comrak source preservation.

## Recommendation

**Item body:** a lazy-loaded CodeMirror 6 Markdown source editor with the existing `Markdown` component as live preview. **Gate notes:** keep the textarea and add the same preview (A0); a short note with a `route` line grammar gains little from an editor. Both rest on: round trip (44/45; every probed rich editor but Crepe rewrote formatting, MDXEditor also failed to load common constructs); the preview being the real renderer, so D-85, Mermaid and `inert` behave as after save; and a stored format with no editor dependence, so a move to gpui keeps the same source+preview shape.

This is a recommendation on fidelity and fit, not on size: the size figures do not prove CodeMirror is lighter than every rich option.

**If rich editing is required:** do not take MDXEditor. Shortlist Milkdown Crepe with `preserveSource`, React Markdown Kit and live-markdown, and run all three through the same corpus **with edits** (table cell, list item, paragraph with references, mode switch) and an image/HTML inertness check before choosing. Until then none is selected.

Before building either: sample stored bodies and notes for the failing constructs, and test the CodeMirror dark theme and screen-reader behaviour.
