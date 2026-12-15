import { MarkdownEditor } from '@react-markdown-kit/editor';
import { defineMarkdownPreset, gfm } from '@react-markdown-kit/renderer';
import '@react-markdown-kit/editor/styles.css';
import { Button } from '@/components/ui/button';

const preset = defineMarkdownPreset({ extensions: [gfm()] }); // tables, task lists and fenced code survive an edit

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
 */
export function BodyEditor({ value, onChange, readOnly, labelledBy }: { value: string; onChange: (v: string) => void; readOnly: boolean; labelledBy: string }) {
  return (
    <div className="[&_textarea]:min-h-96 [&_textarea]:font-mono prose prose-sm dark:prose-invert max-w-none prose-pre:text-foreground prose-pre:bg-transparent prose-code:before:content-none prose-code:after:content-none">
      <MarkdownEditor preset={preset} defaultMode="source" toolbar={toolbar} value={value} readOnly={readOnly} aria-labelledby={labelledBy} onChange={onChange} />
    </div>
  );
}
