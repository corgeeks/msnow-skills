// Remark plugin for the item page (D-63): the acceptance criteria are everything from the first `Done when` marker on.
// The body stays one document, so reference definitions, escapes and footnotes resolve as they would unsplit.

type Node = { type: string; depth?: number; value?: string; children?: Node[]; data?: Record<string, unknown> };

const text = (n: Node): string => n.value ?? (n.children ?? []).map(text).join('');
const same = (n: Node, s: string) => text(n).trim().toLowerCase() === s;

const isMarker = (n: Node) =>
  (n.type === 'heading' && n.depth === 2 && same(n, 'done when')) ||
  (n.type === 'paragraph' && n.children?.[0]?.type === 'strong' && same(n.children[0], 'done when:'));

// Code nodes are leaves, so an example inside a fence never matches.
const hasMarker = (n: Node): boolean => isMarker(n) || (n.children ?? []).some(hasMarker);

// Class strings live here so Tailwind sees them.
const SECTION = [
  'mt-4 rounded-xl bg-surface-sunken p-4 ring-1 ring-foreground/10',
  "before:mb-2 before:block before:text-lg before:font-semibold before:content-['Acceptance_Criteria']",
  '[&>:first-child]:mt-0 [&>:last-child]:mb-0',
];

const section = (children: Node[]): Node => ({
  type: 'acceptanceCriteria',
  children,
  data: { hName: 'section', hProperties: { className: SECTION, ariaLabel: 'Acceptance criteria' } },
});

export const remarkDoneWhen = () => (tree: Node) => {
  const kids = tree.children ?? [];
  // The first top-level block containing a marker holds the first marker in document order.
  const i = kids.findIndex(hasMarker);
  tree.children = i < 0
    ? [...kids, section([{ type: 'paragraph', children: [{ type: 'text', value: 'No acceptance criteria stated' }] }])]
    : [...kids.slice(0, i), section(kids.slice(i))];
};
