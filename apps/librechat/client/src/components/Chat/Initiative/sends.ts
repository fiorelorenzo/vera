/**
 * TENANT-ONLY. An answer on its way, or refused, kept per row outside the component that pressed it: the sheet moves to another
 * row and closes, and a second answer must not go while the first is out, nor a failure be lost.
 */
import { useSyncExternalStore } from 'react';

export type Send = { at: 'sending'; id: string } | { at: 'failed'; message: string };

const sends = new Map<string, Send>();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const sendOf = (rowId: string): Send | undefined => sends.get(rowId);

export function setSend(rowId: string, send: Send | null): void {
  if (send == null && !sends.delete(rowId)) {
    return;
  }
  if (send != null) {
    sends.set(rowId, send);
  }
  listeners.forEach((listener) => listener());
}

export function useSend(rowId: string): Send | undefined {
  return useSyncExternalStore(subscribe, () => sends.get(rowId));
}
