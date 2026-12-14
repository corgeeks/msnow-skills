# WYSIWYG Markdown editors for the factory UI, in React and in Rust (gpui) (#177)

Status: Research. Recommends; decides nothing. Versions, star counts and dates are as fetched on 2026-12-13.

Revision note. The human rejected the first version: it was not a comparative list, and it recommended a CodeMirror source editor, which is not what was asked for. The second version was a WYSIWYG-only list; this third version answers the second opinion on it: Gravity UI Markdown Editor and `@lexical/mdast` are added, claims about edits and Plate are corrected, the no-fetch and licence findings are moved into the recommendation, the Rust package names and `TextView` facts are corrected against the tagged source, and size figures are labelled as recorded estimates. Source editors (CodeMirror, the existing `Textarea`) are not candidates and appear only as a measuring stick (F2).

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

Every entry has the same fields in the same order: **Round trip / Source mode / Bundle and lazy / Theming / Keyboard and a11y / Licence, maintenance, React 19 / Stored format and Rust consequence / Unknown.** Labels: **[measured]** = I ran it (scripts and raw output in this folder); **[vendor]** = the project's own claim, not reproduced; **[docs]** = read in documentation; **[inference]** = my reasoning. Three kinds of round-trip evidence are kept apart: **observed import/export** (load a string headless, export it, no edit), **static serializer scope** (what the editor's own docs or source say it preserves or normalises), and **measured edits** (an edit I applied and diffed).

"N/45" is a 45-case round-trip corpus run through each editor's own Markdown pipeline with **no edit** (F2). These are probe results on a synthetic corpus, **not** Factory equivalence: the HTML comparison drops raw HTML (the UI shows it as escaped text) and bypasses the `Done when` split, Mermaid and the daemon's `route` parser. Sizes are recorded estimates: gzipped JS for minimal standalone entries I built (`bundle-size/`, manifest and builder checked in), not a Factory lazy-chunk measurement; the entries differ in features and omit most CSS (F4). They are not used to rank options. "Incremental" subtracts the 66 KB `react-dom` the app already ships. "Lazy" means loadable with `import()` as `mermaid` is (`factory/ui/src/components/markdown.tsx:35`).

### React track (WYSIWYG options)

