import { useMemo } from 'react';
import { Handle, MarkerType, Position, ReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { STATUS_CARD, type FlowStatus } from '@/lib/status-colors';
import { cn } from '@/lib/utils';

export interface FlowNode { id: string; label: string; status?: FlowStatus; sublabel?: string; href?: string }
export interface FlowEdge { from: string; to: string; back?: boolean }

const W = 150, H = 56, GAP_X = 60, GAP_Y = 24;

/** Layer = longest path from a source over forward edges; `back` edges are ignored (they would make a cycle). */
function layout(nodes: FlowNode[], edges: FlowEdge[]): Map<string, { x: number; y: number }> {
  const preds = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const e of edges) if (!e.back) preds.get(e.to)?.push(e.from);
  const layer = new Map<string, number>();
  const depth = (id: string): number => {
    let d = layer.get(id);
    if (d === undefined) layer.set(id, d = Math.max(-1, ...(preds.get(id) ?? []).map(depth)) + 1);
    return d;
  };
  const rows = new Map<number, number>();
  return new Map(nodes.map((n) => {
    const l = depth(n.id), r = rows.get(l) ?? 0;
    rows.set(l, r + 1);
    return [n.id, { x: l * (W + GAP_X), y: r * (H + GAP_Y) }];
  }));
}

type Data = Pick<FlowNode, 'label' | 'status' | 'sublabel' | 'href'>;

function StepNode({ data }: NodeProps<Node<Data>>) {
  const { label, status, sublabel, href } = data;
  // Status is always spelled out so it does not rest on color alone; `awaiting` is already named by the sublabel.
  const detail = [status === 'awaiting' ? '' : status ?? 'pending', sublabel].filter(Boolean).join(' · ');
  const body = (
    <>
      <span className="truncate font-medium">{label}</span>
      <span className="truncate text-xs text-muted-foreground" title={detail}>{detail}</span>
    </>
  );
  const cls = cn('flex flex-col justify-center rounded-md border-2 px-3 text-sm text-foreground', STATUS_CARD[status ?? 'pending']);
  const hidden = { opacity: 0 }; // handles anchor edges only; no connecting
  return (
    <>
      <Handle type="target" position={Position.Left} isConnectable={false} style={hidden} />
      <Handle type="source" position={Position.Right} isConnectable={false} style={hidden} />
      <Handle id="top-in" type="target" position={Position.Top} isConnectable={false} style={hidden} />
      <Handle id="top-out" type="source" position={Position.Top} isConnectable={false} style={hidden} />
      <Handle id="bottom-in" type="target" position={Position.Bottom} isConnectable={false} style={hidden} />
      <Handle id="bottom-out" type="source" position={Position.Bottom} isConnectable={false} style={hidden} />
      {href ? (
        <a
          href={href}
          className={cn(cls, 'pointer-events-auto hover:brightness-95 focus-visible:outline-2 focus-visible:outline-ring')}
          style={{ width: W, height: H }}
        >{body}</a>
      ) : (
        <div className={cls} style={{ width: W, height: H }}>{body}</div>
      )}
    </>
  );
}

const nodeTypes = { step: StepNode };

/** Read-only workflow DAG. `compact` lets the whole graph shrink to the container instead of scrolling (overviews listing several graphs). */
export function FlowGraph({ nodes, edges, compact = false }: { nodes: FlowNode[]; edges: FlowEdge[]; compact?: boolean }) {
  const pos = useMemo(() => layout(nodes, edges), [nodes, edges]);
  const rfNodes: Node<Data>[] = nodes.map((n) => ({
    id: n.id, type: 'step', position: pos.get(n.id)!, width: W, height: H,
    data: { label: n.label, status: n.status, sublabel: n.sublabel, href: n.href },
  }));
  let backs = 0;
  const rfEdges: Edge[] = edges.map((e) => {
    // Back edges loop over the top, then under the bottom, so they never share a path.
    const side = e.back && backs++ % 2 ? 'bottom' : 'top';
    return {
    id: `${e.from}->${e.to}${e.back ? ':back' : ''}`, source: e.from, target: e.to,
    ...(e.back ? { type: 'smoothstep', sourceHandle: `${side}-out`, targetHandle: `${side}-in` } : {}),
    style: { stroke: 'var(--muted-foreground)', ...(e.back ? { strokeDasharray: '6 4' } : {}) },
    markerEnd: { type: MarkerType.ArrowClosed, color: 'var(--muted-foreground)' },
    };
  });
  // fitView only shrinks, so the canvas never gets narrower than the graph at ~1x: narrow screens scroll the graph, not shrink its text.
  const all = [...pos.values()];
  const minWidth = (Math.max(...all.map((p) => p.x)) + W) * 1.1, height = (Math.max(...all.map((p) => p.y)) + H) * 1.1 + 80;
  return (
    <div className="w-full overflow-x-auto rounded-lg border" tabIndex={0} role="region" aria-label="Workflow graph">
      <div style={{ minWidth: compact ? undefined : minWidth, height }}>
      <ReactFlow
        nodes={rfNodes} edges={rfEdges} nodeTypes={nodeTypes} fitView minZoom={0.1} fitViewOptions={{ padding: 0.05, maxZoom: 1 }}
        nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} nodesFocusable={false} edgesFocusable={false}
        zoomOnScroll={false} preventScrolling={false}
      />
      </div>
    </div>
  );
}
