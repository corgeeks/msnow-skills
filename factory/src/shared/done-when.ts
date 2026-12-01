import type { RootContent } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';

type Node = RootContent;

const text = (n: Node): string => ('value' in n ? n.value : 'children' in n ? (n.children as Node[]).map(text).join('') : '');
const isMarker = (n: Node, i: number, siblings: Node[]) =>
  n.type === 'strong' && text(n).toLowerCase() === 'done when:' && (i === 0 || (siblings[i - 1].type === 'text' && text(siblings[i - 1]).endsWith('\n')));

function* walk(n: Node): Generator<Node> {
  yield n;
  if ('children' in n) for (const c of n.children as Node[]) yield* walk(c);
}

/**
 * Splits an item body into [description, acceptance criteria] at the first top-level `Done when` marker:
 * a depth-2 heading (ATX or Setext) whose text is exactly `Done when` (any case), or a line starting `**Done when:**`.
 * Parsing the Markdown keeps markers inside code from splitting. Both halves get the whole document's link
 * reference definitions appended so reference links keep resolving.
 */
export function splitBody(body: string): [string, string] {
  const root = fromMarkdown(body);
  const at = root.children.find((n) =>
    (n.type === 'heading' && n.depth === 2 && text(n).trim().toLowerCase() === 'done when') ||
    (n.type === 'paragraph' && n.children.some((c, i) => isMarker(c, i, n.children))),
  );
  if (!at) return [body, ''];
  let start = at.position!.start.offset!;
  if (at.type === 'paragraph') {
    const m = at.children.find((c, i) => isMarker(c, i, at.children))!;
    start = m.position!.start.offset!;
  }
  const defs = root.children.flatMap((n) => [...walk(n)])
    .filter((n) => n.type === 'definition')
    .map((n) => body.slice(n.position!.start.offset!, n.position!.end.offset!))
    .join('\n');
  const withDefs = (s: string) => (s.trim() && defs ? `${s.trimEnd()}\n\n${defs}\n` : s);
  return [withDefs(body.slice(0, start)), withDefs(body.slice(start))];
}
