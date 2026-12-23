import { CopyButton } from '@/components/copy-button';
import { Markdown } from '@/components/markdown';
import { formatBytes } from '@/lib/format';
import { isImage, type outputsView } from '@/lib/gate-document';

/**
 * D-192: a kept folder's document, for the item page and the gate cards: the README as Markdown (its relative images and links reach the folder's files, any other image shows as text),
 * then the files: an image inline, any other file a link, HTML in a new tab. `dir` is the folder's absolute path, with a copy button.
 */
export function OutputsDocument({ view, label, title, dir, more = 0 }: { view: ReturnType<typeof outputsView>; label: string; title?: string; dir?: string; more?: number }) {
  return (
    <div className="space-y-2">
      {title && <p className="font-medium">Document: <code className="font-mono">{title}</code></p>}
      {dir && (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-muted-foreground">Folder</span> <code className="font-mono break-all">{dir}</code>
          <CopyButton text={dir} />
        </p>
      )}
      {view.readme !== null && (
        <div role="region" aria-label={label} tabIndex={0} className="max-h-[70vh] overflow-y-auto rounded border p-3 prose-code:before:content-none prose-code:after:content-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
          <Markdown text={view.readme} inert links={view.links} resolve={view.resolve} />
        </div>
      )}
      {view.readme === null && <p>README.md is missing or too large to show here: <a href={view.readmeUrl} target="_blank" rel="noreferrer" className="underline">open it</a>.</p>}
      {view.files.length > 0 && (
        <ul className="space-y-2 text-sm">
          {view.files.map((f) => (
            <li key={f.path} className="space-y-1">
              {isImage(f.path) && <img src={f.url} alt={f.path} loading="lazy" className="max-h-64 max-w-full rounded border bg-white" />}
              <div className="space-x-2">
                <a href={f.url} target="_blank" rel="noreferrer" className="underline break-all">{f.path}</a>
                {f.size !== undefined && <span className="text-muted-foreground text-xs">{formatBytes(f.size)}</span>}
              </div>
            </li>
          ))}
          {more > 0 && <li className="text-muted-foreground">and {more} more</li>}
        </ul>
      )}
    </div>
  );
}
