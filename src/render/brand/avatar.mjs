// The mark generator: one construction for every voice and for the tenant's own
// mark, so a new voice gets an avatar from the tenant file and no designer
// (`docs/develop/decisions.md`, row of 2026-09-17, construction B). A
// spec is `{ kind: "glyph" | "logo" | "initial", glyph?, logo?, letter?, hue }` (the shape
// `src/tenant/tenant.mjs` validates for `brand.mark` and `voices[].avatar`, plus `letter`
// and the loaded logo markup/raster that `render-avatars.mjs` attaches before calling in
// here); `palette` is the tenant's own `brand.palette`, resolved by `spec.hue`. Nothing in
// this file reads the filesystem or a raw hex: every colour comes from `palette`.
import sharp from "sharp";

const GRID = 64;
// The mark's tile fills the whole grid and has no ring; its corners are the only shape it has.
const TILE_RX = 14;
// Vera's V, one open stroke with the right arm taller, and the size it is drawn at on a tile.
const CHECK_PATH = "M17 20 L30.5 46 L47 16";
const CHECK_WIDTH = 8.4;
const CHECK_SCALE = 0.86;
const RING_WIDTH = 1.5;
// The 40-of-64 safe zone a logo or a letter is fitted into, centred (`docs/develop/decisions.md`):
// inset 12 on every side of the 64 grid.
const SAFE = { x: 12, y: 12, w: 40, h: 40 };
// The disc variant: LibreChat crops every agent avatar to a circle, so the tile the
// picker and the chat bubble actually show is a disc, and a square logo fits a circle of radius
// 30 up to a 44-of-64 box (44/2 * sqrt(2) = 31.1, inside the ring at 29.25). The square stays for
// the PWA icon set and mark.svg, on the full tile.
const DISC = { cx: 32, cy: 32, r: 30 };
const DISC_SAFE = { x: 10, y: 10, w: 44, h: 44 };
const MASKABLE_SIZE = 512;
// A maskable PWA icon must keep its content inside an 80%-diameter circle, since the OS may
// crop the full-bleed square into any shape (https://www.w3.org/TR/appmanifest/#icon-masks).
const MASKABLE_SAFE_RATIO = 0.8;

// SVG author tooling and diffs both prefer a short decimal to a float's full binary noise
// (`(512-409.6)/2` is `51.19999999999999` before this).
function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function resolveColors(hue, palette, theme) {
  const entry = palette[hue];
  if (!entry) throw new Error(`avatar: unknown hue "${hue}" (not in brand.palette)`);
  return theme === "dark" ? entry.dark : entry;
}

/** The `check` glyph: the V, scaled about the centre of the grid. */
function drawCheck(fg) {
  return `<path d="${CHECK_PATH}" fill="none" stroke="${fg}" stroke-width="${CHECK_WIDTH}" stroke-linecap="round" stroke-linejoin="round" transform="translate(32 32) scale(${CHECK_SCALE}) translate(-32 -32)"/>`;
}

function drawInitial(letter, fg) {
  const escaped = String(letter).replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return `<text x="32" y="33" text-anchor="middle" dominant-baseline="central" font-family="Inter, sans-serif" font-weight="600" font-size="30" fill="${fg}">${escaped}</text>`;
}

/** Centres a `vw x vh` box (from the logo's own viewBox) inside `box`, preserving aspect. */
function fitTransform([minX, minY, vw, vh], box) {
  const scale = Math.min(box.w / vw, box.h / vh);
  const tx = box.x + (box.w - vw * scale) / 2 - minX * scale;
  const ty = box.y + (box.h - vh * scale) / 2 - minY * scale;
  return { scale: round4(scale), tx: round4(tx), ty: round4(ty) };
}

function drawLogo(spec, box) {
  if (spec.raster) {
    const { dataUri, width, height } = spec.raster;
    const { scale, tx, ty } = fitTransform([0, 0, width, height], box);
    return `<image href="${dataUri}" x="${tx}" y="${ty}" width="${width * scale}" height="${height * scale}"/>`;
  }
  const { scale, tx, ty } = fitTransform(spec.logoViewBox, box);
  return `<g transform="translate(${tx} ${ty}) scale(${scale})">${spec.logoMarkup}</g>`;
}

