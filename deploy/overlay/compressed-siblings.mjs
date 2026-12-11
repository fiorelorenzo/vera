// LOR-406: the fork's build ships a `.br` and a `.gz` sibling next to every static asset,
// precompressed once at build time (`client/dist/assets/index.*.css.br`, `index.html.gz`, ...)
// rather than recompressed per request. `patch-index.mjs` and `patch-css.mjs` rewrite the
// plain file in place; without this, the server keeps handing a real browser - which
// advertises `Accept-Encoding: br` - the STALE pre-patch bytes forever, while `curl` without
// `--compressed` sees the correctly patched file. Measured 2026-09-18 on this issue's own
// screenshot verification: `uishot` (real Chrome) rendered the untouched upstream teal while
// `curl` on the same URL already showed the patched CSS, because the container served
// `index.*.css.br`, last written by the fork's own build. Node's built-in `node:zlib`
// regenerates both, no dependency - the same reason `patch-index.mjs` stays dependency-free.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";

/** Recompresses `path`'s `.br`/`.gz` siblings from its current (already-patched) contents.
 * Only touches a sibling that already exists: if the build did not precompress this asset,
 * this does not start doing so. */
export function refreshCompressedSiblings(path) {
  const content = readFileSync(path);
  const brPath = `${path}.br`;
  if (existsSync(brPath)) {
    writeFileSync(brPath, brotliCompressSync(content, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY } }));
  }
  const gzPath = `${path}.gz`;
  if (existsSync(gzPath)) {
    writeFileSync(gzPath, gzipSync(content, { level: zlibConstants.Z_BEST_COMPRESSION }));
  }
}
