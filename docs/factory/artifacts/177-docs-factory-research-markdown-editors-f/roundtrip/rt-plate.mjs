import { createSlateEditor } from 'platejs';
import { MarkdownPlugin } from '@platejs/markdown';
import remarkGfm from 'remark-gfm';
export const name = 'plate (@platejs/markdown MarkdownPlugin + remark-gfm, no node plugins beyond defaults)';
export async function roundtrip(md) {
  const ed = createSlateEditor({ plugins: [MarkdownPlugin.configure({ options: { remarkPlugins: [remarkGfm] } })] });
  ed.children = ed.api.markdown.deserialize(md);
  return ed.api.markdown.serialize();
}
