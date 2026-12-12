// LOR-376: turns the icon set `renderAvatars` already wrote to `<buildDir>/brand/` and
// `<buildDir>/mark.svg` into the exact filenames the fork's build actually references
// (`client/vite.config.ts`'s VitePWA plugin, `client/index.html`'s favicon/apple-touch-icon
// links), plus the files the overlay's own Dockerfile needs: a standalone
// `manifest.webmanifest` (the built one ships with LibreChat's own brand baked in, so the
// overlay replaces it wholesale rather than diffing it), `patch-index.json`, the small JSON
// `deploy/overlay/patch-index.mjs` reads to rewrite `<title>`, the description meta and the
// theme-color meta in the built `index.html`, and `patch-css.json` (LOR-406), the JSON
// `deploy/overlay/patch-css.mjs` reads to rewrite the built CSS's accent colour - bare `null`
// when `tenant.brand.theme` is unset, so that script's own no-op path fires and the overlay
// never needs a per-tenant conditional in the Dockerfile.
//
// The filenames and the manifest's own shape below were read out of the built image, not
// guessed from the source: `docker run --rm --entrypoint sh assistant-librechat:tenant -c 'ls
// client/dist/assets; cat client/dist/manifest.webmanifest'` (2026-09-17). `index.html`'s own
// favicon/apple-touch-icon links and the manifest's `icons` array already point at these exact
// paths, so the overlay never edits those - only the bytes at each path change, which is why
// `logo.svg` (the fork's login-page mark, `AuthLayout.tsx`) has to land under that name too.
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeClientLocale } from "../client-locales.mjs";
import { textIn, textsOf } from "../tenant-text.mjs";
import { tenantDirFor } from "../../tenant/install.mjs";

/**
 * `from` is the file `renderAvatars` wrote under `<buildDir>/brand/`; `to` is the filename the
 * fork's build references under `client/dist/assets/`. Order mirrors the fork's own
 * `manifest.webmanifest` `icons` array for an easy side-by-side diff.
 */
const ICONS = [
  { from: "favicon-32.png", to: "favicon-32x32.png", sizes: "32x32" },
  { from: "favicon-16.png", to: "favicon-16x16.png", sizes: "16x16" },
  { from: "favicon-180.png", to: "apple-touch-icon-180x180.png", sizes: "180x180" },
  { from: "icon-192.png", to: "icon-192x192.png", sizes: "192x192" },
  { from: "icon-maskable-512.png", to: "maskable-icon.png", sizes: "512x512", purpose: "maskable" },
];

/** BCP 47 -> the two-letter `lang` a web manifest expects ("it-IT" -> "it"). */
function localeLang(locale) {
  return locale.split(/[-_]/)[0].toLowerCase();
}

/**
 * Renders the overlay's brand inputs for `tenant` from the icon set `renderAvatars` already
 * wrote to `buildDir` (default: `<tenant dir>/build`, as `renderAvatars`) into
 * `outDir` (default: `buildDir` itself, so calling this right after `renderAvatars` with no
 * options adds to the same tree): the fork's exact asset filenames under `outDir/assets/`, a
 * full `outDir/manifest.webmanifest`, `outDir/patch-index.json`, and `outDir/patch-css.json`
 * (bare `null` unless `tenant.brand.theme` is set).
 *
 * `brand.pwa`'s four fields (`tenant.mjs`'s own comment: "the manifest needs real values, so
 * these are literal, not tokens") are the manifest's `name`/`short_name`/`theme_color`/
 * `background_color` directly; there is no separate hue computation to do. `brand.pwa.description`
 * (else `persona.description`, which the model also reads) fills both the manifest's `description`
 * and the HTML meta description, since both exist to answer the same question ("what is this") in
 * a different surface. A name or description given in several languages writes a manifest per
 * extra language beside the default one (`manifest.<language>.webmanifest`, and its dark twin);
 * `manifest.webmanifest`, `patch-index.json` and everything the head links today stay the default
 * language's.
 *
 * @param {import("../../tenant/tenant.mjs").Tenant} tenant
 * @param {{buildDir?: string, outDir?: string}} [options]
 */
