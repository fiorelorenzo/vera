import { useEffect, useState } from 'react';

/** How long nothing may be on its first read before the screen is taken to be complete. */
export const SETTLE_MS = 150;
/** The boot screen waits a little longer than a part that holds itself (`Settled`), so that part is shown with it. */
export const BOOT_SETTLE_MS = SETTLE_MS + 50;
/** A read nobody's screen depends on may be slow or keep failing: past this, the app shows anyway. */
export const SETTLE_CAP_MS = 5000;
/** Past this without what the screen is drawn from, the wait is a failure and says so. */
export const BOOT_DEADLINE_MS = 30000;

/** True once `active` has lasted `ms`. */
export function useElapsed(ms: number, active: boolean): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!active) {
      setElapsed(false);
      return;
    }
    const timer = setTimeout(() => setElapsed(true), ms);
    return () => clearTimeout(timer);
  }, [ms, active]);
  return active && elapsed;
}
