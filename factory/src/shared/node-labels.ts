import type { Template } from './types.ts';

/**
 * The label a template's node shows where its stored name would read as code: a `research` run is the `change` loop with a document as its
 * deliverable (D-121, D-178). Stored names stay in the database, API, events, gates and engine. A node or template not listed shows its stored name.
 */
export const NODE_LABELS: Partial<Record<Template, Partial<Record<string, string>>>> = {
  research: { build: 'research', test: 'document' },
};

/** `template` is the run's plain string from the API; an unknown or missing one shows the stored name. */
export function nodeLabel(template: string | null | undefined, node: string): string {
  return (template && Object.hasOwn(NODE_LABELS, template) && NODE_LABELS[template as Template]?.[node]) || node;
}
