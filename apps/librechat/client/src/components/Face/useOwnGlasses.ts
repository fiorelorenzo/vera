/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 */
import { useEffect, useState } from 'react';
import type { CharacterId } from './ids';
import { loadRig, loadedRig } from './loadRig';

/** Whether the drawing gives the character glasses of its own, once the drawing is here. */
export function useOwnGlasses(character: CharacterId | undefined): boolean {
  const [rig, setRig] = useState(loadedRig);
  useEffect(() => {
    if (!rig) {
      loadRig().then(setRig, () => undefined);
    }
  }, [rig]);
  return character !== undefined && rig?.wearsGlasses(character) === true;
}