**1. React Markdown Kit editor 0.2.0** (`@react-markdown-kit/editor`, with `@react-markdown-kit/renderer` 0.1.0)
- Round trip: **[observed import/export, headless] 45/45 bytes, 45/45 same HTML, 0 errors**, including CRLF, setext, `~~~`, hard breaks, reference links, the footnote and both Factory fixtures (`roundtrip/results/kit.txt`; `createMarkdownBridge` with the `gfm()` preset, load then `getMarkdown()`). This is not rich editing and not mode switching; a bridge that returns its stored source when nothing changed would also score 45/45. **[measured] after an edit** (`roundtrip/kit/edit-kit.mjs`, `results/kit-edit.txt`), one text node changed in a body with setext heading, reference link and footnote, `*` list, table, `~~~` fence, `## Done when` with a task list, `route` lines and definitions: **only the edited block was rewritten**; the `~~~` fence, definitions, footnote, `Done when` heading and untouched blocks kept their bytes. The edited block was normalised: setext → `# ATX`; `*` → `-` and the list's blank-line layout reflowed; table re-padded (`| a          | b     |`); a trailing-two-space hard break → `\`; trailing spaces on a task item dropped. Five of the six edits kept the meaning of the rewritten block. **One did not obviously**: the probe aimed at `route 1 committed` appended its marker to the text node holding both `route` lines, so the output line was `route 2 skip EDIT` (`results/kit-edit.txt`). The daemon's route regex is end-anchored (`factory/src/daemon/template-learn.ts:180`: `/^\s*route\s+#?(\S+)\s+(committed|personal|skip)\s*$/i`), so that line would be ignored as free text. The probe edit is an artefact of my harness (a text-node append, not typing), so it does not show that real typing breaks routes; it does show that an edit inside a `route` paragraph changes what the daemon reads when the edit lands on a route line, which a pilot must test with real typing. **[vendor]** 22/22 byte-identical on its audited corpus (https://reactmarkdownkit.com/docs/editor/round-trip); its own page says editing a block rewrites that block (same page, "What is still normalized"). Headless jsdom only, one body, six edits, no real-browser run, no mode switching: not tested.
- Source mode: **yes, built in**: `mode` is `'rich' | 'source' | 'preview'`, all views of one document (https://reactmarkdownkit.com/docs/editor/basics#three-modes). Preview uses the Kit renderer (same page).
- Bundle and lazy: **[measured]** 173 KB gz initial, 0 KB lazy, one JS file, incl. react-dom 66 KB, so **~107 KB incremental**; `styles.css` 6.0 KB raw / 1.7 KB gz (`bundle-size/bundle-raw.txt`). Vendor figure 110.3 KB for the entry (https://reactmarkdownkit.com/compare). Dependencies `lexical ^0.35.0`, `@lexical/*`, `mdast-util-to-markdown` (`npm view`). Lazy: yes (client component, plain `import()`) [inference: chunking measured, not run in the app]. The `@react-markdown-kit/renderer` peer is a second Markdown renderer next to `react-markdown` (its GFM entry is 48.5 KB gz per the vendor).
- Theming: **[docs + package]** optional stylesheet that defines CSS variables `--rmk-surface`, `--rmk-text`, `--rmk-muted`, `--rmk-border`, `--rmk-focus`, `--rmk-radius`, `--rmk-font-body`, `--rmk-font-mono`, `--rmk-space`, `--rmk-content-min-height` (`dist/styles.css` in the 0.2.0 tarball): we can point them at shadcn's `--background`, `--foreground`, `--muted`, `--border`, `--ring`, `--radius`, which already flip under `.dark` [inference, not tried]. `classNames` replaces the `rmk-` class on a part; the headless API (`useMarkdownEditor`, `MarkdownEditorContent`) lets us build the toolbar from shadcn `Button`s (https://reactmarkdownkit.com/docs/editor/headless, https://reactmarkdownkit.com/docs/styling).
- Keyboard and a11y: **[docs]** `aria-label`, `aria-labelledby`, `aria-describedby` on the editing surface; toolbar items have labels (`labels` prop). Keyboard behaviour of the toolbar and rich blocks is not documented in the pages I read; no screen reader run. Unknown.
- Licence, maintenance, React 19: npm metadata says MIT (`npm view @react-markdown-kit/editor license`) and the site footer says MIT, but **no licence file ships**: the file lists of the published tarballs `@react-markdown-kit/editor@0.2.0` and `@react-markdown-kit/renderer@0.1.0` (`npm pack`, `tar tzf`) contain `README.md`, `CHANGELOG.md`, `package.json` and `dist/` only; GitHub reports no licence and `/LICENSE` on `main` returned 404 (https://github.com/mahuzedada/react-markdown-kit). The notice must be resolved before shipping or vendoring. Created 2026-09-20, 0.2.0 published 2026-09-28; repo last pushed 2026-10-07; **1 star**, one maintainer (GitHub API). Peer `react >=18` (React 19 installed and used by my harness; no browser run). Young and single-vendor: the main risk.
- Stored format and Rust consequence: **Markdown string** in and out; no editor JSON to keep (basics page). Dialect is chosen by a shared preset: `gfm()` gives tables, task lists, strikethrough, autolinks and footnotes; the default is CommonMark (basics page, "The preset"). It parses with micromark into mdast, the renderer's own pipeline (round-trip page, "How it works"). Constructs it cannot edit (raw HTML, link and footnote definitions, front matter, math) become **opaque blocks written back from their original bytes**, shown non-editable. For Rust: text ports unchanged. `markdown-rs` also produces mdast with positions (https://github.com/wooorm/markdown-rs) and gpui-kit's `TextView` already selects GFM (second opinion; I did not re-verify), so the *dialect and the idea* (per-block source spans, opaque nodes) map to a Rust writer; the code does not. [inference]
- **No-fetch: not met by default.** The rich surface's `ImageNode.decorate` returns `createElement("img", { src: this.__url, … })` with the document's URL and no policy (`@react-markdown-kit/editor@0.2.0` `dist/index.js` lines 915-919; second opinion reached the same). The renderer's URL and element policy (https://reactmarkdownkit.com/docs/security) does not configure that node. So opening stored text in the rich surface would fetch image URLs. A verified no-fetch path (replace or disable `ImageNode`, or never put stored gate text in rich mode) is required before stored text is opened.
- Unknown: browser behaviour (IME, paste, selection, undo) and mode switching with edits; keyboard and screen-reader use; Mermaid: the fence is a code block unless the optional `@react-markdown-kit/mermaid` is added, which draws only a flowchart and sequence subset and shows other types as source (https://reactmarkdownkit.com/docs/mermaid); stored-body frequency of the constructs it rewrites on edit.

**2. Milkdown Crepe 7.25.0** (`@milkdown/crepe`, ProseMirror + remark)
- Round trip: **[measured]** default serializer 29/45 bytes, 45/45 same HTML (drops unused `[r]:` definitions). With **`preserveSource: true`**: **45/45 bytes on no edit**. Docs: `getMarkdown` returns the original while content is unchanged and rewrites only changed blocks after an edit (https://github.com/Milkdown/milkdown/blob/v7.25.0/docs/api/crepe.md). **[measured]** one edit only: I inserted one character that became a *separate new paragraph* in a body with setext, table, `~~~` fence, hard break and definition; untouched blocks kept their spelling (`roundtrip/edit-crepe.mjs`, `results/crepe-edit.txt`). That insertion is not matched to Kit's edits (which changed text inside a heading, paragraph, list item, table cell and task item). **Edits inside a table, a list, or a paragraph that holds references, and mode changes, are untested for Crepe.** Its tagged serializer can fall back to full serialisation, and its docs allow normalisation of changed content (second opinion; not traced by me). Static serializer scope, observed no-edit export and measured edits are three separate things here, and only the first two favour Crepe.
- Source mode: none in Crepe; ours to add.
- Bundle and lazy: **[measured]** ~470 KB gz initial + 475 KB lazy, so ~404 KB incremental; depends on `vue`, `katex`, `dompurify`, `codemirror` (`npm view @milkdown/crepe dependencies`). Vendor figure for the bare React binding + CommonMark preset: 104.9 KB (https://reactmarkdownkit.com/compare). Lazy: yes.
- Theming: ships its own CSS; the kit underneath is headless; shadcn mapping by hand.
- Keyboard and a11y: docs list configurable `label` strings for toolbar and block items; whether they become accessible names is unchecked. Untested.
- Licence, maintenance, React 19: MIT; pushed 2026-12-13; 12,134★ (GitHub API); `@milkdown/react` peer `react *`.
- Stored format and Rust consequence: Markdown string. With `preserveSource` untouched blocks keep their spelling and edited blocks are remark-normalised CommonMark/GFM. No-fetch: **not met by default.** Disabling Crepe's ImageBlock alone is not a no-fetch policy, because Milkdown's base image node still emits an `img` with the document's URL (second opinion; I did not check). Same requirement as Kit before stored text is opened. Rust: text ports; a second dialect (remark's) is the one the editor writes.
- Unknown: items marked untested above; image policy; a11y.
- Verdict: **shortlisted, not selected.** The mature, most-used option; the no-edit 45/45 depends on an opt-in flag whose edit behaviour I have sampled once.

**3. MDXEditor 4.6.3** (the starting point named in the item)
- Round trip: **[measured]** default config 1/45 bytes, 17/45 ignoring final newline, 34/45 same HTML, **4 fail to load**: `<https://…>` autolinks (the MDX parser reads `<` as JSX) and reference links, including the D-85 cross-section case (`Parsing of the following markdown structure failed: linkReference`). Footnotes escaped (`Text\[^1]`), both hard-break forms lost, indented code becomes a paragraph, loose lists tightened. `toMarkdownOptions` fixes only bullet/emphasis style (21/45 ignoring final newline); `suppressHtmlProcessing` fixes autolinks but breaks inline and block HTML and still fails on reference links (`results/mdxeditor*.txt`). MDXEditor's docs say a parse failure leaves the editor empty and recommend source mode as the escape hatch (https://mdxeditor.dev/editor/docs/error-handling). The vendor of Kit says it found no published MDXEditor byte-identity corpus (https://reactmarkdownkit.com/compare/mdxeditor); that matches my results being the only ones.
- Source mode: **yes**, `diffSourcePlugin` (source and diff views), and its `viewMode` option sets the initial mode (https://mdxeditor.dev/editor/docs/diff-source), so MDXEditor can start in source mode and avoid the empty-editor failure until the author opts into rich. One of four options here with a source toggle (Kit, live-markdown and Gravity UI are the others).
- Bundle and lazy: **[measured]** ~500 KB gz initial + 394 KB lazy (language modes), ~434 KB incremental; Bundlephobia 573.6 kB min+gzip (https://bundlephobia.com/package/@mdxeditor/editor); vendor figure for a smaller entry, 163.1 KB (v4.2.5, https://reactmarkdownkit.com/compare). Lazy: yes.
- Theming: Radix colour variables on `.mdxeditor`, `dark-theme` class (https://mdxeditor.dev/editor/docs/theming); shadcn mapping by hand.
- Keyboard and a11y: open issue #544 "Improve accessibility"; dialog naming fixed in PR #981 (GitHub). Untested.
- Licence, maintenance, React 19: MIT; pushed 2026-12-11; releases 4.6.1–4.6.3 in two weeks; peer `react >=18 || >=19`.
- Stored format and Rust consequence: Markdown string, but it may contain MDX-isms and escapes (`\[^1]`, `\<`) that are persisted and then render as typed in a GFM renderer. gpui-kit's `TextView` parses JSX and expressions only with opt-in `.mdx()`; `react-markdown` here does not parse MDX. So the damage is in the stored text and travels to any renderer.
- Unknown: how often stored bodies contain the constructs that fail.
- Verdict: **rejected in the rich-text configuration I tested** (that is the scope of the rejection: a source-first configuration was not tested); the right tool if the content were MDX.

**4. Other rich editors (probed, not shortlisted)**

**4a. Tiptap 3.35.2 + `@tiptap/markdown` (Beta)**
- Round trip: **[measured]** 1/45 bytes, 20/45 ignoring final newline, 38/45 same HTML; footnotes escaped, loose lists tightened, tables re-padded, inline HTML flattened. Image/HTML extensions not loaded in my harness. The Markdown extension is Beta, "may have edge cases" (https://tiptap.dev/docs/editor/markdown).
- Source mode: none built in.
- Bundle and lazy: **[measured]** ~226 KB gz (StarterKit + Markdown + Table + TaskList), ~160 KB incremental; lazy yes.
- Theming: headless; `editorProps.attributes.class` puts Tailwind classes on the `.ProseMirror` root, so shadcn tokens apply directly (Tiptap `editorProps`; not tried).
- Keyboard and a11y: **[docs]** the guide describes Tab into the editor, Alt+F10 to the toolbar, arrows within it, a VoiceOver caveat, and says the host must build an accessible interface (https://tiptap.dev/docs/guides/accessibility); the Alt+F10 behaviour is from the guide's demo UI, not from the headless package (second opinion). Untested.
- Licence, maintenance, React 19: MIT; pushed 2026-12-13; 39,292★; `@tiptap/react` peer includes `^19`.
- Stored format and Rust consequence: Markdown string through MarkedJS (damage, e.g. escaped footnotes, is stored); or ProseMirror JSON, which no Rust reader consumes. JSON storage would need a conversion to Markdown before any Rust renderer can show it.
- Unknown: behaviour with Image/HTML extensions on.

**4b. Lexical 0.54.0 (`@lexical/markdown`)**
- Round trip, legacy `@lexical/markdown` `TRANSFORMERS`: **[observed import/export]** 1/45 bytes, 24/45 ignoring final newline, 30/45 same HTML; task brackets, `<`, reference definitions and footnotes broken. This is the line-oriented transformer protocol that Kit says it avoids (https://reactmarkdownkit.com/compare/mdxeditor); it does not cover `@lexical/mdast` (next bullet).
- **`@lexical/mdast` 0.54.0 (experimental), also measured**: micromark/mdast pipeline configured by extensions; the package says syntax such as `*` bullets and `~~~` fences is preserved on nodes so output stays "close to the source, though not exact", with tables re-padded (package README). **[observed import/export]** with `MdastCommonMarkExtension`, `MdastGfmExtension` and `MdastExtension` only: 1/45 bytes, **28/45 ignoring final newline** (it drops the final newline in 27 cases), 38/45 same HTML (`roundtrip/results/lexical-mdast.txt`, `roundtrip/lexical-mdast/`). Remaining failures are mostly constructs without a registered extension (footnotes and raw HTML escaped, image dropped; `MdastHtmlExtension` and an image node were not registered) plus a loose list tightened, so this is an incomplete configuration, not a ceiling. Experimental: "may change between any two Lexical releases". Setext, `*`/`~~~` survive; it is a better base than the legacy transformers for Markdown fidelity, but it is a toolkit.
- Source mode: none built in (https://lexical.dev/docs/packages/lexical-markdown converts text and nodes only). Second opinion: upstream publishes an editable source-pane example; I did not open it.
- Bundle and lazy: **[measured]** ~183 KB gz (rich text + markdown + list + table, no toolbar, no source mode), ~117 KB incremental; lazy yes.
- Theming: headless; the `theme` object passed to `LexicalComposer` maps node types to class names, so Tailwind/shadcn utility classes apply directly (Lexical theming concept; not tried).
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
- Round trip: **[measured, incomplete setup]** 14/45 bytes, **15/45 ignoring final newline**, 28/45 same HTML (`roundtrip/results/plate.txt:2`), with list, table and code plugins **not registered**; lists and list-containing cases came back empty; the footnote and its definition survive (`plate.txt:34` identical; `:45` contains `[^1]: The footnote.`). Inconclusive: not a floor or ceiling for a configured editor.
- Source mode: none built in.
- Bundle and lazy: **[measured]** ~375 KB gz (basic nodes, list, table, code block, markdown), ~309 KB incremental; lazy yes.
- Theming: shadcn-registry components; closest to our stack.
- Keyboard and a11y: **[docs]** per-plugin shortcuts (https://platejs.org/docs/plugin-shortcuts); the `/docs/accessibility` URL returned 404 on 2026-12-13, so I found no dedicated page. Untested.
- Licence, maintenance, React 19: MIT; pushed 2026-12-13; 16,750★; peer `react >=18`.
- Stored format and Rust consequence: `@platejs/markdown` is remark-based, so Markdown string; Slate JSON is the alternative store (no Rust reader). Same shape as Tiptap.
- Unknown: round trip once configured.

**5. `@latentic/live-markdown` 0.7.1** (CodeMirror 6 with inline rendering; **not ranked**: whether it counts as WYSIWYG is the human's call)
- Round trip: **[vendor]** `value` in and `onChange` out are the same string "byte for byte" because there is no intermediate model (https://github.com/getlatentic/live-markdown). **Not run by me.** The README also says setext headings are disabled and `onChange` fires after a 500 ms debounce.
- Source mode: **yes**, `mode="source"` or `"wysiwyg"` (README). Headings, tables, images, math and Mermaid render in place and the toggle shows the raw text, but the engine is CodeMirror 6 with decorations over a source document (an Obsidian-style live preview). The human rejected CodeMirror as a *source* editor; this is a different category but still CodeMirror, so I list it for completeness and **do not rank it** with the shortlist.
- Bundle and lazy: **[measured]** `CodeMirrorMarkdownEditor` in `wysiwyg` mode: 330 KB gz initial (~264 KB incremental) + 1,887 KB gz lazy (KaTeX/Mermaid chunks) (`bundle-size/bundle-raw.txt`). The vendor's "67 KB" excludes CodeMirror, KaTeX and Mermaid (README footnote). Lazy: yes.
- Theming: ships a CodeMirror theme; shadcn/`.dark` mapping untested.
- Keyboard and a11y: README documents Cmd/Ctrl shortcuts for format and block commands and Tab cell navigation in tables; screen-reader behaviour is not documented in the sections I read. Unknown.
- Licence, maintenance, React 19: MIT (npm, GitHub); npm modified 2026-11-29; repo pushed 2026-12-11; **3 stars**, 6 open issues (GitHub API); peer `react ^18 || ^19`. New project.
- Stored format and Rust consequence: the Markdown text itself, so nothing editor-specific is stored. It renders Mermaid and images inline in the editor, so it needs its own inert-policy check for stored text. The editing engine is CodeMirror (not portable); the stored text is.
- Unknown: everything vendor-claimed above on Factory content; table and list edits; screen reader; Mermaid rendering path and whether it duplicates the lazy `mermaid` we load.

**6. Gravity UI Markdown Editor 15.53.0** (`@gravity-ui/markdown-editor`; ProseMirror WYSIWYG + CodeMirror markup mode) — **ruled out on fit, not measured**
- Round trip: **not measured by me**; unknown. It serialises from ProseMirror through its own serializer (`editor.getValue()`), not a controlled `value` prop (README, "Common pitfalls").
- Source mode: **yes**: it "combines WYSIWYG and Markup modes", the markup mode being CodeMirror (https://github.com/gravity-ui/markdown-editor).
- Bundle and lazy: not measured. It requires many peer dependencies: `@gravity-ui/uikit`, `@gravity-ui/components`, `@diplodoc/transform`, `markdown-it`, `katex`, `lowlight`, `highlight.js`, `@diplodoc/*` extensions (cut, tabs, latex, mermaid, ...) (`npm view @gravity-ui/markdown-editor peerDependencies`), plus `@hello-pangea/dnd`, `@tanstack/react-virtual` and others per the README. Dropping a UIKit-based component library next to shadcn/ui and Tailwind is the main cost.
- Theming: styles and theme come from UIKit (README: "To set up styling and theme see UIKit docs"); mapping our shadcn tokens to UIKit's theme variables would be new work. Untried.
- Keyboard and a11y: not documented in the README I read. Unknown.
- Licence, maintenance, React 19: MIT; npm modified 2026-12-10; repo pushed 2026-12-13; 428★, 159 open issues (GitHub API); peer `react` includes `^19.0.0`.
- Stored format and Rust consequence: a Markdown string, but in **YFM (Yandex Flavored Markdown)**, a markdown-it based dialect handled by `@diplodoc/transform` with extensions (notes, cuts, tabs, ...) (README, "Support for the basic Markdown and YFM syntax"). Factory's renderer is `react-markdown` + `remark-gfm` (micromark), and a Rust UI would use markdown-rs, so a different dialect and parser stack would sit between the editor and both renderers; constructs it normalises on save would be YFM-shaped. That is the reason to rule it out for this UI, together with the UIKit cost, rather than a failed probe.
- Unknown: round trip on Factory content, size, a11y.

**Not examined** (no claims): Novel, Toast UI Editor. **Excluded as not WYSIWYG** (item rejected by the human): CodeMirror 6 source editor with preview, `@uiw/react-md-editor`, the existing `Textarea`. For reference only, a source editor returned 44/45 bytes (CRLF → LF), which is the measuring stick for "no damage" in F2.

**React summary** (probe results; vendor-only claims marked)

| Option | Bytes, no edit (of 45) | Renders same | Edit rewrites | Source mode | Initial gz (incl. react-dom; estimate) | Licence | Status |
|---|---|---|---|---|---|---|---|
| React Markdown Kit | **45** [observed import/export] | 45 | only the edited block (6 edits) | yes | 173 KB | MIT (npm); no GitHub licence | **shortlist, first (pilot)** |
| Milkdown Crepe, `preserveSource` | 45 [observed import/export] | 45 | untouched blocks kept (1 insertion; not matched to Kit's) | no | ~470 KB | MIT | **shortlist, second (fallback)** |
| live-markdown | vendor: byte-for-byte | not run | n/a (edits text) | yes | 330 KB | MIT | not ranked (CodeMirror-based; human's call) |
| Gravity UI Markdown Editor | not run | not run | not run | yes | not built | MIT | ruled out on fit (YFM dialect, UIKit peers) |
| MDXEditor | 1 | 34, 4 load errors | whole document | yes | ~500 KB | MIT | rejected in the tested rich-text configuration |
| Tiptap | 1 | 38 | whole document | no | ~226 KB | MIT | rejected on probe |
| Lexical (legacy transformers) | 1 | 30 | whole document | no | ~183 KB | MIT | rejected on probe |
| Lexical `@lexical/mdast` (experimental, incomplete extensions) | 1 (28 ignoring final newline) | 38 | not tested | no | not built | MIT | not selected: experimental toolkit |
| BlockNote | 13 | 33 | whole document | no | ~369 KB (Mantine) | MPL-2.0 | rejected on probe |
| Plate | 14 (incomplete setup) | 28 | not tested | no | ~375 KB | MIT | inconclusive |

### Rust track (gpui, a possible future UI)

Fields: **What it is / WYSIWYG / Round trip / Source mode / Size and platform / Theming / Keyboard and a11y / Licence and maturity / What we would build / Unknown.**

**1. gpui** (`gpui` 0.3.0 on crates.io, updated 2026-12-09)
- What it is: Zed's UI framework; no Markdown editor or renderer.
- WYSIWYG, round trip, source mode: none; framework only.
- Size and platform: native on macOS, Windows and Linux; also WebAssembly drawing to a canvas, so no DOM semantics (https://gpui.rs/docs/platforms/web/). gpui-kit labels its web build "Showcase only"; its gallery `.wasm` is 29.8 MB (9.0 MB gzipped) (https://gpui-kit.com/docs/webassembly). That is a gallery of every component, **not an estimate for a Factory UI**, and it does not show that static hosting is impossible; a Factory-sized canvas build was not measured. What stays true: no DOM semantics, so accessibility and text input are the toolkit's job.
- Theming: via the layer above. Keyboard and a11y: AccessKit on macOS, Windows UIA, Linux AT-SPI (https://gpui.rs/docs/app/accessibility/); open `area:accessibility` bugs.
- Licence and maturity: Apache-2.0; pre-1.0, "releases can include breaking API changes" (https://github.com/zed-industries/gpui).
- We build: everything above it.

**2. gpui-kit 0.13.0** (Longbridge's umbrella crate: `gpui-base` + `gpui-component` + assets)
- What it is: crates.io shows three separately published 0.13.0 crates with the same repository, `https://github.com/longbridge/gpui-kit`: `gpui-kit` ("one dependency for building desktop applications with GPUI, GPUI Base, GPUI Component and default assets", 900,559 downloads), `gpui-component` ("the styled component library of GPUI Kit, with 60+ desktop UI components", 1,231,209) and `gpui-base` ("behavior, interaction, and infrastructure foundations", 1,079,521) (`https://crates.io/api/v1/crates/<name>`, 2026-12-13). So the repository was renamed (the old `gpui-component` repository URL redirects), but the **`gpui-component` crate was not renamed**: it still exists, and `gpui-kit` is the umbrella that re-exports it. `TextView` lives in `gpui-base` (`crates/base/src/text/`). So "gpui-kit" in the item does refer to Longbridge's project, formerly `gpui-component`. A GitHub API call for the repo returned 403 in an earlier pass, so star counts (22,383★) are from my earlier read.
- WYSIWYG: **none.** Rendering: `TextView` renders Markdown and simple HTML with markdown-rs: tables, task lists, footnotes, code, images, selection; opt-in `.mdx()` parses JSX and expressions without running React components (`crates/base/src/text/markdown_ext.rs` at v0.13.0, lines 278-307). Cited from the tagged source (v0.13.0): the parser starts from `ParseOptions::gfm()` and **also turns on math** (`math_text`, `math_flow`) and keeps raw HTML unless `raw_html(false)` (`markdown_ext.rs:473-480`); footnote targets are collected document-wide (`document.rs:21-27`, `:90-99`: a document keeps its footnotes and link definitions "with all of it rather than from its last block"); and `TextView::image_source` takes a resolver closure that overrides how an image source is loaded (`text_view.rs:280`, `:405`). So `TextView` shares a **GFM baseline** with Factory, not **renderer parity**: it recognises math and renders raw HTML by default, which the UI's `react-markdown` does not, and Factory still needs D-85's `Done when` grouping over **one** parse so references stay resolvable across the split.
- Editor host API: `gpui_kit::base::text::editor_host` (`crates/base/src/text/editor_host.rs`, 1,555 lines) lets an external editor keep its own document model, hand gpui-kit a `BlockNode` tree (the tree `TextView` renders), and get back per-text-leaf geometry (`collect_leaf_geometry` → `LeafGeometry`) for hit-testing, caret placement and IME bounds; "the host owns editing semantics, document revisions, accessibility and native input integration" (file header). This materially reduces what a native WYSIWYG editor must build: rendering and geometry exist, editing logic does not.
- Round trip: n/a for rendering. Source mode: `Textarea` (multi-line, soft wrap) and `Editor` (line numbers, folding, tree-sitter highlighting, undo, IME, multi-cursor, `tree-sitter-markdown` feature) (https://gpui-kit.com/component/editor, https://gpui-kit.com/component/textarea). These are source editors, the same category the human rejected for the React UI; in Rust they are the only first-party editing surface.
- Mermaid: gpui-kit has **no built-in Mermaid renderer**, but `gpui-kit-markdown-extras` 0.3.0 already ships a `TextView` plugin for formulas and Mermaid charts (flowchart, sequence, class, state, gantt); 68 downloads, updated 2026-11-11, depends on `gpui-kit ^0.9.0`, not 0.13.0, and implements a subset, so it is **porting work, not a drop-in** (https://docs.rs/crate/gpui-kit-markdown-extras/0.3.0). `merman` ("parity-focused, headless Rust implementation of Mermaid", MIT OR Apache-2.0, ~494k downloads, updated 2026-12-12, registry release 0.12.4; https://crates.io/crates/merman) is a permissively licensed option without Zed's GPL wrapper; Zed's `Cargo.toml` pins `merman = { version = "=0.12.2" }` (line 668 on `main`). Fidelity against mermaid.js: unknown.
- Inert preview: **not inert by default**: raw HTML and HTTP(S) Markdown images render; `raw_html(false)` does not stop images (https://gpui-kit.com/component/text-view#images), so the image policy (or `image_source`) is ours.
- Size and platform: as gpui. Theming: JSON themes, light and dark, system mode (https://gpui-kit.com/docs/). Keyboard and a11y: `Input` exposes role/name/value; the `Editor` text tree is unknown.
- Licence and maturity: Apache-2.0; released 2026-12-07; active. Released 0.13.0 depends on `gpui-pre =0.3.16` (https://crates.io/api/v1/crates/gpui-kit/0.13.0/dependencies); `main` pins official `gpui =0.3.0`.
- We build: inert/image policy (via `image_source` and `raw_html(false)`), D-85's `Done when` split over one parse, Mermaid wiring (port the extras plugin or wrap `merman`), accessibility checks, and any WYSIWYG surface (the host API above, or the third-party editor below).

**3. `gpui-kit-markdown-editor` 0.6.0** (third party, WYSIWYG)
- What it is: Apache-2.0, 29★, ~1,000 downloads, first published 2026-10-21; headings, lists, task lists, quotes, code, tables, links, IME.
- Round trip: README says empty paragraphs vanish on save and list tightness can change on first save; no `source_offset` mapping (https://github.com/wabzqem/gpui-kit-markdown-editor). Fails a byte-preservation bar as published. It is **built on the gpui-kit editor host API** (`gpui_kit::base::text::editor_host`), so it renders with gpui-kit's own block renderer; a themed, content-sized wrapper lives in `markdown_editor::component`, and `ImagePolicy::Placeholder` shows a placeholder and "never resolves URLs, decodes data or reads paths" (images load by default). It has an optional toolbar built from gpui-kit's `Toolbar`/`Toggle`/`DropdownMenu` (arrow-key movement). So a no-load image policy exists here, unlike in the React options' defaults.
- Source mode: not stated. Size: not read. Theming: via gpui-kit's theme (themed wrapper). Keyboard and a11y: README says accessibility is one multi-line text input and unverified.
- Licence and maturity: young. We build: byte-preserving save, source mode, a11y.

**4. Velotype** (third party, WYSIWYG + source)
- What it is: Apache-2.0, 678★, on `gpui-pre` 0.3.9, "still early"; offers WYSIWYG and source-text modes with "canonical Markdown serialization" (README line 25, https://github.com/manyougz/velotype), so saves are canonical, not byte-preserving. Theme files override colours, fonts, sizes and layout tokens (README lines 33, 112-114). Its roadmap lists "More complete IME behavior" as pending (README line 110), so IME is partly done, not absent. A Mermaid renderer: I found no mention in the README I fetched; the second opinion says it renders Mermaid, which I did not verify. We build: embedding it from an application and a Factory dialect/policy layer.

**5. Zed's own crates** (`markdown`, `markdown_preview`, `editor`)
- What it is: `markdown` is rendering only: pulldown-cmark 0.13 (tables, footnotes, strikethrough, task lists); Mermaid via `mermaid_render`/`merman`. `markdown_preview` previews an editor buffer with scroll sync. `editor` is Zed's real source editor, depending on `project`, `workspace`, `lsp`, `db` and more. None is a WYSIWYG editor.
- Licence: **GPL-3.0-or-later** per crate `Cargo.toml`; the workspace manifest sets `publish = false` (https://raw.githubusercontent.com/zed-industries/zed/main/Cargo.toml, line 264), so these are not crates.io libraries; same-name registry packages are unrelated. A distributed binary linking them is a combined work under GPL terms; existing MIT source is not relicensed. Whether they build standalone: unknown.
- Maturity: production, not offered as a library. `merman` is pinned `=0.12.2` in Zed's workspace manifest (line 668); the registry release is 0.12.4.

**6. Round-trip tooling in Rust**
- `markdown-rs`: mdast with positions; no mdast→Markdown writer in its README; standalone defaults are CommonMark, so GFM must be selected (https://github.com/wooorm/markdown-rs). `pulldown-cmark-to-cmark`: re-emits an event stream, not byte-lossless (README). `comrak` `format_commonmark` (https://docs.rs/comrak/1.4.0/comrak/fn.format_commonmark.html): source preservation not stated. The `mdast_util_to_markdown` crate (0.0.2, 2025-04-23, ~54k downloads) exists on crates.io and, per the second opinion, writes markdown-rs ASTs; I did not examine it, and writing an AST does not establish byte preservation. A "keep untouched source ranges" layer, as Kit and Crepe do in JS, would be ours.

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
| Plate 53.5.8 (`@platejs/markdown` + remark-gfm; list/table/code plugins **not** registered) | 14 | 15 | 28 | 0 | **Inconclusive**: lists and list-containing cases came back empty because node plugins were not registered; the footnote and its definition survived (`plate.txt:34`, `:45`). |
| Lexical 0.54.0 legacy `TRANSFORMERS`, headless | 1 | 24 | 30 | 0 | Task brackets escaped, `<` as `&#60;`, `[ref&#93;:` definitions and footnotes broken. |
| Lexical 0.54.0 `@lexical/mdast` (experimental; CommonMark + GFM extensions only; no footnote, HTML or image extension) | 1 | 28 | 38 | 0 | Final newline dropped in 27 cases; footnotes and raw HTML escaped, image dropped, loose list tightened, tables re-padded (`lexical-mdast.txt`). |
| Reference: CodeMirror 6 / `<textarea>` (no parsing; not a candidate) | 44 | 44 | 45 | 0 | Only CRLF → LF. |

What an edit does:
- **Kit**: six single-node edits in one body (`roundtrip/kit/edit-kit.mjs`): only the edited block changed; untouched blocks, including `~~~`, definitions, footnote definition and `## Done when`, kept their bytes. Edited blocks were normalised as listed in entry 1. The harness edits a Lexical text node through `getNativeEditor()`, which the Kit docs call a weaker-stability escape hatch (https://reactmarkdownkit.com/docs/editor/headless); it is not a typing simulation. In the "Intro with a" case my edit landed inside a split text node, so the changed text position is an artefact of the harness, not of Kit.
- **Crepe**: one insertion (entry 2). With the default serializer it rewrote the setext heading, fence and hard break and dropped the unused `[r]:` definition.
- Because both preserve untouched blocks, the question for either is how large the rewritten block is: a list or table block is rewritten as a whole, as the Kit list case shows (`*` → `-` for every item).

Reading it:
- **On a no-edit save, only two WYSIWYG configurations returned the author's bytes in my observed headless export: Kit and Crepe with `preserveSource`.** That is import/export, not rich editing, mode switching or edits. Every other rich configuration I probed rewrote formatting. live-markdown claims the same by construction and was not probed.
- **MDXEditor's failures are semantic, not only cosmetic.** Footnotes (protected by D-85), hard breaks, indented code and loose lists change what renders, and autolinks and reference links make the document fail to load. Reference definitions are among the constructs D-85 names as the reason for keeping the body one document (`architecture.md:778`).
- I did not sample stored bodies, so the *frequency* of the failing constructs is unknown.

#### F4. Bundle size, measured (estimates for these entries)

**Recorded estimates, not a Factory lazy-chunk measurement.** Reproduce: `bundle-size/package.json` pins every package (Kit and live-markdown were added in this revision), `bundle-size/vbuild.mjs` is the builder (Vite 8 via `@vitejs/plugin-react`, one entry per file in `bundle-size/entries/`, gzip via Node's zlib, `emptyOutDir`, default minification), and the raw output is `bundle-size/bundle-raw.txt` (older rows from the first pass; the Kit and live-markdown lines appended). I have not re-run the older rows in this revision. The `entries/` files differ in feature set and omit stylesheets, so the figures answer "what order of magnitude", not "which is smaller in Factory". "Initial" is the entry plus its static imports, which is what a lazy `import()` loads first. Estimates for specific entries, not Factory's build; features differ (BlockNote uses Mantine; Plate, Lexical and Tiptap have fewer features than MDXEditor's set; Kit includes toolbar and all three modes; live-markdown loads KaTeX/Mermaid lazily). Stylesheets are not counted, except Kit's (1.7 KB gz).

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

Cross-checks: the vendor page https://reactmarkdownkit.com/compare compares Kit **0.1.0** (110.3 KB), the bare `@milkdown/react` + `@milkdown/preset-commonmark` 7.22.1 import (104.9 KB, **not Crepe**) and the bare `@mdxeditor/editor` 4.2.5 import (163.1 KB) with esbuild and React external; it supports putting Kit on the shortlist, not ranking by size. Bundlephobia lists `@mdxeditor/editor` 4.6.3 at 573.6 kB min+gzip (https://bundlephobia.com/package/@mdxeditor/editor); Kit's vendor measured Kit 110.3 KB, Milkdown+CommonMark 104.9 KB, MDXEditor 4.2.5 163.1 KB with esbuild, React external (https://reactmarkdownkit.com/compare). The orders of magnitude agree; the ranking depends on configuration. The app already ships `react-markdown` + `remark-gfm`, so Kit's renderer is partly a duplicate; I did not measure the net. All are client DOM components that can be loaded with `import()` [inference: measured as chunk splitting, not run in the app].

#### F6. Security surface

- MDXEditor 4.6.3 (2026-12-11) "stop HTML in markdown from running script in the editor" (https://github.com/mdx-editor/editor/releases); its props expose `allowedUnsafeHtmlTags` (https://mdxeditor.dev/editor/api/interfaces/MDXEditorProps) and it renders HTML nodes as editable elements (https://mdxeditor.dev/editor/docs/html-support).
- Kit: raw HTML renders as visible escaped text by default; URL policy allows http, https, irc, ircs, mailto and xmpp and empties other schemes (https://reactmarkdownkit.com/docs/security). The rich editor surface's handling of images and HTML while editing is not documented there.
- Stored text can come from agents and the viewer escapes HTML and refuses to fetch images in notes on purpose (F1). Any WYSIWYG surface with HTML or image support is a second rendering path held to a different rule, so each shortlisted option needs an inertness check on hostile input before use.

## Options and implications

**A. React Markdown Kit editor (`rich` / `source` / `preview`, GFM preset), lazy-loaded.** Fits the Factory constraints best on paper and in my probe: 45/45 observed headless import/export bytes; edits rewrite only the edited block; opaque blocks for definitions, footnote definitions and raw HTML keep D-85's document-wide references intact; a built-in source mode as the escape hatch; ~107 KB incremental. Costs and risks: a one-star, single-maintainer, two-month-old project (react-markdown-kit, last push 2026-10-07); **no licence file in either published tarball**; **the rich surface fetches image URLs** (`ImageNode` emits `img` with the document URL), so it is not safe for stored gate text until a no-fetch path is verified; a second renderer next to `react-markdown` (or use Kit's `preview` and drop ours: an unmade choice); edited lists and tables are normalised; browser behaviour, mode switching with edits, a11y and image inertness are unmeasured. Reversible: storage stays plain Markdown, so swapping the editor later costs UI code, not data.

**B. Milkdown Crepe with `preserveSource: true`.** The mature option (12k★). 45/45 observed no-edit export behind an opt-in flag; one insertion measured (not matched to Kit's edits; its tagged serializer can normalise fully). Costs: ~404 KB + 475 KB lazy incremental, no source mode to build, its own CSS and Vue/KaTeX/DOMPurify dependencies, image-node policy to disable (not just ImageBlock), and no hard evidence on edits inside lists, tables or reference-bearing paragraphs. The fallback if Kit's maintenance or licence is unacceptable.

**C. live-markdown (not ranked).** The closest to "the text is the document" with a WYSIWYG-style display and a source toggle. Not measured, new (3★), 330 KB initial + 1.9 MB lazy, setext disabled. Counts as WYSIWYG only if the human accepts an inline-decoration editor on CodeMirror; the human rejected CodeMirror as a *source* editor, and this is a different category, but that is the human's call.

**D. MDXEditor.** The item's starting point and it has a source/diff toggle (and `viewMode` can start in source mode). In the **rich-text configuration I tested** it failed to load autolinks and reference links and rewrote footnotes, hard breaks, indented code and loose lists (F2); that scopes the rejection, a source-first configuration was not tested. A source toggle recovers a failed load only after the author sees an empty editor. Only sensible if Factory bodies were MDX or the team accepts starting in source mode.

**E. Tiptap, Lexical, Plate, BlockNote.** A document model with Markdown at the edge; none has a built-in source mode (Lexical has an upstream source-pane example I did not open). Lexical's experimental `@lexical/mdast` is a better Markdown base than its legacy transformers (28/45 ignoring final newline in an incomplete configuration) but is experimental and a toolkit. Tiptap's Markdown is Beta, BlockNote's is lossy by design and rewrote `route` lines, Plate was inconclusive, Lexical is a toolkit.

**E2. Gravity UI Markdown Editor.** Genuine ProseMirror WYSIWYG plus a CodeMirror markup mode, MIT, active (15.53.0). Ruled out on fit, not on a probe: its dialect is YFM (markdown-it + `@diplodoc/transform`) rather than Factory's micromark GFM, and it needs `@gravity-ui/uikit` and many peers beside shadcn/Tailwind. It would become worth measuring only if Factory adopted YFM.

**What each choice means for a later move to Rust.** Three questions are separate: *stored format* (the text we save), *dialect* (what the editor reads and writes), *renderer parity* (what the Rust UI renders). Standalone `markdown-rs` defaults to CommonMark; Kit selects GFM explicitly and gpui-kit's `TextView` selects GFM, so the dialect must be named and kept the same, and cross-section references (D-85) must stay resolvable across the whole document while the Rust UI presents the `Done when` split. We should not rebuild reference resolution; `TextView` already does that per the second opinion, to be verified.

| Choice | Stored | Dialect it writes | Rust consequence |
|---|---|---|---|
| Kit | Markdown string; opaque blocks verbatim | GFM via preset (micromark/mdast); edited blocks normalised | Text ports. Dialect shares a GFM baseline with `TextView` (not parity: `TextView` adds math and raw HTML by default). The stored text already uses what `TextView` resolves document-wide (links, footnotes), so Factory does not need to rebuild reference resolution; it needs D-85's `Done when` grouping over one parse. Editor UI does not port; the per-block-span, opaque-node design could be rebuilt over `markdown-rs` positions. Kit's own renderer is irrelevant to Rust (and in React is a second renderer). Image policy in Rust: `TextView::image_source` override. |
| Crepe (`preserveSource`) | Markdown string; edited blocks remark-normalised | remark CommonMark/GFM | Text ports. Editor UI does not. Image policy needed in both editor and `TextView`. |
| live-markdown | The author's text, by construction [vendor] | Whatever the author types; setext disabled | Nothing editor-specific stored. Inline widgets (Mermaid, math, images) do not port. |
| MDXEditor | Markdown string that may contain escapes and MDX-isms | MDX | Persisted MDX-isms matter: `TextView` parses JSX only with `.mdx()`, `react-markdown` here does not. |
| Tiptap | Markdown string (damage travels) or ProseMirror JSON | Marked + extensions (Beta) | JSON has no Rust reader and would need a conversion. Markdown inherits what the editor mangled. |
| Lexical | Markdown (legacy transformers, or experimental `@lexical/mdast` micromark/mdast) or Lexical JSON | Whatever we build; `@lexical/mdast` is micromark GFM, the closest to Kit's and Factory's stack | Same as Tiptap for JSON (a conversion). With `@lexical/mdast` the dialect matches, but it is experimental and we own the fidelity work. |
| Gravity UI | Markdown string in YFM | YFM (markdown-it + diplodoc extensions) | Adds a third dialect between editor and both renderers; YFM-only constructs (notes, cuts, tabs) would not render in `TextView` or `react-markdown`. |
| Plate | Markdown (remark) or Slate JSON | remark-gfm | Same shape as Tiptap, unmeasured. |
| BlockNote | Markdown (lossy) or BlockNote JSON (lossless per its docs) | BlockNote's export | Choosing JSON requires a later conversion and puts the body outside one Markdown document; choosing Markdown accepts loss now. |

The gpui work list is the same for every choice: an inert preview (the `TextView` default renders raw HTML and loads images; `raw_html(false)` plus `image_source` is the control, and `ImagePolicy::Placeholder` exists in the third-party block editor), D-85's `Done when` split over one parse, Mermaid (port the `gpui-kit-markdown-extras` plugin, a subset; or wrap `merman`), accessibility checks, and a WYSIWYG surface if wanted: the editor host API (`editor_host`) already provides block rendering and geometry for an external editor, and a third-party block editor built on it exists (0.6.0, lossy on first save). Licence and platform constrain a Rust UI more than the editor choice: Zed's editor and markdown crates are GPL and unpublished; gpui's browser build is a canvas with no DOM semantics (the 29.8 MB figure is a gallery, not a Factory estimate).

## Confidence and unknowns

| Finding | Confidence | Why |
|---|---|---|
| Repo facts (F1) | High | Read from the cited files. |
| Round-trip scores (F2) | High for what ran; low for Factory equivalence | Observed headless import/export in jsdom, saved scripts and outputs. Synthetic corpus, not stored bodies. The HTML score drops raw HTML and skips `Done when`, Mermaid and `route` parsing. Older outputs were inspected, not reproduced again; Kit's and `@lexical/mdast` were run in this revision. |
| Kit no-edit 45/45 | Medium | Headless bridge export, not rich editing or mode switching; the browser component is the same pipeline per the vendor (headless docs), not run in a browser. A bridge that returns stored source when unchanged would also score 45/45. |
| Kit edit behaviour | Medium-low | Six edits, one body, Lexical-node harness through a weakly-stable escape hatch, no typing, paste, undo, IME or mode switching. One probe produced `route 2 skip EDIT`, which the daemon would ignore; that is a harness artefact, not proof real typing breaks routes. |
| Kit rich surface emits `img` with the document URL | High | Read in `dist/index.js` 0.2.0 lines 915-919; the renderer's policy does not configure that node. |
| Kit ships no licence file | High | File list of both published tarballs (`npm pack`, `tar tzf`); npm metadata and site say MIT. |
| Crepe edit preservation | Low | One insertion not matched to Kit's edits; serializer fallback and in-block edits untested. |
| Crepe base image node emits `img` | Medium-low | Second opinion; not checked by me. |
| live-markdown claims | Low | Vendor README only; not ranked. |
| Gravity UI | Medium for dialect and peers, none for round trip | README and `npm view`; not run. |
| `@lexical/mdast` score | Medium-low | Incomplete extension set; experimental package. |
| Plate numbers | Low | 14/45 (15/45 ignoring final newline), incomplete plugin setup (`roundtrip/results/plate.txt:2`); not a bound for a configured editor. |
| Licences, versions, peers | High, except Kit's licence file | `npm view`, crates.io API, same day. |
| Maintenance and stars | Medium | GitHub API read once; issue counts include PRs. |
| Bundle sizes | Low-medium | Recorded estimates for unequal standalone entries, no CSS (except Kit); order of magnitude only; not a Factory lazy-chunk measurement. Not used to rank. |
| Accessibility | Low | Documentation and issue titles; no screen reader run on anything. Plate's accessibility URL returned 404. |
| gpui-kit facts | Medium-high | Crates.io metadata, the tagged v0.13.0 source (`markdown_ext.rs`, `document.rs`, `text_view.rs`, `editor_host.rs`) and the third-party README; not built or run. |
| Zed crates | Medium-high | GPL per `Cargo.toml`; `publish = false` in the workspace manifest (line 264). Standalone build unknown. |

Unknowns: frequency of autolinks, reference links, footnotes and hard breaks in stored bodies; Kit in a real browser (typing, IME, paste, undo, mode switching, dark mode, keyboard, screen reader); a verified no-fetch path for Kit's and Crepe's image nodes; Kit's licence notice and its maintenance after 2026-10-07; Crepe `preserveSource` on in-block and list edits and mode switches; live-markdown and Gravity UI round trips, sizes and accessibility on Factory content; Lexical's upstream source-pane example; any rich editor's screen-reader behaviour; Mermaid fidelity of `merman` and the extras plugin; `Editor`'s and the block editor's accessibility tree in gpui; whether Velotype renders Mermaid; comrak source preservation; the `mdast_util_to_markdown` crate's scope.

## Recommendation

**For the current UI, pilot React Markdown Kit's editor** (`@react-markdown-kit/editor`, GFM preset, `rich`/`source`/`preview`, lazy-loaded) for the item body, on **synthetic content only**, and decide on the gate note afterwards. **Keep Milkdown Crepe with `preserveSource` as the named fallback; do not take MDXEditor in its rich-text configuration.** This is a shortlist and a pilot plan, not a selection: I would not put either editor in front of stored text yet.

Pilot gates, in order. Gates 1 and 2 are known problems from this research, not open questions:
1. **No-fetch.** Kit 0.2.0's rich `ImageNode` emits `<img src=<document URL>>` and the renderer policy does not cover it (`dist/index.js:915-919`); Crepe's base image node also emits `img` when ImageBlock is disabled (second opinion). Neither default is suitable for inert gate notes or learn-gate text. Until a path with **no** image fetch is verified (replace or disable the image node, or keep stored text out of rich mode), use only synthetic content in the editor and keep stored text displayed through the existing `inert` `Markdown` component (`gate-card.tsx:152`, `:161`).
2. **Licence.** Neither published Kit tarball ships a licence file; npm metadata and the site say MIT. Resolve the notice with the maintainer (or choose Crepe, MIT, 12k★) **before shipping or vendoring**.
3. **Real typing.** In a browser: type, paste, undo, IME, switch modes after an edit, light and dark through the `--rmk-*` variables. In particular, edit a table cell, a list item and a paragraph that holds `[ref]` and `[^1]` in a Factory body, diff before and after, and type on a `route <n> …` line, then confirm the daemon (`template-learn.ts:180`) still parses it.
4. **Keyboard and screen-reader** pass on the toolbar and the editing surface.
5. **Maintenance.** One star, one maintainer, last push 2026-10-07: decide whether to depend on it, pin and vendor it, or start with Crepe.

Why this order of preference rests on: the round-trip evidence (F2: Kit and Crepe are the two WYSIWYG options with 45/45 observed no-edit export; Kit's six edits stayed within the edited block, with opaque blocks for definitions, which D-85 depends on; Crepe's one insertion is not matched), the fit (built-in source mode; ~107 KB incremental as a recorded estimate, F4, not a ranking; a headless API and `--rmk-*` variables for shadcn theming), and reversibility (it stores plain Markdown, so abandoning it costs UI code, not stored data).

If gates 1-3 fail for Kit, run the same gates on Crepe. `@latentic/live-markdown` stays out of the ranking unless the human accepts a CodeMirror-based inline-decoration editor as WYSIWYG; Gravity UI is ruled out on dialect and UIKit cost.

**For a Rust UI:** gpui-kit has rendering (`TextView`: GFM baseline plus math and raw HTML by default) and source editing (`Textarea`/`Editor`), no first-party WYSIWYG, a host API for one (`editor_host`) and a young third-party block editor built on it (lossy on first save, with an image policy). The React pick stores plain Markdown in one dialect, so it neither helps nor hinders that move; options that store editor JSON (BlockNote's lossless mode, Tiptap, Lexical, Plate) would make it harder, and YFM (Gravity UI) would add a dialect. Before any Rust work, run the D-85 fixtures through `TextView` (GFM, document-wide references, `Done when` over one parse) and settle the image policy.

Before building: sample stored bodies and notes for the constructs listed in F2 that other editors fail on, to know how much the fidelity gap matters in practice.
