// Each case isolates one feature so a diff is attributable.
export const cases = {
  headings_atx: '# Title\n\nIntro.\n\n## Section\n\n### Sub\n\nText.\n',
  headings_setext: 'Title\n=====\n\nSub\n---\n\nText.\n',
  bullets_dash: '- one\n- two\n  - nested\n  - nested2\n- three\n',
  bullets_star: '* one\n* two\n* three\n',
  ordered: '1. one\n2. two\n3. three\n',
  ordered_all_ones: '1. one\n1. two\n1. three\n',
  loose_list: '- one\n\n- two\n\n- three\n',
  task_list: '- [ ] open\n- [x] done\n- [ ] more\n',
  gfm_table: '| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |\n',
  gfm_table_aligned: '| a | b | c |\n|:--|:-:|--:|\n| 1 | 2 | 3 |\n',
  gfm_table_padded: '| name | value |\n| ---- | ----- |\n| x    | 1     |\n',
  fenced_backticks: '```ts\nconst a = 1;\nif (a) {\n  console.log(a);\n}\n```\n',
  fenced_tilde: '~~~\nplain\n~~~\n',
  fenced_no_lang: '```\nno lang\n```\n',
  mermaid: '```mermaid\nflowchart TD\n  A[Start] --> B{Ok?}\n  B -- yes --> C[Done]\n```\n',
  indented_code: 'Para.\n\n    indented code\n    more\n',
  links: 'See [the docs](https://example.com/a?b=1&c=2) and <https://example.com> and [ref][r].\n\n[r]: https://example.com/ref "Title"\n',
  link_title: '[x](https://example.com "tip")\n',
  image: '![alt](https://example.com/a.png)\n',
  emphasis_star: 'This is *em* and **strong** and ***both*** and `code`.\n',
  emphasis_underscore: 'This is _em_ and __strong__.\n',
  strike: 'This is ~~gone~~.\n',
  blockquote: '> quote\n> more\n>\n> - list in quote\n',
  hr_dashes: 'a\n\n---\n\nb\n',
  hr_stars: 'a\n\n***\n\nb\n',
  hard_break_spaces: 'line one  \nline two\n',
  hard_break_backslash: 'line one\\\nline two\n',
  soft_wrap: 'a long paragraph that\nwraps in the source\nacross three lines.\n',
  escapes: 'Literal \\*stars\\* and 1\\. not a list and a_b_c and \\# not heading.\n',
  html_inline: 'Text with <kbd>Ctrl</kbd> inline.\n',
  html_block: '<details>\n<summary>More</summary>\n\nhidden\n\n</details>\n',
  footnote: 'Text[^1].\n\n[^1]: The note.\n',
  done_when_heading: '## Summary\n\nDo the thing.\n\n## Done when\n\n- [ ] it works\n- [ ] tests pass\n',
  done_when_bold: 'Do the thing.\n\n**Done when:**\n\n- it works\n',
  blank_lines_many: 'a\n\n\n\nb\n',
  trailing_spaces_no_newline: 'no trailing newline',
  crlf: 'a\r\n\r\nb\r\n',
  unicode: 'Café — “quotes” … ✓ 日本語\n',
  angle_text: 'a < b and 1 > 0 & done\n',
  numbered_code_in_list: '1. step\n\n   ```sh\n   run it\n   ```\n\n2. next\n',
  autolink_only: 'See <https://example.com> here.\n',
  reflink_only: 'See [ref].\n\n[ref]: https://example.com\n',
  xref_across_done_when: 'See [ref] and note[^1].\n\n## Done when\n\n- uses [ref] again and note[^1]\n\n[ref]: https://example.com\n\n[^1]: The footnote.\n',
  learn_route_lines: 'route 1 committed\nroute 2 skip\nfree text here\nroute 3 personal\n',
  realistic_item: `## Do

Find a full Markdown editor to replace the plain textareas.

Where text is edited today:
- Item body: \`factory/ui/src/routes/items.$id.tsx\`
- Gate notes: \`gate-card.tsx\` (a \`Textarea\`). Notes render as Markdown.

1. **React, for the current UI.** Compare options:
   - plain-Markdown round trip
   - a source/raw mode
2. **Rust.** gpui.

| option | licence |
| --- | --- |
| MDXEditor | MIT |

\`\`\`mermaid
flowchart LR
  A --> B
\`\`\`

## Out of scope

Changing any UI code.

## Done when
- The doc compares the options, with sources.
- [ ] It recommends one.
`,
};
