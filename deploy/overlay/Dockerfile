# The overlay layer. Takes the fork's own image (code, no brand: `docs/develop/fork.md`) and
# stamps one tenant's brand on top of it - icons, the PWA manifest, the static <title>/
# description/theme-color in index.html, and the built CSS's accent colour - so the
# fork never carries a commit for any of that.
# `deploy/overlay/build.mjs` is the only intended caller: it renders `build/` (this directory,
# gitignored) from the tenant file before invoking this build, so every COPY source below
# always exists by the time `docker build` runs.
#
# The fork's own Dockerfile ends on `USER node` (uid/gid 1000, `docs/develop/servers/*.md`'s deploy
# user) and never switches back to root, so every COPY here carries `--chown=node:node` to
# match the ownership `client/dist` already has. `/overlay` itself is created root-owned by the
# two bare COPY instructions below (Docker's own default when `--chown` is omitted, regardless
# of the image's current USER) and is removed once the patch step is done: nothing under it is
# needed at runtime.
ARG BASE=vera-librechat:tenant
FROM ${BASE}

# This head reads who holds which role from a file while it runs (`services/tenantSettings.js`), which `veractl apply --class access` looks for.
LABEL com.vera.live-access="1"

COPY --chown=node:node build/assets/ /app/client/dist/assets/
# The status/navigation bars of the installed Android PWA are painted from the manifest, not
# from CSS - `render-brand.mjs` always emits a dark twin (identical to the light one when the
# tenant sets no dark override) so the client's `<link rel="manifest">` swap always has a real
# target and never 404s. The wildcard also takes the manifests a tenant that gives its name or
# description in several languages gets (`manifest.<language>.webmanifest`, and its dark twin);
# the two default ones always match, so it never has nothing to copy.
COPY --chown=node:node build/manifest*.webmanifest /app/client/dist/
COPY --chown=node:node build/legal/ /app/client/dist/legal/

# What the tenant's stdio servers run, from the image and not from the box underneath. A server that runs inside the head (a `stdio` entry of
# the tenant file) names a path; this is where those paths are, so an install that is only Docker has them and a rebuilt data volume loses nothing.
#   /app/browser-guard  the shim that fronts a browser server (every mutating call is cleared with the escalation service first) and the head's approval hook,
#                       copied from `guard` by `build.mjs` (it imports relative paths only, `standalone-mount.test.mjs`)
#   /app/mcp            the MCP packages a tenant mounts over stdio, pinned by the lockfile beside this file (`mcp/`). The database connector (`@bytebase/dbhub`) is
#                       one, and the catalog's PostgreSQL connector starts it through `node /app/mcp/postgres-launch.mjs`, which is copied beside the packages (docs/administer/database.md).
#                       No install script runs.
COPY --chown=node:node build/browser-guard/ /app/browser-guard/
# The client a person's machine downloads to connect, `vera.mjs` and `connect.sh` of `connect`, which the head serves at `/connect/vera.mjs` and `/connect.sh`.
COPY --chown=node:node build/connect/ /app/connect/
# The guide of this version, `docs/use` and `docs/administer` with their pictures, which the head serves at `/api/tenant/guide`.
COPY --chown=node:node build/guide/ /app/guide/
# A released base carries these packages already (the fork's Dockerfile, `mcp-pins`): they are installed here only when it does not, or when its lockfile is another, so a
# host with no internet builds its head from the loaded base.
COPY --chown=node:node mcp/package.json mcp/package-lock.json /tmp/mcp-pins/
RUN if [ ! -d /app/mcp/node_modules ] || ! cmp -s /tmp/mcp-pins/package-lock.json /app/mcp/package-lock.json; then \
        mkdir -p /app/mcp && cp /tmp/mcp-pins/package.json /tmp/mcp-pins/package-lock.json /app/mcp/ && cd /app/mcp \
        && npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force; \
    fi && rm -rf /tmp/mcp-pins
COPY --chown=node:node mcp/postgres-connection.mjs mcp/postgres-launch.mjs /app/mcp/

# The packages the tenant's `npx` servers run (`build/npx-packages.json`, written by `stage.mjs` from the tenant file, which names each at an exact version), fetched into the
# `npx` cache once, here, so a head that starts finds them and downloads and installs nothing (npm still reads the package's metadata from the registry, a read; measured with this image: no tarball, `_npx` untouched): two heads (the running one and the next an update starts beside it), or one head's own overlapping starts of
# a server, never write into one cache. The `_npx` directory stays; the cache of tarballs next to it goes. A tenant with no `npx` server has `[]` and this step does nothing.
COPY --chown=node:node mcp/warm-npx.mjs build/npx-packages.json /tmp/
RUN node /tmp/warm-npx.mjs /tmp/npx-packages.json && rm -f /tmp/warm-npx.mjs /tmp/npx-packages.json && npm cache clean --force

# The base image runs as `node`, which cannot delete root-owned files under /. The patch inputs
# are owned by node too, so the cleanup step actually cleans (measured at the first build: a
# root-owned /overlay left `rm` with Permission denied and the build red).
#
# `compressed-siblings.mjs` is shared by both patch steps below and only removed
# after the second, since the fork's build's own `.br`/`.gz` files - not just the plain one -
# are what a real browser actually receives.
COPY --chown=node:node compressed-siblings.mjs /overlay/compressed-siblings.mjs
COPY --chown=node:node patch-index.mjs /overlay/patch-index.mjs
COPY --chown=node:node build/patch-index.json /overlay/patch-index.json
RUN node /overlay/patch-index.mjs /app/client/dist/index.html /overlay/patch-index.json \
    && rm -f /overlay/patch-index.mjs /overlay/patch-index.json

# The built CSS's `--accent-primary`/`--accent-primary-hover`, from
# `tenant.brand.theme` - a no-op when the tenant has none (`docs/develop/overlay.md`'s spike), so this
# step always runs rather than being conditional on the tenant file.
COPY --chown=node:node patch-css.mjs /overlay/patch-css.mjs
COPY --chown=node:node build/patch-css.json /overlay/patch-css.json
RUN node /overlay/patch-css.mjs /app/client/dist/assets /overlay/patch-css.json \
    && rm -f /overlay/patch-css.mjs /overlay/patch-css.json /overlay/compressed-siblings.mjs
