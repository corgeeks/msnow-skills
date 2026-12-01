import { TONE } from '@/components/status-badge';
import { Badge } from '@/components/ui/badge';
import { api } from '@/lib/api';
import { useResource } from '@/lib/events';

// Red main blocks all dispatch (D-46); say so. Green or not yet checked stays quiet (HMI: only abnormal shows).
export function MainHealthIndicator() {
  const main = useResource(api.health(), { refetchOn: ['main.red', 'main.green'] }).data?.main;
  if (main?.status !== 'red') return null;
  return (
    <Badge variant="outline" className={`ml-auto border-transparent ${TONE.abnormal}`} title={`origin/main ${main.sha.slice(0, 7)} failed its checks at ${main.checked_at}`}>
      main red · dispatch blocked
    </Badge>
  );
}
