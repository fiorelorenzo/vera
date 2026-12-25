// Flat, alongside every other test in this package: see the header comment in
// `brand-avatar.test.mjs`. The source lives in `src/render/brand/render-avatars.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { readFileSync } from "node:fs";
import { renderAvatars } from "./brand/render-avatars.mjs";
import { renderFaceSvg } from "./brand/face.mjs";

const PALETTE = {
  homebase: {
    fg: "#1f2328",
    bg: "#eaeef2",
    ring: "#1f2328",
    dark: { fg: "#e6edf3", bg: "#2d333b", ring: "#e6edf3" },
  },
  acme: {
    fg: "#2C1D71",
    bg: "#EAE5FF",
    ring: "#2C1D71",
    dark: { fg: "#2C1D71", bg: "#F1F4F8", ring: "#2C1D71" },
  },
};

/** A minimal but schema-shaped tenant: only the fields `renderAvatars` reads. */
function makeTenant(tenantDir) {
  mkdirSync(join(tenantDir, "brand", "logos"), { recursive: true });
  writeFileSync(join(tenantDir, "brand", "logos", "acme.svg"), '<svg viewBox="0 0 45 32"><rect width="45" height="32" fill="#2C1D71"/></svg>');
  return {
    id: "test-tenant",
    persona: { name: "Testa" },
    brand: {
      palette: PALETTE,
      mark: { kind: "glyph", glyph: "check", hue: "homebase" },
    },
    voices: [
      { id: "chat", label: "Chat", avatar: { kind: "glyph", glyph: "check", hue: "homebase" } },
      { id: "acme", label: "Acme", avatar: { kind: "logo", logo: "brand/logos/acme.svg", hue: "acme" } },
      { id: "fallback", label: "Fallback", avatar: { kind: "initial", hue: "acme" } },
    ],
  };
}

test("renderAvatars writes an svg+png per voice, the mark, and the full PWA/favicon set", async () => {
  const tenantDir = mkdtempSync(join(tmpdir(), "render-avatars-test-"));
  const outDir = join(tenantDir, "build");
  try {
    const tenant = makeTenant(tenantDir);
    const result = await renderAvatars(tenant, { outDir, tenantDir });

    assert.deepEqual(result.avatars.sort(), ["acme", "chat", "fallback"]);

    for (const voiceId of ["chat", "acme", "fallback"]) {
      const meta = await sharp(join(outDir, "avatars", `${voiceId}.png`)).metadata();
      assert.equal(meta.width, 512);
      assert.equal(meta.height, 512);
    }

    const markMeta = await sharp(join(outDir, "brand", "icon-512.png")).metadata();
    assert.equal(markMeta.width, 512);

    const expectedSizes = { "icon-192.png": 192, "icon-512.png": 512, "icon-maskable-512.png": 512, "favicon-16.png": 16, "favicon-32.png": 32, "favicon-180.png": 180 };
    for (const [file, size] of Object.entries(expectedSizes)) {
      const meta = await sharp(join(outDir, "brand", file)).metadata();
      assert.equal(meta.width, size, `${file} width`);
      assert.equal(meta.height, size, `${file} height`);
    }
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
  }
});

test("a logo voice embeds the tenant's own SVG file rather than falling back to an initial", async () => {
  const tenantDir = mkdtempSync(join(tmpdir(), "render-avatars-test-"));
  const outDir = join(tenantDir, "build");
  try {
    const tenant = makeTenant(tenantDir);
    await renderAvatars(tenant, { outDir, tenantDir });
    const { readFileSync } = await import("node:fs");
    const svg = readFileSync(join(outDir, "avatars", "acme.svg"), "utf8");
    assert.match(svg, /fill="#2C1D71"/);
    assert.doesNotMatch(svg, /<text/);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
  }
});

test("a character voice gets a still of its initial in the mark's hue, for surfaces that only take an address", async () => {
  const tenantDir = mkdtempSync(join(tmpdir(), "render-avatars-test-"));
  const outDir = join(tenantDir, "build");
  try {
    const tenant = makeTenant(tenantDir);
    tenant.voices = [{ id: "chat", label: "Nina", avatar: { kind: "character", character: "nora" } }];
    await renderAvatars(tenant, { outDir, tenantDir });
    const svg = readFileSync(join(outDir, "avatars", "chat.svg"), "utf8");
    assert.match(svg, />N<\/text>/);
    assert.match(svg, /fill="#eaeef2"/);
    assert.equal((await sharp(join(outDir, "avatars", "chat.png")).metadata()).width, 512);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
  }
});

test("the app icons are the face; the maskable one is the face without its border on a full-bleed background", async () => {
  const tenantDir = mkdtempSync(join(tmpdir(), "render-avatars-test-"));
  const outDir = join(tenantDir, "build");
  try {
    const tenant = makeTenant(tenantDir);
    await renderAvatars(tenant, { outDir, tenantDir });
    const maskable = readFileSync(join(outDir, "brand", "icon-maskable-512.svg"), "utf8");
    assert.equal((maskable.match(/<circle /g) ?? []).length, 2, "two eyes");
    assert.equal((maskable.match(/<rect /g) ?? []).length, 1, "only the background, no tile ring");
    assert.match(maskable, /<rect width="512" height="512" fill="#eaeef2"\/>/);
    assert.match(maskable, /translate\(51\.2 51\.2\) scale\(6\.4\)/);

    // The 512 icon is the idle face on its tile: pixel-identical to rasterising the face itself.
    const face = renderFaceSvg(PALETTE, "homebase");
    const actual = await sharp(join(outDir, "brand", "icon-512.png")).ensureAlpha().raw().toBuffer();
    const exp = await sharp(Buffer.from(face), { density: 72 * (512 / 64) }).resize(512, 512).ensureAlpha().raw().toBuffer();
    assert.equal(actual.length, exp.length);
    let diff = 0;
    for (let i = 0; i < actual.length; i += 4) if (Math.abs(actual[i] - exp[i]) > 8) diff++;
    assert.ok(diff < 512 * 512 * 0.01, `icon-512 differs from the face in ${diff} pixels`);

    // The centre of the maskable is the background colour at the corners and ink on an eye.
    const px = await sharp(join(outDir, "brand", "icon-maskable-512.png")).raw().toBuffer();
    assert.deepEqual([...px.subarray(0, 3)], [0xea, 0xee, 0xf2], "corner is the full-bleed background");
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
  }
});
