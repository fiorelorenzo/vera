// Writes every asset the mark generator produces for one tenant: a PNG per voice (what
// `sync-agents.mjs` uploads as the agent avatar), the tenant's own `mark.svg`, the PWA
// icon set (192, 512, a maskable 512, two favicons and the apple-touch icon) and the notification
// badge, the last three drawn from `brand.mark`. A face is never the brand. Only the light theme is
// written to disk: LibreChat has no per-theme icon slot to swap into.
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, extname } from "node:path";
import sharp from "sharp";
import { renderAvatarSvg, renderAvatarPng, renderBadgeSvg, renderMaskableSvg } from "./avatar.mjs";
import { textIn } from "../tenant-text.mjs";
import { tenantDirFor } from "../../tenant/install.mjs";
import { svgProblem } from "./svg-safety.mjs";

const VIEWBOX_RE = /viewBox\s*=\s*["']\s*([-\d.]+)[ ,]+([-\d.]+)[ ,]+([-\d.]+)[ ,]+([-\d.]+)\s*["']/;
const OPEN_SVG_RE = /^[\s\S]*?<svg\b[^>]*>/;
const CLOSE_SVG_RE = /<\/svg>\s*$/;

function parseViewBox(svgText) {
  const match = VIEWBOX_RE.exec(svgText);
  if (!match) throw new Error("logo svg has no viewBox attribute");
  return match.slice(1, 5).map(Number);
}

function innerMarkup(svgText) {
  return svgText.replace(OPEN_SVG_RE, "").replace(CLOSE_SVG_RE, "").trim();
}

function firstLetter(label) {
  const trimmed = label.trim();
  return trimmed.length > 0 ? Array.from(trimmed)[0].toUpperCase() : "?";
}

/** Loads a `{kind, glyph?, logo?, hue}` avatar/mark field into a renderer-ready spec. Also read by the
 * escalation service's decision page, which draws the tenant's mark inline. */
export async function loadSpec(avatar, tenantDir, label) {
  if (avatar.kind === "logo") {
    const file = join(tenantDir, avatar.logo);
    const ext = extname(file).toLowerCase();
    if (ext === ".svg") {
      const svgText = readFileSync(file, "utf8");
      // The Settings upload refuses these already; a file put in the folder by hand is judged the same before it is embedded and rasterised.
      const unsafe = svgProblem(svgText);
      if (unsafe !== null) throw new Error(`logo ${avatar.logo} is refused because ${unsafe}`);
      return { kind: "logo", hue: avatar.hue, logoMarkup: innerMarkup(svgText), logoViewBox: parseViewBox(svgText) };
    }
    const buffer = readFileSync(file);
    const { width, height } = await sharp(buffer).metadata();
    const mime = ext === ".png" ? "image/png" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : "image/webp";
    return { kind: "logo", hue: avatar.hue, raster: { dataUri: `data:${mime};base64,${buffer.toString("base64")}`, width, height } };
  }
  if (avatar.kind === "glyph" && avatar.glyph === "initial") {
    return { kind: "glyph", glyph: "initial", hue: avatar.hue, letter: firstLetter(label) };
  }
  if (avatar.kind === "glyph") {
    return { kind: "glyph", glyph: avatar.glyph, hue: avatar.hue };
  }
  // kind === "initial"
  return { kind: "initial", hue: avatar.hue, letter: firstLetter(label) };
}

async function writeSvgAndPng(svg, svgPath, pngPath, size) {
  writeFileSync(svgPath, svg);
  writeFileSync(pngPath, await renderAvatarPng(svg, size));
}

/**
 * Renders every avatar, the tenant mark, and the PWA/favicon set for `tenant` (from
 * `loadTenant`) into `outDir` (default `<tenant dir>/build/`), resolving `logo` paths against
 * `tenantDir` (default `tenantDirFor(tenant.id)`: `VERA_TENANT_DIR`, else `<tenants root>/<id>`).
 *
 * @param {import("../../tenant/tenant.mjs").Tenant} tenant
 * @param {{outDir?: string, tenantDir?: string}} [options]
 */
export async function renderAvatars(tenant, { outDir, tenantDir } = {}) {
  const dir = tenantDir ?? tenantDirFor(tenant.id);
  const out = outDir ?? join(dir, "build");
  const avatarsDir = join(out, "avatars");
  const brandDir = join(out, "brand");
  mkdirSync(avatarsDir, { recursive: true });
  mkdirSync(brandDir, { recursive: true });

  for (const voice of tenant.voices) {
    // A character's face is drawn live by the head. A surface that only takes an address (the agent's picture, the picker's
    // icon) gets the voice's initial in the mark's hue, which the client replaces with the face.
    const avatar = voice.avatar.kind === "character" ? { kind: "initial", hue: tenant.brand.mark.hue } : voice.avatar;
    const spec = await loadSpec(avatar, dir, textIn(tenant, voice.label));
    // Agent avatars are discs: LibreChat crops them to a circle in the picker and the chat
    // bubble, so a square there loses its corners and its ring (measured 2026-09-17).
    const svg = renderAvatarSvg(spec, tenant.brand.palette, { theme: "light", shape: "disc" });
    await writeSvgAndPng(svg, join(avatarsDir, `${voice.id}.svg`), join(avatarsDir, `${voice.id}.png`), 512);
  }

  const markSpec = await loadSpec(tenant.brand.mark, dir, tenant.persona.name);
  const markSvg = renderAvatarSvg(markSpec, tenant.brand.palette, { theme: "light" });
  writeFileSync(join(out, "mark.svg"), markSvg);

  for (const [name, size] of [["icon-192", 192], ["icon-512", 512], ["favicon-16", 16], ["favicon-32", 32]]) {
    writeFileSync(join(brandDir, `${name}.png`), await renderAvatarPng(markSvg, size));
  }
  const appleSvg = renderAvatarSvg(markSpec, tenant.brand.palette, { theme: "light", shape: "bleed" });
  writeFileSync(join(brandDir, "favicon-180.png"), await renderAvatarPng(appleSvg, 180));
  const maskableSvg = renderMaskableSvg(markSpec, tenant.brand.palette, { theme: "light" });
  writeFileSync(join(brandDir, "icon-maskable-512.svg"), maskableSvg);
  writeFileSync(join(brandDir, "icon-maskable-512.png"), await renderAvatarPng(maskableSvg, 512));

  const badgeSvg = renderBadgeSvg(markSpec);
  writeFileSync(join(brandDir, "badge-96.svg"), badgeSvg);
  writeFileSync(join(brandDir, "badge-96.png"), await renderAvatarPng(badgeSvg, 96));

  return {
    avatars: tenant.voices.map((v) => v.id),
    outDir: out,
  };
}

export { loadSpec as loadAvatarSpec };
