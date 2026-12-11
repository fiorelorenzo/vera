/**
 * The geometry of the memory map: where the islands, the entities and the memories sit, the camera that looks at them and the labels that fit.
 * Plain functions of numbers, deterministic (no random: the same answer draws the same map), so a layout can be proved without a canvas.
 */

export type Point = { x: number; y: number };
export type Circle = Point & { r: number };
export type Bounds = { minX: number; minY: number; maxX: number; maxY: number };

/** `world -> screen`: `screen = { x + k * wx, y + k * wy }`. */
export type Camera = { x: number; y: number; k: number };

const TAU = Math.PI * 2;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/**
 * Circles packed around the origin without touching, the biggest first and the rest as close in as they fit: each one goes to the free place nearest the
 * centre that is tangent to one placed circle or to two. `radii` is in the order wanted (biggest first reads best). `aspect` above 1 stretches the
 * packing sideways, so that it fills a screen that is wider than it is tall.
 */
export function packCircles(radii: readonly number[], gap = 10, aspect = 1): Circle[] {
  const placed: Circle[] = [];
  const NEAR = 40;
  for (const r of radii) {
    if (placed.length === 0) {
      placed.push({ x: 0, y: 0, r });
      continue;
    }
    let best: Point | null = null;
    let bestDistance = Infinity;
    const fits = (x: number, y: number) => {
      for (const c of placed) {
        const need = c.r + r + gap - 1e-6;
        if ((c.x - x) ** 2 + (c.y - y) ** 2 < need * need) return false;
      }
      return true;
    };
    const consider = (x: number, y: number) => {
      const d = Math.sqrt((x / aspect) ** 2 + y * y);
      if (d < bestDistance - 1e-9 && fits(x, y)) {
        best = { x, y };
        bestDistance = d;
      }
    };
    /** Only the inner few and the latest placed are worth a tangent: the free place nearest the centre is always beside one of them. */
    for (const c of placed.length <= NEAR + 8
      ? placed
      : [...placed.slice(0, 8), ...placed.slice(-NEAR)]) {
      const reach = c.r + r + gap;
      for (let step = 0; step < 24; step += 1) {
        const angle = (step / 24) * TAU;
        consider(c.x + reach * Math.cos(angle), c.y + reach * Math.sin(angle));
      }
    }
    const recent = placed.slice(-NEAR);
    for (let i = 0; i < recent.length; i += 1) {
      for (let j = i + 1; j < recent.length; j += 1) {
        const a = recent[i];
        const b = recent[j];
        const ra = a.r + r + gap;
        const rb = b.r + r + gap;
        const d = Math.hypot(b.x - a.x, b.y - a.y);
        if (d === 0 || d > ra + rb || d < Math.abs(ra - rb)) continue;
        const along = (ra * ra - rb * rb + d * d) / (2 * d);
        const across = Math.sqrt(Math.max(0, ra * ra - along * along));
        const mx = a.x + (along * (b.x - a.x)) / d;
        const my = a.y + (along * (b.y - a.y)) / d;
        consider(mx + (across * (b.y - a.y)) / d, my - (across * (b.x - a.x)) / d);
        consider(mx - (across * (b.y - a.y)) / d, my + (across * (b.x - a.x)) / d);
      }
    }
    const spot: Point = best ?? { x: bestDistance === Infinity ? placed[0].r + r + gap : 0, y: 0 };
    placed.push({ ...spot, r });
  }
  return placed;
}

export type ForceLink = { a: number; b: number; weight: number };

const FORCE_PAD = 34;
/** No entity moves more than this many world units in one step, whatever the forces say: a layout that cannot run away cannot go to infinity. */
const MAX_SPEED = 22;

/**
 * Entities placed by their links. They start on a sunflower sized so that each has about the room it needs (the most named in the middle); then a
 * fixed number of relaxation steps: entities that are too close push apart, a link pulls its two ends together (a stronger one closer), and a faint
 * pull to the centre keeps the cloud whole. Every force is bounded and no step is longer than `MAX_SPEED`, so the same entities land in the same places
 * and never run off. Returns one point per radius, in the order given.
 */
