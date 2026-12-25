// What the head needs to draw the voices' faces: the switch, the palette entry the root voice's face is drawn in,
// the lines it says, the style and each voice's character, as the one object `render-env.mjs` writes into `TENANT_FACE`
// and `/api/config` carries to the page.
import { ROOT_DEFAULT_CHARACTER } from "./characters.mjs";
import { FACE_EXPRESSIONS } from "../render/brand/face.mjs";
import { normalizeClientLocale } from "../render/client-locales.mjs";
import { textsOf } from "../render/tenant-text.mjs";

/** The voice that is Vera itself: the one a new chat opens on, or a tenant's only voice (`render-prompt.mjs`). */
export function rootVoiceOf(tenant) {
  return tenant.voices.find((voice) => voice.softDefault === true) ?? (tenant.voices.length === 1 ? tenant.voices[0] : undefined);
}

/**
 * The face of `tenant` for the head, or `undefined` with `features.face` off (the head then draws the mark). The hue is the
 * root voice's own avatar hue, so the face wears the colours the voice already has in the picker; a tenant with no root
 * voice, or a root voice wearing a `character` (which names no hue), uses its mark's. `words` holds only the expressions
 * the tenant wrote, each as `language code -> text` with the default language always present; an expression left out says
 * the head's own word. `looks` is keyed by voice id (the name of the voice's model spec): the root voice, `bob` unless its
 * avatar names a character, and every other voice whose avatar is one.
 *
 * @param {import("./tenant.mjs").Tenant} tenant
 */
export function faceConfigOf(tenant) {
  if (!tenant.features.face) return undefined;
  const root = rootVoiceOf(tenant);
  const hue = root?.avatar.hue ?? tenant.brand.mark.hue;
  const { fg, bg, ring, dark } = tenant.brand.palette[hue];
  const words = {};
  for (const expression of FACE_EXPRESSIONS) {
    const written = tenant.persona.personality.statusWords[expression];
    if (written !== undefined) words[expression] = Object.fromEntries(textsOf(tenant, written));
  }
  const looks = {};
  for (const voice of tenant.voices) {
    if (voice.avatar.kind === "character") {
      const { kind: _kind, ...look } = voice.avatar;
      looks[voice.id] = look;
    } else if (voice === root) {
      looks[voice.id] = { character: ROOT_DEFAULT_CHARACTER };
    }
  }
  return {
    default: normalizeClientLocale(tenant.locale.default),
    palette: { fg, bg, ring, dark: { fg: dark.fg, bg: dark.bg, ring: dark.ring } },
    ...(Object.keys(words).length > 0 ? { words } : {}),
    style: tenant.brand.faceStyle,
    looks,
  };
}
