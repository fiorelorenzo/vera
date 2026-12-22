/** Where the map is looked at from, and what is under a finger: pure functions over the layout, so that the canvas only draws. */
import type { Layout } from './payload';

/** The middle of the view in map units, and how many CSS pixels a unit takes. */
export type Camera = { x: number; y: number; k: number };
export type Size = { width: number; height: number };

export const toScreen = (camera: Camera, size: Size, x: number, y: number): [number, number] => [
  (x - camera.x) * camera.k + size.width / 2,
  (y - camera.y) * camera.k + size.height / 2,
];

export const toMap = (camera: Camera, size: Size, sx: number, sy: number): [number, number] => [
  (sx - size.width / 2) / camera.k + camera.x,
  (sy - size.height / 2) / camera.k + camera.y,
];

/** The camera that shows the box `[left, top, right, bottom]` whole. */
export function frame(box: [number, number, number, number], size: Size, pad = 1.08): Camera {
  const [left, top, right, bottom] = box;
  const k = Math.min(
    size.width / Math.max((right - left) * pad, 1),
    size.height / Math.max((bottom - top) * pad, 1),
  );
  return { x: (left + right) / 2, y: (top + bottom) / 2, k };
}

export const circleBox = (x: number, y: number, r: number): [number, number, number, number] => [
  x - r,
  y - r,
  x + r,
  y + r,
];

/** The camera that shows every project. */
export function fitAll(layout: Layout, size: Size): Camera {
  const box: [number, number, number, number] = [65535, 65535, 0, 0];
  for (const { x, y, r } of layout.projects) {
    box[0] = Math.min(box[0], x - r);
    box[1] = Math.min(box[1], y - r);
    box[2] = Math.max(box[2], x + r);
    box[3] = Math.max(box[3], y + r);
  }
  return layout.projects.length ? frame(box, size) : { x: 32768, y: 32768, k: size.width / 65535 };
}

/** Zoomed by `factor` keeping the map point under `(sx, sy)` where it is, within `[min, max]`. */
export function zoomAt(
  camera: Camera,
  size: Size,
  sx: number,
  sy: number,
  factor: number,
  [min, max]: [number, number],
): Camera {
  const k = Math.min(max, Math.max(min, camera.k * factor));
  const [mx, my] = toMap(camera, size, sx, sy);
  return { x: mx - (sx - size.width / 2) / k, y: my - (sy - size.height / 2) / k, k };
}

/** The camera `t` of the way (0 to 1) from `from` to `to`: the zoom moves by ratio, so it reads as one flight. */
export function between(from: Camera, to: Camera, t: number): Camera {
  return {
    x: from.x + (to.x - from.x) * t,
    y: from.y + (to.y - from.y) * t,
    k: from.k * Math.pow(to.k / from.k, t),
  };
}

const BUCKETS = 256;
const bucketOf = (v: number) => Math.min(BUCKETS - 1, v >> 8);

/** The points in a grid of buckets, so that a tap or a label looks only near. */
export function buildGrid(layout: Layout) {
  const head = new Int32Array(BUCKETS * BUCKETS).fill(-1);
  const next = new Int32Array(layout.count);
  for (let i = 0; i < layout.count; i += 1) {
    const at = bucketOf(layout.xy[i * 2]) + bucketOf(layout.xy[i * 2 + 1]) * BUCKETS;
    next[i] = head[at];
    head[at] = i;
  }
  return { head, next };
}
export type Grid = ReturnType<typeof buildGrid>;

/** Calls `visit` for each point in the box (map units). */
export function eachIn(
  grid: Grid,
  box: [number, number, number, number],
  visit: (point: number) => void,
) {
  const clamp = (v: number) => Math.max(0, Math.min(65535, Math.floor(v)));
  for (let j = bucketOf(clamp(box[1])); j <= bucketOf(clamp(box[3])); j += 1) {
    for (let i = bucketOf(clamp(box[0])); i <= bucketOf(clamp(box[2])); i += 1) {
      for (let p = grid.head[i + j * BUCKETS]; p >= 0; p = grid.next[p]) visit(p);
    }
  }
}

/** The shown point nearest to `(x, y)` within `reach` map units, or -1. */
export function nearest(
  layout: Layout,
  grid: Grid,
  x: number,
  y: number,
  reach: number,
  shown: (point: number) => boolean,
): number {
  let best = -1;
  let distance = reach * reach;
  eachIn(grid, circleBox(x, y, reach), (p) => {
    const d = (layout.xy[p * 2] - x) ** 2 + (layout.xy[p * 2 + 1] - y) ** 2;
    if (d <= distance && shown(p)) {
      distance = d;
      best = p;
    }
  });
  return best;
}

/** The smallest theme disc (cell index) that holds `(x, y)`, or -1. */
export function cellAt(layout: Layout, x: number, y: number): number {
  let best = -1;
  layout.cells.forEach(([, , cx, cy, r, count], i) => {
    if (count > 0 && (cx - x) ** 2 + (cy - y) ** 2 <= r * r) {
      if (best < 0 || r < layout.cells[best][4]) best = i;
    }
  });
  return best;
}

/** The project cloud (index) that holds `(x, y)`, or -1. */
export function projectAt(layout: Layout, x: number, y: number): number {
  return layout.projects.findIndex((p) => (p.x - x) ** 2 + (p.y - y) ** 2 <= p.r * p.r);
}

export type Box = { left: number; top: number; width: number; height: number };
/** Whether a label's box covers one already placed; a label that does not is added. */
export function place(placed: Box[], box: Box): boolean {
  for (const other of placed) {
    if (
      box.left < other.left + other.width &&
      box.left + box.width > other.left &&
      box.top < other.top + other.height &&
      box.top + box.height > other.top
    ) {
      return false;
    }
  }
  placed.push(box);
  return true;
}
