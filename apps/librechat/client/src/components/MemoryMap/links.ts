/**
 * Which links the map draws, as segments `x1, y1, x2, y2, strength` in map units: pure functions over the layout, so that the canvas only draws.
 * From far, the strongest links between themes and between projects; closer, those between the memories in view; for an open memory, all of its own.
 */
import { eachIn } from './camera';
import type { Camera, Grid } from './camera';
import type { Layout, Nearest } from './payload';
import { POINT } from './renderer';
import type { Colours, LayerName, Stroke } from './renderer';

/** How many links show at each distance. */
export type LinkDensity = 'calm' | 'full';
export const LINK_DENSITY = 'calm' as LinkDensity;

export type Density = {
  /** The strongest theme links drawn from far. */
  themeLinks: number;
  /** The strongest project links drawn from far. */
  projectLinks: number;
  /** Of each memory in view, how many of its closest ones it is joined to. */
  perMemory: number;
  /** Memory links show once no more than this many memories are in view. */
  inView: number;
};

export const DENSITIES: Record<LinkDensity, Density> = {
  calm: { themeLinks: 60, projectLinks: 12, perMemory: 2, inView: 2500 },
  full: { themeLinks: 240, projectLinks: 40, perMemory: 8, inView: 8000 },
};

/** How much of a link is left when a filter dims one of its ends. */
const DIMMED = 0.15;
/** The weakest of the links drawn from far keeps this much of the strongest one's strength. */
const WEAKEST = 0.35;
/**
 * A link between memories in view is at full strength up to this many pixels long and fades as it gets longer, down to `LONGEST`: most join
 * neighbours, and the few that cross a whole theme would otherwise bury them.
 */
const SHORT_PIXELS = 56;
const LONGEST = 0.12;
/** An opened memory comes close enough that half of its closest ones are this many pixels away, never past `CLOSEST_ZOOM` times the whole map. */
const LINK_PIXELS = 64;
const CLOSEST_ZOOM = 160;
/** The popup stays clear of linked memories up to this far from the open one; farther ones it may cover. */
const CLEAR_REACH = 160;

type Heart = { x: number; y: number; project: number; shown: boolean };

/** Where each theme's links start: its disc with the most shown memories (its biggest when a filter leaves it none). */
export function themeHearts(layout: Layout, states: Uint8Array): Heart[] {
  const shown = new Uint32Array(layout.cells.length);
  for (let i = 0; i < layout.count; i += 1)
    if (states[i] === POINT.shown) shown[layout.cell[i]] += 1;
  const best: number[] = new Array(layout.themes.length).fill(-1);
  layout.cells.forEach(([, theme, , , , count], i) => {
    if (theme < 0 || count === 0) return;
    const at = best[theme];
    if (at < 0 || shown[i] > shown[at] || (shown[i] === shown[at] && count > layout.cells[at][5]))
      best[theme] = i;
  });
  return best.map((i) => {
    if (i < 0) return { x: 0, y: 0, project: -1, shown: false };
    const [project, , x, y] = layout.cells[i];
    return { x, y, project, shown: shown[i] > 0 };
  });
}

type Weighted = [from: { x: number; y: number }, to: { x: number; y: number }, number, boolean];

/** The `limit` strongest, the weakest first so that the strongest are drawn over them, each with a strength by its rank. */
function strongest(links: Weighted[], limit: number): number[] {
  const best = links.sort((a, b) => b[2] - a[2]).slice(0, limit);
  const out: number[] = [];
  for (let rank = best.length - 1; rank >= 0; rank -= 1) {
    const [from, to, , shown] = best[rank];
    const strength = 1 - (1 - WEAKEST) * (rank / Math.max(1, best.length - 1));
    out.push(from.x, from.y, to.x, to.y, shown ? strength : strength * DIMMED);
  }
  return out;
}

