import './dom.mjs';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Markdown } from '@tiptap/markdown';
import { TableKit } from '@tiptap/extension-table';
import { TaskList, TaskItem } from '@tiptap/extension-list';
export const name = 'tiptap (starter-kit + @tiptap/markdown + table + task list)';
export async function roundtrip(md) {
  const ed = new Editor({ element: document.createElement('div'), extensions: [StarterKit, Markdown, TableKit, TaskList, TaskItem.configure({ nested: true })], content: md, contentType: 'markdown' });
  const out = ed.getMarkdown(); ed.destroy(); return out;
}
