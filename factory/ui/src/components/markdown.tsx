import { useEffect, useId, useState, useSyncExternalStore, type ComponentProps } from 'react';
import ReactMarkdown, { type ExtraProps } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkDoneWhen } from '@/lib/done-when';
import { codeHref, linkHref } from '@/lib/gate-document';
import { CheckIcon, CopyIcon } from 'lucide-react';
import { Surface } from '@/components/layout';
import { Button } from '@/components/ui/button';

// Raw HTML is escaped by react-markdown by default; never add rehype-raw here.

// The theme is the `dark` class on <html>, set from prefers-color-scheme in index.html.
const subscribeTheme = (onChange: () => void) => {
  const mo = new MutationObserver(onChange);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return () => mo.disconnect();
};
const isDark = () => document.documentElement.classList.contains('dark');

let renderSeq = 0; // mermaid.render needs a fresh id per call; a re-render can overlap an unfinished one

const MAX_TEXT_SIZE = 50000;
const FLOWCHART_TYPES: Record<string, true> = { flowchart: true, 'flowchart-v2': true, 'flowchart-elk': true };

type Rendered = { svg: string } | { failed: true } | { plain: true };

function MermaidBlock({ code }: { code: string }) {
  const dark = useSyncExternalStore(subscribeTheme, isDark);
  const uid = useId();
  const [out, setOut] = useState<Rendered>();
  useEffect(() => {
    let live = true;
    const id = `mmd${uid.replace(/\W/g, '')}x${++renderSeq}`;
    setOut(undefined);
    (async () => {
      try {
        // Lazy: mermaid is large, so it stays out of the main bundle until a diagram renders.
        const { default: mermaid } = await import('mermaid');
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: dark ? 'dark' : 'default',
          // Merged into Mermaid's default secure keys: a diagram's frontmatter cannot override the app theme.
          secure: ['theme', 'themeVariables'],
        });
        // Mermaid swaps oversized source for its own error diagram instead of throwing, so check the limit here.
        // 50000 is Mermaid's default maxTextSize; it is a secure key, so a diagram cannot raise it.
        if (code.length > MAX_TEXT_SIZE) throw new Error(`source is over ${MAX_TEXT_SIZE} characters`);
        const { diagramType } = await mermaid.parse(code);
        // Mermaid's internal 'error' type is what it draws for unrecognized input: report it as a failure.
        if (diagramType === 'error') throw new Error('unrecognized diagram');
        // D-58: only flowchart variants render; other diagram types stay plain code.
        if (!Object.hasOwn(FLOWCHART_TYPES, diagramType)) {
          if (live) setOut({ plain: true });
          return;
        }
        const { svg } = await mermaid.render(id, code);
        if (live) setOut({ svg });
      } catch {
        document.getElementById(`d${id}`)?.remove(); // a failed render can leave mermaid's temp element in the body
        if (live) setOut({ failed: true });
      }
    })();
    return () => { live = false; };
  }, [code, dark, uid]);

  if (!out) return <p className="text-xs text-muted-foreground">Rendering diagram…</p>;
  if ('plain' in out) return <pre><code>{code}</code></pre>;
  if ('failed' in out) {
    return (
      <>
        <pre><code>{code}</code></pre>
        <p className="text-xs text-destructive">Diagram could not be rendered; showing source.</p>
      </>
    );
  }
  // mermaid's strict securityLevel sanitizes the SVG it returns.
  return <div className="my-4 overflow-x-auto [&_svg]:mx-auto" dangerouslySetInnerHTML={{ __html: out.svg }} />;
}

/** A code block with a button that copies `code`, its text without the final newline: pasted into a terminal, that newline would run it. */
function CodeBlock({ code, ...props }: ComponentProps<'pre'> & { code: string }) {
  const [state, setState] = useState<'Copy' | 'Copied' | 'Copy failed'>('Copy');
  const copy = async () => {
    try { await navigator.clipboard.writeText(code); setState('Copied'); } catch { setState('Copy failed'); }
    setTimeout(() => setState('Copy'), 2000);
  };
  return (
    <div className="relative">
      <pre {...props} />
      <Button variant="outline" size="xs" className="absolute top-2 right-2 text-foreground dark:bg-background" onClick={() => void copy()}>
        {state === 'Copied' ? <CheckIcon /> : <CopyIcon />}<span aria-live="polite">{state}</span>
      </Button>
    </div>
  );
}

