import type { ComponentProps, ReactNode } from 'react';
import { cn } from '@/lib/utils';

// Spacing scale after Atlassian space tokens (1 unit = 8px); values are full class names so Tailwind sees them.
const GAP = {
  '050': 'gap-1', // 4px
  '100': 'gap-2', // 8px
  '150': 'gap-3', // 12px
  '200': 'gap-4', // 16px
  '300': 'gap-6', // 24px
  '400': 'gap-8', // 32px
} as const;
export type Space = keyof typeof GAP;

type BoxProps = ComponentProps<'div'> & { space?: Space };

export function Stack({ space = '100', className, ...props }: BoxProps) {
  return <div className={cn('flex flex-col', GAP[space], className)} {...props} />;
}

const ALIGN = { start: 'items-start', center: 'items-center', end: 'items-end', baseline: 'items-baseline' } as const;

export function Inline({ space = '100', align = 'center', wrap = true, className, ...props }: BoxProps & { align?: keyof typeof ALIGN; wrap?: boolean }) {
  return <div className={cn('flex flex-row', wrap && 'flex-wrap', ALIGN[align], GAP[space], className)} {...props} />;
}

export function Surface({ title, space = '150', children, className, ...props }: Omit<BoxProps, 'title'> & { title?: ReactNode }) {
  return (
    <div className={cn('rounded-xl bg-surface p-4 ring-1 ring-foreground/10', className)} {...props}>
      <Stack space={space}>
        {title && <h2 className="text-lg font-semibold">{title}</h2>}
        {children}
      </Stack>
    </div>
  );
}
