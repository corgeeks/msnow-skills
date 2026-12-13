import './dom.mjs';
import { Crepe } from '@milkdown/crepe';
import { editorViewCtx } from '@milkdown/kit/core';
import { cases } from './corpus.mjs';
const md = '## Do\n\nSetext Title\n=====\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n~~~\ntilde\n~~~\n\nLast para with  \nhard break.\n\n[r]: https://example.com\n';
for (const preserveSource of [true, false]) {
  const root = document.createElement('div'); document.body.appendChild(root);
  const c = new Crepe({ root, defaultValue: md, preserveSource }); await c.create();
  c.editor.action((ctx) => { const v = ctx.get(editorViewCtx); v.dispatch(v.state.tr.insertText('X', 4)); }); // edit inside the first heading
  console.log(`preserveSource=${preserveSource}, after one-character edit in the first block:\n` + JSON.stringify(c.getMarkdown()));
  await c.destroy(); root.remove();
}
