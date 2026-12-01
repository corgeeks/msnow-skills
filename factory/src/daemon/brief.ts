import type { Store } from './store.ts';
import { lastProposal } from './template-plan.ts';

/** Markdown snapshot of everything the store knows about an item, so a human can resume a planning session in a harness days later. */
export function renderBrief(store: Store, itemId: number): string {
  const item = store.getItem(itemId);
  const detail = store.getItemDetail(itemId);
  const out: string[] = [];

  out.push(`# Brief: #${item.id} ${item.title}`, '', '## Item', '',
    `- status: ${item.status}`, `- template: ${item.template}`, `- tier: ${item.tier ?? '-'}`, '', item.body || '(no body)');

  const ancestors: string[] = [];
  const seen = new Set([item.id]);
  for (let id = item.parent_id; id !== null && !seen.has(id);) {
    seen.add(id);
    const a = store.getItem(id);
    ancestors.unshift(`- #${a.id} ${a.title}`);
    id = a.parent_id;
  }
  if (ancestors.length) out.push('', '## Ancestors (root first)', '', ...ancestors);

  if (detail.children.length) {
    out.push('', '## Children', '');
    for (const c of detail.children) {
      const deps = store.getDeps(c.id).map((d) => `#${d.id}`).join(', ');
      out.push(`- #${c.id} ${c.title} [${c.status}] (deps: ${deps || 'none'})`);
    }
  }

  if (detail.runs.length) {
    out.push('', '## Runs', '');
    for (const r of detail.runs) out.push(`- run #${r.id}: attempt ${r.attempt}, ${r.template}, ${r.status}, $${r.cost_usd.toFixed(2)}`);
  }

  const gates = store.listItemGates(itemId);
  if (gates.length) {
    out.push('', '## Gates', '');
    for (const g of gates) {
      out.push(`- gate #${g.id} ${g.kind} (run #${g.run_id}, node ${g.node}): ${g.decision ?? 'open'}; opened ${g.opened_at}, closed ${g.closed_at ?? '-'}`);
      if (g.note) out.push(`  note: ${g.note.split('\n').join('\n        ')}`);
    }
  }

  const prop = lastProposal(store, itemId);
  if (prop) {
    const g = prop.gate;
    out.push('', `## Latest plan proposal (run #${prop.run.id}, attempt ${prop.run.attempt})`, '',
      `Gate decision: ${g?.decision ? `${g.decision}${g.note ? `: ${g.note}` : ''}` : 'none'}`, '', prop.markdown);
  }

  for (const r of detail.runs.toReversed()) {
    const retro = store.getRetro(r.id);
    if (!retro) continue;
    out.push('', `## Last retro (run #${r.id})`, '', `notes: ${retro.notes || '-'}`);
    if (retro.findings.length) out.push('findings:', ...retro.findings.map((f) => `- ${f}`));
    break;
  }

  return out.join('\n') + '\n';
}
