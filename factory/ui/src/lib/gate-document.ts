import { createElement } from 'react';
import type { GateView } from './api.ts';

const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/** The inline-image file types (D-192); the daemon serves SVG sandboxed, and an `<img>` never runs its script. */
export const isImage = (path: string) => /\.(png|jpe?g|gif|webp|svg)$/i.test(path);

/** Turns a README's relative reference into a URL under `base`; undefined for anything else (a scheme, a rooted or protocol-relative path, `..`), so nothing outside the folder's route loads or links. */
export type Resolve = (ref: string) => string | undefined;
export const fileResolver = (base: string): Resolve => (ref) => {
  if (/^([a-z][a-z0-9+.-]*:|[/\\#?])/i.test(ref)) return undefined;
  const parts: string[] = [];
  const suffix = /[?#].*$/s.exec(ref)?.[0] ?? ''; // a query or fragment (`mock.html#overview`) rides along; it cannot leave the path
  for (const raw of ref.slice(0, ref.length - suffix.length).split('/')) {
    let seg: string;
    try { seg = decodeURIComponent(raw); } catch { return undefined; }
    if (seg === '..') return undefined;
    if (seg !== '' && seg !== '.') parts.push(encodeURIComponent(seg));
  }
  return parts.length ? base + parts.join('/') + suffix : undefined;
};

/** `![alt](src)` as an `<img>` when `resolve` accepts `src`, else as its source text: a README's remote image never loads. */
export const imageOf = (resolve: Resolve) => ({ alt, src }: { alt?: string; src?: string }) => {
  const url = src === undefined ? undefined : resolve(src);
  return url ? createElement('img', { src: url, alt: alt ?? '', loading: 'lazy', className: 'max-w-full' }) : createElement('span', null, `![${alt ?? ''}](${src ?? ''})`);
};

/** The Markdown `a` component: a same-document `#` link stays in this tab; any other opens in a new one, its relative target resolved through `links` and `resolve`. */
export const linkOf = (links?: Record<string, string>, resolve?: Resolve) => ({ node: _node, ...props }: { node?: unknown; href?: string }) => (
  props.href?.startsWith('#') ? createElement('a', props) : createElement('a', { ...props, href: linkHref(props.href, links, resolve), target: '_blank', rel: 'noreferrer' })
);

/**
 * A kept folder as the item page and the gate cards show it: its README text and files under the route `base`.
 * `links` lets the README's relative links and code spans reach the folder's files: each by its path in the folder, and by its bare name where no other file has that name.
 * `files` leaves out README.md when it is shown.
 */
export function outputsView({ readme, files, base }: { readme: string | null; files: { path: string; size?: number }[]; base: string }) {
  const url = (p: string) => base + p.split('/').map(encodeURIComponent).join('/');
  const paths = ['README.md', ...files.map((f) => f.path)];
  const links: Record<string, string> = Object.create(null); // a file may be named `__proto__`
  for (const p of paths) links[p] = url(p);
  for (const p of paths) {
    const b = baseName(p);
    if (!Object.hasOwn(links, b) && paths.filter((q) => baseName(q) === b).length === 1) links[b] = links[p];
  }
  return {
    readme, readmeUrl: links['README.md'], links, resolve: fileResolver(base),
    files: files.filter((f) => readme === null || f.path !== 'README.md').map((f) => ({ ...f, url: links[f.path] })),
  };
}

/** The research gate card's document section; undefined for any other gate, or when the commit it shows is gone from this clone. */
export function gateDocument(gate: GateView) {
  const doc = gate.document;
  if (!doc) return undefined;
  return { title: `${doc.dir}/README.md`, ...outputsView({ readme: doc.readme, files: doc.files, base: `/api/gates/${gate.id}/files/` }) };
}

/** A Markdown link's target with `links` applied: a relative path that names a file (percent-decoded, a leading `./` ignored) becomes its URL, and with `resolve` any other relative path becomes a URL under the folder's route; anything else is unchanged. */
export function linkHref(href: string | undefined, links?: Record<string, string>, resolve?: Resolve): string | undefined {
  if (!href || !links) return href;
  let p = href;
  try { p = decodeURI(href); } catch { /* malformed escape: compare as written */ }
  p = p.replace(/^\.\//, '');
  return Object.hasOwn(links, p) ? links[p] : resolve?.(href) ?? href;
}

/** The URL an inline code span links to: the span as a path in `links`, else its last path segment as a name (a repository path to a gate file). */
export function codeHref(text: string, links: Record<string, string>): string | undefined {
  if (Object.hasOwn(links, text)) return links[text];
  const name = baseName(text);
  return Object.hasOwn(links, name) ? links[name] : undefined;
}
