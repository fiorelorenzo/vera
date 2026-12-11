import { touchesAny } from './layout';
import type { Camera, LabelBox } from './layout';
import { GREY, SERIES } from './scene';
import type { Scene, SceneNode } from './scene';

/** The colours of the theme in force, read from the tokens the page is styled with (`style.css`): a triplet `r g b` each, so any alpha can be asked of it. */
export type Palette = {
  series: string[];
  grey: string;
  text: string;
  textSecondary: string;
  surface: string;
  line: string;
  font: string;
};

/** Reads the palette from `el`'s computed style. Called again when the theme changes (the class on the root), never per frame. */
export function readPalette(el: Element): Palette {
  const style = getComputedStyle(el);
  const token = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  return {
    series: Array.from({ length: SERIES }, (_, at) => token(`--series-${at + 1}`, '89 89 89')),
    grey: token('--border-heavy', '153 150 150'),
    text: token('--text-primary', '33 33 33'),
    textSecondary: token('--text-secondary', '66 66 66'),
    surface: token('--surface-primary', '255 255 255'),
    line: token('--text-tertiary', '89 89 89'),
    font: style.fontFamily || 'Inter, system-ui, sans-serif',
  };
}

const paint = (triplet: string, alpha = 1) => `rgb(${triplet} / ${alpha})`;
const colourOf = (palette: Palette, node: SceneNode) =>
  node.colour === GREY ? palette.grey : palette.series[node.colour % SERIES];

export type DrawState = {
  /** The node under the pointer. */
  hover: string | null;
  /** The node the keyboard is on. */
  focus: string | null;
  /** The memory whose detail is open. */
  selected: string | null;
  /** 0 to 1: how much of the scene is drawn, for the change of level. */
  alpha: number;
};

const widths = new Map<string, number>();

/** The width of `value` in `font`, remembered: a label is measured once, not once a frame. */
function widthOf(ctx: CanvasRenderingContext2D, font: string, value: string): number {
  const key = `${font}|${value}`;
  let width = widths.get(key);
  if (width === undefined) {
    ctx.font = font;
    width = ctx.measureText(value).width;
    if (widths.size > 4000) {
      widths.clear();
    }
    widths.set(key, width);
  }
  return width;
}

/** How many memories are named on the map at once (and fit): the newest first. */
const MEMORY_LABELS = 12;

type Candidate = { box: LabelBox; draw: () => void };

/** What a frame needs to know about the view: its size in CSS pixels and the camera. */
export type View = { width: number; height: number; camera: Camera };

/**
 * Draws one frame: links, nodes, then as many labels as fit without touching each other, the most important first. Only what is in view is drawn,
 * and the scene never holds more than a few hundred nodes, so a frame is a few hundred cheap shapes.
 */
