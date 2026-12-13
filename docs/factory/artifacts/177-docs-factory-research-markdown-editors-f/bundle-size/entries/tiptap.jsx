import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Markdown } from '@tiptap/markdown';
import { TableKit } from '@tiptap/extension-table';
import { TaskList, TaskItem } from '@tiptap/extension-list';
import { createRoot } from 'react-dom/client';
function A(){ const e = useEditor({ extensions:[StarterKit, Markdown, TableKit, TaskList, TaskItem], content:'', contentType:'markdown' }); return <EditorContent editor={e}/>; }
createRoot(document.body).render(<A/>);
