import { EditorState } from '@codemirror/state';
import { cases } from './corpus.mjs';
let ok = 0, bad = [];
for (const [k, md] of Object.entries(cases)) { const out = EditorState.create({ doc: md }).doc.toString(); if (out === md) ok++; else bad.push(k + ' -> ' + JSON.stringify(out)); }
console.log(`codemirror doc round trip: ${ok}/${Object.keys(cases).length} byte-identical`, bad);
const lf = EditorState.create({ doc: 'a\r\n\r\nb\r\n', extensions: [EditorState.lineSeparator.of('\r\n')] }).doc.toString();
console.log('with lineSeparator "\\r\\n":', JSON.stringify(lf));