/** The links seen from far: between themes, and between projects as the sum of the themes that join them. */
export function farLinks(layout: Layout, states: Uint8Array, density: Density) {
  const hearts = themeHearts(layout, states);
  const themes: Weighted[] = [];
  const pairs = new Map<number, { a: number; b: number; weight: number; shown: boolean }>();
  for (const [a, b, weight] of layout.links) {
    const from = hearts[a];
    const to = hearts[b];
    if (!from || !to || from.project < 0 || to.project < 0) continue;
    const shown = from.shown && to.shown;
    themes.push([from, to, weight, shown]);
    if (from.project === to.project) continue;
    const low = Math.min(from.project, to.project);
    const high = Math.max(from.project, to.project);
    const key = low * layout.projects.length + high;
    const pair = pairs.get(key) ?? { a: low, b: high, weight: 0, shown: false };
    pair.weight += weight;
    pair.shown ||= shown;
    pairs.set(key, pair);
  }
  const projects: Weighted[] = [...pairs.values()].map(({ a, b, weight, shown }) => [
    layout.projects[a],
    layout.projects[b],
    weight,
    shown,
  ]);
  return {
    themes: strongest(themes, density.themeLinks),
    projects: strongest(projects, density.projectLinks),
  };
}

/** The links of one theme, all of them, for the theme in focus. */
export function themeLinks(layout: Layout, states: Uint8Array, theme: number): number[] {
  const hearts = themeHearts(layout, states);
  const out: number[] = [];
  for (const [a, b] of layout.links) {
    if (a !== theme && b !== theme) continue;
    const from = hearts[a];
    const to = hearts[b];
    if (!from || !to || from.project < 0 || to.project < 0) continue;
    out.push(from.x, from.y, to.x, to.y, from.shown && to.shown ? 1 : DIMMED);
  }
  return out;
}

const segment = (layout: Layout, out: number[], a: number, b: number, strength: number) =>
  out.push(
    layout.xy[a * 2],
    layout.xy[a * 2 + 1],
    layout.xy[b * 2],
    layout.xy[b * 2 + 1],
    strength,
  );

/**
 * Each memory of the box joined to those of its closest ones that are in the box too, a pair drawn once: a link to the far side of the map would
 * only cross what is being read. `view` is what is on screen and `box` what a pan may bring there before the links are chosen again; nothing
 * while the view holds more memories than their links could be told apart in. `k` is the zoom, in pixels per map unit.
 */
export function nearLinks(
  layout: Layout,
  { per, closest }: Nearest,
  grid: Grid,
  states: Uint8Array,
  view: [number, number, number, number],
  box: [number, number, number, number],
  k: number,
  { perMemory, inView }: Density,
): number[] {
  const { xy } = layout;
  const inside: number[] = [];
  let seen = 0;
  eachIn(grid, box, (p) => {
    if (seen > inView || states[p] === POINT.gone) return;
    const x = xy[p * 2];
    const y = xy[p * 2 + 1];
    if (x < box[0] || x > box[2] || y < box[1] || y > box[3]) return;
    inside.push(p);
    if (x >= view[0] && x <= view[2] && y >= view[1] && y <= view[3]) seen += 1;
  });
  if (seen > inView) return [];
  const kept = Math.min(perMemory, per);
  const listed = new Set(inside);
  const lists = (a: number, b: number) => {
    for (let e = 0; e < kept; e += 1) if (closest[a * per + e] === b) return true;
    return false;
  };
  const out: number[] = [];
  for (const a of inside) {
    for (let e = 0; e < kept; e += 1) {
      const b = closest[a * per + e];
      if (!listed.has(b)) continue;
      if (b < a && lists(b, a)) continue;
      const shown = states[a] === POINT.shown && states[b] === POINT.shown;
      const long = Math.hypot(xy[b * 2] - xy[a * 2], xy[b * 2 + 1] - xy[a * 2 + 1]) * k;
      const reach = Math.max(LONGEST, Math.min(1, SHORT_PIXELS / Math.max(long, 1)));
      segment(layout, out, a, b, shown ? reach : reach * DIMMED);
    }
  }
  return out;
}

