import type { ReactNode } from 'react';

/**
 * A control that keeps its place and its focus while a change is on its way, faded so it looks so. The fade is on the
 * wrapper: the shared controls paint only a natively disabled one, and take no look of the caller's.
 */
export default function Waiting({ on, children }: { on: boolean; children: ReactNode }) {
  return (
    <span data-waiting={on || undefined} className="inline-flex data-waiting:opacity-50">
      {children}
    </span>
  );
}
