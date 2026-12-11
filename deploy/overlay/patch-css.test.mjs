// LOR-406: exercises `patch-css.mjs` against a fixture shaped like the real built CSS
// (`html{}`, `.dark{}`, `.gizmo{}`, `.gizmo.dark{}`, `docs/overlay.md`'s spike), not the
// megabyte-sized real one, so a plausible bug (wrong selector boundary, wrong triple, wrong
// file picked) fails fast without a docker pull.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findCssFile, patchCss } from "./patch-css.mjs";

// `--surface-submit`/`-hover` start as `var(--green-700)`/`var(--green-800)` aliases, not a
// literal triple, exactly like the real built CSS - the case the first (wrong) version of
// this script missed, patching only `--accent-primary`, which the "Continue" button never
// reads. `.gizmo.dark{}`'s own `--accent-primary` stand-in exists only to prove the `.dark`
// selector match does not also fire inside the longer compound selector that contains it.
const FIXTURE_CSS =
  "html{--gray-100:236 236 236;--accent-primary:18 110 107;--accent-primary-hover:10 79 83;--surface-submit:var(--green-700);--surface-submit-hover:var(--green-800);--surface-primary:255 255 255}" +
  ".dark{--accent-primary:65 167 157;--accent-primary-hover:109 200 185;--surface-submit:var(--green-700);--surface-submit-hover:var(--green-800);--surface-primary:13 13 13}" +
  ".gizmo{--surface-primary:255 255 255}" +
  ".gizmo.dark{--accent-primary:1 2 3;--surface-primary:13 13 13}";

const THEME = {
  accent: "#ff5500",
  accentHover: "#cc4400",
  dark: { accent: "#00ffaa", accentHover: "#00cc88" },
};

test("patchCss rewrites html{}'s and .dark{}'s own accent-primary and surface-submit pairs", () => {
  const patched = patchCss(FIXTURE_CSS, THEME);
  assert.match(
    patched,
    /html\{[^}]*--accent-primary:255 85 0;--accent-primary-hover:204 68 0;--surface-submit:255 85 0;--surface-submit-hover:204 68 0/,
  );
  assert.match(
    patched,
    /(?<!gizmo)\.dark\{[^}]*--accent-primary:0 255 170;--accent-primary-hover:0 204 136;--surface-submit:0 255 170;--surface-submit-hover:0 204 136/,
  );
  // `.gizmo.dark{}`'s own decoy value must survive untouched: the `.dark` match must not have
  // reached inside the longer compound selector.
  assert.match(patched, /\.gizmo\.dark\{--accent-primary:1 2 3/);
  // Nothing else in the fixture moves.
  assert.match(patched, /--gray-100:236 236 236/);
  assert.match(patched, /--surface-primary:255 255 255/);
});

test("patchCss throws when a theme rule is missing (an upstream CSS shape change)", () => {
  const cssWithoutDark = "html{--accent-primary:18 110 107;--accent-primary-hover:10 79 83;--surface-submit:var(--green-700);--surface-submit-hover:var(--green-800)}";
  assert.throws(() => patchCss(cssWithoutDark, THEME), /no "\.dark\{\.\.\.\}" rule found/);
});

test("patchCss throws when a target property itself is missing", () => {
  const cssWithoutSurfaceSubmit = "html{--accent-primary:18 110 107;--accent-primary-hover:10 79 83}.dark{--accent-primary:65 167 157;--accent-primary-hover:109 200 185}";
  assert.throws(() => patchCss(cssWithoutSurfaceSubmit, THEME), /no "--surface-submit" custom property/);
});

test("findCssFile picks the one index.*.css next to unrelated chunk CSS", () => {
  const dir = mkdtempSync(join(tmpdir(), "patch-css-test-"));
  try {
    writeFileSync(join(dir, "index.nRF5BzZK.css"), FIXTURE_CSS);
    writeFileSync(join(dir, "math-katex.uZ8_QngQ.css"), "body{color:red}");
    assert.equal(findCssFile(dir), join(dir, "index.nRF5BzZK.css"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findCssFile throws when no index.*.css exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "patch-css-test-"));
  try {
    writeFileSync(join(dir, "math-katex.uZ8_QngQ.css"), "body{color:red}");
    assert.throws(() => findCssFile(dir), /expected exactly one "index\.\*\.css"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a null theme (tenant.brand.theme unset) is a no-op end to end via main()'s CLI path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "patch-css-test-"));
  try {
    const assetsDir = join(dir, "assets");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(assetsDir);
    const cssPath = join(assetsDir, "index.nRF5BzZK.css");
    writeFileSync(cssPath, FIXTURE_CSS);
    const jsonPath = join(dir, "patch-css.json");
    writeFileSync(jsonPath, "null\n");

    const { spawnSync } = await import("node:child_process");
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "patch-css.mjs"), assetsDir, jsonPath], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(cssPath, "utf8"), FIXTURE_CSS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a set theme patches both properties and refreshes stale .br/.gz siblings (the real bug this spike found: a real browser reads the precompressed file, not the plain one)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "patch-css-test-"));
  try {
    const assetsDir = join(dir, "assets");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(assetsDir);
    const cssPath = join(assetsDir, "index.nRF5BzZK.css");
    writeFileSync(cssPath, FIXTURE_CSS);
    writeFileSync(`${cssPath}.br`, "stale brotli bytes from the fork's own build");
    writeFileSync(`${cssPath}.gz`, "stale gzip bytes from the fork's own build");
    const jsonPath = join(dir, "patch-css.json");
    writeFileSync(jsonPath, `${JSON.stringify(THEME)}\n`);

    const { spawnSync } = await import("node:child_process");
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "patch-css.mjs"), assetsDir, jsonPath], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);

    const { brotliDecompressSync, gunzipSync } = await import("node:zlib");
    const patched = readFileSync(cssPath, "utf8");
    assert.match(patched, /html\{[^}]*--accent-primary:255 85 0/);
    assert.match(patched, /html\{[^}]*--surface-submit:255 85 0/);
    assert.equal(brotliDecompressSync(readFileSync(`${cssPath}.br`)).toString("utf8"), patched);
    assert.equal(gunzipSync(readFileSync(`${cssPath}.gz`)).toString("utf8"), patched);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
