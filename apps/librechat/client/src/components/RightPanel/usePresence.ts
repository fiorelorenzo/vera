/**
 * TENANT-ONLY. Never goes upstream: see librechat/FORK.md in the personal-assistant repo.
 *
 * Keeps something mounted while it plays its exit, and lets it enter from its closed look: `mounted` is whether to
 * render it, `shown` what its motion should be heading for. With `ms` 0 (a reduced-motion preference) there is no exit
 * to wait for and no entry to stage. Something already present on the first render is simply there.
 */
import { useEffect, useState } from 'react';

export default function usePresence(active: boolean, ms: number) {
  const [mounted, setMounted] = useState(active);
  const [shown, setShown] = useState(active);

  useEffect(() => {
    if (active) {
      setMounted(true);
      if (ms === 0) {
        setShown(true);
        return undefined;
      }
      // Two frames: the closed look must be painted once for the change to be a transition.
      let second = 0;
      const first = requestAnimationFrame(() => {
        second = requestAnimationFrame(() => setShown(true));
      });
      return () => {
        cancelAnimationFrame(first);
        cancelAnimationFrame(second);
      };
    }
    setShown(false);
    if (ms === 0) {
      setMounted(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setMounted(false), ms);
    return () => window.clearTimeout(timer);
  }, [active, ms]);

  return { mounted, shown: ms === 0 ? active : shown };
}