// Defined once, not per render: a new component identity would remount every block when its page re-renders, losing the button's state and focus.
const preOf = (inert: boolean) => function Pre({ node, ...props }: ComponentProps<'pre'> & ExtraProps) {
  const code = node?.children[0];
  if (code?.type !== 'element') return <pre {...props} />;
  const text = code.children.map((c) => (c.type === 'text' ? c.value : '')).join('');
  if (!inert && [code.properties.className].flat().includes('language-mermaid')) return <MermaidBlock code={text} />;
  return <CodeBlock code={text.replace(/\n$/, '')} {...props} />;
};
const Pre = preOf(false), InertPre = preOf(true);

const PROSE = 'prose prose-sm dark:prose-invert max-w-none';

// `acceptance`: the two parts of an item body (D-85) are Surfaces, siblings in the page's Stack. Any other section (GFM's footnotes) keeps its markup and prose styling, without a Surface.
function DocSection({ node, children, ...props }: ComponentProps<'section'> & { node?: { properties: Record<string, unknown> } }) {
  const part = node?.properties.dataPart;
  if (!part) return <div className={PROSE}><section {...props}>{children}</section></div>;
  return (
    <Surface title={part === 'acceptance' ? 'Acceptance Criteria' : 'Description'}>
      <div className={PROSE}>{children}</div>
    </Surface>
  );
}

/**
 * `acceptance` (item page only): the body's two parts, Description and Acceptance Criteria from the first `Done when` marker on, as sibling Surfaces (D-85).
 * `inert` (learn gates): show an image as its source text and a mermaid fence as code, so opening the page loads nothing from a URL in the text.
 * `links` (gates with artifacts, a research gate's document): file name or path → URL. An inline code span that is such a name or path, or a path ending in `/<name>`, links to it; so does a relative link to one.
 */
const INLINE = ['p', 'code', 'em', 'strong', 'del', 'a', 'br'];

/**
 * One line of daemon or human text (a gate's question, an action's consequence) inside other text: inline Markdown only, in a `span`.
 * Block syntax is unwrapped to its text, an image stays out, and `plain` (inside a link) also unwraps links.
 */
export function InlineMarkdown({ text, plain = false }: { text: string; plain?: boolean }) {
  return (
    <span className="[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-[0.9em] [&_a]:underline">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        allowedElements={plain ? INLINE.filter((e) => e !== 'a') : INLINE}
        unwrapDisallowed
        components={{
          p: ({ node: _node, ...props }) => <span {...props} />,
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
        }}
      >
        {text}
      </ReactMarkdown>
    </span>
  );
}

export function Markdown({ text, acceptance = false, inert = false, links }: { text: string; acceptance?: boolean; inert?: boolean; links?: Record<string, string> }) {
  const doc = (
    <ReactMarkdown
      remarkPlugins={acceptance ? [remarkGfm, remarkDoneWhen] : [remarkGfm]}
      components={{
        ...(acceptance && { section: DocSection }),
        ...(inert && { img: ({ alt, src }: { alt?: string; src?: string }) => <span>{`![${alt ?? ''}](${src ?? ''})`}</span> }),
        // Same-document links (footnote references and backlinks) stay in this tab; external links open in a new one.
        a: ({ node: _node, ...props }) => (props.href?.startsWith('#') ? <a {...props} /> : <a {...props} href={linkHref(props.href, links)} target="_blank" rel="noreferrer" />),
        ...(links && {
          code: ({ node: _node, children, ...props }: ComponentProps<'code'> & { node?: unknown }) => {
            const href = typeof children === 'string' ? codeHref(children, links) : undefined;
            const code = <code {...props}>{children}</code>;
            return href ? <a href={href} target="_blank" rel="noreferrer">{code}</a> : code;
          },
        }),
        pre: inert ? InertPre : Pre,
        table: ({ node: _node, ...props }) => (
          <div className="w-0 min-w-full overflow-x-auto">
            <table {...props} />
          </div>
        ),
      }}
    >
      {text}
    </ReactMarkdown>
  );
  return acceptance ? doc : <div className={PROSE}>{doc}</div>;
}
