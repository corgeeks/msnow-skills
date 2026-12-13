import './dom.mjs';
import { BlockNoteEditor } from '@blocknote/core';
export const name = 'blocknote (tryParseMarkdownToBlocks -> blocksToMarkdownLossy)';
export async function roundtrip(md) {
  const ed = BlockNoteEditor.create();
  const blocks = await ed.tryParseMarkdownToBlocks(md);
  return await ed.blocksToMarkdownLossy(blocks);
}
