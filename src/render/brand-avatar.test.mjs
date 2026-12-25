// Flat, alongside every other test in this package (`packages/core/*.test.mjs`): the root
// `test` script globs one level under `packages/`, so a test file nested in `brand/` never
// runs. The source it exercises lives in `brand/` regardless (`src/render/brand/avatar.mjs`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderAvatarSvg, renderMaskableSvg } from "./brand/avatar.mjs";

const PALETTE = {
  homebase: {
    fg: "#1f2328",
    bg: "#eaeef2",
    ring: "#1f2328",
    dark: { fg: "#e6edf3", bg: "#2d333b", ring: "#e6edf3" },
  },
};

test("a check glyph draws the right-arm-taller V on the tinted tile, with no ring", () => {
  const svg = renderAvatarSvg({ kind: "glyph", glyph: "check", hue: "homebase" }, PALETTE);
  assert.match(svg, /viewBox="0 0 64 64"/);
  // The tile: the whole grid, rounded, filled with the hue's light `bg`.
  assert.match(svg, /<rect width="64" height="64" rx="14" fill="#eaeef2"\/>/);
  // The V: left arm to (30.5,46), then a taller right arm up to (47,16).
  assert.match(svg, /M17 20 L30\.5 46 L47 16/);
  assert.match(svg, /stroke="#1f2328"/);
});

test("dark theme resolves the hue's dark colours instead of light", () => {
  const svg = renderAvatarSvg({ kind: "glyph", glyph: "check", hue: "homebase" }, PALETTE, { theme: "dark" });
  assert.match(svg, /fill="#2d333b"/);
  assert.match(svg, /stroke="#e6edf3"/);
  assert.doesNotMatch(svg, /#eaeef2/);
});

test("the initial fallback draws the given letter in the resolved ink", () => {
  const svg = renderAvatarSvg({ kind: "initial", hue: "homebase", letter: "S" }, PALETTE);
  assert.match(svg, />S<\/text>/);
  assert.match(svg, /font-weight="600"/);
});

test("a glyph kind with an unknown glyph name falls back to drawing the initial", () => {
  const svg = renderAvatarSvg({ kind: "glyph", glyph: "initial", hue: "homebase", letter: "A" }, PALETTE);
  assert.match(svg, />A<\/text>/);
});

test("a logo is centred and scaled to fit the 40-of-64 safe zone, preserving aspect ratio", () => {
  // A 45x32 logo (an indigo client logo's aspect ratio) must not distort: the limiting dimension
  // is height (32 -> 40 would need scale 1.25, but width 45 -> 40 only allows 0.888..).
  const spec = {
    kind: "logo",
    hue: "homebase",
    logoMarkup: '<path d="M0 0"/>',
    logoViewBox: [0, 0, 45, 32],
  };
  const svg = renderAvatarSvg(spec, PALETTE);
  const round4 = (n) => Math.round(n * 10000) / 10000;
  const rawScale = 40 / 45;
  assert.match(svg, new RegExp(`scale\\(${round4(rawScale)}\\)`));
  // Centred vertically within the 40-tall safe zone at that scale (matching the source's own
  // order: round tx/ty from the full-precision scale, not from the already-rounded one).
  const drawnHeight = 32 * rawScale;
  const expectedTy = round4(12 + (40 - drawnHeight) / 2);
  assert.match(svg, new RegExp(`translate\\(\\S+ ${expectedTy}\\)`));
});

test("a raster logo is embedded as an <image>, sized from its own pixel dimensions", () => {
  const spec = { kind: "logo", hue: "homebase", raster: { dataUri: "data:image/png;base64,AAAA", width: 100, height: 100 } };
  const svg = renderAvatarSvg(spec, PALETTE);
  assert.match(svg, /<image href="data:image\/png;base64,AAAA"/);
  assert.match(svg, /width="40" height="40"/);
});

test("an unknown hue throws rather than silently drawing without colour", () => {
  assert.throws(() => renderAvatarSvg({ kind: "glyph", glyph: "check", hue: "not-a-hue" }, PALETTE), /unknown hue/);
});

test("the maskable icon is full-bleed with no rounding, and scales content into an 80% safe zone", () => {
  const svg = renderMaskableSvg({ kind: "glyph", glyph: "check", hue: "homebase" }, PALETTE);
  assert.match(svg, /viewBox="0 0 512 512"/);
  // Full-bleed background rect, no rx.
  assert.match(svg, /<rect width="512" height="512" fill="#eaeef2"\/>/);
  assert.doesNotMatch(svg, /rx="/);
  // 80% of 512 = 409.6, scale from the 64-unit content space is 409.6/64 = 6.4, centred with
  // an offset of (512-409.6)/2 = 51.2 on each axis.
  assert.match(svg, /translate\(51\.2 51\.2\) scale\(6\.4\)/);
});

test("the disc shape draws a ringed circle with the logo fitted into the wider 44-of-64 box", () => {
  const palette = { g: { fg: "#111111", bg: "#eeeeee", ring: "#111111", dark: { fg: "#eeeeee", bg: "#111111", ring: "#eeeeee" } } };
  const spec = { kind: "logo", hue: "g", logoMarkup: '<rect width="10" height="10"/>', logoViewBox: [0, 0, 10, 10] };
  const disc = renderAvatarSvg(spec, palette, { shape: "disc" });
  assert.match(disc, /<circle cx="32" cy="32" r="29\.25"/);
  assert.doesNotMatch(disc, /<rect width="64"/);
  assert.match(disc, /scale\(4\.4\)/);
  const square = renderAvatarSvg(spec, palette);
  // The mark's tile fills the grid with no ring.
  assert.match(square, /<rect width="64" height="64" rx="14" fill="#eeeeee"\/>/);
  assert.match(square, /scale\(4\)/);
});
