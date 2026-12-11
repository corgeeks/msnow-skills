import { Link } from '@tanstack/react-router';
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import { useId } from 'react';
import type { ItemSummary } from '@/lib/api';
import { StatusBadge } from '@/components/status-badge';
import { cn } from '@/lib/utils';
import { itemLabel } from '@/lib/item-tree';
import type { Progress, Section, SectionRow } from '@/lib/item-sections';

const ring = 'focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none';
const track = 'h-2 w-[90px] shrink-0 overflow-hidden rounded-full border border-muted-foreground bg-surface sm:w-[140px]';

/** Neutral grey bar plus its text label; a 0/0 bar is decoration only, since a progressbar with max 0 is invalid. */
function ProgressBar({ done, total, labelledBy }: Progress & { labelledBy: string }) {
  return (
    <span className="flex shrink-0 items-center gap-2 text-xs">
      {total ? (
        <span role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} aria-valuetext={`${done} of ${total} done`} aria-labelledby={labelledBy} className={track}>
          <span className="block h-full bg-muted-foreground" style={{ width: `${(done / total) * 100}%` }} />
        </span>
      ) : <span aria-hidden className={track} />}
      <span className="whitespace-nowrap">{done}/{total} done</span>
    </span>
  );
}

function Ident({ item: i, className }: { item: ItemSummary; className?: string }) {
  return (
    <span className={cn('shrink-0 text-xs whitespace-nowrap text-muted-foreground', className)}>
      #{i.id}{itemLabel(i) && <span className="ml-1.5">{itemLabel(i)}</span>}
      <span className="ml-2">{i.type}</span>
    </span>
  );
}

function Title({ row }: { row: SectionRow }) {
  return (
    <>
      <Link to="/items/$id" params={{ id: String(row.item.id) }} className={cn('rounded-sm hover:underline', ring)}>{row.item.title}</Link>
      {!row.matched && <span className="ml-1.5 text-xs">(context)</span>}
    </>
  );
}

function Rows({ rows, id }: { rows: SectionRow[]; id?: string }) {
  return (
    <ul id={id}>
      {rows.map((r) => {
        const { item: i, depth, matched, progress } = r;
        return (
          <li key={i.id}>
            <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-0.5 border-t px-3 py-1.5 text-sm', !matched && 'text-muted-foreground italic')}>
              <Ident item={i} className="sm:w-40" />
              <span className="order-last flex min-w-0 basis-full flex-wrap items-baseline gap-x-2 sm:order-none sm:basis-0 sm:flex-1" style={{ paddingLeft: `${(depth - 1) * 1.25}rem` }}>
                <span className="min-w-0"><Title row={r} /></span>
                {progress && <span className="text-xs whitespace-nowrap"><span className="sr-only">done: </span>{progress.done}/{progress.total}</span>}
                {i.open_deps > 0 && <span className="text-xs whitespace-nowrap">blocked by {i.open_deps}</span>}
                {i.closed_at && <span className="text-xs whitespace-nowrap">closed {i.closed_at.slice(0, 10)}</span>}
              </span>
              <StatusBadge status={i.status} />
            </div>
            {r.kids.length > 0 && <Rows rows={r.kids} />}
          </li>
        );
      })}
    </ul>
  );
}

/** One top-level item: header with chevron, title, status and progress; its rows when expanded. A section with no rows has no chevron. */
export function ItemSection({ section: { head, progress, hidden }, expanded, onToggle }: { section: Section; expanded: boolean; onToggle: () => void }) {
  const id = useId();
  const i = head.item;
  const collapsible = head.kids.length > 0;
  return (
    <section aria-labelledby={`${id}-title`} className="overflow-hidden rounded-xl bg-surface ring-1 ring-foreground/10">
      <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2', !head.matched && 'text-muted-foreground')}>
        {collapsible ? (
          <button type="button" onClick={onToggle} aria-expanded={expanded} aria-controls={`${id}-rows`} aria-label={`${expanded ? 'Collapse' : 'Expand'} ${i.title}`}
            className={cn('flex size-6 shrink-0 items-center justify-center rounded-sm border border-muted-foreground hover:bg-muted', ring)}>
            {expanded ? <ChevronDownIcon aria-hidden className="size-4" /> : <ChevronRightIcon aria-hidden className="size-4" />}
          </button>
        ) : <span className="size-6 shrink-0" />}
        <Ident item={i} />
        <h2 id={`${id}-title`} className={cn('min-w-0 basis-full pl-8 font-semibold sm:basis-0 sm:flex-1 sm:pl-0', !head.matched && 'italic')}><Title row={head} /></h2>
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-8 sm:pl-0">
          <StatusBadge status={i.status} />
          <ProgressBar {...progress} labelledBy={`${id}-title`} />
        </span>
      </div>
      {collapsible && expanded && <Rows rows={head.kids} id={`${id}-rows`} />}
      {hidden > 0 && (expanded || !collapsible) && (
        <p className="border-t px-3 py-1.5 pl-11 text-xs text-muted-foreground">{hidden} done {hidden === 1 ? 'item' : 'items'} hidden</p>
      )}
    </section>
  );
}
