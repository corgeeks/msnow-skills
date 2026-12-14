import { createRoot } from 'react-dom/client';
import { MarkdownEditor } from '@react-markdown-kit/editor';
import '@react-markdown-kit/editor/styles.css';
import { defineMarkdownPreset, gfm } from '@react-markdown-kit/renderer';
const preset = defineMarkdownPreset({ extensions: [gfm()] });
createRoot(document.getElementById('r')).render(<MarkdownEditor preset={preset} value="# hi" onChange={() => {}} />);
