import type { Gate, NodeRun, Template } from '../../../src/shared/types.ts';
import type { FlowNode } from '@/components/flow/flow-graph';

export interface TemplateGraph {
  nodes: { id: string; label: string }[];
  edges: { from: string; to: string; back?: boolean }[];
}

const ids = (...n: string[]) => n.map((id) => ({ id, label: id }));

// D-162: `review` is one second opinion that the builder answers once; it does not loop.
const CHANGE: TemplateGraph = {
  nodes: ids('build', 'test', 'review', 'pr', 'merge_gate', 'merge', 'retro'),
  edges: [
    { from: 'build', to: 'test' }, { from: 'test', to: 'review' }, { from: 'review', to: 'pr' },
    { from: 'pr', to: 'merge_gate' }, { from: 'merge_gate', to: 'merge' }, { from: 'merge', to: 'retro' },
    { from: 'test', to: 'build', back: true }, { from: 'review', to: 'build', back: true },
  ],
};

// D-179: a research round ends at its research gate; Accept commits the folder (`accept`) with no PR, Revise starts the next round.
const RESEARCH: TemplateGraph = {
  nodes: ids('build', 'test', 'review', 'research_gate', 'accept', 'retro'),
  edges: [
    { from: 'build', to: 'test' }, { from: 'test', to: 'review' }, { from: 'review', to: 'research_gate' },
    { from: 'research_gate', to: 'accept' }, { from: 'accept', to: 'retro' },
    { from: 'test', to: 'build', back: true }, { from: 'review', to: 'build', back: true }, { from: 'research_gate', to: 'build', back: true },
  ],
};

const OPTIONS_FIRST: TemplateGraph = {
  nodes: [...ids('options', 'decision_gate'), ...CHANGE.nodes],
  edges: [{ from: 'options', to: 'decision_gate' }, { from: 'decision_gate', to: 'build' }, ...CHANGE.edges],
};

// Mirrors docs/factory/architecture.md sections 5 (change), 5a (plan), 5b (learn), 5c (research: the change loop ending at a research gate, D-121, D-179), 5d (decision: options, decision gate, then the change loop, D-122) 5e (design: the same prefix, D-123) and 5f (external, D-124); update together. Unknown templates have no graph.
export const TEMPLATE_GRAPHS: Record<Template, TemplateGraph> = {
  change: CHANGE,
  research: RESEARCH,
  decision: OPTIONS_FIRST,
  design: OPTIONS_FIRST,
  plan: {
    nodes: ids('plan', 'plan_gate', 'retro'),
    edges: [{ from: 'plan', to: 'plan_gate' }, { from: 'plan_gate', to: 'retro' }],
  },
  external: {
    nodes: ids('human_gate', 'collect', 'pr', 'merge_gate', 'merge', 'retro'),
    edges: [
      { from: 'human_gate', to: 'collect' }, { from: 'collect', to: 'pr' }, { from: 'pr', to: 'merge_gate' },
      { from: 'merge_gate', to: 'merge' }, { from: 'merge', to: 'retro' }, { from: 'collect', to: 'human_gate', back: true },
    ],
  },
  learn: {
    nodes: ids('propose', 'challenge', 'learn_gate', 'retro'),
    edges: [{ from: 'propose', to: 'challenge' }, { from: 'challenge', to: 'learn_gate' }, { from: 'learn_gate', to: 'retro' }],
  },
};

/** `run.template` is a plain string from the API; an unknown one has no graph. A research run that opened a PR before D-179 (a `pr` row) keeps the change graph. */
export const templateGraph = (t: string, nodeRuns: { node: string }[] = []): TemplateGraph | undefined =>
  t === 'research' && nodeRuns.some((n) => n.node === 'pr') ? CHANGE : Object.hasOwn(TEMPLATE_GRAPHS, t) ? TEMPLATE_GRAPHS[t as keyof typeof TEMPLATE_GRAPHS] : undefined;

/** Nodes with an open gate on them: the graph shows them as awaiting, and the trace marks their latest row. */
export const awaitingNodes = (gates: Gate[]): Set<string> =>
  new Set(gates.filter((g) => g.closed_at === null).map((g) => g.node));

/** Template graph decorated with each node's latest run, iteration count, and open gate. */
export function workflowNodes(graph: TemplateGraph, nodeRuns: NodeRun[], gates: Gate[]): FlowNode[] {
  const open = awaitingNodes(gates);
  return graph.nodes.map((n) => {
    const runs = nodeRuns.filter((r) => r.node === n.id);
    const latest = runs.at(-1);
    const awaiting = open.has(n.id);
    const sub = [runs.length > 1 ? `×${runs.length}` : '', awaiting ? 'awaiting decision' : ''].filter(Boolean).join(' · ');
    return { ...n, status: awaiting ? 'awaiting' : latest?.status, sublabel: sub || undefined };
  });
}
