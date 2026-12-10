import type { Gate, NodeRun, Template } from '../../../src/shared/types.ts';
import type { FlowNode } from '@/components/flow/flow-graph';

export interface TemplateGraph {
  nodes: { id: string; label: string }[];
  edges: { from: string; to: string; back?: boolean }[];
}

const ids = (...n: string[]) => n.map((id) => ({ id, label: id }));

// Mirrors docs/factory/architecture.md sections 5 (change), 5a (plan) and 5b (learn); update together. Unknown templates have no graph.
export const TEMPLATE_GRAPHS: Record<Template, TemplateGraph> = {
  change: {
    nodes: ids('build', 'test', 'review', 'pr', 'merge_gate', 'merge', 'retro'),
    edges: [
      { from: 'build', to: 'test' }, { from: 'test', to: 'review' }, { from: 'review', to: 'pr' },
      { from: 'pr', to: 'merge_gate' }, { from: 'merge_gate', to: 'merge' }, { from: 'merge', to: 'retro' },
      { from: 'test', to: 'build', back: true }, { from: 'review', to: 'build', back: true },
    ],
  },
  // D-162: one second opinion (`review`) that the builder answers once; it never loops and never blocks the PR.
  freehand: {
    nodes: ids('build', 'test', 'review', 'pr', 'merge_gate', 'merge', 'retro'),
    edges: [
      { from: 'build', to: 'test' }, { from: 'test', to: 'review' }, { from: 'review', to: 'pr' },
      { from: 'pr', to: 'merge_gate' }, { from: 'merge_gate', to: 'merge' }, { from: 'merge', to: 'retro' },
      { from: 'test', to: 'build', back: true }, { from: 'review', to: 'build', back: true },
    ],
  },
  plan: {
    nodes: ids('plan', 'plan_gate', 'retro'),
    edges: [{ from: 'plan', to: 'plan_gate' }, { from: 'plan_gate', to: 'retro' }],
  },
  learn: {
    nodes: ids('propose', 'challenge', 'learn_gate', 'retro'),
    edges: [{ from: 'propose', to: 'challenge' }, { from: 'challenge', to: 'learn_gate' }, { from: 'learn_gate', to: 'retro' }],
  },
};

/** `run.template` is a plain string from the API; an unknown one has no graph. */
export const templateGraph = (t: string): TemplateGraph | undefined =>
  Object.hasOwn(TEMPLATE_GRAPHS, t) ? TEMPLATE_GRAPHS[t as keyof typeof TEMPLATE_GRAPHS] : undefined;

/** Template graph decorated with each node's latest run, iteration count, and open gate. */
export function workflowNodes(graph: TemplateGraph, nodeRuns: NodeRun[], gates: Gate[]): FlowNode[] {
  return graph.nodes.map((n) => {
    const runs = nodeRuns.filter((r) => r.node === n.id);
    const latest = runs.at(-1);
    const awaiting = gates.some((g) => g.node === n.id && g.closed_at === null);
    const sub = [runs.length > 1 ? `×${runs.length}` : '', awaiting ? 'awaiting decision' : ''].filter(Boolean).join(' · ');
    return { ...n, status: awaiting ? 'awaiting' : latest?.status, sublabel: sub || undefined };
  });
}
