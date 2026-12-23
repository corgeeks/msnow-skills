import { useState } from 'react';
import { CheckIcon, CopyIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';

/** Copies `text` to the clipboard and says so. */
export function CopyButton({ text, className }: { text: string; className?: string }) {
  const [state, setState] = useState<'Copy' | 'Copied' | 'Copy failed'>('Copy');
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setState('Copied'); } catch { setState('Copy failed'); }
    setTimeout(() => setState('Copy'), 2000);
  };
  return (
    <Button variant="outline" size="xs" className={className} onClick={() => void copy()}>
      {state === 'Copied' ? <CheckIcon /> : <CopyIcon />}<span aria-live="polite">{state}</span>
    </Button>
  );
}