/** The glyph/logo/initial content only, in the 64-unit coordinate space, no background. */
function drawContent(spec, fg, safe = SAFE) {
  if (spec.kind === "logo") return drawLogo(spec, safe);
  if (spec.kind === "initial") return drawInitial(spec.letter, fg);
  // kind === "glyph"
  if (spec.glyph === "check") return drawCheck(fg);
  return drawInitial(spec.letter, fg);
}

/**
 * One voice's (or the tenant's own) mark on its tile: a ringed disc for a voice's avatar, a plain
 * rounded square for `mark.svg` and the PWA/favicon sizes, a square with no corners for the
 * apple-touch icon (iOS rounds it itself and paints a transparent corner black).
 *
 * @param {{kind: string, glyph?: string, logo?: string, letter?: string, hue: string, logoMarkup?: string, logoViewBox?: number[], raster?: {dataUri: string, width: number, height: number}}} spec
 * @param {Record<string, {fg: string, bg: string, ring: string, dark: {fg: string, bg: string, ring: string}}>} palette
 * @param {{theme?: "light" | "dark", shape?: "square" | "disc" | "bleed"}} [options] - `disc` for what
 *   LibreChat shows (it crops avatars to a circle); `square` (default) for the PWA and the mark.
 * @returns {string} an SVG document, viewBox `0 0 64 64`.
 */
export function renderAvatarSvg(spec, palette, { theme = "light", shape = "square" } = {}) {
  const colors = resolveColors(spec.hue, palette, theme);
  const tile =
    shape === "disc"
      ? `<circle cx="${DISC.cx}" cy="${DISC.cy}" r="${DISC.r - RING_WIDTH / 2}" fill="${colors.bg}" stroke="${colors.ring}" stroke-width="${RING_WIDTH}"/>`
      : `<rect width="${GRID}" height="${GRID}"${shape === "bleed" ? "" : ` rx="${TILE_RX}"`} fill="${colors.bg}"/>`;
  const content = drawContent(spec, colors.fg, shape === "disc" ? DISC_SAFE : SAFE);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${GRID} ${GRID}" width="${GRID}" height="${GRID}">${tile}${content}</svg>`;
}

/**
 * The maskable PWA icon: full-bleed background (no rounding, no ring — an OS mask may crop
 * either away) with the mark scaled into the 80% safe zone.
 *
 * @param {Parameters<typeof renderAvatarSvg>[0]} spec
 * @param {Parameters<typeof renderAvatarSvg>[1]} palette
 * @param {Parameters<typeof renderAvatarSvg>[2]} [options]
 */
export function renderMaskableSvg(spec, palette, { theme = "light" } = {}) {
  const colors = resolveColors(spec.hue, palette, theme);
  const safePx = MASKABLE_SIZE * MASKABLE_SAFE_RATIO;
  const scale = round4(safePx / GRID);
  const offset = round4((MASKABLE_SIZE - safePx) / 2);
  const content = drawContent(spec, colors.fg);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${MASKABLE_SIZE} ${MASKABLE_SIZE}" width="${MASKABLE_SIZE}" height="${MASKABLE_SIZE}">` +
    `<rect width="${MASKABLE_SIZE}" height="${MASKABLE_SIZE}" fill="${colors.bg}"/>` +
    `<g transform="translate(${offset} ${offset}) scale(${scale})">${content}</g>` +
    `</svg>`
  );
}

/**
 * The push-notification badge: the mark's content only, transparent background, no tile.
 * Android replaces every opaque pixel with white and discards colour entirely when it draws
 * this as the status-bar icon, which is the one consumer this exists for; white-on-transparent
 * is also what renders correctly on the platforms that show the image as supplied instead of
 * masking it (`sw/tenant-push.js`'s `badge` field, never the manifest's own `icons`, which
 * still needs the full-colour tile from `renderAvatarSvg`).
 *
 * @param {Parameters<typeof renderAvatarSvg>[0]} spec
 * @returns {string} an SVG document, viewBox `0 0 64 64`, transparent background.
 */
export function renderBadgeSvg(spec) {
  const content = drawContent(spec, "#ffffff");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${GRID} ${GRID}" width="${GRID}" height="${GRID}">${content}</svg>`;
}

/**
 * Rasterises an SVG document to a square PNG of `size`x`size`, with `sharp`.
 *
 * @param {string} svg
 * @param {number} size
 * @returns {Promise<Buffer>}
 */
export async function renderAvatarPng(svg, size) {
  return sharp(Buffer.from(svg)).resize(size, size).png().toBuffer();
}
