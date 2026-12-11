import { useState, type ReactNode } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { formatTime } from '@/lib/format';
import { TONE } from '@/components/status-badge';
import { Markdown } from '@/components/markdown';
import { decideGate, directionOf, isCostGate, type GateWithPr } from '@/lib/api';

const DECISION = { approve: TONE.normal, reject: TONE.normal, override: TONE.normal, changes: TONE.normal, open: TONE.attention };

function DecisionForm({ gate }: { gate: GateWithPr }) {
  const [note, setNote] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const [confirmReject, setConfirmReject] = useState(false);
  const isLearn = gate.kind === 'learn';
  const canOverride = gate.kind === 'failure' && !isCostGate(gate) && (gate.node === 'review' || gate.node === 'test');
  // D-154: the review budget is final, so a review failure gate offers no retry.
  const canApprove = !(gate.kind === 'failure' && !isCostGate(gate) && gate.node === 'review');
  const decide = async (decision: 'approve' | 'reject' | 'override') => {
    setPending(true);
    setError(undefined);
    try {
      await decideGate(gate, decision, note.trim());
      setConfirmReject(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e)); // the card itself closes via the SSE refetch
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="space-y-2">
      <Textarea aria-label={`Note for gate #${gate.id}`} placeholder="Note (optional)" value={note} disabled={pending} onChange={(e) => setNote(e.target.value)} />
      {isLearn && (
        <p className="text-muted-foreground text-xs">
          Route lines, one per proposal: <code className="font-mono">route &lt;n&gt; committed|personal|skip</code>. Approve needs every <code className="font-mono">ask</code> proposal routed; other lines are free text.
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {canApprove && <Button size="sm" disabled={pending} onClick={() => decide('approve')}>Approve</Button>}
        {confirmReject ? (
          <>
            <Button size="sm" variant="destructive" disabled={pending} onClick={() => decide('reject')}>Confirm reject</Button>
            <Button size="sm" variant="ghost" disabled={pending} onClick={() => setConfirmReject(false)}>Cancel</Button>
          </>
        ) : (
          <Button size="sm" variant="destructive" disabled={pending} onClick={() => setConfirmReject(true)}>Reject</Button>
        )}
        {canOverride && <Button size="sm" variant="outline" disabled={pending} onClick={() => decide('override')}>Override</Button>}
      </div>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      <details className="text-muted-foreground">
        <summary className="cursor-pointer">or from the CLI</summary>
        <div className="mt-1 flex flex-col gap-1">
          <code className="select-all bg-muted rounded px-2 py-1 font-mono">factory {directionOf(gate, canApprove ? 'approve' : 'override')} {gate.id}</code>
          <code className="select-all bg-muted rounded px-2 py-1 font-mono">factory stop {gate.id}</code>
        </div>
      </details>
    </div>
  );
}

export function GateCard({ gate, context }: { gate: GateWithPr; context?: ReactNode }) {
  const label = gate.closed_at === null ? 'open' : gate.decision ?? 'open';
  return (
    <Card size="sm" id={`gate-${gate.id}`}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <span>Gate #{gate.id}</span>
          <Badge variant="outline" className={`border-transparent ${DECISION[label]}`}>{label}</Badge>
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
