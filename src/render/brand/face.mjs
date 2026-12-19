// The root voice's face (`docs/decisions.md`, rows of 2026-12-01: "A face for the root voice",
// "Which face, where, and its character" and "The face's proportions", option A2 of the sheet
// `vera-root-voice-face-v2`). The mark family's tile carrying two eyes and the open check as the mouth, in the
// tenant's own palette: this file resolves a named hue against `brand.palette` like `avatar.mjs` does and writes no
// colour of its own.
//
// Two consumers read the same drawing. This module writes the static still of each expression (the render sheets, the
// icons still to be decided, anything outside the head). The head draws the live face from its own copy of the
// geometry, `apps/librechat/client/src/components/Face/faceSpec.js`, which cannot import from here (the fork builds
// from its own directory); `face.test.mjs` fails when the two copies differ by a coordinate.
//
// Nothing in this file reads the filesystem or `sharp`, so `tenant.mjs` can take the expression names from it.

/** The nine expressions, in the order the sheet lists them. What each one means is in `docs/decisions.md`. */
export const FACE_EXPRESSIONS = Object.freeze(["idle", "listening", "thinking", "working", "browsing", "waiting", "done", "sorry", "asleep"]);

const GRID = 64;

/** Every coordinate is on the 64-unit grid of the mark family (`avatar.mjs`). */
export const FACE_GEOMETRY = Object.freeze({
  grid: GRID,
  // The square tile of the sheet (a hair inside the avatar's own, so the ring never clips) and the avatar's disc, for
  // the places the head crops to a circle.
  tile: { x: 0.75, y: 0.75, size: 62.5, rx: 10, ring: 1.5 },
  disc: { cx: 32, cy: 32, r: 29.25, ring: 1.5 },
  // The two eyes, open: a disc each. A2 sits them close together and low, so eyes and mouth weigh the same at 24 px.
  eyes: {
    open: { r: 3.9, left: [24, 23], right: [40, 23] },
    // Closed in a smile (done) and closed asleep: one arc each, drawn as a stroke.
    happy: { left: "M19.91 25.34 Q24 17.93 28.09 25.34", right: "M35.91 25.34 Q40 17.93 44.09 25.34", width: 3.2 },
    asleep: { left: "M19.98 22.41 Q24 26.32 28.02 22.41", right: "M35.98 22.41 Q40 26.32 44.02 22.41", width: 3.2 },
  },
  // Brows appear only when they say something: a lifted pair waits for the person, a slanted pair is sorry.
  brows: {
    raised: { left: "M20.1 15.39 Q24 13.25 27.9 15.28", right: "M36.1 15.39 Q40 13.25 43.9 15.28", width: 2.3 },
    worried: { left: "M20.1 17.27 L27.7 14.19", right: "M36.3 14.19 L43.9 17.27", width: 2.3 },
  },
  // The mouth is the root voice's open check, about 32% of the tile wide, in the lower third. The same stroke, drawn
  // smaller when the face is busy or asleep and larger when it is pleased.
  mouths: {
    rest: { d: "M23.88 39.16 L30 46 L40.08 34.12", width: 4.2 },
    busy: { d: "M26.18 40.68 L30.5 45 L37.7 37.44", width: 4.2 },
    done: { d: "M22.3 38.5 L29.5 47.5 L41.74 33.46", width: 4.2 },
    sorry: { d: "M28.26 44.98 L31.5 47.5 L36.9 42.46", width: 3.78 },
    asleep: { d: "M29.48 45.34 L32 47.5 L35.96 43.54", width: 3.57 },
  },
  // What a face shows beside itself while it works, browses or sleeps. `disc` is the move that keeps it inside the
  // circle of a cropped avatar.
  extras: {
    gear: { disc: "translate(7.1 7.2) scale(0.8)", origin: [53, 11], rings: [{ r: 3.1 }, { r: 4.9, dash: "1.7 2.15" }], width: 1.8 },
    panel: { disc: "translate(-5 0)", rect: { x: 55, y: 20, w: 5, h: 24, rx: 1.5 }, width: 1.4 },
    zz: { disc: "translate(8.1 5.05) scale(0.85)", d: "M47.5 17 h5 l-5 6 h5", width: 1.7 },
    zz2: { disc: "translate(8.25 6.6) scale(0.75)", d: "M55 8.5 h3.4 l-3.4 4 h3.4", width: 1.4 },
  },
  // Where the eyes and the whole face rest in each expression, for a person who asked for less motion (the still is
  // the pose the live movement oscillates around).
  expressions: {
    idle: { eyes: "open", brows: null, mouth: "rest", extra: null, pose: { eyes: [0, 0], face: [0, 0] } },
    listening: { eyes: "open", brows: null, mouth: "rest", extra: null, pose: { eyes: [0, 0], face: [0, 0] } },
    thinking: { eyes: "open", brows: null, mouth: "rest", extra: null, pose: { eyes: [-2, -2.2], face: [0, 0] } },
    working: { eyes: "open", brows: null, mouth: "busy", extra: "gear", pose: { eyes: [0, 2.4], face: [0, 0] } },
    browsing: { eyes: "open", brows: null, mouth: "busy", extra: "panel", pose: { eyes: [3.5, 0], face: [0, 0] } },
    waiting: { eyes: "open", brows: "raised", mouth: "rest", extra: null, pose: { eyes: [0, 0], face: [0, 0] } },
    done: { eyes: "happy", brows: null, mouth: "done", extra: null, pose: { eyes: [0, 0], face: [0, 0] } },
    sorry: { eyes: "open", brows: "worried", mouth: "sorry", extra: null, pose: { eyes: [-1.4, 1.5], face: [0, 1.2] } },
    asleep: { eyes: "asleep", brows: null, mouth: "asleep", extra: "zz", pose: { eyes: [0, 0], face: [0, 0] } },
  },
});

