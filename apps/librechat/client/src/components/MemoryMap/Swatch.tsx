import type { CSSProperties } from 'react';

/** A project's colour as a dot, the same colour as its points on the map (`projectColour`). */
export function Swatch({ colour }: { colour: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid="memory-swatch"
      data-colour={colour}
      className="size-2.5 shrink-0 rounded-full bg-(--swatch)"
      style={{ '--swatch': colour } as CSSProperties}
    />
  );
}
