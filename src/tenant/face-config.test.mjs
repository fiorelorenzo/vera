import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadTenant } from "./tenant.mjs";
import { faceConfigOf, rootVoiceOf } from "./face-config.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The homebase fixture (two languages, a root voice and a client voice), changed by `mutate`, loaded. */
function tenantWith(mutate = () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "face-config-test-"));
  const raw = parseYaml(readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8"));
  mutate(raw);
  writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(raw), "utf8");
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the face is the root voice's avatar hue, light and dark, with no words when the tenant wrote none", () => {
  const tenant = tenantWith();
  const root = rootVoiceOf(tenant);
  assert.equal(root.id, "chat");
  const entry = tenant.brand.palette[root.avatar.hue];
  assert.deepEqual(faceConfigOf(tenant), {
    default: "it",
    palette: { fg: entry.fg, bg: entry.bg, ring: entry.ring, dark: { fg: entry.dark.fg, bg: entry.dark.bg, ring: entry.dark.ring } },
  });
});

test("a tenant with its own words gives each by language, the default language always present; a plain string speaks the default", () => {
  const tenant = tenantWith((t) => {
    t.locale = { default: "it-IT", supported: ["it-IT", "en-US"] };
    t.persona.personality = { statusWords: { done: { it: "Fatto.", en: "Done." }, sorry: "Non ha funzionato." } };
  });
  assert.deepEqual(faceConfigOf(tenant).words, {
    done: { it: "Fatto.", en: "Done." },
    sorry: { it: "Non ha funzionato." },
  });
});

test("the switch off gives no face, so the head draws the mark", () => {
  assert.equal(faceConfigOf(tenantWith((t) => { t.features.face = false; })), undefined);
});

test("a tenant with several voices and none opening first has no root voice, and the face wears the tenant mark's hue", () => {
  const tenant = tenantWith((t) => {
    for (const voice of t.voices) delete voice.softDefault;
  });
  assert.equal(rootVoiceOf(tenant), undefined);
  assert.equal(faceConfigOf(tenant).palette.fg, tenant.brand.palette[tenant.brand.mark.hue].fg);
});
