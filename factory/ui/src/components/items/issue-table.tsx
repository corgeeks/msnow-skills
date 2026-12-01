import { Link } from '@tanstack/react-router';
import type { WorkItem } from '@/lib/api';
import { formatTime } from '@/lib/format';
import { StatusBadge } from '@/components/status-badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

export function IssueTable({ items, empty = 'None' }: { items: WorkItem[]; empty?: string }) {
  if (items.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          {['#', 'Title', 'Type', 'Status', 'Template', 'Updated'].map((h) => <TableHead key={h} scope="col">{h}</TableHead>)}
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((i) => (
          <TableRow key={i.id}>
            <TableCell className="text-muted-foreground">#{i.id}</TableCell>
            <TableCell className="whitespace-normal">
              <Link to="/items/$id" params={{ id: String(i.id) }} className="hover:underline focus-visible:rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none">{i.title}</Link>
            </TableCell>
            <TableCell>{i.type}</TableCell>
            <TableCell><StatusBadge status={i.status} /></TableCell>
            <TableCell>{i.template}</TableCell>
            <TableCell>{formatTime(i.updated_at)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