export function layoutForce(
  radii: readonly number[],
  links: readonly ForceLink[],
  steps = 90,
): Point[] {
  const n = radii.length;
  const xs = new Float64Array(n);
  const ys = new Float64Array(n);
  let area = 0;
  for (const r of radii) area += (2 * r + FORCE_PAD) ** 2;
  const spacing = Math.sqrt(area / Math.max(n, 1) / Math.PI);
  for (let i = 0; i < n; i += 1) {
    const angle = i * GOLDEN_ANGLE;
    const distance = spacing * Math.sqrt(i + 0.5);
    xs[i] = Math.cos(angle) * distance;
    ys[i] = Math.sin(angle) * distance;
  }
  if (n >= 2) {
    const vx = new Float64Array(n);
    const vy = new Float64Array(n);
    const fx = new Float64Array(n);
    const fy = new Float64Array(n);
    /** What each link wants, worked out once: how far apart its ends rest, and how hard it pulls (the stronger, the closer and the harder). */
    const rest = Float64Array.from(
      links,
      (link) => radii[link.a] + radii[link.b] + FORCE_PAD + 60 / (1 + Math.log(link.weight)),
    );
    const strength = Float64Array.from(
      links,
      (link) => 0.012 * Math.min(3, 1 + Math.log(link.weight) / 3),
    );
    for (let step = 0; step < steps; step += 1) {
      const heat = 1 - step / steps;
      fx.fill(0);
      fy.fill(0);
      for (let i = 0; i < n; i += 1) {
        for (let j = i + 1; j < n; j += 1) {
          const dx = xs[j] - xs[i];
          const dy = ys[j] - ys[i];
          const reach = (radii[i] + radii[j] + FORCE_PAD) * 1.7;
          const d2 = dx * dx + dy * dy;
          if (d2 >= reach * reach) continue;
          const d = Math.sqrt(d2);
          const push = (reach - d) * 0.045;
          const ux = d > 1e-6 ? dx / d : Math.cos(i * 2.399 + j);
          const uy = d > 1e-6 ? dy / d : Math.sin(i * 2.399 + j);
          fx[i] -= ux * push;
          fy[i] -= uy * push;
          fx[j] += ux * push;
          fy[j] += uy * push;
        }
      }
      for (let at = 0; at < links.length; at += 1) {
        const { a, b } = links[at];
        const dx = xs[b] - xs[a];
        const dy = ys[b] - ys[a];
        const d = Math.sqrt(dx * dx + dy * dy) || 1;
        const pull = (d - rest[at]) * strength[at];
        fx[a] += (dx / d) * pull;
        fy[a] += (dy / d) * pull;
        fx[b] -= (dx / d) * pull;
        fy[b] -= (dy / d) * pull;
      }
      for (let i = 0; i < n; i += 1) {
        vx[i] = (vx[i] + fx[i] - xs[i] * 0.004) * 0.62;
        vy[i] = (vy[i] + fy[i] - ys[i] * 0.004) * 0.62;
        const speed = Math.sqrt(vx[i] * vx[i] + vy[i] * vy[i]);
        const cap = MAX_SPEED * (0.25 + 0.75 * heat);
        if (speed > cap) {
          vx[i] *= cap / speed;
          vy[i] *= cap / speed;
        }
        xs[i] += vx[i];
        ys[i] += vy[i];
      }
    }
  }
  const pos: Point[] = Array.from({ length: n }, (_, i) => ({ x: xs[i], y: ys[i] }));
  separate(pos, radii, FORCE_PAD);
  return pos;
}

/** A few passes that push apart whatever still overlaps, so no two entities share a place. */
export function separate(pos: Point[], radii: readonly number[], pad: number, passes = 24): void {
  for (let pass = 0; pass < passes; pass += 1) {
    let moved = false;
    for (let i = 0; i < pos.length; i += 1) {
      for (let j = i + 1; j < pos.length; j += 1) {
        const dx = pos[j].x - pos[i].x;
        const dy = pos[j].y - pos[i].y;
        const d = Math.sqrt(dx * dx + dy * dy) || 0.001;
        const need = radii[i] + radii[j] + pad;
        if (d < need) {
          const shift = (need - d) / 2;
          const ux = d === 0.001 ? 1 : dx / d;
          const uy = d === 0.001 ? 0 : dy / d;
          pos[i].x -= ux * shift;
          pos[i].y -= uy * shift;
          pos[j].x += ux * shift;
          pos[j].y += uy * shift;
          moved = true;
        }
      }
    }
    if (!moved) return;
  }
}

/**
 * Memories on rings around their entity: the newest on the inside ring, each ring read clockwise from the top in the same order, so the nearer and the
 * earlier on a ring, the more recent. `items` come newest first, as the server sends them.
 */
