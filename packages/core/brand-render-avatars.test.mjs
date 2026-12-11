// Flat, alongside every other test in this package: see the header comment in
// `brand-avatar.test.mjs`. The source lives in `packages/core/brand/render-avatars.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { renderAvatars } from "./brand/render-avatars.mjs";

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
