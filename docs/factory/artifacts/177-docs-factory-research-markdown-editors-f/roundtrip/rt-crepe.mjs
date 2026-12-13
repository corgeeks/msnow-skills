import './dom.mjs';
import { Crepe } from '@milkdown/crepe';
export const name = 'milkdown crepe 7.25.0 preserveSource: true (getMarkdown, no edit)';
export async function roundtrip(md) {
  const root = document.createElement('div'); document.body.appendChild(root);
  const c = new Crepe({ root, defaultValue: md, preserveSource: true });
  await c.create(); const out = c.getMarkdown(); await c.destroy(); root.remove(); return out;
}
