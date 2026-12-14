# WYSIWYG Markdown editors for the factory UI, in React and in Rust (gpui) (#177)

Status: Research. Recommends; decides nothing. Versions, star counts and dates are as fetched on 2026-12-13.

Revision note. The human rejected the first version: it was not a comparative list, and it recommended a CodeMirror source editor, which is not what was asked for. This version is a WYSIWYG-only list, one entry per option with the same fields. Source editors (CodeMirror, the existing `Textarea`) are not candidates and appear only as a measuring stick (F2). React Markdown Kit, the option the human pointed to, is now measured by me, not only quoted.

## Question

The factory UI edits Markdown in two plain `Textarea`s: the item body (`factory/ui/src/routes/items.$id.tsx:59`, monospace) and the gate note (`factory/ui/src/components/runs/gate-card.tsx:85`). Which **WYSIWYG** Markdown editor could replace them in the current React UI, and how would each option carry over if the UI later moves to Rust with gpui?

An answer has to settle:

1. **Round trip.** Does text that is loaded and saved come back unchanged, and after an edit, does only the edited part change? The body is one document that `remarkDoneWhen` splits into Description and Acceptance Criteria (D-85, `docs/factory/architecture.md:778`); gate notes are read back by the daemon (learn-gate `route <n> committed|personal|skip` lines, `gate-card.tsx:86-90`).
2. **Fit:** a source mode, lazy loading, shadcn/Tailwind theming in light and dark, keyboard use and accessibility, licence, maintenance, React 19.
3. **Which React option to use now.**
4. **What gpui and gpui-kit have for Markdown editing and rendering**, how mature, what we would build.
5. **Which React choice makes a later move to Rust easier or harder**, separating three things the second opinion rightly kept apart: the *stored format* (Markdown text or editor-native JSON), the *Markdown dialect* the editor reads and writes, and *renderer parity* in the new UI.

Out of scope, as the item says: changing UI code, adding a dependency, deciding the Rust migration. (I installed packages only in scratch folders under this artifact folder and in `/tmp`; nothing in `factory/` changed.)

## Findings

### How to read the lists

Every entry has the same fields in the same order: **Round trip / Source mode / Bundle and lazy / Theming / Keyboard and a11y / Licence, maintenance, React 19 / Stored format and Rust consequence / Unknown.** Labels: **[measured]** = I ran it (scripts and raw output in this folder); **[vendor]** = the project's own claim, not reproduced; **[docs]** = read in documentation; **[inference]** = my reasoning.

"N/45" is a 45-case round-trip corpus run through each editor's own Markdown pipeline with **no edit** (F2). These are probe results on a synthetic corpus, **not** Factory equivalence: the HTML comparison drops raw HTML (the UI shows it as escaped text) and bypasses the `Done when` split, Mermaid and the daemon's `route` parser. Sizes are gzipped JS for minimal entries I built; they are estimates for those configurations, not Factory's bundle, and the entries differ in features and omit most CSS (F4). "Incremental" subtracts the 66 KB `react-dom` the app already ships. "Lazy" means loadable with `import()` as `mermaid` is (`factory/ui/src/components/markdown.tsx:35`).

### React track (WYSIWYG options)

