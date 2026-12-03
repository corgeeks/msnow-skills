// Remark/rehype plugins for the item page (D-85, D-107): the body splits at the first `Done when` marker into two root
// parts, a `div` (description) and a `section` (criteria), both tagged with `dataPart`; components/markdown.tsx renders them as sibling surfaces.
// The body stays one document, so reference definitions, escapes and footnotes resolve as they would unsplit.

type Node = { type: string; depth?: number; value?: string; children?: Node[]; data?: Record<string, unknown> };

const text = (n: Node): string => n.value ?? (n.children ?? []).map(text).join('');
const same = (n: Node, s: string) => text(n).trim().toLowerCase() === s;

const isMarker = (n: Node) =>
  (n.type === 'heading' && n.depth === 2 && same(n, 'done when')) ||
  (n.type === 'paragraph' && n.children?.[0]?.type === 'strong' && same(n.children[0], 'done when:'));

export const remarkDoneWhen = () => (tree: Node) => {
  const kids = tree.children ?? [];
  // Root-level blocks only: a marker inside a list, quote, footnote or code is not a body boundary.
  const i = kids.findIndex(isMarker);
  const [description, criteria, empty] = i < 0
    ? [kids, [{ type: 'paragraph', children: [{ type: 'text', value: 'No acceptance criteria stated' }] }], true]
    : [kids.slice(0, i), kids.slice(i), false];
  tree.children = [
    { type: 'descriptionBody', children: description, data: { hName: 'div', hProperties: { dataPart: 'description' } } },
    { type: 'acceptanceCriteria', children: criteria, data: { hName: 'section', hProperties: { dataPart: 'criteria', dataEmpty: empty } } },
  ];
};

type HNode = { type: string; value?: string; properties?: Record<string, unknown>; children?: HNode[] };

// GFM footnotes are appended after the last root block. Move them into the last non-empty part, so they stay in a surface
// the reader sees as content (never under the "No acceptance criteria stated" placeholder).
export const rehypeFootnotesLast = () => (tree: HNode) => {
  const at = tree.children!.findIndex((n) => n.properties?.dataFootnotes);
  if (at < 0) return;
  const [description, criteria] = tree.children!.filter((n) => n.properties?.dataPart);
  const [footer] = tree.children!.splice(at, 1);
  (criteria.properties!.dataEmpty ? description : criteria).children!.push({ type: 'text', value: '\n' }, footer);
};
