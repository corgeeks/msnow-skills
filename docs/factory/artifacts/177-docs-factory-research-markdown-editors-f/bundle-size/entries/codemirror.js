import { EditorView, basicSetup } from 'codemirror';
import { markdown } from '@codemirror/lang-markdown';
new EditorView({ doc: '', extensions: [basicSetup, markdown(), EditorView.lineWrapping], parent: document.body });
