import { useEffect, useId, useState, useSyncExternalStore } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

// Raw HTML is escaped by react-markdown by default; never add rehype-raw here.

// The theme is the `dark` class on <html>, set from prefers-color-scheme in index.html.
const subscribeTheme = (onChange: () => void) => {
  const mo = new MutationObserver(onChange);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return () => mo.disconnect();
};
const isDark = () => document.documentElement.classList.contains('dark');

let renderSeq = 0; // mermaid.render needs a fresh id per call; a re-render can overlap an unfinished one

type Rendered = { svg: string } | { error: string };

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
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: dark ? 'dark' : 'default' });
        const { svg } = await mermaid.render(id, code);
        if (live) setOut({ svg });
      } catch (e) {
        document.getElementById(`d${id}`)?.remove(); // a parse failure leaves mermaid's error element in the body
        if (live) setOut({ error: e instanceof Error ? e.message : String(e) });
      }
    })();
    return () => { live = false; };
  }, [code, dark, uid]);

  if (!out) return <p className="text-xs text-muted-foreground">Rendering diagram…</p>;
  if ('error' in out) {
    return (
      <>
        <pre><code>{code}</code></pre>
        <p className="text-xs text-destructive">Diagram failed to render: {out.error}</p>
      </>
    );
  }
  // mermaid's strict securityLevel sanitizes the SVG it returns.
  return <div className="my-4 overflow-x-auto [&_svg]:mx-auto" dangerouslySetInnerHTML={{ __html: out.svg }} />;
}

export function Markdown({ text }: { text: string }) {
  return (
    <div className="prose prose-sm dark:prose-invert max-w-none">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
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
    </div>
  );
}
