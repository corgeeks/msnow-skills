import { fromMarkdown } from 'mdast-util-from-markdown';

type Node = ReturnType<typeof fromMarkdown>['children'][number];

const text = (n: Node): string => ('value' in n ? n.value : 'children' in n ? (n.children as Node[]).map(text).join('') : '');

function* walk(n: Node): Generator<Node> {
  yield n;
  if ('children' in n) for (const c of n.children as Node[]) yield* walk(c);
}

/**
 * Splits an item body into [description, acceptance criteria] at the first top-level depth-2 heading
 * (ATX or Setext) whose text is exactly `Done when` (any case). Parsing the Markdown keeps examples inside
 * code from splitting. Reference links survive the split: the document's definitions (first one per label,
 * as CommonMark resolves them, including ones nested in blockquotes or lists) are re-emitted at the top of
 * both halves, so a definition already in a half cannot override the original.
 */
export function splitBody(body: string): [string, string] {
  const root = fromMarkdown(body);
  const at = root.children.find((n) => n.type === 'heading' && n.depth === 2 && text(n).trim().toLowerCase() === 'done when');
  if (!at) return [body, ''];
  const seen = new Set<string>();
  const defs = root.children
    .flatMap((n) => [...walk(n)])
    .flatMap((n) => {
      // `[^x]: ...` is a footnote under GFM, not a link definition
      if (n.type !== 'definition' || n.identifier.startsWith('^') || seen.has(n.identifier)) return [];
      seen.add(n.identifier);
      const title = n.title == null ? '' : ` "${n.title.replace(/[\\"]/g, '\\$&')}"`;
      return [`[${n.label ?? n.identifier}]: <${n.url.replace(/[\\<>]/g, '\\$&')}>${title}`];
    })
    .join('\n');
  const withDefs = (s: string) => (s.trim() && defs ? `${defs}\n\n${s}` : s);
  const start = at.position!.start.offset!;
  return [withDefs(body.slice(0, start)), withDefs(body.slice(start))];
}