function colorsOf(palette, hue, theme) {
  const entry = palette[hue];
  if (!entry) throw new Error(`face: unknown hue "${hue}" (not in brand.palette)`);
  return theme === "dark" ? entry.dark : entry;
}

const stroke = (d, width, fg) => `<path d="${d}" fill="none" stroke="${fg}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`;
const moved = ([x, y]) => (x === 0 && y === 0 ? "" : ` transform="translate(${x} ${y})"`);

function drawExtra(name, fg, shape) {
  const { extras } = FACE_GEOMETRY;
  const at = (extra, body) => (shape === "disc" ? `<g transform="${extra.disc}">${body}</g>` : body);
  switch (name) {
    case "gear": {
      const { origin: [cx, cy], rings, width } = extras.gear;
      return at(extras.gear, rings.map(({ r, dash }) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${fg}" stroke-width="${width}"${dash ? ` stroke-dasharray="${dash}"` : ""}/>`).join(""));
    }
    case "panel": {
      const { rect, width } = extras.panel;
      return at(extras.panel, `<rect x="${rect.x}" y="${rect.y}" width="${rect.w}" height="${rect.h}" rx="${rect.rx}" fill="none" stroke="${fg}" stroke-width="${width}"/>`);
    }
    case "zz":
      return at(extras.zz, stroke(extras.zz.d, extras.zz.width, fg)) + at(extras.zz2, stroke(extras.zz2.d, extras.zz2.width, fg));
    default:
      return "";
  }
}

function drawFace(palette, hue, expression, theme, shape) {
  const parts = FACE_GEOMETRY.expressions[expression];
  if (!parts) throw new Error(`face: unknown expression "${expression}" (have: ${FACE_EXPRESSIONS.join(", ")})`);
  const { fg, bg, ring } = colorsOf(palette, hue, theme);
  const { tile, disc, eyes, brows, mouths } = FACE_GEOMETRY;
  const base =
    shape === "bare"
      ? ""
      : shape === "disc"
        ? `<circle cx="${disc.cx}" cy="${disc.cy}" r="${disc.r}" fill="${bg}" stroke="${ring}" stroke-width="${disc.ring}"/>`
        : `<rect x="${tile.x}" y="${tile.y}" width="${tile.size}" height="${tile.size}" rx="${tile.rx}" fill="${bg}" stroke="${ring}" stroke-width="${tile.ring}"/>`;
  const eye =
    parts.eyes === "open"
      ? [eyes.open.left, eyes.open.right].map(([cx, cy]) => `<circle cx="${cx}" cy="${cy}" r="${eyes.open.r}" fill="${fg}"/>`).join("")
      : stroke(eyes[parts.eyes].left, eyes[parts.eyes].width, fg) + stroke(eyes[parts.eyes].right, eyes[parts.eyes].width, fg);
  const brow = parts.brows === null ? "" : stroke(brows[parts.brows].left, brows[parts.brows].width, fg) + stroke(brows[parts.brows].right, brows[parts.brows].width, fg);
  const mouth = stroke(mouths[parts.mouth].d, mouths[parts.mouth].width, fg);
  const face = `<g${moved(parts.pose.face)}>${brow}<g${moved(parts.pose.eyes)}>${eye}</g>${mouth}</g>`;
  return { bg, content: `${base}${face}${drawExtra(parts.extra, fg, shape === "bare" ? "square" : shape)}` };
}

/**
 * One expression of the face as a still: the pose the live face rests in, with no movement. `shape: "disc"` is the
 * circle LibreChat crops a voice's avatar to; `"square"` is the tile of the PWA set; `"bare"` is the face with no tile
 * and no ring (the maskable icon's content).
 *
 * @param {Record<string, {fg: string, bg: string, ring: string, dark: {fg: string, bg: string, ring: string}}>} palette
 * @param {string} hue - a key of `palette`
 * @param {{expression?: string, theme?: "light" | "dark", shape?: "square" | "disc" | "bare"}} [options]
 * @returns {string} an SVG document, viewBox `0 0 64 64`
 */
export function renderFaceSvg(palette, hue, { expression = "idle", theme = "light", shape = "square" } = {}) {
  const { content } = drawFace(palette, hue, expression, theme, shape);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${GRID} ${GRID}" width="${GRID}" height="${GRID}">${content}</svg>`;
}

/** The Android maskable icon: the bare face scaled into the 80% safe zone, centred on the hue's `bg` filling the whole square. */
export function renderFaceMaskableSvg(palette, hue, { expression = "idle", theme = "light", size = 512, safeRatio = 0.8 } = {}) {
  const { bg, content } = drawFace(palette, hue, expression, theme, "bare");
  const scale = Math.round(((size * safeRatio) / GRID) * 1e4) / 1e4;
  const offset = Math.round(((size - size * safeRatio) / 2) * 1e4) / 1e4;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}"><rect width="${size}" height="${size}" fill="${bg}"/><g transform="translate(${offset} ${offset}) scale(${scale})">${content}</g></svg>`;
}
