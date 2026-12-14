import { createRoot } from 'react-dom/client';
import { CodeMirrorMarkdownEditor } from '@latentic/live-markdown';
createRoot(document.getElementById('r')).render(<CodeMirrorMarkdownEditor value="# hi" onChange={() => {}} mode="wysiwyg" />);
