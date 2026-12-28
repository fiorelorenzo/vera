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

const triple = ({ fg, bg, ring, dark }) => ({ fg, bg, ring, dark: { fg: dark.fg, bg: dark.bg, ring: dark.ring } });

/** `chat` (the root voice), `acme` and `studio`, each given `avatar`s by id. */
const withAvatars = (avatars) => tenantWith((t) => {
  for (const voice of t.voices) voice.avatar = avatars[voice.id] ?? { kind: "initial", hue: "acme" };
});

test("the face is the root voice's avatar hue, light and dark; with no new field the root voice is bob, drawn flat", () => {
  const tenant = withAvatars({ chat: { kind: "glyph", glyph: "check", hue: "studio" } });
  assert.equal(rootVoiceOf(tenant).id, "chat");
  assert.deepEqual(faceConfigOf(tenant), {
    default: "it",
    palette: triple(tenant.brand.palette.studio),
    style: "flat",
    looks: { chat: { character: "bob" } },
  });
});

test("characters reach looks by voice id with only what the file wrote, and a root character takes the mark's hue", () => {
  const tenant = tenantWith((t) => {
    t.brand.faceStyle = "duo";
    t.voices.find((v) => v.id === "chat").avatar = { kind: "character", character: "nora", color: "plum", accessory: "none", glasses: false };
    t.voices.find((v) => v.id === "studio").avatar = { kind: "character", character: "fox" };
  });
  const face = faceConfigOf(tenant);
  assert.equal(face.style, "duo");
  assert.deepEqual(face.looks, { chat: { character: "nora", color: "plum", accessory: "none", glasses: false }, studio: { character: "fox" } });
  assert.deepEqual(face.palette, triple(tenant.brand.palette[tenant.brand.mark.hue]));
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

test("a man or a creature on the root voice is refused, naming the voice and who is allowed; so is one on a tenant's only voice", () => {
  for (const [character, kind] of [["teo", "man"], ["fox", "creature"]]) {
    assert.throws(() => withAvatars({ chat: { kind: "character", character } }), new RegExp(`agent "chat" avatar names "${character}", a ${kind}: the first agent takes only a woman \\(allowed: bob, rossella,.*neve\\)`));
  }
  assert.throws(() => tenantWith((t) => {
    t.voices = t.voices.filter((v) => v.id === "chat");
    delete t.voices[0].softDefault;
    delete t.voices[0].subagents;
    t.voices[0].avatar = { kind: "character", character: "teo" };
  }), /the first agent takes only a woman/);
});

test("an unknown character, color, accessory or style is refused, naming the voice, the value and the allowed ones", () => {
  assert.throws(() => withAvatars({ studio: { kind: "character", character: "unicorn" } }), /agent "studio" avatar names unknown character "unicorn" \(allowed: bob,.*planet\)/);
  assert.throws(() => withAvatars({ studio: { kind: "character", character: "owl", color: "pink" } }), /agent "studio" avatar names unknown color "pink" \(allowed: petrol,/);
  assert.throws(() => withAvatars({ studio: { kind: "character", character: "owl", accessory: "monocle" } }), /agent "studio" avatar names unknown accessory "monocle" \(allowed: clip,.*none\)/);
  assert.throws(() => tenantWith((t) => { t.brand.faceStyle = "pixel"; }), /brand\.faceStyle.*'flat' \| 'ink'.*received 'pixel'/);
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
  assert.deepEqual(faceConfigOf(tenant).looks, { chat: { character: "rossella" }, studio: { character: "owl" } });
});
