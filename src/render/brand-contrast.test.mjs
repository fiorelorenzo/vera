// Flat, alongside every other test in this package: see the header comment in
// `brand-avatar.test.mjs`. The source lives in `src/render/brand/contrast.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { TenantSchema } from "../tenant/tenant.mjs";
import { contrastRatio, relativeLuminance } from "./brand/contrast.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIN_CONTRAST = 4.5;

test("relativeLuminance and contrastRatio match the WCAG worked examples", () => {
  assert.equal(relativeLuminance("#ffffff"), 1);
  assert.equal(relativeLuminance("#000000"), 0);
  // Black on white is the maximum ratio, 21:1.
  assert.ok(Math.abs(contrastRatio("#000000", "#ffffff") - 21) < 1e-9);
  // Contrast is symmetric.
  assert.equal(contrastRatio("#2C1D71", "#EAE5FF"), contrastRatio("#EAE5FF", "#2C1D71"));
});

test("every hue in the homebase fixture clears 4.5:1, fg on bg, in both themes", () => {
  // The logo colour is the client's, the pale surface is ours: if a fixed ink on its pale
  // surface fails, pick the surface that passes. A hue that regresses below 4.5 here is a real
  // accessibility failure, not a snapshot to update. Reads the in-tree fixture, not a deployed
  // tenant: the fixture is what this schema is responsible for.
  const raw = readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8");
  const tenant = TenantSchema.parse(parseYaml(raw));
  const checked = [];

  for (const [name, entry] of Object.entries(tenant.brand.palette)) {
    const light = contrastRatio(entry.fg, entry.bg);
    const dark = contrastRatio(entry.dark.fg, entry.dark.bg);
    checked.push(name);
    assert.ok(light >= MIN_CONTRAST, `palette.${name} light: ${entry.fg} on ${entry.bg} measures ${light.toFixed(2)}:1, below ${MIN_CONTRAST}:1`);
    assert.ok(dark >= MIN_CONTRAST, `palette.${name} dark: ${entry.dark.fg} on ${entry.dark.bg} measures ${dark.toFixed(2)}:1, below ${MIN_CONTRAST}:1`);
  }

  // The palette actually covers the tenant mark and every voice avatar: an empty palette (or
  // one missing a hue a voice references) would make the loop above pass vacuously.
  assert.ok(checked.includes(tenant.brand.mark.hue), "brand.mark's hue is not in brand.palette");
  for (const voice of tenant.voices) {
    if (voice.avatar.kind === "character") continue; // a face in colours of its own
    assert.ok(checked.includes(voice.avatar.hue), `voice "${voice.id}"'s avatar hue is not in brand.palette`);
  }
});
