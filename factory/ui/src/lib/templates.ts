import type { Gate, NodeRun, Template } from '../../../src/shared/types.ts';
import { hasNodeLabels, nodeLabel } from '../../../src/shared/node-labels.ts';
import type { FlowNode } from '@/components/flow/flow-graph';

export { hasNodeLabels };

export interface TemplateGraph {
  nodes: { id: string; label: string }[];
  edges: { from: string; to: string; back?: boolean }[];
}

const ids = (...n: string[]) => n.map((id) => ({ id, label: id }));
const withLabels = (t: Template, g: TemplateGraph): TemplateGraph => ({ nodes: g.nodes.map((n) => ({ ...n, label: nodeLabel(t, n.id) })), edges: g.edges });

// D-162: `review` is one second opinion that the builder answers once; it does not loop.
const CHANGE: TemplateGraph = {
  nodes: ids('build', 'test', 'review', 'pr', 'merge_gate', 'merge', 'retro'),
  edges: [
    { from: 'build', to: 'test' }, { from: 'test', to: 'review' }, { from: 'review', to: 'pr' },
    { from: 'pr', to: 'merge_gate' }, { from: 'merge_gate', to: 'merge' }, { from: 'merge', to: 'retro' },
    { from: 'test', to: 'build', back: true }, { from: 'review', to: 'build', back: true },
  ],
};

// D-179, D-193: a research, decision or design round ends at its Accept gate; Accept keeps the folder (`accept`) with no PR, Revise starts the next round.
const ACCEPT_LOOP: TemplateGraph = {
  nodes: ids('build', 'test', 'review', 'accept_gate', 'accept', 'retro'),
  edges: [
    { from: 'build', to: 'test' }, { from: 'test', to: 'review' }, { from: 'review', to: 'accept_gate' },
    { from: 'accept_gate', to: 'accept' }, { from: 'accept', to: 'retro' },
    { from: 'test', to: 'build', back: true }, { from: 'review', to: 'build', back: true }, { from: 'accept_gate', to: 'build', back: true },
  ],
};

// D-178: build and test carry the research labels (`shared/node-labels.ts`); the node names stay the stored ones.
const RESEARCH: TemplateGraph = withLabels('research', ACCEPT_LOOP);
// A research run that opened a PR before D-179: the change loop, with the research labels.
const RESEARCH_PR: TemplateGraph = withLabels('research', CHANGE);

const optionsFirst = (loop: TemplateGraph): TemplateGraph => ({
  nodes: [...ids('options', 'decision_gate'), ...loop.nodes],
  edges: [{ from: 'options', to: 'decision_gate' }, { from: 'decision_gate', to: 'build' }, ...loop.edges],
});
const OPTIONS_FIRST = optionsFirst(ACCEPT_LOOP);
// A decision or design run that opened a PR before D-193.
const OPTIONS_FIRST_PR = optionsFirst(CHANGE);

// Mirrors docs/factory/architecture.md sections 5 (change), 5a (plan), 5b (learn), 5c (research: the change loop ending at an Accept gate, D-121, D-179, D-193), 5d (decision: options, decision gate, then the change loop ending at an Accept gate, D-122, D-193) 5e (design: the same prefix, D-123), 5f (external, D-124) and 5g (feature, D-196); update together. Unknown templates have no graph.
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
  // D-196: no PR (every child cancelled, nothing ahead) goes straight to retro; a failed merge opens the gate again.
  feature: {
    nodes: ids('feature_pr', 'feature_gate', 'feature_merge', 'retro'),
    edges: [
      { from: 'feature_pr', to: 'feature_gate' }, { from: 'feature_gate', to: 'feature_merge' }, { from: 'feature_merge', to: 'retro' },
      { from: 'feature_pr', to: 'retro' }, { from: 'feature_merge', to: 'feature_gate', back: true },
    ],
  },
  learn: {
    nodes: ids('propose', 'challenge', 'learn_gate', 'retro'),
    edges: [{ from: 'propose', to: 'challenge' }, { from: 'challenge', to: 'learn_gate' }, { from: 'learn_gate', to: 'retro' }],
  },
};

/**
 * `run.template` is a plain string from the API; an unknown one has no graph. A research run that opened a PR before D-179, or a decision or design
 * run before D-193 (a `pr` row), keeps the change loop.
 */
export const templateGraph = (t: string, nodeRuns: { node: string }[] = []): TemplateGraph | undefined => {
  const pr = nodeRuns.some((n) => n.node === 'pr');
  if (pr && t === 'research') return RESEARCH_PR;
  if (pr && (t === 'decision' || t === 'design')) return OPTIONS_FIRST_PR;
  return Object.hasOwn(TEMPLATE_GRAPHS, t) ? TEMPLATE_GRAPHS[t as keyof typeof TEMPLATE_GRAPHS] : undefined;
};

/** A run's node as the pages show it: the label its template's graph gives it; a missing or unknown template, or node, shows the stored name. */
export const nodeLabelOf = (template: string | undefined, node: string): string =>
  (template === undefined ? undefined : templateGraph(template)?.nodes.find((n) => n.id === node)?.label) ?? node;

/** Nodes with an open gate on them: the graph shows them as awaiting, and the trace marks their latest row. */
export const awaitingNodes = (gates: Gate[]): Set<string> =>
  new Set(gates.filter((g) => g.closed_at === null).map((g) => g.node));

/** Template graph decorated with each node's latest run, iteration count, and open gate. */
export function workflowNodes(graph: TemplateGraph, nodeRuns: NodeRun[], gates: Gate[]): FlowNode[] {
  // D-193: an Accept gate opened before D-193 has node research_gate; it sits where accept_gate does.
  const at = (node: string) => node === 'research_gate' ? 'accept_gate' : node;
  const open = new Set([...awaitingNodes(gates)].map(at));
  return graph.nodes.map((n) => {
    const runs = nodeRuns.filter((r) => at(r.node) === n.id);
    const latest = runs.at(-1);
    const awaiting = open.has(n.id);
    const sub = [runs.length > 1 ? `×${runs.length}` : '', awaiting ? 'awaiting decision' : ''].filter(Boolean).join(' · ');
    return { ...n, status: awaiting ? 'awaiting' : latest?.status, sublabel: sub || undefined };
  });
}
