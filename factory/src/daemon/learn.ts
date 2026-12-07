import type { Store } from './store.ts';

const TERMINAL: readonly string[] = ['completed', 'failed', 'cancelled'];

/** Free text as one line, cut to `n` characters. */
const cut = (s: string, n = 500) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}… [truncated]` : t;
};

/** Markdown digest of the last `limit` terminal runs, newest first: the item, its retro and every gate decision with its note. Reads only. */
// ponytail: a fixed window of the last `limit` terminal runs; make it configurable when needed.
export function renderLearnDigest(store: Store, o: { limit: number }): string {
  const runs = store.listRuns().filter((r) => TERMINAL.includes(r.status)).slice(-o.limit).reverse();
  if (!runs.length) return '(no terminal runs yet)';
  return runs.map((r) => {
    const i = store.getItem(r.item_id);
    const out = [
      `### run ${r.id}: item #${i.id} ${cut(i.title, 200)}`,
      `- template: ${i.template}, tier: ${i.tier ?? '-'}, attempt: ${r.attempt}, status: ${r.status}`,
    ];
    const retro = store.getRetro(r.id);
    if (retro) {
      out.push(`- retro: rework ${retro.rework_count}, cost $${retro.cost_usd.toFixed(2)}, duration ${Math.round(retro.duration_s)}s`);
      for (const f of retro.failures) out.push(`- failure: ${cut(f)}`);
      for (const f of retro.findings) out.push(`- finding: ${cut(f)}`);
      if (retro.notes) out.push(`- retro notes: ${cut(retro.notes)}`);
    } else out.push('- retro: none');
    for (const g of store.listRunGates(r.id)) {
      out.push(`- gate ${g.id} (${g.kind}, node ${g.node}): ${g.decision ?? 'open'}${g.note ? `; note: ${cut(g.note)}` : ''}`);
    }
    return out.join('\n');
  }).join('\n\n');
}
