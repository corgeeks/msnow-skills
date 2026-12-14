import './dom.mjs';
import { $convertFromMarkdownString, $convertToMarkdownString, MdastCommonMarkExtension, MdastExtension, MdastGfmExtension } from '@lexical/mdast';
import { buildEditorFromExtensions } from '@lexical/extension';
import { defineExtension } from 'lexical';
export const name = '@lexical/mdast 0.54.0 (experimental), CommonMark + GFM extensions, headless, no edit';
export async function roundtrip(md) {
  const editor = buildEditorFromExtensions(defineExtension({ dependencies: [MdastCommonMarkExtension, MdastGfmExtension, MdastExtension], name: '[root]' }));
  editor.update(() => { $convertFromMarkdownString(md); }, { discrete: true });
  return editor.read(() => $convertToMarkdownString());
}
