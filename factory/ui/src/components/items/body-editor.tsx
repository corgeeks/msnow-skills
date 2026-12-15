import { useState } from 'react';
import { MarkdownEditor } from '@react-markdown-kit/editor';
import { defineMarkdownPreset, gfm } from '@react-markdown-kit/renderer';
import '@react-markdown-kit/editor/styles.css';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';

const preset = defineMarkdownPreset({ extensions: [gfm()] }); // tables, task lists and fenced code survive an edit

// Past this many lines (LF, CRLF or bare CR, as the kit's parser counts them) the body opens in a plain textarea: the kit builds a (top-level blocks x blocks) alignment matrix whenever it loads or
// re-reads a document, and blocks <= lines, so this caps it near 2M slots where a 10,000-block body would need 100M.
const MAX_EDITOR_LINES = 1500;

/** Preview links leave in a new tab, as in the read-only view, so following one never discards an unsaved draft; footnote links stay in the page. */
const link = ({ node: _node, ...props }: React.ComponentProps<'a'> & { node?: unknown }) =>
  props.href?.startsWith('#') ? <a {...props} /> : <a {...props} target="_blank" rel="noreferrer" />;
const components = { a: link };

/** Source and preview only: the toolbar drops the kit's rich mode and its formatting buttons (disabled outside rich mode anyway). */
const toolbar = (items: Parameters<Extract<React.ComponentProps<typeof MarkdownEditor>['toolbar'], Function>>[0]) => (
  <div role="toolbar" aria-label="Editor mode" className="flex gap-1 border-b p-1">
    {items.filter((i) => i.group === 'mode' && i.id !== 'rich').map((i) => (
      <Button key={i.id} type="button" size="icon-sm" variant={i.active ? 'secondary' : 'ghost'} aria-label={i.label} aria-pressed={i.active} onMouseDown={(e) => e.preventDefault()} onClick={i.run}>{i.icon}</Button>
    ))}
  </div>
);

/**
 * The item body in the React Markdown Kit editor, controlled by the Markdown string. It edits the source with a rendered preview and has no rich
 * (WYSIWYG) mode: kit 0.2.0's rich surface writes an item's link URLs into live `href`s unfiltered (`javascript:` included), moves the rest of
 * a fenced block's text out of the fence on Enter, and builds a quadratic block-alignment matrix. The source surface edits the string as typed
 * and the preview goes through the kit renderer's URL filter. Re-enable rich mode when a kit release fixes those.
 * The alignment matrix is also built whenever the kit loads a document (on open and on a switch to preview), so a body that opens over
 * MAX_EDITOR_LINES lines gets a plain textarea for the whole edit; the choice is made once on open, never mid-typing.
 */
export function BodyEditor({ value, onChange, readOnly, labelledBy }: { value: string; onChange: (v: string) => void; readOnly: boolean; labelledBy: string }) {
  const [large] = useState(() => value.split(/\r\n|\r|\n/).length > MAX_EDITOR_LINES);
  if (large) {
    return <Textarea className="min-h-96 font-mono" value={value} readOnly={readOnly} aria-labelledby={labelledBy} onChange={(e) => onChange(e.target.value)} />;
  }
  return (
    <div className="[&_textarea]:min-h-96 [&_textarea]:font-mono prose prose-sm dark:prose-invert max-w-none prose-pre:text-foreground prose-pre:bg-transparent prose-code:before:content-none prose-code:after:content-none">
      <MarkdownEditor preset={preset} components={components} defaultMode="source" toolbar={toolbar} value={value} readOnly={readOnly} aria-labelledby={labelledBy} onChange={onChange} />
    </div>
  );
}