export function renderBrand(tenant, { buildDir, outDir } = {}) {
  const build = buildDir ?? join(tenantDirFor(tenant.id), "build");
  const out = outDir ?? build;
  const assetsDir = join(out, "assets");
  mkdirSync(assetsDir, { recursive: true });

  for (const icon of ICONS) {
    copyFileSync(join(build, "brand", icon.from), join(assetsDir, icon.to));
  }
  copyFileSync(join(build, "mark.svg"), join(assetsDir, "logo.svg"));
  /** Never added to `ICONS`: that array also drives the manifest's `icons` array, and this
   * transparent, colourless silhouette exists only for `sw/tenant-push.js`'s `badge` field,
   * never as a candidate app icon. */
  copyFileSync(join(build, "brand", "badge-96.png"), join(assetsDir, "badge-96x96.png"));

  const { pwa } = tenant.brand;
  const description = pwa.description ?? tenant.persona.description;
  const defaultCode = normalizeClientLocale(tenant.locale.default);
  const buildManifest = (code, themeColor, backgroundColor) => ({
    name: textIn(tenant, pwa.name, code),
    short_name: textIn(tenant, pwa.shortName, code),
    description: textIn(tenant, description, code),
    start_url: "./",
    display: "standalone",
    background_color: backgroundColor,
    theme_color: themeColor,
    // The default manifest keeps the two-letter `lang` it always had; another language keeps its
    // whole tag, which is what tells `pt-BR` from `pt-PT` and `zh-Hans` from `zh-Hant`.
    lang: code === defaultCode ? localeLang(tenant.locale.default) : code,
    scope: "./",
    icons: ICONS.map(({ to, sizes, purpose }) => ({
      src: `assets/${to}`,
      sizes,
      type: "image/png",
      ...(purpose ? { purpose } : {}),
    })),
  });
  const writeManifest = (path, manifest) => writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);

  /* Android paints the installed PWA's status/navigation bars from the manifest, never from
     the page's own CSS (`docs/fork.md`'s composer-clearance neighbour, same investigation) -
     the dark manifest exists for every tenant, byte-identical to the light one when
     `themeColorDark`/`backgroundColorDark` are unset, so the client's `<link rel="manifest">`
     swap (`ChatForm`'s sibling patch on `product`) always has a real file to point at and
     never 404s for a tenant that never opted in. */
  const writeManifestPair = (code, infix) => {
    const lightPath = join(out, `manifest${infix}.webmanifest`);
    writeManifest(lightPath, buildManifest(code, pwa.themeColor, pwa.backgroundColor));
    const darkPath = join(out, `manifest${infix}.dark.webmanifest`);
    // A tenant that gave one dark colour and not the other paints the missing one with it, never with
    // the light value: the splash of a dark phone is the background, and a half-dark manifest flashed white.
    const themeDark = pwa.themeColorDark ?? pwa.backgroundColorDark;
    const backgroundDark = pwa.backgroundColorDark ?? pwa.themeColorDark;
    writeManifest(darkPath, buildManifest(code, themeDark ?? pwa.themeColor, backgroundDark ?? pwa.backgroundColor));
    return [lightPath, darkPath];
  };
  const [manifestPath, darkManifestPath] = writeManifestPair(defaultCode, "");
  const otherCodes = new Set([pwa.name, pwa.shortName, description].flatMap((value) => [...textsOf(tenant, value).keys()]));
  otherCodes.delete(defaultCode);
  const languageManifestPaths = [...otherCodes].flatMap((code) => writeManifestPair(code, `.${code}`));
  // `out` is reused from one render to the next (`deploy/overlay/build/`), and the overlay copies
  // `manifest*.webmanifest`: a language the tenant no longer gives would otherwise ship as it was.
  const written = new Set(["manifest.webmanifest", "manifest.dark.webmanifest", ...languageManifestPaths.map((path) => path.slice(out.length + 1))]);
  for (const file of readdirSync(out)) {
    if (/^manifest\.(?!dark\.)[^.]+(\.dark)?\.webmanifest$/.test(file) && !written.has(file)) rmSync(join(out, file));
  }

  const patchIndex = {
    title: textIn(tenant, pwa.name),
    description: textIn(tenant, description),
    themeColor: pwa.themeColor,
  };
  const patchIndexPath = join(out, "patch-index.json");
  writeFileSync(patchIndexPath, `${JSON.stringify(patchIndex, null, 2)}\n`);

  const patchCss = tenant.brand.theme ?? null;
  const patchCssPath = join(out, "patch-css.json");
  writeFileSync(patchCssPath, `${JSON.stringify(patchCss, null, 2)}\n`);

  return {
    manifestPath,
    darkManifestPath,
    languageManifestPaths,
    patchIndexPath,
    patchCssPath,
    assets: [
      ...ICONS.map((icon) => join(assetsDir, icon.to)),
      join(assetsDir, "logo.svg"),
      join(assetsDir, "badge-96x96.png"),
    ],
  };
}
