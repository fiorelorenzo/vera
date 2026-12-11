#!/usr/bin/env node
// LOR-376: rewrites the three brand-bearing tags LibreChat's built `index.html` hardcodes -
// `<title>`, the description meta, the theme-color meta - from a small JSON file
// (`packages/core/brand/render-brand.mjs`'s own `patch-index.json`). Runs inside the overlay
// image's `RUN` step, after the fork's own build has already produced the file, so this never
// touches the fork's source. Dependency-free on purpose: only `node:fs`, no `npm install` step
// of its own inside the image build. Idempotent: it replaces the current attribute value with
// the new one rather than appending, so a re-run of the same layer (or a rebuild that keeps
// this step but reruns it) leaves the file identical to running it once.
//
// The other brand surfaces - the favicon links, the apple-touch-icon link, the manifest's own
// `icons` array - already point at filenames the overlay's `COPY` step overwrites in place
// (`render-brand.mjs`'s own header comment), so this script has exactly three things to do,
// not five.
//
// `refreshCompressedSiblings` (LOR-406) is not optional: the built `index.html.br`/
// `index.html.gz` next to it are what a real browser actually receives (`Accept-Encoding: br`),
// and without this the patch above never reaches one - `docs/overlay.md`'s own screenshot
// verification is what caught it.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { refreshCompressedSiblings } from "./compressed-siblings.mjs";

const ATTR_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const escapeAttr = (text) => text.replace(/[&<">]/g, (c) => ATTR_ESCAPES[c]);

function replaceTitle(html, title) {
  const re = /<title>[\s\S]*?<\/title>/i;
  if (!re.test(html)) throw new Error("patch-index: no <title> element found");
  return html.replace(re, `<title>${escapeAttr(title)}</title>`);
}

/** Finds `<meta ... name="name" ...>` (any attribute order, possibly multi-line, as
 * `client/index.html`'s own description meta is) and replaces its `content="..."` value. */
function replaceMetaContent(html, name, value) {
  const tagRe = new RegExp(`<meta\\b[^>]*\\bname=["']${name}["'][^>]*>`, "is");
  const match = tagRe.exec(html);
  if (!match) throw new Error(`patch-index: no <meta name="${name}"> tag found`);
  const tag = match[0];
  const contentRe = /content\s*=\s*(["'])([\s\S]*?)\1/i;
  if (!contentRe.test(tag)) throw new Error(`patch-index: <meta name="${name}"> has no content attribute`);
  const patchedTag = tag.replace(contentRe, (_whole, quote) => `content=${quote}${escapeAttr(value)}${quote}`);
  return html.slice(0, match.index) + patchedTag + html.slice(match.index + tag.length);
}

/** @param {string} html @param {{title: string, description: string, themeColor: string}} data */
export function patchIndex(html, data) {
  let next = replaceTitle(html, data.title);
  next = replaceMetaContent(next, "description", data.description);
  next = replaceMetaContent(next, "theme-color", data.themeColor);
  return next;
}

function main(argv) {
  const [htmlPath, jsonPath] = argv;
  if (!htmlPath || !jsonPath) {
    throw new Error("usage: patch-index.mjs <index.html> <patch-index.json>");
  }
  const data = JSON.parse(readFileSync(jsonPath, "utf8"));
  const html = readFileSync(htmlPath, "utf8");
  writeFileSync(htmlPath, patchIndex(html, data));
  refreshCompressedSiblings(htmlPath);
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
