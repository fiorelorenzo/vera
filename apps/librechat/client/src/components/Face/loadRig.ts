/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md.
 *
 * The drawing of the faces (`rig/`) is a chunk of its own, loaded when the first face mounts and never with the first page.
 */
import { useSyncExternalStore } from 'react';
import type * as RigModule from './rig';

export type Rig = typeof RigModule;

let rig: Rig | undefined;
let loading: Promise<Rig> | undefined;
let broken = false;
const watchers = new Set<() => void>();

const watch = (watcher: () => void) => {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
};

/** The faces cannot be drawn here (the chunk did not load, or there is no canvas): every voice keeps its picture. */
export function breakRig() {
  broken = true;
  for (const watcher of watchers) {
    watcher();
  }
}

export const useRigBroken = () => useSyncExternalStore(watch, () => broken);

/** The rig once it is here. */
export const loadedRig = () => rig;

export function loadRig(): Promise<Rig> {
  loading ??= import('./rig').then(
    (module) => (rig = module),
    (error: unknown) => {
      loading = undefined;
      breakRig();
      throw error;
    },
  );
  return loading;
}

/** A message is being sent: the empty page's face leaves for the answer. Nothing to do before any face was drawn. */
export function departFace() {
  rig?.depart();
}