export function drawScene(
  ctx: CanvasRenderingContext2D,
  scene: Scene,
  view: View,
  state: DrawState,
  palette: Palette,
  order: readonly number[],
): number {
  const { width, height, camera } = view;
  const { nodes } = scene;
  ctx.clearRect(0, 0, width, height);
  ctx.globalAlpha = state.alpha;
  const visible = (node: SceneNode, extra = 0) => {
    const sx = camera.x + node.x * camera.k;
    const sy = camera.y + node.y * camera.k;
    const r = node.r * camera.k + extra;
    return sx + r >= 0 && sx - r <= width && sy + r >= 0 && sy - r <= height;
  };

  ctx.lineCap = 'round';
  for (const edge of scene.edges) {
    const a = nodes[edge.a];
    const b = nodes[edge.b];
    if (!visible(a, 40) && !visible(b, 40)) continue;
    const touched = a.key === state.hover || b.key === state.hover;
    const quietLink = scene.level === 'memories';
    const resting = quietLink ? 0.16 : 0.32;
    ctx.strokeStyle = paint(palette.line, touched ? 0.7 : resting);
    ctx.lineWidth = quietLink ? 1 : Math.min(1 + Math.log1p(edge.weight) * 0.55, 5);
    ctx.beginPath();
    ctx.moveTo(camera.x + a.x * camera.k, camera.y + a.y * camera.k);
    ctx.lineTo(camera.x + b.x * camera.k, camera.y + b.y * camera.k);
    ctx.stroke();
  }

  let drawn = 0;
  for (const node of nodes) {
    if (!visible(node)) continue;
    drawn += 1;
    const sx = camera.x + node.x * camera.k;
    const sy = camera.y + node.y * camera.k;
    const r = Math.max(node.r * camera.k, 2.5);
    const colour = colourOf(palette, node);
    const hot = node.key === state.hover;
    if (node.kind === 'theme') {
      ctx.fillStyle = paint(colour, hot ? 0.2 : 0.11);
      ctx.strokeStyle = paint(colour, 1);
      ctx.lineWidth = hot ? 3 : 1.5;
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else if (node.kind === 'memory') {
      const alpha = 1 - 0.6 * (node.age ?? 0);
      ctx.fillStyle = paint(colour, alpha);
      ctx.strokeStyle = paint(colour, Math.max(alpha, 0.5));
      ctx.lineWidth = 2;
      ctx.beginPath();
      if (node.memoryType === 'experience') {
        ctx.rect(sx - r, sy - r, r * 2, r * 2);
      } else {
        ctx.arc(sx, sy, r, 0, Math.PI * 2);
      }
      if (node.memoryType === 'observation') {
        ctx.save();
        ctx.fillStyle = paint(palette.surface, 1);
        ctx.fill();
        ctx.restore();
      } else {
        ctx.fill();
      }
      ctx.stroke();
    } else {
      const centre = node.kind === 'centre';
      ctx.fillStyle = paint(colour, centre ? 0.28 : 0.22 + (hot ? 0.18 : 0));
      ctx.strokeStyle = paint(colour, 1);
      ctx.lineWidth = centre ? 2.5 : 1.5 + (hot ? 1.5 : 0);
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    if (node.key === state.selected) {
      ctx.strokeStyle = paint(palette.text, 1);
      ctx.lineWidth = 2;
      ctx.strokeRect(sx - r - 4, sy - r - 4, (r + 4) * 2, (r + 4) * 2);
    }
    if (node.key === state.focus) {
      ctx.strokeStyle = paint(palette.text, 1);
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.arc(sx, sy, r + 5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  const strong = `600 14px ${palette.font}`;
  const body = `500 12px ${palette.font}`;
  const small = `400 12px ${palette.font}`;
  const ink = paint(palette.text, 1);
  const quiet = paint(palette.textSecondary, 1);
  const sequence = [...order];
  for (const key of [state.focus, state.hover]) {
    const at = nodes.findIndex((node) => node.key === key);
    if (at >= 0) {
      sequence.splice(sequence.indexOf(at), 1);
      sequence.unshift(at);
    }
  }

  /** One line of text anchored at `(x, y)` (`align` says which side of it the text grows to): its box and how to draw it. */
  const line = (
    id: string,
    value: string,
    font: string,
    x: number,
    y: number,
    fill: string,
    align: CanvasTextAlign,
  ): Candidate & { w: number } => {
    const w = widthOf(ctx, font, value);
    let left = x;
    if (align === 'center') left = x - w / 2;
    if (align === 'right') left = x - w;
    return {
      w,
      box: { id, x: left, y: y - 8, w, h: 16 },
      draw: () => {
        ctx.font = font;
        ctx.textAlign = align;
        ctx.textBaseline = 'middle';
        ctx.lineWidth = 3;
        ctx.lineJoin = 'round';
        ctx.strokeStyle = paint(palette.surface, 0.85);
        ctx.strokeText(value, x, y);
        ctx.fillStyle = fill;
        ctx.fillText(value, x, y);
      },
    };
  };

  /** Where a label of this node may go, best place first; the first that touches no kept label is the one drawn. */
  const placesOf = (node: SceneNode, sx: number, sy: number, r: number): Candidate[] => {
    const id = node.key;
    if (node.kind === 'theme') {
      /** Inside the island or not at all: a name hung outside a small island lands on its neighbours, and the list and the tooltip have it. */
      const chord = r * 1.7;
      const name = line(id, node.label, strong, sx, sy - (node.sub ? 8 : 0), ink, 'center');
      const sub = node.sub ? line(id, node.sub, small, sx, sy + 9, quiet, 'center') : null;
      const places: Candidate[] = [];
      if (name.w <= chord && (sub == null || sub.w <= chord)) {
        const wide = Math.max(name.w, sub?.w ?? 0);
        places.push({
          box: { id, x: sx - wide / 2, y: name.box.y, w: wide, h: sub ? 34 : 16 },
          draw: () => {
            name.draw();
            sub?.draw();
          },
        });
      }
      if (name.w <= chord) {
        places.push(line(id, node.label, strong, sx, sy, ink, 'center'));
      }
      return places;
    }
    if (node.kind === 'centre') {
      return [line(id, node.label, strong, sx, sy + r + 14, ink, 'center')];
    }
    if (node.kind === 'entity') {
      return [
        line(id, node.label, body, sx + r + 6, sy, ink, 'left'),
        line(id, node.label, body, sx, sy + r + 10, ink, 'center'),
      ];
    }
    const outward = line(
      id,
      node.label,
      small,
      sx + (node.x >= 0 ? r + 6 : -r - 6),
      sy,
      ink,
      node.x >= 0 ? 'left' : 'right',
    );
    const inward = line(
      id,
      node.label,
      small,
      sx + (node.x >= 0 ? -r - 6 : r + 6),
      sy,
      ink,
      node.x >= 0 ? 'right' : 'left',
    );
    return [outward, inward];
  };

  const kept: LabelBox[] = [];
  const draws: (() => void)[] = [];
  let wordy = 0;
  for (const at of sequence) {
    const node = nodes[at];
    if (!visible(node)) continue;
    const sx = camera.x + node.x * camera.k;
    const sy = camera.y + node.y * camera.k;
    const r = Math.max(node.r * camera.k, 2.5);
    const asked = node.key === state.hover || node.key === state.focus;
    /** Memories say their words only for the newest few: the rest would bury the dots, and each has its words on hover and in the list. */
    if (node.kind === 'memory' && !asked && (r < 4 || wordy >= MEMORY_LABELS)) continue;
    const place = placesOf(node, sx, sy, r).find(
      (one) => one.box.x + one.box.w >= 0 && one.box.x <= width && !touchesAny(kept, one.box),
    );
    if (place != null) {
      if (node.kind === 'memory') wordy += 1;
      kept.push(place.box);
      draws.push(place.draw);
    }
  }
  for (const run of draws) run();
  ctx.globalAlpha = 1;
  return drawn;
}

/** The node under a screen point, the one drawn on top (the last), or null. A small node still gets a 10 px target. */
export function hitTest(scene: Scene, camera: Camera, px: number, py: number): SceneNode | null {
  let found: SceneNode | null = null;
  for (const node of scene.nodes) {
    const sx = camera.x + node.x * camera.k;
    const sy = camera.y + node.y * camera.k;
    const r = Math.max(node.r * camera.k, 10);
    if ((px - sx) ** 2 + (py - sy) ** 2 <= r * r) {
      if (found == null || node.r <= found.r) {
        found = node;
      }
    }
  }
  return found;
}
