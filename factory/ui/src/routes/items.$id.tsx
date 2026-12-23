import { useState, type ReactNode } from 'react';
import { createFileRoute, Link } from '@tanstack/react-router';
import { api, ApiError, EDITABLE, patchItem, type WorkItem } from '@/lib/api';
import { useResource } from '@/lib/events';
import { itemLabel } from '@/lib/item-tree';
import { formatCost, formatTime } from '@/lib/format';
import { StatusBadge } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { BodyEditor } from '@/components/items/body-editor';
import { IssueTable } from '@/components/items/issue-table';
import { Stack, Inline, Surface } from '@/components/layout';
import { Markdown } from '@/components/markdown';
import { OutputsDocument } from '@/components/outputs-document';
import { outputsView } from '@/lib/gate-document';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

export const Route = createFileRoute('/items/$id')({ component: Page });

const linkCls = 'hover:underline focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none';

function NotFound() {
  return (
    <div className="space-y-2">
      <h1 className="text-2xl font-semibold">Item not found</h1>
      <Link to="/" search={{}} className="underline">Back to work items</Link>
    </div>
  );
}

/** Title as a text field and body in a Markdown editor; the body is still saved as a plain Markdown string. Saves only what changed; the page shows the new text when the `item.updated` event arrives. */
function EditItem({ item, onDone }: { item: WorkItem; onDone: () => void }) {
  const [title, setTitle] = useState(item.title);
  const [body, setBody] = useState(item.body);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const changed = { ...(title.trim() !== item.title && { title: title.trim() }), ...(body !== item.body && { body }) };
  const dirty = Object.keys(changed).length > 0;
  const save = async () => {
    setPending(true);
    setError(undefined);
    try {
      if (dirty) await patchItem(item.id, changed);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setPending(false);
    }
  };
  return (
    <Surface title={`Edit #${item.id}`}>
      <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">Title</span>
          <Input value={title} disabled={pending} required onChange={(e) => setTitle(e.target.value)} />
        </label>
        <div className="space-y-1 text-sm">
          <span id="item-body-label" className="block font-medium">Body (Markdown)</span>
          <BodyEditor value={body} readOnly={pending} labelledBy="item-body-label" onChange={setBody} />
        </div>
        {error && <p role="alert" className="text-destructive text-sm">Not saved: {error}</p>}
        <Inline space="100">
          <Button type="submit" size="sm" disabled={pending || !title.trim() || !dirty}>{pending ? 'Saving…' : 'Save'}</Button>
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={onDone}>Cancel</Button>
          {!dirty && <span className="text-muted-foreground text-xs">No changes</span>}
        </Inline>
      </form>
    </Surface>
  );
}

