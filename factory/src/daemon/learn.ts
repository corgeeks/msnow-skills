import type { Run } from '../shared/types.ts';
import type { Store } from './store.ts';

const TERMINAL: readonly string[] = ['completed', 'failed', 'cancelled'];

/** Free text as one line, cut to `n` characters. */
const cut = (s: string, n = 500) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}… [truncated]` : t;
};

const CLOSED: readonly string[] = ['done', 'cancelled'];
const MAX_UNASSIGNED = 200;

/** Markdown digest of the last `limit` terminal runs, newest first (the item, its retro and every gate decision with its note), then the existing projects and the open items with no project (D-132). Reads only. */
// ponytail: a fixed window of the last `limit` terminal runs; make it configurable when needed.
export function renderLearnDigest(store: Store, o: { limit: number }): string {
  const runs = store.listRuns().filter((r) => TERMINAL.includes(r.status)).slice(-o.limit).reverse();
  const projects = store.listProjects();
  const loose = store.listItems().filter((i) => i.project_key === null && !CLOSED.includes(i.status));
  const parts = [runs.length ? renderRuns(store, runs) : '(no terminal runs yet)'];
  if (projects.length) {
    parts.push(['### Existing projects', ...projects.map((p) => {
      const n = Object.values(p.counts).reduce((a, b) => a + b, 0);
      const by = Object.entries(p.counts).map(([s, c]) => `${s} ${c}`).join(', ');
      return `- ${p.key}: ${cut(p.name, 200)}${p.description ? ` — ${cut(p.description, 200)}` : ''} (${n} items${by ? `: ${by}` : ''})`;
    })].join('\n'));
  }
  if (loose.length) {
    parts.push(['### Open items without a project', ...loose.slice(0, MAX_UNASSIGNED).map((i) =>
      `- #${i.id} [${i.type}] ${cut(i.title, 200)}${i.parent_id === null ? '' : ` (parent #${i.parent_id})`}`),
    ...(loose.length > MAX_UNASSIGNED ? [`… ${loose.length - MAX_UNASSIGNED} more`] : [])].join('\n'));
  }
  return parts.join('\n\n');
}

function renderRuns(store: Store, runs: Run[]): string {
  return runs.map((r) => {
    const i = store.getItem(r.item_id);
    const out = [
      `### run ${r.id}: item #${i.id} ${cut(i.title, 200)}`,
      `- template: ${r.template}, tier: ${i.tier ?? '-'}, attempt: ${r.attempt}, status: ${r.status}`,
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