**1. React Markdown Kit editor 0.2.0** (`@react-markdown-kit/editor`, with `@react-markdown-kit/renderer` 0.1.0)
- Round trip: **[measured] no edit: 45/45 bytes, 45/45 same HTML, 0 errors**, including CRLF, setext, `~~~`, hard breaks, reference links, the footnote and both Factory fixtures (`roundtrip/results/kit.txt`; headless `createMarkdownBridge` with the `gfm()` preset). **[measured] after an edit** (`roundtrip/kit/edit-kit.mjs`, `results/kit-edit.txt`), one text node changed in a body with setext heading, reference link and footnote, `*` list, table, `~~~` fence, `## Done when` with a task list, `route` lines and definitions: **only the edited block was rewritten**; the `~~~` fence, definitions, footnote, `Done when` heading and untouched blocks kept their bytes. The edited block was normalised: setext → `# ATX`; `*` → `-` and the list's blank-line layout reflowed; table re-padded (`| a          | b     |`); a trailing-two-space hard break → `\`; trailing spaces on a task item dropped. Every rewrite preserved meaning in this sample. **[vendor]** 22/22 byte-identical on its audited corpus (https://reactmarkdownkit.com/docs/editor/round-trip); its own page says editing a block rewrites that block (same page, "What is still normalized"). Headless jsdom only, one body, six edits, no real-browser run, no mode switching: I did not test that.
- Source mode: **yes, built in**: `mode` is `'rich' | 'source' | 'preview'`, all views of one document (https://reactmarkdownkit.com/docs/editor/basics#three-modes). Preview uses the Kit renderer (same page).
- Bundle and lazy: **[measured]** 173 KB gz initial, 0 KB lazy, one JS file, incl. react-dom 66 KB, so **~107 KB incremental**; `styles.css` 6.0 KB raw / 1.7 KB gz (`bundle-size/bundle-raw.txt`). Vendor figure 110.3 KB for the entry (https://reactmarkdownkit.com/compare). Dependencies `lexical ^0.35.0`, `@lexical/*`, `mdast-util-to-markdown` (`npm view`). Lazy: yes (client component, plain `import()`) [inference: chunking measured, not run in the app]. The `@react-markdown-kit/renderer` peer is a second Markdown renderer next to `react-markdown` (its GFM entry is 48.5 KB gz per the vendor).
- Theming: **[docs]** optional stylesheet with `rmk-` classes; `classNames` prop replaces classes; headless API (`useMarkdownEditor`, `MarkdownEditorContent`) lets us build the toolbar from shadcn `Button`s (https://reactmarkdownkit.com/docs/editor/headless, https://reactmarkdownkit.com/docs/styling). Not tried against our tokens or `.dark`.
- Keyboard and a11y: **[docs]** `aria-label`, `aria-labelledby`, `aria-describedby` on the editing surface; toolbar items have labels (`labels` prop). Keyboard behaviour of the toolbar and rich blocks is not documented in the pages I read; no screen reader run. Unknown.
- Licence, maintenance, React 19: npm says MIT (`npm view`), site footer says MIT; **GitHub reports no licence and `/LICENSE` on `main` returned 404** (https://github.com/mahuzedada/react-markdown-kit), so the licence file in the published tarball should be checked. Created 2026-09-20, 0.2.0 published 2026-09-28; repo last pushed 2026-10-07; **1 star**, one maintainer (GitHub API). Peer `react >=18` (React 19 installed and used by my harness; no browser run). Young and single-vendor: the main risk.
- Stored format and Rust consequence: **Markdown string** in and out; no editor JSON to keep (basics page). Dialect is chosen by a shared preset: `gfm()` gives tables, task lists, strikethrough, autolinks and footnotes; the default is CommonMark (basics page, "The preset"). It parses with micromark into mdast, the renderer's own pipeline (round-trip page, "How it works"). Constructs it cannot edit (raw HTML, link and footnote definitions, front matter, math) become **opaque blocks written back from their original bytes**, shown non-editable. For Rust: text ports unchanged. `markdown-rs` also produces mdast with positions (https://github.com/wooorm/markdown-rs) and gpui-kit's `TextView` already selects GFM (second opinion; I did not re-verify), so the *dialect and the idea* (per-block source spans, opaque nodes) map to a Rust writer; the code does not. [inference]
- Unknown: browser behaviour (IME, paste, selection, undo) and mode switching with edits; keyboard and screen-reader use; whether the rich surface fetches image URLs while editing (renderer policy empties non-http(s) schemes but allows http/https: https://reactmarkdownkit.com/docs/security; `disallowedElements={['img']}` exists on the renderer); Mermaid: the fence is a code block unless the optional `@react-markdown-kit/mermaid` is added, which draws only a flowchart and sequence subset and shows other types as source (https://reactmarkdownkit.com/docs/mermaid); stored-body frequency of the constructs it rewrites on edit.

**2. Milkdown Crepe 7.25.0** (`@milkdown/crepe`, ProseMirror + remark)
- Round trip: **[measured]** default serializer 29/45 bytes, 45/45 same HTML (drops unused `[r]:` definitions). With **`preserveSource: true`**: **45/45 bytes on no edit**. Docs: `getMarkdown` returns the original while content is unchanged and rewrites only changed blocks after an edit (https://github.com/Milkdown/milkdown/blob/v7.25.0/docs/api/crepe.md). **[measured]** one edit only: I inserted one character that became a *separate new paragraph* in a body with setext, table, `~~~` fence, hard break and definition; untouched blocks kept their spelling (`roundtrip/edit-crepe.mjs`, `results/crepe-edit.txt`). **Edits inside a table, a list, or a paragraph that holds references, and mode changes, are untested.** The tagged serializer can fall back to full serialisation (second opinion; not traced by me).
- Source mode: none in Crepe; ours to add.
- Bundle and lazy: **[measured]** ~470 KB gz initial + 475 KB lazy, so ~404 KB incremental; depends on `vue`, `katex`, `dompurify`, `codemirror` (`npm view @milkdown/crepe dependencies`). Vendor figure for the bare React binding + CommonMark preset: 104.9 KB (https://reactmarkdownkit.com/compare). Lazy: yes.
- Theming: ships its own CSS; the kit underneath is headless; shadcn mapping by hand.
- Keyboard and a11y: docs list configurable `label` strings for toolbar and block items; whether they become accessible names is unchecked. Untested.
- Licence, maintenance, React 19: MIT; pushed 2026-12-13; 12,134★ (GitHub API); `@milkdown/react` peer `react *`.
- Stored format and Rust consequence: Markdown string. With `preserveSource` untouched blocks keep their spelling and edited blocks are remark-normalised CommonMark/GFM. Inert policy: disabling Crepe's ImageBlock alone is not a no-fetch policy, because Milkdown's base image node still emits an `img` with the document's URL (second opinion; I did not check). Rust: text ports; a second dialect (remark's) is the one the editor writes.
- Unknown: items marked untested above; image policy; a11y.
- Verdict: **shortlisted, not selected.** The mature, most-used option; the no-edit 45/45 depends on an opt-in flag whose edit behaviour I have sampled once.

**3. MDXEditor 4.6.3** (the starting point named in the item)
- Round trip: **[measured]** default config 1/45 bytes, 17/45 ignoring final newline, 34/45 same HTML, **4 fail to load**: `<https://…>` autolinks (the MDX parser reads `<` as JSX) and reference links, including the D-85 cross-section case (`Parsing of the following markdown structure failed: linkReference`). Footnotes escaped (`Text\[^1]`), both hard-break forms lost, indented code becomes a paragraph, loose lists tightened. `toMarkdownOptions` fixes only bullet/emphasis style (21/45 ignoring final newline); `suppressHtmlProcessing` fixes autolinks but breaks inline and block HTML and still fails on reference links (`results/mdxeditor*.txt`). MDXEditor's docs say a parse failure leaves the editor empty and recommend source mode as the escape hatch (https://mdxeditor.dev/editor/docs/error-handling). The vendor of Kit says it found no published MDXEditor byte-identity corpus (https://reactmarkdownkit.com/compare/mdxeditor); that matches my results being the only ones.
- Source mode: **yes**, `diffSourcePlugin` (source and diff views) (https://mdxeditor.dev/editor/docs/diff-source). One of three options here with a built-in source toggle (Kit and live-markdown are the others).
- Bundle and lazy: **[measured]** ~500 KB gz initial + 394 KB lazy (language modes), ~434 KB incremental; Bundlephobia 573.6 kB min+gzip (https://bundlephobia.com/package/@mdxeditor/editor); vendor figure for a smaller entry, 163.1 KB (v4.2.5, https://reactmarkdownkit.com/compare). Lazy: yes.
- Theming: Radix colour variables on `.mdxeditor`, `dark-theme` class (https://mdxeditor.dev/editor/docs/theming); shadcn mapping by hand.
- Keyboard and a11y: open issue #544 "Improve accessibility"; dialog naming fixed in PR #981 (GitHub). Untested.
- Licence, maintenance, React 19: MIT; pushed 2026-12-11; releases 4.6.1–4.6.3 in two weeks; peer `react >=18 || >=19`.
- Stored format and Rust consequence: Markdown string, but it may contain MDX-isms and escapes (`\[^1]`, `\<`) that are persisted and then render as typed in a GFM renderer. gpui-kit's `TextView` parses JSX and expressions only with opt-in `.mdx()`; `react-markdown` here does not parse MDX. So the damage is in the stored text and travels to any renderer.
- Unknown: how often stored bodies contain the constructs that fail.
- Verdict: **rejected on the probe**; correct tool if the content were MDX.

**4. Other rich editors (probed, not shortlisted)**

**4a. Tiptap 3.35.2 + `@tiptap/markdown` (Beta)**
- Round trip: **[measured]** 1/45 bytes, 20/45 ignoring final newline, 38/45 same HTML; footnotes escaped, loose lists tightened, tables re-padded, inline HTML flattened. Image/HTML extensions not loaded in my harness. The Markdown extension is Beta, "may have edge cases" (https://tiptap.dev/docs/editor/markdown).
- Source mode: none built in.
- Bundle and lazy: **[measured]** ~226 KB gz (StarterKit + Markdown + Table + TaskList), ~160 KB incremental; lazy yes.
- Theming: headless; shadcn tokens apply directly.
- Keyboard and a11y: **[docs]** Tab into the editor, Alt+F10 to the toolbar, arrows within it, a VoiceOver caveat; the host must build an accessible interface (https://tiptap.dev/docs/guides/accessibility). Untested.
- Licence, maintenance, React 19: MIT; pushed 2026-12-13; 39,292★; `@tiptap/react` peer includes `^19`.
- Stored format and Rust consequence: Markdown string through MarkedJS (damage, e.g. escaped footnotes, is stored); or ProseMirror JSON, which no Rust reader consumes. JSON storage would need a conversion to Markdown before any Rust renderer can show it.
- Unknown: behaviour with Image/HTML extensions on.

**4b. Lexical 0.54.0 (`@lexical/markdown`)**
- Round trip: **[measured]** 1/45 bytes, 24/45 ignoring final newline, 30/45 same HTML; task brackets, `<`, reference definitions and footnotes broken. This is the line-oriented transformer protocol that Kit says it avoids (https://reactmarkdownkit.com/compare/mdxeditor).
- Source mode: none (https://lexical.dev/docs/packages/lexical-markdown converts text and nodes only).
- Bundle and lazy: **[measured]** ~183 KB gz (rich text + markdown + list + table, no toolbar, no source mode), ~117 KB incremental; lazy yes.
- Theming: headless.
- Keyboard and a11y: **[docs]** Tab follows normal focus order unless `TabIndentationExtension`; Escape then Tab leaves; toolbar focus is opt-in (https://lexical.dev/docs/concepts/keyboard-accessibility). Untested.
- Licence, maintenance, React 19: MIT; `meta/lexical` pushed 2026-12-12; 24,094★; `@lexical/react` peer `react >=18.x`.
- Stored format and Rust consequence: Markdown string (we write the pipeline and the damage lands in storage), or Lexical JSON (no Rust reader). A toolkit, not an editor: we would build toolbar, source mode and Markdown fidelity.
- Unknown: how much of the 30/45 a hand-built transformer set would recover.

**4c. BlockNote 0.57.1**
- Round trip: **[measured]** 13/45 bytes, 14/45 ignoring final newline, 33/45 same HTML; soft breaks become `\` hard breaks (every `route` line gains a backslash), table cells padded, link titles dropped, `~~~` → `` ```text ``. Docs call Markdown export lossy and steer lossless storage to JSON (https://www.blocknotejs.org/docs/foundations/supported-formats).
- Source mode: none.
- Bundle and lazy: **[measured]** ~369 KB gz initial + 1,013 KB lazy, **with Mantine UI** (~303 KB incremental initial); its shadcn package (peer `tailwindcss ^4.1.12`) was not built, so not like-for-like.
- Theming: shadcn package exists; not tried.
- Keyboard and a11y: open issues #2854 ("Add block" side menu not keyboard-usable, opened 2026-06-15) and #3208 (accessibility test suite, 2026-10-16) (GitHub API).
- Licence, maintenance, React 19: `@blocknote/core` MPL-2.0 (`xl-multi-column` GPL-3.0 OR proprietary); pushed 2026-12-11; 10,446★; peer `^18 || ^19`.
- Stored format and Rust consequence: two choices. **Markdown** accepts the lossy export now (rewrites `route` lines). **BlockNote JSON** is lossless per its docs but needs a conversion to Markdown later, and no Rust reader exists; it would also put Factory's body outside the "one Markdown document" D-85 assumes.
- Unknown: shadcn package behaviour and size.

**4d. Plate 53.5.8**
- Round trip: **[measured, incomplete setup]** 14/45 bytes, **15/45 ignoring final newline**, 28/45 same HTML (`roundtrip/results/plate.txt:2`), with list, table and code plugins **not registered**; lists and the footnote definition came back empty. Inconclusive: not a floor or ceiling for a configured editor.
- Source mode: none built in.
- Bundle and lazy: **[measured]** ~375 KB gz (basic nodes, list, table, code block, markdown), ~309 KB incremental; lazy yes.
- Theming: shadcn-registry components; closest to our stack.
- Keyboard and a11y: **[docs]** per-plugin shortcuts (https://platejs.org/docs/plugin-shortcuts); the `/docs/accessibility` URL returned 404 on 2026-12-13, so I found no dedicated page. Untested.
- Licence, maintenance, React 19: MIT; pushed 2026-12-13; 16,750★; peer `react >=18`.
- Stored format and Rust consequence: `@platejs/markdown` is remark-based, so Markdown string; Slate JSON is the alternative store (no Rust reader). Same shape as Tiptap.
- Unknown: round trip once configured.

**5. `@latentic/live-markdown` 0.7.1** (CodeMirror 6 with inline rendering; WYSIWYG display)
- Round trip: **[vendor]** `value` in and `onChange` out are the same string "byte for byte" because there is no intermediate model (https://github.com/getlatentic/live-markdown). **Not run by me.** The README also says setext headings are disabled and `onChange` fires after a 500 ms debounce.
- Source mode: **yes**, `mode="source"` or `"wysiwyg"` (README). Note on the human's objection: this is not a raw source editor like option "reference" below; headings, tables, images, math and Mermaid render in place, and the toggle is for the raw text. It is built on CodeMirror 6, so it is a WYSIWYG-style display over a source document (an Obsidian-style live preview), which the human may or may not count as WYSIWYG.
- Bundle and lazy: **[measured]** `CodeMirrorMarkdownEditor` in `wysiwyg` mode: 330 KB gz initial (~264 KB incremental) + 1,887 KB gz lazy (KaTeX/Mermaid chunks) (`bundle-size/bundle-raw.txt`). The vendor's "67 KB" excludes CodeMirror, KaTeX and Mermaid (README footnote). Lazy: yes.
- Theming: ships a CodeMirror theme; shadcn/`.dark` mapping untested.
- Keyboard and a11y: README documents Cmd/Ctrl shortcuts for format and block commands and Tab cell navigation in tables; screen-reader behaviour is not documented in the sections I read. Unknown.
- Licence, maintenance, React 19: MIT (npm, GitHub); npm modified 2026-11-29; repo pushed 2026-12-11; **3 stars**, 6 open issues (GitHub API); peer `react ^18 || ^19`. New project.
- Stored format and Rust consequence: the Markdown text itself, so nothing editor-specific is stored. It renders Mermaid and images inline in the editor, so it needs its own inert-policy check for stored text. The editing engine is CodeMirror (not portable); the stored text is.
- Unknown: everything vendor-claimed above on Factory content; table and list edits; screen reader; Mermaid rendering path and whether it duplicates the lazy `mermaid` we load.

**Not examined** (no claims): Novel, Toast UI Editor. **Excluded as not WYSIWYG** (item rejected by the human): CodeMirror 6 source editor with preview, `@uiw/react-md-editor`, the existing `Textarea`. For reference only, a source editor returned 44/45 bytes (CRLF → LF), which is the measuring stick for "no damage" in F2.

**React summary** (probe results; vendor-only claims marked)

| Option | Bytes, no edit (of 45) | Renders same | Edit rewrites | Source mode | Initial gz (incl. react-dom) | Licence | Status |
|---|---|---|---|---|---|---|---|
| React Markdown Kit | **45** [measured] | 45 | only the edited block (6 edits) | yes | 173 KB | MIT (npm); no GitHub licence | **shortlist, first** |
| Milkdown Crepe, `preserveSource` | 45 [measured] | 45 | untouched blocks kept (1 edit) | no | ~470 KB | MIT | **shortlist, second** |
| live-markdown | vendor: byte-for-byte | not run | n/a (edits text) | yes | 330 KB | MIT | candidate, not measured |
| MDXEditor | 1 | 34, 4 load errors | whole document | yes | ~500 KB | MIT | rejected on probe |
| Tiptap | 1 | 38 | whole document | no | ~226 KB | MIT | rejected on probe |
| Lexical | 1 | 30 | whole document | no | ~183 KB | MIT | rejected on probe |
| BlockNote | 13 | 33 | whole document | no | ~369 KB (Mantine) | MPL-2.0 | rejected on probe |
| Plate | 14 (incomplete setup) | 28 | not tested | no | ~375 KB | MIT | inconclusive |

### Rust track (gpui, a possible future UI)

Fields: **What it is / WYSIWYG / Round trip / Source mode / Size and platform / Theming / Keyboard and a11y / Licence and maturity / What we would build / Unknown.**

**1. gpui** (`gpui` 0.3.0 on crates.io, updated 2026-12-09)
- What it is: Zed's UI framework; no Markdown editor or renderer.
- WYSIWYG, round trip, source mode: none; framework only.
- Size and platform: native on macOS, Windows and Linux; also WebAssembly drawing to a canvas, so no DOM semantics (https://gpui.rs/docs/platforms/web/). gpui-kit labels its web build "Showcase only"; the gallery `.wasm` is 29.8 MB (9.0 MB gzipped) (https://gpui-kit.com/docs/webassembly). A gpui UI is a native app or a heavy canvas page, not the static SPA the daemon serves today.
- Theming: via the layer above. Keyboard and a11y: AccessKit on macOS, Windows UIA, Linux AT-SPI (https://gpui.rs/docs/app/accessibility/); open `area:accessibility` bugs.
- Licence and maturity: Apache-2.0; pre-1.0, "releases can include breaking API changes" (https://github.com/zed-industries/gpui).
- We build: everything above it.

**2. gpui-kit 0.13.0** (= longbridge's `gpui-component`, renamed)
- What it is: `gpui-kit` is the renamed `gpui-component`: crates.io lists `gpui-component`'s repository as `https://github.com/longbridge/gpui-kit`, and the old repository URL redirects. (A fresh GitHub API call for the repository returned 403 in the last review, so the redirect and crates.io corroborate the rename; the star count, 22,383★, and push date are from my earlier read, not this snapshot.)
- WYSIWYG: **none.** Rendering: `TextView` renders Markdown and simple HTML with markdown-rs: tables, task lists, footnotes, code, images, selection; opt-in `.mdx()` parses JSX and expressions without running React components (https://github.com/longbridge/gpui-kit/blob/v0.13.0/crates/base/src/text/markdown_ext.rs#L278-L307). Per the second opinion, `TextView` selects GFM and resolves references and footnotes across the whole document, and `TextView::image_source` supports an authoritative image override; I did not re-verify either.
- Round trip: n/a for rendering. Source mode: `Textarea` (multi-line, soft wrap) and `Editor` (line numbers, folding, tree-sitter highlighting, undo, IME, multi-cursor, `tree-sitter-markdown` feature) (https://gpui-kit.com/component/editor, https://gpui-kit.com/component/textarea). These are source editors, the same category the human rejected for the React UI; in Rust they are the only first-party editing surface.
- Mermaid: none built in. `gpui-kit-markdown-extras` 0.3.0 ships a `TextView` plugin for formulas and Mermaid charts (flowchart, sequence, class, state, gantt); 68 downloads, updated 2026-11-11, depends on `gpui-kit ^0.9.0`, not 0.13.0, so it is **porting work for a subset, not a drop-in** (https://docs.rs/crate/gpui-kit-markdown-extras/0.3.0). `merman` 0.12.4 ("parity-focused, headless Rust implementation of Mermaid", MIT OR Apache-2.0, ~494k downloads, updated 2026-12-12; https://crates.io/crates/merman) is what Zed's `mermaid_render` wraps (`crates/mermaid_render/Cargo.toml`) and is usable without Zed's GPL wrapper. Fidelity against mermaid.js: unknown.
- Inert preview: **not inert by default**: raw HTML and HTTP(S) Markdown images render; `raw_html(false)` does not stop images (https://gpui-kit.com/component/text-view#images), so the image policy (or `image_source`) is ours.
- Size and platform: as gpui. Theming: JSON themes, light and dark, system mode (https://gpui-kit.com/docs/). Keyboard and a11y: `Input` exposes role/name/value; the `Editor` text tree is unknown.
- Licence and maturity: Apache-2.0; released 2026-12-07; active. Released 0.13.0 depends on `gpui-pre =0.3.16` (https://crates.io/api/v1/crates/gpui-kit/0.13.0/dependencies); `main` pins official `gpui =0.3.0`.
- We build: inert/image policy, D-85's `Done when` split over a document-wide reference context, Mermaid wiring, accessibility checks, and any WYSIWYG surface.

**3. `gpui-kit-markdown-editor` 0.6.0** (third party, WYSIWYG)
- What it is: Apache-2.0, 29★, ~1,000 downloads, first published 2026-10-21; headings, lists, task lists, quotes, code, tables, links, IME.
- Round trip: README says empty paragraphs vanish on save and list tightness can change on first save; no `source_offset` mapping (https://github.com/wabzqem/gpui-kit-markdown-editor). Fails a byte-preservation bar.
- Source mode: not stated. Size, theming: not read. Keyboard and a11y: README says accessibility is one multi-line text input and unverified.
- Licence and maturity: young. We build: byte-preserving save, source mode, a11y.

**4. Velotype** (third party, WYSIWYG + source)
- What it is: Apache-2.0, 678★, on `gpui-pre` 0.3.9, self-described early, IME pending (https://github.com/manyougz/velotype). Offers WYSIWYG and source modes. Round trip, a11y, theming: not examined. We build: an embeddable editor from an application, a Factory dialect and policies. Others seen, not read: aster, crabmd, markforge, vellum, moeka, zorite-editor.

**5. Zed's own crates** (`markdown`, `markdown_preview`, `editor`)
- What it is: `markdown` is rendering only: pulldown-cmark 0.13 (tables, footnotes, strikethrough, task lists); Mermaid via `mermaid_render`/`merman`. `markdown_preview` previews an editor buffer with scroll sync. `editor` is Zed's real source editor, depending on `project`, `workspace`, `lsp`, `db` and more. None is a WYSIWYG editor.
- Licence: **GPL-3.0-or-later** per crate `Cargo.toml`; the workspace manifest sets `publish = false` (https://raw.githubusercontent.com/zed-industries/zed/main/Cargo.toml, line 264), so these are not crates.io libraries; same-name registry packages are unrelated. A distributed binary linking them is a combined work under GPL terms; existing MIT source is not relicensed. Whether they build standalone: unknown.
- Maturity: production, not offered as a library.

**6. Round-trip tooling in Rust**
- `markdown-rs`: mdast with positions; no mdast→Markdown writer in its README; standalone defaults are CommonMark, so GFM must be selected (https://github.com/wooorm/markdown-rs). `pulldown-cmark-to-cmark`: re-emits an event stream, not byte-lossless (README). `comrak` `format_commonmark` (https://docs.rs/comrak/1.4.0/comrak/fn.format_commonmark.html): source preservation not stated. A "keep untouched source ranges" layer, as Kit and Crepe do in JS, would be ours.

**Rust summary**

| Option | WYSIWYG | Render | Mermaid | Licence | Maturity | We build |
|---|---|---|---|---|---|---|
| gpui-kit `Textarea`/`Editor` + `TextView` | no (source) | yes | ported extras plugin (subset) or `merman` | Apache-2.0 | active, released | inert/image policy, D-85 split with document-wide references, Mermaid wiring, a11y checks |
| `gpui-kit-markdown-editor` | yes | yes | no | Apache-2.0 | young, lossy | byte-preserving save, source mode |
| Velotype | yes | yes | unknown | Apache-2.0 | early | embedding, policies |
| Zed `editor` + `markdown` | no (source) | yes | yes | GPL-3.0+, unpublished | production, not a library | licence decision, extraction |
| own WYSIWYG on gpui | yes | n/a | n/a | n/a | n/a | everything |

### Evidence behind the lists

#### F1. What the UI does today (constraints an editor must meet)

- The body `Textarea` is plain text in and out. The save sends only what changed: `body !== item.body` decides `dirty` and the PATCH (`items.$id.tsx:37-38`). An unedited body is never re-sent, so a lossy editor only damages a body the user edited. An edit, though, re-serialises the whole document unless the editor preserves untouched blocks (F2).
- The gate note is `note.trim()` before it is sent (`gate-card.tsx:75`). A missing final newline is harmless there; it is not for the body, which is compared byte for byte.
- Rendering is `react-markdown` with `remark-gfm`, plus `remarkDoneWhen` on the item page (`factory/ui/src/components/markdown.tsx:106`, `:123`). Raw HTML is escaped and `rehype-raw` must never be added (`markdown.tsx:7`). Mermaid is loaded with `import('mermaid')` (`markdown.tsx:35`, D-58 at `architecture.md:748`).
- A saved gate note is rendered `inert` (`gate-card.tsx:161`), as is a learn-gate recommendation (`:152`), so opening a page fetches nothing from a URL in the text (`architecture.md:889`). Any rich surface that shows stored text must keep that: no image fetches, no raw HTML, no Mermaid for stored text.
- UI stack: Vite 8, React 19, Tailwind 4, shadcn `base-nova`, tokens in `src/index.css`, dark mode is the `.dark` class (`@custom-variant dark (&:is(.dark *))`). `factory/ui/dist` is served statically (`docs/factory/artifacts/171-decide-how-the-factory-program-is-instal/README.md`, fact b). The repository is MIT (`LICENSE.md`).

#### F2. Round trip, measured

Corpus: 45 cases, one feature each (`roundtrip/corpus.mjs`): ATX and setext headings, `-`/`*` bullets, tight and loose lists, `1. 1. 1.`, task lists, GFM tables, backtick/tilde/indented code, a mermaid fence, links, autolinks, reference links, footnotes, escapes, hard breaks, inline and block HTML, `Done when` as heading and as bold paragraph, blank-line runs, CRLF, one realistic item body, plus two Factory fixtures: `xref_across_done_when` (a `[ref]` and a `[^1]` used before and after the `## Done when` marker, defined once at the end: D-85's document-wide references) and `learn_route_lines` (`route <n> …` lines as consecutive lines of one paragraph). Each editor loads the string and serialises it, headless in jsdom (`roundtrip/rt-*.mjs`, `run.mjs`; outputs in `roundtrip/results/`). I inspected the saved outputs; I did not rerun every older experiment independently in this revision, except Kit, which ran in this revision.

Three scores: **bytes** = exact equality; **ignoring final newline** = equal once trailing newlines are removed (gate notes are trimmed; not valid for bodies); **same HTML** = both strings rendered with `remark-parse` + `remark-gfm` + `remark-rehype`, the UI's pipeline. "Same HTML" is blind to raw HTML (the UI escapes it) and does not run `remarkDoneWhen`, Mermaid or the route parser; the two fixtures are my proxy.

| Editor and configuration | Bytes (of 45) | Ignoring final newline | Same HTML | Errors | What breaks (`roundtrip/results/<name>.txt`) |
|---|---|---|---|---|---|
| **React Markdown Kit 0.2.0**, `gfm()`, headless, no edit | **45** | 45 | 45 | 0 | Nothing (`kit.txt`). Edit run: `kit-edit.txt` (see entry 1). |
| **Milkdown Crepe 7.25.0, `preserveSource: true`**, no edit | **45** | 45 | 45 | 0 | Nothing (`crepe-preserve.txt`). Off by default. |
| Milkdown 7.25.0 commonmark+gfm, default serializer | 29 | 30 | 45 | 0 | Setext → ATX, `1. 1. 1.` → `1. 2. 3.`, table padding, tilde and indented code → backtick fence, reference links inlined (definition dropped), `---` → `***`, hard break → backslash, blank-line runs collapsed, CRLF. None changes rendering. |
| remark-stringify defaults (baseline for mdast pipelines) | 23 | 24 | 45 | 0 | Formatting rewrites only. |
| MDXEditor 4.6.3, default | 1 | 17 | 34 | **4** | Fails to load: autolinks, reference links. Rewrites that change rendering: footnotes escaped, loose list tightened, indented code → paragraph, hard breaks lost, a list item given a checkbox in the realistic body. |
| MDXEditor, `toMarkdownOptions` `-`, `*`, `` ` `` | 1 | 21 | 34 | 4 | Same semantic breaks. |
| MDXEditor, `suppressHtmlProcessing` | 1 | 20 | 34 | 5 | Autolink loads; inline and block HTML now fail; reference links still fail. |
| Tiptap 3.35.2 + `@tiptap/markdown` (Beta) | 1 | 20 | 38 | 0 | Footnotes escaped, loose list tightened, tables re-padded, inline HTML flattened. |
| BlockNote 0.57.1 (`blocksToMarkdownLossy`) | 13 | 14 | 33 | 0 | Soft breaks → `\`; `route` lines gain a backslash; table padding; link title dropped; `~~~` → `` ```text ``. |
| Plate 53.5.8 (`@platejs/markdown` + remark-gfm; list/table/code plugins **not** registered) | 14 | 15 | 28 | 0 | **Inconclusive**: lists and footnote definition came back empty because node plugins were not registered. |
| Lexical 0.54.0 `TRANSFORMERS`, headless | 1 | 24 | 30 | 0 | Task brackets escaped, `<` as `&#60;`, `[ref&#93;:` definitions and footnotes broken. |
| Reference: CodeMirror 6 / `<textarea>` (no parsing; not a candidate) | 44 | 44 | 45 | 0 | Only CRLF → LF. |

What an edit does:
- **Kit**: six single-node edits in one body (`roundtrip/kit/edit-kit.mjs`): only the edited block changed; untouched blocks, including `~~~`, definitions, footnote definition and `## Done when`, kept their bytes. Edited blocks were normalised as listed in entry 1. The harness edits a Lexical text node through `getNativeEditor()`, which the Kit docs call a weaker-stability escape hatch (https://reactmarkdownkit.com/docs/editor/headless); it is not a typing simulation. In the "Intro with a" case my edit landed inside a split text node, so the changed text position is an artefact of the harness, not of Kit.
- **Crepe**: one insertion (entry 2). With the default serializer it rewrote the setext heading, fence and hard break and dropped the unused `[r]:` definition.
- Because both preserve untouched blocks, the question for either is how large the rewritten block is: a list or table block is rewritten as a whole, as the Kit list case shows (`*` → `-` for every item).

Reading it:
- **On a no-edit save, only two WYSIWYG configurations returned the author's bytes: Kit (measured) and Crepe with `preserveSource` (measured).** Every other rich configuration I probed rewrote formatting. live-markdown claims the same by construction and was not probed.
- **MDXEditor's failures are semantic, not only cosmetic.** Footnotes (protected by D-85), hard breaks, indented code and loose lists change what renders, and autolinks and reference links make the document fail to load. Reference definitions are among the constructs D-85 names as the reason for keeping the body one document (`architecture.md:778`).
- I did not sample stored bodies, so the *frequency* of the failing constructs is unknown.

#### F4. Bundle size, measured (estimates for these entries)

Production builds with Vite 8 of minimal entry files in `bundle-size/entries/`, gzipped with Node's zlib; raw output in `bundle-size/bundle-raw.txt`. "Initial" is the entry plus its static imports, which is what a lazy `import()` loads first. Estimates for specific entries, not Factory's build; features differ (BlockNote uses Mantine; Plate, Lexical and Tiptap have fewer features than MDXEditor's set; Kit includes toolbar and all three modes; live-markdown loads KaTeX/Mermaid lazily). Stylesheets are not counted, except Kit's (1.7 KB gz).

| Entry | Initial JS gz | Incremental (minus 66 KB react-dom) | Further lazy chunks gz |
|---|---|---|---|
| baseline (react-dom only) | 66 KB | 0 | 0 |
| **React Markdown Kit editor + renderer (gfm)** | **173 KB** | **~107 KB** | 0 |
| Lexical rich text + markdown + list + table | 183 KB | ~117 KB | 0 |
| Tiptap StarterKit + Markdown + Table + TaskList | 226 KB | ~160 KB | 0 |
| live-markdown `wysiwyg` | 330 KB | ~264 KB | 1,887 KB |
| BlockNote + Mantine | 369 KB | ~303 KB | 1,013 KB |
| Plate (basic nodes, list, table, code block, markdown) | 375 KB | ~309 KB | 0 |
| Milkdown Crepe, default features | 470 KB | ~404 KB | 475 KB |
| MDXEditor, headings/lists/quote/table/link/code + CodeMirror code blocks + diff/source | 500 KB | ~434 KB | 394 KB |
| Reference: CodeMirror 6 + GFM Markdown, minimal (no React; not a candidate) | 171 KB | n/a | 0 |

Cross-checks: Bundlephobia lists `@mdxeditor/editor` 4.6.3 at 573.6 kB min+gzip (https://bundlephobia.com/package/@mdxeditor/editor); Kit's vendor measured Kit 110.3 KB, Milkdown+CommonMark 104.9 KB, MDXEditor 4.2.5 163.1 KB with esbuild, React external (https://reactmarkdownkit.com/compare). The orders of magnitude agree; the ranking depends on configuration. The app already ships `react-markdown` + `remark-gfm`, so Kit's renderer is partly a duplicate; I did not measure the net. All are client DOM components that can be loaded with `import()` [inference: measured as chunk splitting, not run in the app].

#### F6. Security surface

- MDXEditor 4.6.3 (2026-12-11) "stop HTML in markdown from running script in the editor" (https://github.com/mdx-editor/editor/releases); its props expose `allowedUnsafeHtmlTags` (https://mdxeditor.dev/editor/api/interfaces/MDXEditorProps) and it renders HTML nodes as editable elements (https://mdxeditor.dev/editor/docs/html-support).
- Kit: raw HTML renders as visible escaped text by default; URL policy allows http, https, irc, ircs, mailto and xmpp and empties other schemes (https://reactmarkdownkit.com/docs/security). The rich editor surface's handling of images and HTML while editing is not documented there.
- Stored text can come from agents and the viewer escapes HTML and refuses to fetch images in notes on purpose (F1). Any WYSIWYG surface with HTML or image support is a second rendering path held to a different rule, so each shortlisted option needs an inertness check on hostile input before use.

## Options and implications

**A. React Markdown Kit editor (`rich` / `source` / `preview`, GFM preset), lazy-loaded.** Fits the Factory constraints best on paper and in my probe: 45/45 no-edit bytes; edits rewrite only the edited block; opaque blocks for definitions, footnote definitions and raw HTML keep D-85's document-wide references intact; a built-in source mode as the escape hatch; ~107 KB incremental. Costs and risks: a one-star, single-maintainer, two-month-old project (react-markdown-kit, last push 2026-10-07); licence file not visible on GitHub; a second renderer next to `react-markdown` (or use Kit's `preview` and drop ours: an unmade choice); edited lists and tables are normalised; browser behaviour, mode switching with edits, a11y and image inertness are unmeasured. Reversible: storage stays plain Markdown, so swapping the editor later costs UI code, not data.

**B. Milkdown Crepe with `preserveSource: true`.** The mature option (12k★). 45/45 no-edit bytes behind an opt-in flag; one edit measured. Costs: ~404 KB + 475 KB lazy incremental, no source mode to build, its own CSS and Vue/KaTeX/DOMPurify dependencies, image-node policy to disable (not just ImageBlock), and no hard evidence on edits inside lists, tables or reference-bearing paragraphs. The fallback if Kit's maintenance or licence is unacceptable.

**C. live-markdown.** The closest to "the text is the document" with a WYSIWYG-style display and a source toggle. Not measured, new (3★), 330 KB initial + 1.9 MB lazy, setext disabled. Counts as WYSIWYG only if the human accepts an inline-decoration editor on CodeMirror; the human rejected CodeMirror as a *source* editor, and this is a different category, but that is the human's call.

**D. MDXEditor.** Has the source/diff toggle and the item's suggested starting point, but failed to load autolinks and reference links and rewrote footnotes, hard breaks, indented code and loose lists (F2). A source toggle recovers a failed load only after the author sees an empty editor. Only sensible if Factory bodies were MDX.

**E. Tiptap, Lexical, Plate, BlockNote.** A document model with Markdown at the edge; none has a source mode. Tiptap's Markdown is Beta, BlockNote's is lossy by design and rewrote `route` lines, Plate was inconclusive, Lexical is a toolkit.

**What each choice means for a later move to Rust.** Three questions are separate: *stored format* (the text we save), *dialect* (what the editor reads and writes), *renderer parity* (what the Rust UI renders). Standalone `markdown-rs` defaults to CommonMark; Kit selects GFM explicitly and gpui-kit's `TextView` selects GFM, so the dialect must be named and kept the same, and cross-section references (D-85) must stay resolvable across the whole document while the Rust UI presents the `Done when` split. We should not rebuild reference resolution; `TextView` already does that per the second opinion, to be verified.

| Choice | Stored | Dialect it writes | Rust consequence |
|---|---|---|---|
| Kit | Markdown string; opaque blocks verbatim | GFM via preset (micromark/mdast); edited blocks normalised | Text ports. Dialect matches `TextView` (GFM). Editor UI does not port; the per-block-span, opaque-node design could be rebuilt over `markdown-rs` positions. Kit's own renderer is irrelevant to Rust. Image policy: `TextView::image_source` override. |
| Crepe (`preserveSource`) | Markdown string; edited blocks remark-normalised | remark CommonMark/GFM | Text ports. Editor UI does not. Image policy needed in both editor and `TextView`. |
| live-markdown | The author's text, by construction [vendor] | Whatever the author types; setext disabled | Nothing editor-specific stored. Inline widgets (Mermaid, math, images) do not port. |
| MDXEditor | Markdown string that may contain escapes and MDX-isms | MDX | Persisted MDX-isms matter: `TextView` parses JSX only with `.mdx()`, `react-markdown` here does not. |
| Tiptap | Markdown string (damage travels) or ProseMirror JSON | Marked + extensions (Beta) | JSON has no Rust reader and would need a conversion. Markdown inherits what the editor mangled. |
| Lexical | Markdown (we write the transformers) or Lexical JSON | Whatever we build | Same as Tiptap: a conversion or our own fidelity work. |
| Plate | Markdown (remark) or Slate JSON | remark-gfm | Same shape as Tiptap, unmeasured. |
| BlockNote | Markdown (lossy) or BlockNote JSON (lossless per its docs) | BlockNote's export | Choosing JSON requires a later conversion and puts the body outside one Markdown document; choosing Markdown accepts loss now. |

The gpui work list is the same for every choice: inert preview (raw HTML and images; the `TextView` default is not inert), D-85 split over a document-wide reference context, Mermaid (port the extras plugin, a subset; or `merman`), accessibility checks, and a WYSIWYG surface if wanted (only young third-party gpui editors exist). Licence and platform constrain a Rust UI more than the editor choice: Zed's editor and markdown crates are GPL and unpublished; gpui's browser build is a canvas showcase.

## Confidence and unknowns

| Finding | Confidence | Why |
|---|---|---|
| Repo facts (F1) | High | Read from the cited files. |
| Round-trip scores (F2) | High for what ran; low for Factory equivalence | Headless jsdom runs with saved scripts and outputs. Synthetic corpus, not stored bodies. HTML score drops raw HTML and skips `Done when`, Mermaid and `route` parsing. The older saved outputs were inspected, not reproduced again; Kit's I ran this revision. |
| Kit no-edit 45/45 | Medium-high | Measured with the headless bridge; the browser component is the same pipeline per the vendor (headless docs), not run in a browser. A bridge that returns its stored source when nothing changed would also score 45/45, so the edit run is the stronger evidence. |
| Kit edit behaviour | Medium-low | Six edits, one body, Lexical-node harness through a weakly-stable escape hatch, no typing, paste, undo, IME or mode-switching. |
| Crepe edit preservation | Low | One paragraph insertion; serializer fallback and in-block edits untested. |
| live-markdown claims | Low | Vendor README only. |
| Plate numbers | Low | 14/45 (15/45 ignoring final newline), incomplete plugin setup; not a bound for a configured editor. |
| Licences, versions, peers | High, except Kit's licence | `npm view`, crates.io API, same day. Kit: npm and site say MIT; GitHub shows none and `/LICENSE` returned 404; unresolved. |
| Maintenance and stars | Medium | GitHub API read once (Kit's, live-markdown's and the earlier repos'); issue counts include PRs. Kit's repo API worked in this revision; the gpui-kit repo call still returned 403 earlier. |
| Bundle sizes | Medium-low | Estimates for unequal entries, no CSS (except Kit); order of magnitude only. Not Factory's own build. |
| Accessibility | Low | Documentation and issue titles; no screen reader run on anything. |
| gpui-kit facts | Medium | Docs, crates.io, one source file; not built. Rename corroborated by crates.io metadata and redirect. GFM, reference resolution and `image_source` rest on the second opinion. |
| Zed crates | Medium-high | GPL per `Cargo.toml`; `publish = false` in the workspace manifest. Standalone build unknown. |

Unknowns: frequency of autolinks, reference links, footnotes and hard breaks in stored bodies; Kit in a real browser (typing, IME, paste, undo, mode switching, dark mode, keyboard, screen reader); whether Kit's rich surface fetches images while editing and whether it can be made inert; Kit's licence file and its maintenance after 2026-10-07; Crepe `preserveSource` on in-block and list edits and mode switches; live-markdown round trip, size, accessibility and inertness on Factory content; any rich editor's screen-reader behaviour; Mermaid fidelity of `merman` and the extras plugin; `Editor`'s accessibility tree in gpui; comrak source preservation.

## Recommendation

**For the current UI, pilot React Markdown Kit's editor** (`@react-markdown-kit/editor`, GFM preset, `rich`/`source`/`preview` modes, lazy-loaded) for the item body and, if the pilot holds, the gate note. **Keep Milkdown Crepe with `preserveSource` as the named fallback; do not take MDXEditor.** Nothing here is final until the pilot checks below pass, and I am not selecting an editor on a one-star project from a headless probe alone.

It rests on:
- Round trip (F2): the only WYSIWYG option I measured with 45/45 no-edit bytes **and** edits confined to the edited block, with opaque blocks for reference and footnote definitions, which D-85 depends on. Crepe is the other no-edit 45/45 but has one edit measured and a heavier load. Every other probed rich editor rewrote the whole document.
- Fit: built-in source mode (F2 entry 1), ~107 KB incremental (F4), a headless API for a shadcn toolbar, labels and `aria-label` hooks, MIT per npm.
- Reversibility: it stores plain Markdown, so a failed pilot or an abandoned project costs UI code, not stored data, and a later move to Rust sees the same text as today (Options, migration table).

Pilot checks before adopting (each is cheap, none was run):
1. In a real browser: type, paste, undo, IME, switch modes after an edit, light and dark with our tokens.
2. Edit a table cell, list item, and a paragraph that holds `[ref]` and `[^1]` in a Factory body; diff before/after; confirm the daemon still parses `route` lines.
3. Inertness: hostile Markdown with `<img src=…>`, `![](https://…)`, raw HTML, and a mermaid fence; confirm no fetch and no execution in the editing surface; decide whether to keep `react-markdown` for display.
4. Keyboard and screen-reader pass on the toolbar and the editing surface.
5. Confirm the licence in the published tarball and decide whether a one-maintainer dependency is acceptable (or vendor a pinned copy).

If checks 1–3 fail, go to Crepe and run the same checks on it; if the human accepts an inline-decoration editor, include live-markdown in the same pass.

**For a Rust UI:** gpui-kit has rendering (`TextView`, GFM) and source editing (`Textarea`/`Editor`) but no WYSIWYG; a Rust UI would need to build or adopt one. Because the React pick stores plain Markdown in one dialect (GFM), it neither helps nor hinders that move; JSON-storing options (BlockNote's lossless mode, Tiptap, Lexical, Plate JSON) would have made it harder. Before any Rust work, verify `TextView`'s GFM and document-wide reference handling against the D-85 fixtures and settle an image policy.

Before building: sample stored bodies and notes for the constructs listed in F2 that other editors fail on, to know how much the fidelity gap matters in practice.
