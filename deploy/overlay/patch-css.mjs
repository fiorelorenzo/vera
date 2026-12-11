#!/usr/bin/env node
// LOR-406: rewrites the built CSS's tenant-facing accent - `--accent-primary`/`-hover`
// (links, focus rings, gradients) and `--surface-submit`/`-hover` (the send/sign-in button's
// own background) - from `tenant.brand.theme`, once for the light rule and once for dark.
// Runs inside the overlay image's `RUN` step, after the fork's own build has already
// produced the CSS, so this never touches the fork's source (same shape as `patch-index.mjs`).
//
// Spike (2026-09-18, docs/overlay.md): extracted `client/dist/assets/index.*.css` from
// assistant-librechat:c729874f0-homebase.1. LibreChat's theme system compiles to four
// selector blocks - `html{}` (light), `.dark{}`, `.gizmo{}` (a light variant used by the
// "Gizmo" custom-GPT surface), `.gizmo.dark{}` - layered on top of one shared `:root{}` block
// of named scales (`--gray-100`, `--green-500`, ...), all consumed as
// `rgb(var(--x) / <alpha>)`. `.gizmo{}`/`.gizmo.dark{}` never redefine either themed property,
// inheriting `html{}`/`.dark{}` unchanged, so eight values total (2 properties x 2 states x
// base+hover) at fixed selector+property pairs is the whole surface: a targeted regex replace
// is deterministic and safe across all four states. First pass patched only
// `--accent-primary`, which turned out not to be what the "Continue" button reads at all
// (`bg-surface-submit`, aliased to the unrelated `--green-700`/`--green-800` scale, confirmed
// by this issue's own screenshot verification) - the real target is both properties.
//
// A tenant without `brand.theme` (a personal-shape tenant: "the primary stays neutral, the client hues remain
// the only colour signal", `docs/design/brief.md`) writes `patch-css.json` as bare `null`
// (`packages/core/brand/render-brand.mjs`), and this script is a no-op: the fork's own teal
// ships untouched, so a tenant swap never needs a fork commit either way.
//
// `refreshCompressedSiblings` (`./compressed-siblings.mjs`) is not optional: the built
// `index.*.css.br`/`.gz` next to the plain file are what a real browser actually receives.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { refreshCompressedSiblings } from "./compressed-siblings.mjs";

const HEX_RE = /^#([0-9a-fA-F]{6})$/;
const CSS_ENTRY_RE = /^index\..*\.css$/;

function hexToTriple(hex) {
  const match = HEX_RE.exec(hex);
  if (!match) throw new Error(`patch-css: "${hex}" is not a "#rrggbb" colour`);
  const int = Number.parseInt(match[1], 16);
  return `${(int >> 16) & 0xff} ${(int >> 8) & 0xff} ${int & 0xff}`;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replaces `--name:`'s whole value (a literal `R G B` triple, or a `var(--scale-nnn)`
 * alias - `--surface-submit` starts as the latter) inside the one `{selector}{...}` rule in
 * `css`. A lookbehind keeps `.dark` from matching inside the longer compound selector
 * `.gizmo.dark`. Throws if the selector or the property is missing, so an upstream CSS shape
 * change fails the build loudly instead of silently leaving the old colour in place. */
function replaceVar(css, selector, name, hex) {
  const blockRe = new RegExp(`(?<![.\\w-])${escapeRegExp(selector)}\\{([^}]*)\\}`);
  const block = blockRe.exec(css);
  if (!block) throw new Error(`patch-css: no "${selector}{...}" rule found`);
  const propRe = new RegExp(`(--${name}:)[^;}]+`);
  if (!propRe.test(block[1])) {
    throw new Error(`patch-css: no "--${name}" custom property inside "${selector}{...}"`);
  }
  const patchedBody = block[1].replace(propRe, (_whole, prefix) => `${prefix}${hexToTriple(hex)}`);
  const start = block.index + selector.length + 1; // past "selector{"
  return css.slice(0, start) + patchedBody + css.slice(start + block[1].length);
}

// The tenant's one primary colour, applied to every property LibreChat's build uses it for:
// `--accent-primary`/`-hover` (links, focus rings, gradients) and `--surface-submit`/`-hover`
// (the send/sign-in button's own background - `bg-surface-submit`, `client/src/components/
// Auth/Login.tsx`'s submit button, confirmed by computed style during this issue's own
// screenshot verification). Upstream aliases both submit properties to `var(--green-700)`/
// `var(--green-800))` rather than a literal triple, which is why `replaceVar` above replaces
// the whole value rather than assuming a triple.
const THEMED_PROPERTIES = ["accent-primary", "surface-submit"];

/** @param {string} css @param {{accent: string, accentHover: string, dark: {accent: string, accentHover: string}}} theme */
export function patchCss(css, theme) {
  let next = css;
  for (const [selector, pair] of [
    ["html", theme],
    [".dark", theme.dark],
  ]) {
    for (const name of THEMED_PROPERTIES) {
      next = replaceVar(next, selector, name, pair.accent);
      next = replaceVar(next, selector, `${name}-hover`, pair.accentHover);
    }
  }
  return next;
}

/** The built CSS filename is content-hashed (Vite's `[name].[hash].css`); `index.*.css` is
 * the one entry that carries the theme, next to unrelated chunk CSS (e.g. `math-katex.*.css`),
 * read out of the built image at spike time (`docs/overlay.md`). */
export function findCssFile(assetsDir) {
  const matches = readdirSync(assetsDir).filter((name) => CSS_ENTRY_RE.test(name));
  if (matches.length !== 1) {
    throw new Error(`patch-css: expected exactly one "index.*.css" under ${assetsDir}, found ${matches.length}`);
  }
  return join(assetsDir, matches[0]);
}

function main(argv) {
  const [assetsDir, jsonPath] = argv;
  if (!assetsDir || !jsonPath) {
    throw new Error("usage: patch-css.mjs <client/dist/assets> <patch-css.json>");
  }
  const theme = JSON.parse(readFileSync(jsonPath, "utf8"));
  if (theme === null) return; // tenant.brand.theme unset: keep the fork's own colours
  const cssPath = findCssFile(assetsDir);
  const css = readFileSync(cssPath, "utf8");
  writeFileSync(cssPath, patchCss(css, theme));
  refreshCompressedSiblings(cssPath);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
