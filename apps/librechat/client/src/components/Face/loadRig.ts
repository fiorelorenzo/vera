/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md.
 *
 * The drawing of the faces (`rig/`) is a chunk of its own, loaded when the first face mounts and never with the first page.
 */
import type * as RigModule from './rig';

export type Rig = typeof RigModule;

let rig: Rig | undefined;
let loading: Promise<Rig> | undefined;

/** The rig once it is here. */
export const loadedRig = () => rig;

export function loadRig(): Promise<Rig> {
  loading ??= import('./rig').then(
    (module) => (rig = module),
    (error: unknown) => {
      /* The next face tries again. */
      loading = undefined;
      throw error;
    },
  );
  return loading;
}

/** A message is being sent: the empty page's face leaves for the answer. Nothing to do before any face was drawn. */
export function departFace() {
  rig?.depart();
}
