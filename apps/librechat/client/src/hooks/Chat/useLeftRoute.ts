import { useRef } from 'react';

/**
 * TENANT-ONLY. Whether the pane has held the chat of the address and left it, as when that chat is deleted: the pane moves
 * before the address does, and whatever still reads the address would ask the head again for what is gone.
 */
export default function useLeftRoute(
  routed: string | undefined,
  held: string | null | undefined,
): boolean {
  const reached = useRef<string>();
  if (routed != null && held === routed) {
    reached.current = routed;
  }
  return routed != null && held !== routed && reached.current === routed;
}