export function layoutRings(count: number, dot: number, firstRadius: number): Point[] {
  const out: Point[] = [];
  const spacing = dot * 3.4;
  const ringGap = dot * 3.4;
  let ring = 0;
  while (out.length < count) {
    const radius = firstRadius + ring * ringGap;
    const capacity = Math.max(6, Math.floor((TAU * radius) / spacing));
    const here = Math.min(capacity, count - out.length);
    const offset = ring % 2 === 0 ? 0 : TAU / capacity / 2;
    for (let slot = 0; slot < here; slot += 1) {
      const angle = -Math.PI / 2 + offset + (slot / capacity) * TAU;
      out.push({ x: Math.cos(angle) * radius, y: Math.sin(angle) * radius });
    }
    ring += 1;
  }
  return out;
}

export function boundsOf(circles: readonly Circle[], pad = 0): Bounds {
  if (circles.length === 0) return { minX: -1, minY: -1, maxX: 1, maxY: 1 };
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const c of circles) {
    minX = Math.min(minX, c.x - c.r);
    minY = Math.min(minY, c.y - c.r);
    maxX = Math.max(maxX, c.x + c.r);
    maxY = Math.max(maxY, c.y + c.r);
  }
  return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
}

export const MIN_VIEW_K = 0.04;
export const MAX_VIEW_K = 40;

/** The camera that shows `bounds` whole inside a `width` by `height` view, centred, with `margin` px of air. */
export function fitCamera(bounds: Bounds, width: number, height: number, margin = 32): Camera {
  const w = Math.max(bounds.maxX - bounds.minX, 1);
  const h = Math.max(bounds.maxY - bounds.minY, 1);
  const k = Math.min(
    Math.max(Math.min((width - 2 * margin) / w, (height - 2 * margin) / h), MIN_VIEW_K),
    MAX_VIEW_K,
  );
  return {
    k,
    x: width / 2 - ((bounds.minX + bounds.maxX) / 2) * k,
    y: height / 2 - ((bounds.minY + bounds.maxY) / 2) * k,
  };
}

/** The camera after zooming by `factor` around the screen point `(px, py)`, which stays where it is; `k` stays within `[min, max]`. */
export function zoomCamera(
  camera: Camera,
  px: number,
  py: number,
  factor: number,
  min: number,
  max: number,
): Camera {
  const k = Math.min(Math.max(camera.k * factor, min), max);
  const ratio = k / camera.k;
  return { k, x: px - (px - camera.x) * ratio, y: py - (py - camera.y) * ratio };
}

/** The camera moved so that the world point `(wx, wy)` is at the centre of a `width` by `height` view. */
export function centreCamera(
  camera: Camera,
  wx: number,
  wy: number,
  width: number,
  height: number,
): Camera {
  return { k: camera.k, x: width / 2 - wx * camera.k, y: height / 2 - wy * camera.k };
}

export type LabelBox = { id: string; x: number; y: number; w: number; h: number };

/** Whether `box` touches (or comes within `air` px of) a label already kept. */
export function touchesAny(kept: readonly LabelBox[], box: LabelBox, air = 3): boolean {
  for (const one of kept) {
    if (
      box.x < one.x + one.w + air &&
      one.x < box.x + box.w + air &&
      box.y < one.y + one.h + air &&
      one.y < box.y + box.h + air
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Which labels are drawn: they come in order of importance, and one that would touch a label already kept is left out. A label is never half
 * hidden by another, and what is left out is still in the list equivalent.
 */
export function placeLabels(boxes: readonly LabelBox[], air = 3): LabelBox[] {
  const kept: LabelBox[] = [];
  for (const box of boxes) {
    if (!touchesAny(kept, box, air)) {
      kept.push(box);
    }
  }
  return kept;
}

/**
 * The node to move to from `from` when an arrow key is pressed: the nearest one inside the quarter of the plane that way, else, when nothing is
 * there, the nearest one overall in the half-plane (so an arrow never does nothing while a node is left to reach). `null` when `nodes` has no other.
 */
export function neighbour<T extends Point>(
  nodes: readonly T[],
  from: T,
  dx: number,
  dy: number,
): T | null {
  let best: T | null = null;
  let bestScore = Infinity;
  for (const node of nodes) {
    if (node === from) continue;
    const vx = node.x - from.x;
    const vy = node.y - from.y;
    const along = vx * dx + vy * dy;
    if (along <= 0) continue;
    const across = Math.abs(vx * dy - vy * dx);
    const score = Math.hypot(vx, vy) + across * (across > along ? 3 : 0.7);
    if (score < bestScore) {
      best = node;
      bestScore = score;
    }
  }
  return best;
}
