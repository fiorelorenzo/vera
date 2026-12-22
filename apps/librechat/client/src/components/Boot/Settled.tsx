import { useEffect, useState } from 'react';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { SETTLE_CAP_MS, SETTLE_MS, useElapsed } from './BootGate';
import { isFirstRead } from './useFirstBatch';

/**
 * A part of a page that several reads of its own fill: held unseen, with `fallback` in its place,
 * until none of them is still on its first read, so no block of it appears in the middle, moves or
 * goes away. Where nothing has to be read it shows at once.
 */
export default function Settled({
  fallback,
  children,
}: {
  fallback: React.ReactNode;
  children: React.ReactNode;
}) {
  const queryClient = useQueryClient();
  const [phase, setPhase] = useState<'new' | 'waiting' | 'settled'>('new');
  const pending = useIsFetching({ predicate: isFirstRead });

  useEffect(() => {
    if (phase === 'settled') {
      return;
    }
    /* A parent's effect runs after its children's, so their reads have started by now. */
    if (phase === 'new') {
      const reading = queryClient.isFetching({ predicate: isFirstRead }) > 0;
      setPhase(reading ? 'waiting' : 'settled');
      return;
    }
    if (pending > 0) {
      return;
    }
    const timer = setTimeout(() => setPhase('settled'), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [phase, pending, queryClient]);

  const capped = useElapsed(SETTLE_CAP_MS, phase !== 'settled', 0);
  const settled = phase === 'settled' || capped;

  return (
    <>
      {phase === 'waiting' && !capped ? fallback : null}
      <div className={settled ? 'contents' : 'invisible h-0 overflow-hidden'}>{children}</div>
    </>
  );
}
