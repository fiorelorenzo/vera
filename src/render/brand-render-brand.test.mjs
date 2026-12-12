// Flat, alongside every other test in this package: see the header comment in
// `brand-avatar.test.mjs`. The source lives in `src/render/brand/render-brand.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { renderAvatars } from "./brand/render-avatars.mjs";
import { renderBrand } from "./brand/render-brand.mjs";

const PALETTE = {
  homebase: {
    fg: "#1f2328",
    bg: "#eaeef2",
    ring: "#1f2328",
    dark: { fg: "#e6edf3", bg: "#2d333b", ring: "#e6edf3" },
  },
};

function makeTenant() {
  return {
    id: "test-tenant",
    persona: { name: "Testa", description: "Un test, due righe." },
    brand: {
      palette: PALETTE,
      mark: { kind: "glyph", glyph: "check", hue: "homebase" },
      pwa: { name: "Testa", shortName: "Testa", themeColor: "#111111", backgroundColor: "#ffffff" },
    },
    locale: { default: "it-IT", supported: ["it-IT"] },
    voices: [{ id: "chat", label: "Chat", avatar: { kind: "glyph", glyph: "check", hue: "homebase" } }],
  };
}

test("renderBrand copies the fork's exact asset filenames and writes a manifest and patch-index.json", async () => {
  const tenantDir = mkdtempSync(join(tmpdir(), "render-brand-test-"));
  const buildDir = join(tenantDir, "build");
  const outDir = join(tenantDir, "overlay");
  try {
    const tenant = makeTenant();
    await renderAvatars(tenant, { outDir: buildDir, tenantDir });
    const result = renderBrand(tenant, { buildDir, outDir });

    const expectedSizes = {
      "favicon-16x16.png": 16,
      "favicon-32x32.png": 32,
      "apple-touch-icon-180x180.png": 180,
      "icon-192x192.png": 192,
      "maskable-icon.png": 512,
    };
    for (const [file, size] of Object.entries(expectedSizes)) {
      const meta = await sharp(join(outDir, "assets", file)).metadata();
      assert.equal(meta.width, size, `${file} width`);
      assert.equal(meta.height, size, `${file} height`);
    }

    const logoSvg = readFileSync(join(outDir, "assets", "logo.svg"), "utf8");
    const markSvg = readFileSync(join(buildDir, "mark.svg"), "utf8");
    assert.equal(logoSvg, markSvg);

    const manifest = JSON.parse(readFileSync(result.manifestPath, "utf8"));
    assert.equal(manifest.name, "Testa");
    assert.equal(manifest.short_name, "Testa");
    assert.equal(manifest.description, "Un test, due righe.");
    assert.equal(manifest.background_color, "#ffffff");
    assert.equal(manifest.theme_color, "#111111");
    assert.equal(manifest.lang, "it");
    assert.equal(manifest.start_url, "../tenant/");
    assert.equal(manifest.scope, "../tenant/");
    assert.deepEqual(
      manifest.icons.map((icon) => icon.src),
      ["assets/favicon-32x32.png", "assets/favicon-16x16.png", "assets/apple-touch-icon-180x180.png", "assets/icon-192x192.png", "assets/maskable-icon.png"],
    );
    const maskable = manifest.icons.find((icon) => icon.src === "assets/maskable-icon.png");
    assert.equal(maskable.purpose, "maskable");
    assert.equal(maskable.sizes, "512x512");

    const patchIndex = JSON.parse(readFileSync(result.patchIndexPath, "utf8"));
    assert.deepEqual(patchIndex, { title: "Testa", description: "Un test, due righe.", themeColor: "#111111" });

    const patchCss = JSON.parse(readFileSync(result.patchCssPath, "utf8"));
    assert.equal(patchCss, null);

    // No `themeColorDark`/`backgroundColorDark` on this tenant: the dark manifest is a real
    // file (the client's `<link>` swap never 404s), byte-identical to the light one otherwise.
    const darkManifest = JSON.parse(readFileSync(result.darkManifestPath, "utf8"));
    assert.deepEqual(darkManifest, manifest);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
  }
});

test("renderBrand writes patch-css.json from brand.theme when the tenant sets one", async () => {
  const tenantDir = mkdtempSync(join(tmpdir(), "render-brand-test-"));
  const buildDir = join(tenantDir, "build");
  const outDir = join(tenantDir, "overlay");
  try {
    const tenant = makeTenant();
    tenant.brand.theme = {
      accent: "#ff5500",
      accentHover: "#cc4400",
      dark: { accent: "#00ffaa", accentHover: "#00cc88" },
    };
    await renderAvatars(tenant, { outDir: buildDir, tenantDir });
    renderBrand(tenant, { buildDir, outDir });
    const patchCss = JSON.parse(readFileSync(join(outDir, "patch-css.json"), "utf8"));
    assert.deepEqual(patchCss, tenant.brand.theme);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
  }
});

test("renderBrand writes a distinct dark manifest when the tenant sets themeColorDark/backgroundColorDark", async () => {
  const tenantDir = mkdtempSync(join(tmpdir(), "render-brand-test-"));
  const buildDir = join(tenantDir, "build");
  const outDir = join(tenantDir, "overlay");
  try {
    const tenant = makeTenant();
    tenant.brand.pwa.themeColorDark = "#0d0d0d";
    tenant.brand.pwa.backgroundColorDark = "#0d0d0d";
    await renderAvatars(tenant, { outDir: buildDir, tenantDir });
    const result = renderBrand(tenant, { buildDir, outDir });

    const manifest = JSON.parse(readFileSync(result.manifestPath, "utf8"));
    assert.equal(manifest.theme_color, "#111111");
    assert.equal(manifest.background_color, "#ffffff");

    const darkManifest = JSON.parse(readFileSync(result.darkManifestPath, "utf8"));
    assert.equal(darkManifest.theme_color, "#0d0d0d");
    assert.equal(darkManifest.background_color, "#0d0d0d");
    // Everything else travels unchanged between the two files.
    assert.equal(darkManifest.name, manifest.name);
    assert.deepEqual(darkManifest.icons, manifest.icons);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
  }
});

test("a tenant that gives only one dark colour gets it on both fields of the dark manifest, never a white splash", async () => {
  const tenantDir = mkdtempSync(join(tmpdir(), "render-brand-test-"));
  const buildDir = join(tenantDir, "build");
  const outDir = join(tenantDir, "overlay");
  try {
    const tenant = makeTenant();
    tenant.brand.pwa.backgroundColorDark = "#0d0d0d";
    await renderAvatars(tenant, { outDir: buildDir, tenantDir });
    const result = renderBrand(tenant, { buildDir, outDir });
    const dark = JSON.parse(readFileSync(result.darkManifestPath, "utf8"));
    assert.equal(dark.theme_color, "#0d0d0d");
    assert.equal(dark.background_color, "#0d0d0d");
    // The default manifest is still the tenant's light pair.
    const light = JSON.parse(readFileSync(result.manifestPath, "utf8"));
    assert.equal(light.theme_color, "#111111");
    assert.equal(light.background_color, "#ffffff");
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
  }
});
