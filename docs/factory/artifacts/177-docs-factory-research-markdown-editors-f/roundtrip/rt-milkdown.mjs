import './dom.mjs';
import { Editor, rootCtx, defaultValueCtx, serializerCtx, editorViewCtx } from '@milkdown/kit/core';
import { commonmark } from '@milkdown/kit/preset/commonmark';
import { gfm } from '@milkdown/kit/preset/gfm';
export const name = 'milkdown (commonmark+gfm presets, default remark-stringify)';
export async function roundtrip(md) {
  const root = document.createElement('div'); document.body.appendChild(root);
  const ed = await Editor.make().config((ctx) => { ctx.set(rootCtx, root); ctx.set(defaultValueCtx, md); }).use(commonmark).use(gfm).create();
  const out = ed.action((ctx) => ctx.get(serializerCtx)(ctx.get(editorViewCtx).state.doc));
  await ed.destroy(); root.remove();
  return out;
}
