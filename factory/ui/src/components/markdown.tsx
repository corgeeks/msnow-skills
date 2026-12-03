import { type ReactNode, useEffect, useId, useState, useSyncExternalStore } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkDoneWhen, rehypeFootnotesLast } from '@/lib/done-when';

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

export type BodyPart = 'description' | 'criteria';

const PROSE = 'prose prose-sm dark:prose-invert max-w-none';

/**
 * `acceptance` (item page only): the body splits at its `Done when` marker into a description part and a criteria part.
 * `surface` wraps each part, so the page can place them as sibling surfaces; without it the parts are unwrapped.
 */
export function Markdown({ text, acceptance = false, surface = (_part, body) => body }: {
  text: string;
  acceptance?: boolean;
  surface?: (part: BodyPart, body: ReactNode) => ReactNode;
}) {
  const md = (
    <ReactMarkdown
      remarkPlugins={acceptance ? [remarkGfm, remarkDoneWhen] : [remarkGfm]}
      rehypePlugins={acceptance ? [rehypeFootnotesLast] : []}
      components={{
        // Same-document links (footnote references and backlinks) stay in the current tab.
        a: ({ node: _node, ...props }) => (props.href?.startsWith('#')
          ? <a {...props} />
          : <a {...props} target="_blank" rel="noreferrer" />),
        // The plugin's parts (D-107): `div` is the description; `section` is the criteria only when tagged so, else footnotes.
        div: ({ node: _node, ...props }) => surface('description', <div className={PROSE} {...props} />),
        section: ({ node, ...props }) => (node?.properties.dataPart === 'criteria'
          ? surface('criteria', <section aria-label="Acceptance criteria" className={PROSE} {...props} />)
          : <section {...props} />),
        pre: ({ node, ...props }) => {
          const code = node?.children[0];
          if (code?.type === 'element' && [code.properties.className].flat().includes('language-mermaid')) {
            return <MermaidBlock code={code.children.map((c) => (c.type === 'text' ? c.value : '')).join('')} />;
          }
          return <pre {...props} />;
        },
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
  return acceptance ? md : <div className={PROSE}>{md}</div>;
}
