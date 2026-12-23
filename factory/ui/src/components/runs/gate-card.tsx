import { useState, type ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { formatBytes, formatTime } from '@/lib/format';
import { TONE } from '@/components/status-badge';
import { InlineMarkdown, Markdown } from '@/components/markdown';
import { decideGate, type Direction, type GateActionView, type GateView } from '@/lib/api';
import { OutputsDocument } from '@/components/outputs-document';
import { GateFiles } from '@/components/runs/gate-files';
import { gateDocument } from '@/lib/gate-document';
import { nodeLabelOf } from '@/lib/templates';

// Every gate's text is Markdown: the daemon writes it that way (raw output fenced), and questions and notes carry item titles and code spans.
const KIND: Record<string, string> = { plan: 'Plan', learn: 'Learn', decision: 'Decision', design: 'Design', merge: 'Merge', human: 'Human step', failure: 'Failure', research: 'Accept', accept: 'Accept', feature: 'Feature' };
/** D-193: an Accept gate (`research` before D-193), whose Accept can add the folder to the repository. */
const isAccept = (g: GateView) => g.kind === 'accept' || g.kind === 'research';

const artifactUrl = (id: number) => `/api/artifacts/${id}`;

type Artifact = GateView['artifacts'][number];

/** The artifact shown in place: the daemon serves it under a CSP sandbox (D-112), and the frame is sandboxed again here, so a staged page cannot reach the app. */
function Preview({ a }: { a: Artifact }) {
  const src = artifactUrl(a.id);
  if (a.mime.startsWith('image/')) return <img src={src} alt={a.name} loading="lazy" className="max-h-[70vh] max-w-full rounded border bg-white" />;
  if (a.mime.startsWith('video/')) return <video src={src} controls preload="metadata" className="max-h-[70vh] max-w-full rounded border" />;
  if (a.mime === 'text/html') return <iframe src={src} title={a.name} sandbox="allow-scripts" loading="lazy" className="h-[60vh] w-full resize-y rounded border bg-white" />;
  return null;
}

const previewable = (a: Artifact) => a.mime.startsWith('image/') || a.mime.startsWith('video/') || a.mime === 'text/html';

function Artifacts({ gate }: { gate: GateView }) {
  if (!gate.artifacts?.length) return null;
  const open = gate.closed_at === null; // a closed gate keeps its files a click away without loading them
  return (
    <div className="space-y-2">
      <p className="font-medium">Attached files:</p>
      <ul className="space-y-2">
        {gate.artifacts.map((a) => {
          const link = <a href={artifactUrl(a.id)} target="_blank" rel="noreferrer" className="underline break-all">{a.name}</a>;
          const size = <span className="text-muted-foreground text-xs">{formatBytes(a.size)}</span>;
          return (
            <li key={a.id}>
              {previewable(a) ? (
                <details open={open}>
                  <summary className="cursor-pointer space-x-2">{link} {size}</summary>
                  <div className="mt-2"><Preview a={a} /></div>
                </details>
              ) : (
                <span className="space-x-2">{link} {size}</span>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** D-179: an Accept gate's document, read by the daemon from the commit the gate shows; rendered as the item page renders a kept folder (D-192). */
function Document({ gate }: { gate: GateView }) {
  const doc = gateDocument(gate);
  return doc ? <OutputsDocument view={doc} title={doc.title} label="Accept document" /> : null;
}

// A learn gate is outside the Gate actions table (architecture.md section 5b): the daemon sends no `actions` for it.
const LEARN_ACTIONS: GateActionView[] = [
  { direction: 'forward', label: 'Apply proposals', decision: 'approve', eligible: true, consequence: '', note: '', noteRequired: false },
  { direction: 'stop', label: 'Cancel item', decision: 'reject', eligible: true, consequence: '', note: '', noteRequired: false },
];

function DecisionForm({ gate }: { gate: GateView }) {
  const [note, setNote] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmStop, setConfirmStop] = useState(false);
  const [addToRepo, setAddToRepo] = useState(false);
  // D-195: a plan gate's landing, prefilled with the default; sent only when the person changes it.
  const proposed = gate.landing?.branch ?? '';
  const [branch, setBranch] = useState(proposed);
  const [onBase, setOnBase] = useState(false);
  const chosen: string | null | undefined = !gate.landing ? undefined : onBase || !branch.trim() ? (gate.landing.branch === null ? undefined : null) : branch.trim() === proposed ? undefined : branch.trim();
  const isLearn = gate.kind === 'learn';
  const actions = (isLearn ? LEARN_ACTIONS : gate.actions ?? []).filter((a) => a.eligible);
  const required = actions.filter((a) => a.noteRequired).map((a) => a.label);
  const decide = async (direction: Direction) => {
    setPending(true);
    setError(undefined);
    try {
      await decideGate(gate.id, direction, note.trim(), direction === 'forward' && addToRepo, direction === 'forward' ? chosen : undefined);
      setConfirmStop(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e)); // the card itself closes via the SSE refetch
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="space-y-3">
      <Textarea aria-label={`Note for gate #${gate.id}`} placeholder={required.length ? `Note (optional; required for ${required.join(' and ')})` : 'Note (optional)'} value={note} disabled={pending} onChange={(e) => setNote(e.target.value)} />
      {isLearn && (
        <p className="text-muted-foreground text-xs">
          Route lines, one per proposal: <code className="font-mono">route &lt;n&gt; committed|personal|skip</code>. Apply proposals needs every <code className="font-mono">ask</code> proposal routed; other lines are free text.
        </p>
      )}
      {(isAccept(gate) || gate.kind === 'human') && (
        <label className="flex items-center gap-2 text-xs">
          <input type="checkbox" checked={addToRepo} disabled={pending} onChange={(e) => setAddToRepo(e.target.checked)} />
          Add to the repository: with {isAccept(gate) ? 'Accept' : 'Collect files'}, also queue a change that commits the folder to <code className="font-mono">docs/factory/artifacts/</code> through a PR
        </label>
      )}
      {gate.landing && (
        <div className="space-y-1 text-xs">
          <label className="flex flex-wrap items-center gap-2">
            Children land on
            <input aria-label={`Branch for gate #${gate.id}`} className="border-input bg-background rounded border px-2 py-1 font-mono" value={onBase ? '' : branch} placeholder="the base branch"
              disabled={pending || onBase} onChange={(e) => setBranch(e.target.value)} />
          </label>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={onBase} disabled={pending} onChange={(e) => setOnBase(e.target.checked)} />
            Land on the base branch: each child merges into its repository's base branch, and no branch is created
          </label>
        </div>
      )}
      <ul className="space-y-3">
        {actions.map((a) => {
          const stop = a.direction === 'stop';
          return (
            <li key={a.direction} className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                {stop && confirmStop ? (
                  <>
                    <Button size="sm" variant="destructive" disabled={pending} onClick={() => decide('stop')}>Confirm {a.label.toLowerCase()}</Button>
                    <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirmStop(false)}>Back</Button>
                  </>
                ) : (
                  <Button size="sm" variant={stop ? 'destructive' : a.direction === 'forward' ? 'default' : 'outline'}
                    disabled={pending || (a.noteRequired && !note.trim())}
                    onClick={() => (stop ? setConfirmStop(true) : decide(a.direction))}>
                    {a.label}
                  </Button>
                )}
                <span className="text-muted-foreground text-xs">{a.direction}</span>
              </div>
              {a.consequence && <p className="text-muted-foreground text-xs"><InlineMarkdown text={a.consequence} /></p>}
              {a.note && <p className="text-muted-foreground text-xs"><span className="font-medium">Note goes to:</span> <InlineMarkdown text={a.note} /></p>}
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <details className="text-muted-foreground">
        <summary className="cursor-pointer">or from the CLI</summary>
        <div className="mt-1 flex flex-col gap-1">
          {actions.map((a) => <code key={a.direction} className="select-all bg-muted rounded px-2 py-1 font-mono">factory {a.direction} {gate.id}{a.direction === 'forward' && addToRepo ? ' --add-to-repo' : ''}{a.direction === 'forward' && chosen !== undefined ? (chosen === null ? ' --base' : ` --branch ${chosen}`) : ''}</code>)}
        </div>
      </details>
    </div>
  );
}

export function GateCard({ gate, context, template }: { gate: GateView; context?: ReactNode; template?: string }) {
  const open = gate.closed_at === null;
  const label = open ? 'open' : gate.taken ? `${gate.taken.label} · ${gate.taken.direction}` : gate.decision ?? 'open'; // learn gates have no `taken`
  return (
    <Card size="sm" id={`gate-${gate.id}`}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <span>Gate #{gate.id}</span>
          <Badge variant="outline" className={`border-transparent ${open ? TONE.attention : TONE.normal}`}>{label}</Badge>
          <span className="text-muted-foreground text-sm font-normal">{gate.kind === 'plan' ? 'Plan' : gate.kind === 'learn' ? 'Learn' : gate.kind} · {nodeLabelOf(template, gate.node)}</span>
        </CardTitle>
        {context && <div className="text-muted-foreground text-sm">{context}</div>}
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        <div className="break-words"><Markdown text={gate.question} inert /></div>
        {gate.pr_url && (
          <p className="break-all"><span className="font-medium">Pull request:</span>{' '}
            <a href={gate.pr_url} target="_blank" rel="noreferrer" className="underline">{gate.pr_number === null ? gate.pr_url : `PR #${gate.pr_number}`}</a>
          </p>
        )}
        <Document gate={gate} />
        {gate.recommendation && (
          <div className="space-y-1">
            <p className="font-medium">{isAccept(gate) ? 'Review:' : 'Recommendation:'}</p>
            <div role="region" aria-label={`${KIND[gate.kind] ?? gate.kind} recommendation`} tabIndex={0} className="max-h-[60vh] overflow-y-auto rounded border p-3 prose-code:before:content-none prose-code:after:content-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
              <Markdown text={gate.recommendation} inert={gate.kind === 'learn'} links={Object.fromEntries((gate.artifacts ?? []).map((a) => [a.name, artifactUrl(a.id)]))} />
            </div>
          </div>
        )}
        <Artifacts gate={gate} />
        <p className="text-muted-foreground">
          Opened {formatTime(gate.opened_at)}
          {gate.closed_at !== null && <> · closed {formatTime(gate.closed_at)}</>}
        </p>
        {gate.closed_at !== null && gate.note && <div><p className="font-medium">Note:</p><Markdown text={gate.note} inert /></div>}
        {open && gate.kind === 'human' && <GateFiles gateId={gate.id} />}
        {open && <DecisionForm gate={gate} />}
      </CardContent>
    </Card>
  );
}
