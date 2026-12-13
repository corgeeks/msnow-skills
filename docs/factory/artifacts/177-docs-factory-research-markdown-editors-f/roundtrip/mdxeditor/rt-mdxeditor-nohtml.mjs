import './dom.mjs';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import * as M from '@mdxeditor/editor';
export const name = 'suppressHtmlProcessing: mdxeditor (headings, lists, quote, thematicBreak, link, table, codeBlock+codeMirror, markdownShortcut; jsdom)';
export async function roundtrip(md) {
  const ref = React.createRef(); const el = document.createElement('div'); document.body.appendChild(el);
  const root = createRoot(el); let errs = [];
  await act(async () => {
    root.render(React.createElement(M.MDXEditor, { ref, markdown: md, suppressHtmlProcessing: true, toMarkdownOptions: process.env.TUNED ? { bullet: '-', rule: '-', emphasis: '*', strong: '*', fence: '`', listItemIndent: 'one', incrementListMarker: true } : undefined, onError: (e) => errs.push(e.error), plugins: [
      M.headingsPlugin(), M.listsPlugin(), M.quotePlugin(), M.thematicBreakPlugin(), M.linkPlugin(), M.tablePlugin(), M.imagePlugin(),
      M.codeBlockPlugin({ defaultCodeBlockLanguage: '' }), M.codeMirrorPlugin({ codeBlockLanguages: { '': 'text', ts: 'ts', mermaid: 'mermaid', sh: 'sh' } }), M.frontmatterPlugin(),
    ] }));
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  const out = ref.current.getMarkdown();
  await act(async () => root.unmount()); el.remove();
  if (errs.length) throw new Error('parse error: ' + String(errs[0]?.message ?? errs[0]).split('\n')[0]);
  return out;
}
