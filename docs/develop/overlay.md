# The overlay image: brand and config on top of the fork's code

`docs/develop/fork.md` draws the line between the LibreChat fork and the rest of this repository: the fork
holds code and nothing else, the rest holds configuration, secrets, prompts and compose files.
The overlay image is the layer that makes that split reach the actual container a tenant runs,
instead of stopping at source control: it takes the fork's own image, unmodified, and stamps
one tenant's brand on top of it as a second `docker build`, so the fork never carries a commit
for a favicon, a manifest string, or an HTML `<title>`.

```
fork          code: the LibreChat clone, `docs/develop/fork.md`, built once as vera-librechat:<base tag>
  ↓ FROM
overlay       brand + config on top of that image: icons, PWA manifest, HTML title/description/
              theme-color, CSS accent colour (deploy/overlay/{Dockerfile,build.mjs,
              patch-index.mjs,patch-css.mjs,compressed-siblings.mjs})
  ↑ rendered from
tenant        the values: <tenants root>/<id>/tenant.yaml (brand.pwa, brand.theme, persona, legal),
              this repo's only per-deployment input, everything above it is generic
```

A tenant swap (a new `brand.pwa.name`, a new mark, a new legal page) is therefore always a
render plus one overlay build, never a fork rebuild: the fork's own `docker build`
(`docs/develop/fork.md`) takes minutes and only needs to happen again when the LibreChat source itself
changes (a rebase onto a new upstream release, a tenant-branch code change). The overlay build
is seconds, a handful of `COPY`s and one dependency-free `RUN node ...` step on top of an image
that already exists.

## What the overlay actually touches

| File in `client/dist/` | What the overlay does to it |
| --- | --- |
| `assets/favicon-16x16.png`, `favicon-32x32.png`, `apple-touch-icon-180x180.png`, `icon-192x192.png`, `maskable-icon.png` | Overwritten in place with `src/render/brand/render-avatars.mjs`'s icon set, the tenant's `brand.mark` on its tile (`src/render/brand/render-brand.mjs` renames each to the exact filename above) |
| `assets/badge-96x96.png` | Added: the mark's white silhouette on a transparent ground, for a push notification's status-bar icon |
| `assets/logo.svg` | Overwritten with the tenant's own `mark.svg` (the login page's logo, `client/src/components/Auth/AuthLayout.tsx`) |
| `manifest.webmanifest` | Replaced wholesale: the built one already carries LibreChat's own name/colors baked in, so diffing it is more work than regenerating it from `tenant.yaml`'s `brand.pwa` |
| `index.html`'s `<title>`, description meta, theme-color meta | Rewritten in place by `deploy/overlay/patch-index.mjs` from a small JSON file, idempotently (a re-run leaves the file identical) |
| `assets/index.*.css`'s `--accent-primary`/`-hover` and `--surface-submit`/`-hover` | Rewritten in place by `deploy/overlay/patch-css.mjs` from `tenant.brand.theme`, a no-op when the tenant has none |
| `legal/` | Populated with `src/render/render-legal.mjs`'s rendered privacy/terms pages and their product stylesheet `legal/legal.css`: the head font, `color-scheme: light dark`, one `<main>`, the surface from `brand.pwa.backgroundColor`/`backgroundColorDark` and links from `brand.theme.accent` |

Nothing else in `index.html` changes: the favicon links, the apple-touch-icon link and the
manifest's own `icons` array already point at the filenames above, so only the bytes at each
path move, never the markup that references them.

## Theme colours: patched CSS, no fork commit

