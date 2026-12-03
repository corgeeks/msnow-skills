import type { Store } from './store.ts';
import { lastProposal } from './template-plan.ts';

/** Free text (note, body, proposal, finding) as one blockquote: a fence or heading inside it cannot open or close a block in the surrounding text. CRLF and bare CR are line breaks to Markdown, so they are normalized first; one joined string keeps huge inputs off the argument list. */
const quote = (text: string) => text.replace(/\r\n?/g, '\n').split('\n').map((l) => `> ${l}`.trimEnd()).join('\n');

/** A title as one Markdown-escaped line: line breaks become spaces, and inline syntax (code spans, emphasis, links, HTML) is backslash-escaped. */
const oneLine = (text: string) => text.replace(/\r\n?|\n/g, ' ').trim().replace(/[\\`*_[\]<>|~&]/g, '\\$&');

/** Markdown snapshot of everything the store knows about an item, so a human can resume a planning session in a harness days later. */
export function renderBrief(store: Store, itemId: number): string {
  const item = store.getItem(itemId);
  const detail = store.getItemDetail(itemId);
  const out: string[] = [];

  out.push(`# Brief: #${item.id} ${oneLine(item.title)}`, '', '## Item', '',
    `- status: ${item.status}`, `- template: ${item.template}`, `- tier: ${item.tier ?? '-'}`, '', item.body ? quote(item.body) : '(no body)');

  const ancestors: string[] = [];
  const seen = new Set([item.id]);
  for (let id = item.parent_id; id !== null && !seen.has(id);) {
    seen.add(id);
    const a = store.getItem(id);
    ancestors.unshift(`- #${a.id} ${oneLine(a.title)}`);
    id = a.parent_id;
  }
  if (ancestors.length) out.push('', '## Ancestors (root first)', '', ...ancestors);

  if (detail.children.length) {
    out.push('', '## Children', '');
    for (const c of detail.children) {
      const deps = store.getDeps(c.id).map((d) => `#${d.id}`).join(', ');
      out.push(`- #${c.id} ${oneLine(c.title)} [${c.status}] (deps: ${deps || 'none'})`);
    }
  }

  if (detail.runs.length) {
    out.push('', '## Runs', '');
    // Spend is the sum of node_runs.cost_usd (the source of truth, as in `factory show`); runs.cost_usd is a derived total that can lag after a crash.
    for (const r of detail.runs) {
      const spent = store.listNodeRuns(r.id).reduce((sum, n) => sum + n.cost_usd, 0);
      out.push(`- run #${r.id}: attempt ${r.attempt}, ${r.template}, ${r.status}, $${spent.toFixed(2)}`);
    }
  }

  const gates = store.listItemGates(itemId);
  if (gates.length) {
    out.push('', '## Gates', '');
    for (const g of gates) {
      out.push(`- gate #${g.id} ${g.kind} (run #${g.run_id}, node ${g.node}): ${g.decision ?? 'open'}; opened ${g.opened_at}, closed ${g.closed_at ?? '-'}`);
      if (g.note) out.push('', quote(g.note), '');
    }
  }

  const prop = lastProposal(store, itemId);
  if (prop) {
    const g = prop.gate;
    out.push('', `## Latest plan proposal (run #${prop.run.id}, attempt ${prop.run.attempt})`, '', `Gate decision: ${g?.decision ?? 'none'}`);
    if (g?.decision && g.note) out.push('', quote(g.note));
    out.push('', quote(prop.markdown));
  }

  for (const r of detail.runs.toReversed()) {
    const retro = store.getRetro(r.id);
    if (!retro) continue;
    out.push('', `## Last retro (run #${r.id})`, '', 'notes:', '', retro.notes ? quote(retro.notes) : '-');
    if (retro.findings.length) out.push('', 'findings:', '', retro.findings.map((f) => quote(f)).join('\n\n'));
    break;
  }

  return out.join('\n') + '\n';
}
