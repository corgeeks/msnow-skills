import { useEffect, useRef, type KeyboardEvent } from 'react';
import { MarkdownEditor } from '@react-markdown-kit/editor';
import { defineMarkdownPreset, gfm } from '@react-markdown-kit/renderer';
import '@react-markdown-kit/editor/styles.css';

const preset = defineMarkdownPreset({ extensions: [gfm()] }); // tables, task lists and fenced code survive an edit

const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']); // what react-markdown's default URL transform lets through in the read-only view, plus relative links

const isSafe = (href: string) => {
  try { return SAFE_PROTOCOLS.has(new URL(href, 'http://relative.invalid/').protocol); } catch { return false; }
};

/** The editor (kit 0.2.0) writes a link's URL into a live `href`, `javascript:` included. Drops unsafe ones from the DOM only; the Markdown is untouched. */
function stripUnsafeLinks(root: HTMLElement) {
  for (const a of root.querySelectorAll('a[href]')) if (!isSafe(a.getAttribute('href') ?? '')) a.removeAttribute('href');
}

/**
 * The item body in the React Markdown Kit editor, controlled by the Markdown string. Two kit 0.2.0 faults are patched around it:
 * Enter in a fenced block moves the rest of the code out of the fence (it is sent as Shift+Enter, a line break), and unsafe link URLs reach the DOM.
 */
export function BodyEditor({ value, onChange, readOnly, labelledBy }: { value: string; onChange: (v: string) => void; readOnly: boolean; labelledBy: string }) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = root.current!;
    const mo = new MutationObserver(() => stripUnsafeLinks(el));
    mo.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ['href'] });
    stripUnsafeLinks(el);
    return () => mo.disconnect();
  }, []);
  const onEnter = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return;
    const anchor = window.getSelection()?.anchorNode;
    if (!(anchor instanceof Node) || !(anchor instanceof Element ? anchor : anchor.parentElement)?.closest('pre[data-rmk-code-block]')) return;
    e.preventDefault();
    e.stopPropagation(); // the kit listens below this wrapper, on the editable element
    e.target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
  };
  // Tailwind's preflight strips heading and list styling; `prose` (as in the read-only view) restores it in the rich surface and the preview.
  return (
    <div ref={root} className="prose prose-sm dark:prose-invert max-w-none prose-pre:text-foreground prose-pre:bg-transparent prose-code:before:content-none prose-code:after:content-none [&_pre_code]:text-inherit" onKeyDownCapture={onEnter}>
      <MarkdownEditor preset={preset} value={value} readOnly={readOnly} aria-labelledby={labelledBy} onChange={onChange} />
    </div>
  );
}
