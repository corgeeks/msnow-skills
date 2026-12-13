import { EditorState } from '@codemirror/state';
export const name = 'codemirror 6 (EditorState doc, no extensions; a source editor does not parse)';
export async function roundtrip(md) { return EditorState.create({ doc: md }).doc.toString(); }
