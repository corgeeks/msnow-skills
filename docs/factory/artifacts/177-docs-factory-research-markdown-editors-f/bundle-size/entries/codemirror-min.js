import { EditorView, keymap } from '@codemirror/view';
import { EditorState } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxHighlighting, defaultHighlightStyle } from '@codemirror/language';
new EditorView({ state: EditorState.create({ doc: '', extensions: [history(), keymap.of([...defaultKeymap, ...historyKeymap]), markdown({ base: markdownLanguage }), syntaxHighlighting(defaultHighlightStyle), EditorView.lineWrapping] }), parent: document.body });
