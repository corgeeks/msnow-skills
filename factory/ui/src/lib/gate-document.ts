import type { GateView } from './api.ts';

/** D-179: the URL of a file in a research gate's folder; each path segment is encoded, the slashes stay. */
export const gateFileUrl = (gateId: number, path: string) => `/api/gates/${gateId}/files/${path.split('/').map(encodeURIComponent).join('/')}`;

const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/**
 * The research gate card's document section; undefined for any other gate, or when the commit it shows is gone from this clone.
 * `links` lets the README's relative links and code spans reach the folder's files: each file by its path in the folder, and by its bare name where no other file has that name.
 */
export function gateDocument(gate: GateView) {
  const doc = gate.document;
  if (!doc) return undefined;
  const paths = ['README.md', ...doc.files.map((f) => f.path)];
  const links: Record<string, string> = {};
  for (const p of paths) links[p] = gateFileUrl(gate.id, p);
  for (const p of paths) {
    const b = baseName(p);
    if (!Object.hasOwn(links, b) && paths.filter((q) => baseName(q) === b).length === 1) links[b] = links[p];
  }
  return {
    title: `${doc.dir}/README.md`, readme: doc.readme, readmeUrl: links['README.md'], links,
    files: doc.files.map((f) => ({ ...f, url: links[f.path] })),
  };
}

/** A Markdown link's target with `links` applied: a relative path that names a file (percent-decoded, a leading `./` ignored) becomes its URL; anything else is unchanged. */
export function linkHref(href: string | undefined, links?: Record<string, string>): string | undefined {
  if (!href || !links) return href;
  let p = href;
  try { p = decodeURI(href); } catch { /* malformed escape: compare as written */ }
  p = p.replace(/^\.\//, '');
  return Object.hasOwn(links, p) ? links[p] : href;
}

/** The URL an inline code span links to: the span as a path in `links`, else its last path segment as a name (a repository path to a gate file). */
export function codeHref(text: string, links: Record<string, string>): string | undefined {
  if (Object.hasOwn(links, text)) return links[text];
  const name = baseName(text);
  return Object.hasOwn(links, name) ? links[name] : undefined;
}
