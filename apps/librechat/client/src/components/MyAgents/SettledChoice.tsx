/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("Each person's Vera").
 *
 * A radio group the arrow keys walk: each step chooses, so what they move over is saved once, when the person stops or leaves
 * the group. A press saves at once.
 */
import { useRef } from 'react';
import type { ReactNode } from 'react';

export default function SettledChoice({
  onSettle,
  children,
}: {
  /** The person left the group: what waits is sent now. */
  onSettle: () => void;
  /** `walking()` says, as a choice changes, whether an arrow key made it. */
  children: (walking: () => boolean) => ReactNode;
}) {
  const arrows = useRef(false);
  return (
    <div
      onKeyDownCapture={(event) => {
        arrows.current = event.key.startsWith('Arrow');
      }}
      onPointerDownCapture={() => {
        arrows.current = false;
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          onSettle();
        }
      }}
    >
      {children(() => arrows.current)}
    </div>
  );
}