Upstream bakes its theme's colours into the built CSS. The plan before this
issue was a fork patch turning them into CSS custom properties read from a mounted file: the
overlay's whole point is that a tenant's own values never require that. The spike:
extracted `client/dist/assets/index.*.css` from a built `vera-librechat:<base tag>-<tenant>.1` image
(`docker create` + `docker cp`, no client build from source). LibreChat's theme compiles to
four selector blocks, `html{}` (light), `.dark{}`, `.gizmo{}` (a light variant used by the
"Gizmo" custom-GPT surface), `.gizmo.dark{}`, on top of one shared `:root{}` block of named
scales (`--gray-100`, `--green-500`, ...), all consumed as `rgb(var(--x) / <alpha>)`. Two
properties carry the tenant-visible primary colour: `--accent-primary`/`-hover` (links, focus
rings, gradients) and `--surface-submit`/`-hover` (the send/sign-in button's own background,
`bg-surface-submit`). Both are defined exactly once per state (`html{}` and `.dark{}`; the
gizmo blocks never redefine either, inheriting them unchanged), so eight literal values total
at fixed selector+property pairs, a deterministic regex replace is safe. The rewrite is
**safe**: `deploy/overlay/patch-css.mjs`, wired into `build.mjs`/the Dockerfile the same way
`patch-index.mjs` is, driven by an optional `brand.theme` on the tenant (`src/tenant/
tenant.mjs`'s `ThemeSchema`) that a tenant without an opinion (a tenant whose primary colour stays
neutral) simply
omits, leaving the fork's own teal untouched.

Two bugs the spike's own screenshot verification caught, both fixed in the same change:

- **`--accent-primary` is not what the "Continue" button reads.** The first pass patched only
  `--accent-primary`, which turned out to govern links/focus/gradients but not the primary
  button: that reads `--surface-submit`/`-hover`, aliased to the unrelated `--green-700`/
  `--green-800` scale. Confirmed by computed style (`getComputedStyle(button).backgroundColor`)
  against a running container, not by the variable's name. `patchCss` now rewrites both
  property pairs from the same tenant colour.
- What saves us today is that nothing serves those siblings: LibreChat's own Express static handler has no precompression support, so a request to the origin with `Accept-Encoding: br` comes back uncompressed and the live title is correct in a real browser. The bug is one server config away from being user-visible, and a proxy in front of the head is exactly such a config, since `gzip_static`/`brotli_static` prefer the sibling over the file. `deploy/overlay/compressed-siblings.mjs`'s `refreshCompressedSiblings` recompresses both siblings from the just-patched content with Node's built-in `node:zlib` (no dependency), and both `patch-index.mjs` and `patch-css.mjs` now call it after every write. It only recompresses a sibling that already exists, so an asset the build never precompressed stays that way.

Verification: rendering a tenant (no `brand.theme`) from this branch reproduces
the exact same `client/dist` tree as the image already running in production: `diff -rq` empty
on every file except `index.html.br`/`.gz`, which differ in raw bytes only because Node's
`zlib` and the fork's own build tool compress differently, decoded, they equal the (unchanged)
plain file, which itself did not move. A fixture tenant with `brand.theme` set to a
deliberately different colour renders a visibly different "Continue" button and link colour in
both themes, screenshotted with `uishot` against a throwaway container (`docker run`, removed
after); screenshot paths and what each proves are in this issue's PR body, not committed
here since they are local renders, not repo content.

## Building one

```bash
node deploy/overlay/build.mjs --tenant <id>
```

This renders `deploy/overlay/build/` (gitignored, rebuilt every run: avatars, brand icons,
`manifest.webmanifest`, `patch-index.json`, `legal/`) from `<tenants root>/<id>/tenant.yaml`,
then runs `docker build -f deploy/overlay/Dockerfile --build-arg BASE=vera-librechat:<base tag>
-t <tag> deploy/overlay`. `--dry-run` still renders for real, that is the part this issue's own
tests and acceptance check cover, it only prints the `docker build` command instead of running
it. `--base <image>` points at a different fork build (e.g. after a rebase); `--repo <path>`
points at a checkout of this repo other than the one the script is in (the base tag is read from its `apps/librechat`); `--tag <tag>` overrides the
default entirely. `--platform` and `--push` are described below.

## The tag convention

Default base: `vera-librechat:<base tag>`, where `<base tag>` is `<upstream-tag>-product.<yyyymmddHHMM>.<tree7>`, e.g. `vera-librechat:v0.8.9-product.202610191432.a1b2c3d`. `deploy/fork/base-tag.mjs` derives it from `apps/librechat` at this checkout's `HEAD` (`docs/develop/fork.md`, "Building the image", has the format and why): `<upstream-tag>` is the release `deploy/fork/upstream.json` records, `<yyyymmddHHMM>` the committer time in UTC of the last commit that changed `apps/librechat` and `<tree7>` the first seven characters of that directory's git tree hash. There is no patch count in it.

