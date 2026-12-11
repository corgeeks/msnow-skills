import { useState, type ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { formatTime } from '@/lib/format';
import { TONE } from '@/components/status-badge';
import { Markdown } from '@/components/markdown';
import { decideGate, type Direction, type GateActionView, type GateView } from '@/lib/api';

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
  const isLearn = gate.kind === 'learn';
  const actions = (isLearn ? LEARN_ACTIONS : gate.actions ?? []).filter((a) => a.eligible);
  const required = actions.filter((a) => a.noteRequired).map((a) => a.label);
  const decide = async (direction: Direction) => {
    setPending(true);
    setError(undefined);
    try {
      await decideGate(gate.id, direction, note.trim());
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
              {a.consequence && <p className="text-muted-foreground text-xs">{a.consequence}</p>}
              {a.note && <p className="text-muted-foreground text-xs"><span className="font-medium">Note goes to:</span> {a.note}</p>}
            </li>
          );
        })}
      </ul>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <details className="text-muted-foreground">
        <summary className="cursor-pointer">or from the CLI</summary>
        <div className="mt-1 flex flex-col gap-1">
          {actions.map((a) => <code key={a.direction} className="select-all bg-muted rounded px-2 py-1 font-mono">factory {a.direction} {gate.id}</code>)}
        </div>
      </details>
    </div>
  );
}

export function GateCard({ gate, context }: { gate: GateView; context?: ReactNode }) {
  const open = gate.closed_at === null;
  const label = open ? 'open' : gate.taken ? `${gate.taken.label} · ${gate.taken.direction}` : gate.decision ?? 'open'; // learn gates have no `taken`
  return (
    <Card size="sm" id={`gate-${gate.id}`}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <span>Gate #{gate.id}</span>
          <Badge variant="outline" className={`border-transparent ${open ? TONE.attention : TONE.normal}`}>{label}</Badge>
          <span className="text-muted-foreground text-sm font-normal">{gate.kind === 'plan' ? 'Plan' : gate.kind === 'learn' ? 'Learn' : gate.kind} · {gate.node}</span>
        </CardTitle>
        {context && <div className="text-muted-foreground text-sm">{context}</div>}
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        <p className="whitespace-pre-wrap break-words">{gate.question}</p>
        {gate.pr_url && (
          <p className="break-all"><span className="font-medium">Pull request:</span>{' '}
            <a href={gate.pr_url} target="_blank" rel="noreferrer" className="underline">{gate.pr_number === null ? gate.pr_url : `PR #${gate.pr_number}`}</a>
          </p>
        )}
        {gate.recommendation && (gate.kind === 'plan' || gate.kind === 'learn' ? (
          <div className="space-y-1">
            <p className="font-medium">Recommendation:</p>
            <div role="region" aria-label={`${gate.kind === 'plan' ? 'Plan' : 'Learn'} recommendation`} tabIndex={0} className="max-h-[60vh] overflow-y-auto rounded border p-3 prose-code:before:content-none prose-code:after:content-none focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">
              <Markdown text={gate.recommendation} inert={gate.kind === 'learn'} />
            </div>
          </div>
        ) : (
          <p className="whitespace-pre-wrap"><span className="font-medium">Recommendation:</span> {gate.recommendation}</p>
        ))}
        <p className="text-muted-foreground">
          Opened {formatTime(gate.opened_at)}
          {gate.closed_at !== null && <> · closed {formatTime(gate.closed_at)}</>}
        </p>
        {gate.closed_at !== null && gate.note && <p><span className="font-medium">Note:</span> {gate.note}</p>}
        {gate.closed_at === null && <DecisionForm gate={gate} />}
      </CardContent>
    </Card>
  );
}
