import type { EntityKind } from './types';

/**
 * The shape of each kind of person or thing, so that a kind can be told without its colour (the colour is the theme's): a circle for a person, a square for an
 * organisation, a diamond for a place, a triangle for a project and a hexagon for the rest. Each polygon is in units of the node's radius and is as big as the
 * circle is to the eye (a square or a triangle drawn at the circle's radius would look smaller). The map and the legend draw from this one table.
 */
export const KIND_POLYGONS: Record<
  Exclude<EntityKind, 'person'>,
  readonly (readonly [number, number])[]
> = {
  organisation: [
    [-0.88, -0.88],
    [0.88, -0.88],
    [0.88, 0.88],
    [-0.88, 0.88],
  ],
  place: [
    [0, -1.2],
    [1.2, 0],
    [0, 1.2],
    [-1.2, 0],
  ],
  project: [
    [0, -1.1],
    [1, 0.8],
    [-1, 0.8],
  ],
  other: Array.from({ length: 6 }, (_, at) => {
    const angle = -Math.PI / 2 + (at * Math.PI) / 3;
    return [Math.cos(angle) * 1.05, Math.sin(angle) * 1.05] as const;
  }),
};

/** The kinds in the order the legend names them. */
export const KIND_ORDER: readonly EntityKind[] = [
  'person',
  'organisation',
  'place',
  'project',
  'other',
];

/** The shape's outline on a canvas path, centred on `(x, y)` with the radius `r`: the caller fills and strokes it. */
export function traceKind(
  ctx: CanvasRenderingContext2D,
  kind: EntityKind,
  x: number,
  y: number,
  r: number,
): void {
  if (kind === 'person') {
    ctx.arc(x, y, r, 0, Math.PI * 2);
    return;
  }
  const points = KIND_POLYGONS[kind];
  points.forEach(([px, py], at) => {
    if (at === 0) ctx.moveTo(x + px * r, y + py * r);
    else ctx.lineTo(x + px * r, y + py * r);
  });
  ctx.closePath();
}