Default overlay: `vera-librechat:<base tag>-<tenant>.<m>`, e.g.
`vera-librechat:v0.8.9-product.202610191432.a1b2c3d-<tenant>.1`. `<m>` is one past the highest tag
already built for that exact base+tenant pair - locally (`docker images`) and, when the build
pushes, on the registry too (`gh api`, see below) - so rebuilding after a brand-only tweak (no
fork change) never collides with, or silently reuses, a tag `docker compose` might already be
pinned to. Wiring a tag into `deploy/compose/compose.yml`'s `image:` field is not this issue's
call (`docs/develop/fork.md` owns the compose files).

## Platforms and pushing

A client's EC2 fleet is Graviton (arm64); the build box is amd64; a deployment that cannot pull its image
from a registry is a hand-sync. Two flags close that (`build.mjs`):

```bash
node deploy/overlay/build.mjs --tenant <id> --platform both --push
```

- `--platform amd64|arm64` builds the overlay through `docker buildx build --platform linux/<arch> --load`, so the arm64 half is stamped on this amd64 box under qemu.
- `--platform both` (with `--push`) is one buildx invocation that builds both arches and
  exports `--push` only: buildx publishes the merged manifest list as part of the build, and a
  multi-arch index has no single local image to load into a stock daemon. The pushed tag is
  what `docker manifest inspect` then reads with two `platform` entries.
- `--push` publishes under `<registry>/vera-<tenant>` (same tag; `<registry>` is the install
  setting `VERA_REGISTRY`, a prefix such as `ghcr.io/<owner>`, or `--registry`, and there is no
  default: publishing without one is refused; `--push-repo` names the whole repository instead, which
  is how the unit tests push to a `localhost:` registry) and records the registry ref in `<state>/image`, so the next `veractl render`
  puts the pulled name into `LIBRECHAT_IMAGE`. Without `--push` the state file keeps the local
  tag and the local flow is exactly what it was before this issue.

`release.yml` builds and publishes the product images for both platforms.

The base image's own publishing is not this build's job: the base is built natively per arch from the fork
(`docs/develop/fork.md`, "Building the image"), a build of several minutes; the overlay build only stamps the thin brand layer. The consequence, stated exactly: a `--push` build defaults its base to
`<registry>/librechat:<base tag>`, and until somebody publishes that name the `FROM` pull fails and the
honest fix is `--base <image>` - a local `vera-librechat:<tag>` for a single-arch build, or any
registry ref once the base is pushed. A non-`--push` build defaults to the local tag, exactly
as it did before this issue, and nothing about the local hand-flow changes.

## The mark an installation ships

The icons, `logo.svg` and the badge draw `brand.mark`, never a face. `glyph: check` is Vera's V:
`M17 20 L30.5 46 L47 16` on a 64 grid, 8.4 wide with round ends, at 0.86 about the centre of a tile with
no ring, in the `fg` of the mark's hue on its `bg` (light theme: an icon is one image). A new installation
gets it white on petrol (`#ffffff` on `#0f6b59`, the `petrol` entry `veractl`'s scaffold writes), which
is also what the fork's own default assets (`apps/librechat/client/public/assets/`) show before any
overlay. A tenant changes the colours through the palette entry `brand.mark.hue` names, or draws its own
logo or initial instead.

## The PWA icon is irreversible, do not install it without confirmation

The product brief's own constraint, repeated here because the overlay is the step that
turns "generated" into "shipped": once a phone has installed the PWA with one icon, iOS and
Android both cache that icon on the home screen and there is no clean way to force a refresh
short of uninstalling and reinstalling the app, which loses the installed-app identity (notification
permissions, any OS-level association) a user built up. A new mark, a new hue, a wrong-tenant
mixup, none of it is a quiet fix once it has reached a device: an installed icon does not refresh
by itself, and removing the app from the home screen and adding it again is what updates it. Install a newly built
overlay image only after the mark has been checked on a screen first (the login page, a browser tab), never
straight from a green CI run.
