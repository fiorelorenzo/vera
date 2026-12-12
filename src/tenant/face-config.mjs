// What the head needs to draw the root voice's face (LOR-1012, LOR-1015): the switch, the palette entry the face is drawn in
// and the lines it says, as the one object `render-env.mjs` writes into `TENANT_FACE` and `/api/config` carries to the page.
// The page holds no colour of its own: it paints the face from this entry, so a tenant's face is its own palette's.
import { FACE_EXPRESSIONS } from "../render/brand/face.mjs";
import { normalizeClientLocale } from "../render/client-locales.mjs";
import { textsOf } from "../render/tenant-text.mjs";

/** The voice that is the assistant itself: the one a new chat opens on, or a tenant's only voice (`render-prompt.mjs`). */
export function rootVoiceOf(tenant) {
  return tenant.voices.find((voice) => voice.softDefault === true) ?? (tenant.voices.length === 1 ? tenant.voices[0] : undefined);
}

/**
 * The face of `tenant` for the head, or `undefined` with `features.face` off (the head then draws the mark). The hue is the
 * root voice's own avatar hue, so the face wears the colours the voice already has in the picker; a tenant with no root voice
 * uses its mark's. `words` holds only the expressions the tenant wrote, each as `language code -> text` with the default
 * language always present; an expression left out says the head's own word.
 *
 * @param {import("./tenant.mjs").Tenant} tenant
 */
export function faceConfigOf(tenant) {
  if (!tenant.features.face) return undefined;
  const hue = (rootVoiceOf(tenant)?.avatar ?? tenant.brand.mark).hue;
  const { fg, bg, ring, dark } = tenant.brand.palette[hue];
  const words = {};
  for (const expression of FACE_EXPRESSIONS) {
    const written = tenant.persona.personality.statusWords[expression];
    if (written !== undefined) words[expression] = Object.fromEntries(textsOf(tenant, written));
  }
  return {
    default: normalizeClientLocale(tenant.locale.default),
    palette: { fg, bg, ring, dark: { fg: dark.fg, bg: dark.bg, ring: dark.ring } },
    ...(Object.keys(words).length > 0 ? { words } : {}),
  };
}