function Page() {
  const id = Number(Route.useParams().id);
  const valid = Number.isInteger(id) && id > 0;
  const [editing, setEditing] = useState(false);
  const { data, error } = useResource(valid ? api.item(id) : null, {
    refetchOn: ['item.created', 'item.updated', 'run.created', 'run.updated'],
  });
  if (!valid || (error instanceof ApiError && error.status === 404)) return <NotFound />;
  if (error) return <p role="alert" className="text-destructive">Failed to load item: {error.message}</p>;
  if (!data) return <div className="space-y-2">{[0, 1, 2].map((n) => <Skeleton key={n} className="h-8 w-full" />)}</div>;

  const { item } = data;
  const label = itemLabel(item);
  const fields: [string, ReactNode][] = [
    ['Repository', item.repository], ['Project', item.project_key && <Link to="/projects/$key" params={{ key: item.project_key }} className={linkCls}>{item.project_key}</Link>], ['Key', label],
    ['Tier', item.tier], ['Priority', item.priority], ['Opened', formatTime(item.created_at)], ['Closed', formatTime(item.closed_at)],
    ['Updated', formatTime(item.updated_at)], ['Spec', item.spec_path], ['Test command', item.test_cmd], ['Source', item.source_ref],
  ];
  const runs = [...data.runs].sort((a, b) => b.attempt - a.attempt);
  const { outputs } = data;
  const repo = runs.find((r) => r.pr_url)?.pr_url?.match(/^(https:\/\/github\.com\/[^/]+\/[^/]+)\/pull\/\d+/)?.[1]; // the item's latest PR names the repo

  return (
    <Stack space="200">
      <Surface>
        <Inline space="100">
          <span className="text-muted-foreground">#{item.id}</span>
          {label && <span className="text-muted-foreground">{label}</span>}
          <h1 className="text-2xl font-semibold">{item.title}</h1>
          <StatusBadge status={item.status} />
          <Badge variant="outline">{item.template}</Badge>
          <Badge variant="secondary">{item.type}</Badge>
          {data.base && data.base.from !== 'repository' && (
            <Badge variant="outline" title={`Built from and merged into ${data.base.branch} (${data.base.from === 'own' ? 'set on this item' : 'from an ancestor'}), not the repository's base branch`}>base: {data.base.branch}</Badge>
          )}
          {EDITABLE.includes(item.status) && !editing && <Button size="sm" variant="outline" onClick={() => setEditing(true)}>Edit</Button>}
        </Inline>
        {item.parent_id !== null && (
          <p className="text-sm text-muted-foreground">Parent <Link to="/items/$id" params={{ id: String(item.parent_id) }} className={linkCls}>#{item.parent_id}</Link></p>
        )}
      </Surface>

      <Surface title="Metadata">
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
          {fields.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="break-all">{v ?? '—'}</dd>
            </div>
          ))}
        </dl>
      </Surface>

      {editing && EDITABLE.includes(item.status)
        ? <EditItem key={item.id} item={item} onDone={() => setEditing(false)} />
        : <Markdown text={item.body} acceptance />}

      {outputs && (
        <Surface title="Outputs">
          {outputs.stored
            ? <OutputsDocument view={outputsView({ readme: outputs.readme, files: outputs.files.map((path) => ({ path })), base: `/api/items/${item.id}/outputs/` })} label="Outputs document" dir={outputs.dir} more={outputs.more} />
            : (
              <Stack space="100">
                {outputs.readme !== null && <Markdown text={outputs.readme} inert />}
                <ul className="text-sm">
                  {outputs.files.map((f) => {
                    // A folder committed before D-191: GitHub's blob/main view (D-126).
                    const href = repo && `${repo}/blob/main/${`${outputs.dir}/${f}`.split('/').map(encodeURIComponent).join('/')}`;
                    return (
                      <li key={f}>
                        {href ? <a href={href} target="_blank" rel="noreferrer" className={linkCls}>{f}</a> : f}
                      </li>
                    );
                  })}
                  {outputs.more > 0 && <li className="text-muted-foreground">and {outputs.more} more</li>}
                </ul>
              </Stack>
            )}
        </Surface>
      )}

      <Surface title="Depends On"><IssueTable items={data.deps} /></Surface>
      <Surface title="Dependents"><IssueTable items={data.dependents} /></Surface>
      <Surface title="Children"><IssueTable items={data.children} /></Surface>

      <Surface title="Runs">
        {runs.length === 0 ? <p className="text-sm text-muted-foreground">None</p> : (
          <Table>
            <TableHeader>
              <TableRow>
                {['Attempt', 'Status', 'Template', 'Branch', 'PR', 'Cost', 'Started', 'Ended'].map((h) => <TableHead key={h} scope="col">{h}</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {runs.map((r) => (
                <TableRow key={r.id}>
                  <TableCell><Link to="/runs/$id" params={{ id: String(r.id) }} className={linkCls}>Attempt {r.attempt}</Link></TableCell>
                  <TableCell><StatusBadge status={r.status} /></TableCell>
                  <TableCell>{r.template}</TableCell>
                  <TableCell>{r.branch ?? '—'}</TableCell>
                  <TableCell>
                    {r.pr_url ? <a href={r.pr_url} target="_blank" rel="noreferrer" className={linkCls}>#{r.pr_number}</a> : r.pr_number !== null ? `#${r.pr_number}` : '—'}
                  </TableCell>
                  <TableCell>{formatCost(r.cost_usd)}</TableCell>
                  <TableCell>{formatTime(r.started_at)}</TableCell>
                  <TableCell>{formatTime(r.ended_at)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Surface>
    </Stack>
  );
}
