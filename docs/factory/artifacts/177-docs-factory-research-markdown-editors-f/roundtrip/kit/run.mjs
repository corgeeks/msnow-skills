import { cases } from './corpus.mjs';
import { unified } from 'unified'; import remarkParse from 'remark-parse'; import remarkGfm from 'remark-gfm'; import remarkRehype from 'remark-rehype'; import rehypeStringify from 'rehype-stringify';
// Semantic check: render both with the same pipeline the UI uses (react-markdown = remark-parse + remark-gfm + remark-rehype, raw HTML not passed through).
const html = (md) => String(unified().use(remarkParse).use(remarkGfm).use(remarkRehype).use(rehypeStringify).processSync(md));
const mod = await import(process.argv[2]);
let same = 0, nl = 0, total = 0, sem = 0, err = 0; const rows = [];
for (const [k, md] of Object.entries(cases)) {
  total++; let out, e;
  try { out = await mod.roundtrip(md); } catch (x) { e = String(x.message || x).split('\n')[0]; }
  if (e) { err++; rows.push([k, 'ERROR', e]); continue; }
  const semOk = html(out) === html(md); if (semOk) sem++;
  const tag = out === md ? (same++, 'identical') : out.replace(/\n*$/, '') === md.replace(/\n*$/, '') ? (nl++, 'identical-except-final-newline') : 'DIFF';
  rows.push([k, tag, semOk ? 'renders-same' : 'RENDERS-DIFFERENT', tag === 'DIFF' ? JSON.stringify(out) : '']);
}
console.log(`## ${mod.name}\nbyte-identical=${same}; +final-newline-only=${nl}; => exact modulo final newline=${same + nl}/${total}; same rendered HTML=${sem}/${total}; errors=${err}`);
for (const r of rows) console.log(r.join(' | '));
