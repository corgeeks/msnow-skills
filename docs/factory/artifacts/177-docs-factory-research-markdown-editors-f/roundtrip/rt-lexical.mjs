import { createHeadlessEditor } from '@lexical/headless';
import { $convertFromMarkdownString, $convertToMarkdownString, TRANSFORMERS } from '@lexical/markdown';
import { HeadingNode, QuoteNode } from '@lexical/rich-text';
import { ListNode, ListItemNode } from '@lexical/list';
import { CodeNode } from '@lexical/code';
import { LinkNode, AutoLinkNode } from '@lexical/link';
import { TableNode, TableRowNode, TableCellNode } from '@lexical/table';
export const name = 'lexical-markdown';
export async function roundtrip(md) {
  const ed = createHeadlessEditor({ nodes: [HeadingNode, QuoteNode, ListNode, ListItemNode, CodeNode, LinkNode, AutoLinkNode, TableNode, TableRowNode, TableCellNode], onError: (e) => { throw e; } });
  let out;
  ed.update(() => { $convertFromMarkdownString(md, TRANSFORMERS); }, { discrete: true });
  ed.read(() => { out = $convertToMarkdownString(TRANSFORMERS); });
  return out;
}
