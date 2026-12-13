import { unified } from 'unified'; import remarkParse from 'remark-parse'; import remarkGfm from 'remark-gfm'; import remarkStringify from 'remark-stringify';
export const name = 'remark baseline (remark-parse+gfm -> remark-stringify defaults)';
export async function roundtrip(md) { return String(await unified().use(remarkParse).use(remarkGfm).use(remarkStringify).process(md)); }
