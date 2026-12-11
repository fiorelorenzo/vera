// LOR-406: a plausible bug here (skip a sibling, compress the wrong bytes, create a sibling
// that never existed) ships stale bytes to any real browser silently, so it earns direct
// coverage rather than trusting `patch-css.test.mjs`'s end-to-end run alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshCompressedSiblings } from "./compressed-siblings.mjs";

test("refreshCompressedSiblings recompresses existing .br and .gz siblings from the current file", () => {
  const dir = mkdtempSync(join(tmpdir(), "compressed-siblings-test-"));
  try {
    const path = join(dir, "index.abc123.css");
    writeFileSync(path, "html{--accent-primary:1 2 3}");
    writeFileSync(`${path}.br`, "stale brotli bytes");
    writeFileSync(`${path}.gz`, "stale gzip bytes");

    refreshCompressedSiblings(path);

    assert.equal(brotliDecompressSync(readFileSync(`${path}.br`)).toString("utf8"), "html{--accent-primary:1 2 3}");
    assert.equal(gunzipSync(readFileSync(`${path}.gz`)).toString("utf8"), "html{--accent-primary:1 2 3}");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refreshCompressedSiblings never creates a sibling the build did not already ship", () => {
  const dir = mkdtempSync(join(tmpdir(), "compressed-siblings-test-"));
  try {
    const path = join(dir, "math-katex.xyz.css");
    writeFileSync(path, "body{color:red}");

    refreshCompressedSiblings(path);

    assert.equal(existsSync(`${path}.br`), false);
    assert.equal(existsSync(`${path}.gz`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
