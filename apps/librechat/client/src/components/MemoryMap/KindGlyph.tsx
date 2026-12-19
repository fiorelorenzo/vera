import { KIND_POLYGONS } from './shapes';
import type { EntityKind } from './types';

/**
 * A kind's shape as a small picture, the same outline the map draws (`shapes.ts`), for the legend and the list. It is a mark and not text: whatever shows it
 * says the kind in words beside it, so it is hidden from a screen reader. The fill and stroke come from the classes the caller gives it.
 */
export default function KindGlyph({
  kind,
  className,
  size = 14,
}: {
  kind: EntityKind;
  className?: string;
  size?: number;
}) {
  const half = size / 2;
  const unit = half * 0.82;
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
      data-testid="memory-map-kind-glyph"
      data-kind={kind}
      className="shrink-0"
    >
      {kind === 'person' ? (
        <circle cx={half} cy={half} r={unit} className={className} />
      ) : (
        <polygon
          points={KIND_POLYGONS[kind]
            .map(([x, y]) => `${half + x * unit},${half + y * unit}`)
            .join(' ')}
          className={className}
        />
      )}
    </svg>
  );
}