/** The memories the open one is linked to: its closest ones and those that count it among theirs. `answered` is what opening it said. */
export function linkedTo(
  count: number,
  nearest: Nearest | null,
  index: number,
  answered: number[],
): number[] {
  const out = new Set(answered.filter((other) => other < count));
  if (nearest != null) {
    const { per, closest } = nearest;
    for (let e = 0; e < per; e += 1) {
      const other = closest[index * per + e];
      if (other >= 0) out.add(other);
    }
    for (let slot = 0; slot < closest.length; slot += 1) {
      if (closest[slot] === index) out.add(Math.floor(slot / per));
    }
  }
  out.delete(index);
  return [...out];
}

export function openLinks(
  layout: Layout,
  states: Uint8Array,
  index: number,
  linked: number[],
): number[] {
  const out: number[] = [];
  for (const other of linked) {
    if (states[other] === POINT.gone) continue;
    segment(layout, out, index, other, states[other] === POINT.shown ? 1 : DIMMED);
  }
  return out;
}

/** The zoom (pixels per map unit) at which the links of a memory can be seen, or 0 while its closest ones are not known. */
export function openZoom(
  layout: Layout,
  nearest: Nearest | null,
  index: number,
  fitK: number,
): number {
  if (nearest == null) return 0;
  const { xy } = layout;
  const lengths: number[] = [];
  for (let e = 0; e < nearest.per; e += 1) {
    const other = nearest.closest[index * nearest.per + e];
    if (other < 0) continue;
    lengths.push(Math.hypot(xy[other * 2] - xy[index * 2], xy[other * 2 + 1] - xy[index * 2 + 1]));
  }
  if (lengths.length === 0) return 0;
  const middle = lengths.sort((a, b) => a - b)[lengths.length >> 1];
  return Math.min(fitK * CLOSEST_ZOOM, LINK_PIXELS / Math.max(middle, 1));
}

/** How far the near linked memories reach from the open one on each side, in pixels. */
export type Clear = { left: number; right: number; top: number; bottom: number };

export function clearOf(layout: Layout, camera: Camera, index: number, linked: number[]): Clear {
  const clear = { left: 0, right: 0, top: 0, bottom: 0 };
  const { xy } = layout;
  for (const other of linked) {
    const x = (xy[other * 2] - xy[index * 2]) * camera.k;
    const y = (xy[other * 2 + 1] - xy[index * 2 + 1]) * camera.k;
    if (x * x + y * y > CLEAR_REACH * CLEAR_REACH) continue;
    clear.left = Math.max(clear.left, -x);
    clear.right = Math.max(clear.right, x);
    clear.top = Math.max(clear.top, -y);
    clear.bottom = Math.max(clear.bottom, y);
  }
  return clear;
}

/**
 * How each layer is drawn. The links from far fade as the view comes closer and under those between memories; everything else steps back behind
 * the links of an open memory.
 */
export function strokesFor(
  colours: Colours,
  { zoom, open, focused, near }: { zoom: number; open: boolean; focused: boolean; near: boolean },
): Record<LayerName, Stroke> {
  const far = (near ? 0.3 : 1) * Math.max(0.4, Math.min(1, 1 - (zoom - 4) / 16));
  let quiet = 1;
  if (open) quiet = 0.35;
  else if (focused) quiet = 0.45;
  return {
    projects: { colour: colours.link, alpha: 0.2 * far * quiet, width: 6 },
    themes: { colour: colours.link, alpha: 0.65 * far * quiet, width: 1.25 },
    near: { colour: colours.link, alpha: 0.5 * (open ? 0.35 : 1), width: 1 },
    focus: { colour: colours.ink, alpha: open ? 0.25 : 0.7, width: 1.5 },
    halo: { colour: colours.ground, alpha: 0.8, width: 4.5 },
    open: { colour: colours.ink, alpha: 0.95, width: 2 },
  };
}
