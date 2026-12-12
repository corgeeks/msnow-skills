// Remark plugin for the item page (D-85): the body is two root-level parts, the description and, from the first `Done when` marker on, the acceptance criteria.
// The body stays one document, so reference definitions, escapes and footnotes resolve as they would unsplit.
// Each part is a `section` with `data-part`; the Markdown component renders each as its own Surface.

type Node = { type: string; depth?: number; value?: string; children?: Node[]; data?: Record<string, unknown> };

const text = (n: Node): string => n.value ?? (n.children ?? []).map(text).join('');
const same = (n: Node, s: string) => text(n).trim().toLowerCase() === s;

const isMarker = (n: Node) =>
  (n.type === 'heading' && n.depth === 2 && same(n, 'done when')) ||
  (n.type === 'paragraph' && n.children?.[0]?.type === 'strong' && same(n.children[0], 'done when:'));

const part = (name: 'description' | 'acceptance', children: Node[]): Node => ({
  type: name,
  children,
  data: { hName: 'section', hProperties: { dataPart: name } },
});

export const remarkDoneWhen = () => (tree: Node) => {
  const kids = tree.children ?? [];
  // Root-level blocks only: a marker inside a list, quote, footnote or code is not a body boundary.
  const i = kids.findIndex(isMarker);
  tree.children = i < 0
    ? [part('description', kids), part('acceptance', [{ type: 'paragraph', children: [{ type: 'text', value: 'No acceptance criteria stated' }] }])]
    : [part('description', kids.slice(0, i)), part('acceptance', kids.slice(i))];
};
