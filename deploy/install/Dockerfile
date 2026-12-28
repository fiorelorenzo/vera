# The images a compose install runs the product's host services from.
#
# Build from the repo root (the build context is the repository, trimmed by .dockerignore):
#   docker build -f deploy/install/Dockerfile --target services -t vera-services:dev .
#
# One target, one lockfile:
#   services  every host service of the product (dispatch, escalation, the browser broker and live
#             reader, skills, watch, pages, routine-notify, artifacts, websearch, budget guard,
#             settings, the installer CLI) plus the tools they shell out to: git, flock, curl, the
#             docker CLI and its compose v2 and buildx plugins. No coding agent.
#
# What is pinned, and why each pin is the kind it is:
#   - the base image by digest (node 26 as .nvmrc), so a moved `node:26-trixie-slim` tag changes nothing here;
#   - every npm dependency by pnpm-lock.yaml: `pnpm install --frozen-lockfile` fails on any drift, and
#     pnpm 9.15.9 itself (package.json `packageManager`) is fetched once and checked against the
#     registry's sha512 of that tarball before it runs;
#   - the docker CLI and the compose and buildx plugins by exact version AND the sha256 of the file
#     fetched; bumping a version without its digest fails the build instead of installing an unchecked
#     file. The docker CLI archive digest is the one this file's author measured on download.docker.com
#     (that site publishes none); the compose and buildx digests are the ones the projects' releases
#     list (omp's was checked against the release asset).
# The Debian packages (git, curl, ripgrep, openssh-client, util-linux) float with the base image's own
# repository, which is the one thing here that is not byte-pinned (git is checked to be 2.40 or newer, below).
#
# Runtime contract: the code is root-owned and read-only to the runtime user (uid/gid 1000), nothing
# is written under /opt/vera or the image's HOME, so the image runs with `--read-only`, a tmpfs
# /tmp, `--cap-drop ALL`, `--security-opt no-new-privileges` and HOME pointed at a bind mount.
# No ENTRYPOINT: compose sets `command` per service.

ARG NODE_IMAGE=node:26-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818

FROM ${NODE_IMAGE} AS base

# ---------------------------------------------------------------------------------------------
# pnpm: the version package.json names, checked against the registry's integrity value.
FROM base AS pnpm
ARG PNPM_VERSION=9.15.9
ARG PNPM_INTEGRITY=sha512-aARhQYk8ZvrQHAeSMRKOmvuJ74fiaR1p5NQO7iKJiClf1GghgbrlW1hBjDolO95lpQXsfF+UA+zlzDzTfc8lMQ==
RUN cd /tmp \
    && npm pack --silent "pnpm@${PNPM_VERSION}" \
    && node -e "const h='sha512-'+require('crypto').createHash('sha512').update(require('fs').readFileSync('pnpm-${PNPM_VERSION}.tgz')).digest('base64'); if (h !== process.argv[1]) { console.error('pnpm tarball digest mismatch: ' + h); process.exit(1); }" "${PNPM_INTEGRITY}" \
    && npm install --global --ignore-scripts --no-audit --no-fund "/tmp/pnpm-${PNPM_VERSION}.tgz" \
    && rm -rf /tmp/* /root/.npm

# ---------------------------------------------------------------------------------------------
# The install tree: production dependencies, frozen to the lockfile.
# No build scripts run (nothing here needs
# a compiler: sharp ships prebuilt binaries as platform packages), and the pnpm store lives in /tmp
# of this stage and is deleted before anything is copied out.
FROM base AS install
COPY --from=pnpm /usr/local/lib/node_modules/pnpm /usr/local/lib/node_modules/pnpm
RUN ln -s ../lib/node_modules/pnpm/bin/pnpm.cjs /usr/local/bin/pnpm
WORKDIR /opt/vera
COPY package.json pnpm-lock.yaml ./
# Readable by everyone, writable by nobody but root.
RUN pnpm install --frozen-lockfile --prod --ignore-scripts --store-dir /tmp/pnpm-store \
    && rm -rf /tmp/pnpm-store /root/.cache /root/.local \
    && chmod -R go-w,a+rX /opt/vera
COPY src ./src
COPY apps/librechat/config/tenant-stamp.js ./apps/librechat/config/tenant-stamp.js
COPY guard ./guard
COPY connect ./connect
# The settings service checks a run's agent settings as a run would (`runner/compile.mjs`).
COPY runner ./runner
COPY sidecars ./sidecars
COPY skills ./skills
COPY deploy ./deploy
COPY examples ./examples
# The guide of `docs/use` and `docs/administer` as the references of the skills that answer from it, so it is the running version's.
COPY docs/use ./docs/use
COPY docs/administer ./docs/administer
# The two folders stay: the head's image takes them from here too (`deploy/overlay/stage.mjs`), for the guide read inside the head.
RUN node src/services/skills/guide.mjs
# What was copied keeps the checkout's modes, and a checkout made under a strict umask has directories only its owner can open: the same rule as above, for the rest of the tree.
RUN chmod -R go-w,a+rX /opt/vera

# ---------------------------------------------------------------------------------------------
FROM base AS services
ARG TARGETARCH
ARG DOCKER_VERSION=29.9.1
ARG DOCKER_SHA256_AMD64=c158ecc55adb3afb01bbd3539ed3b997d20c26dbdc418080506cc1bf5243ff57
ARG DOCKER_SHA256_ARM64=3e93cc6d1a686456a3b18eefdde26467a837a7a2b257af22e27cba1dbc1b2018
ARG COMPOSE_VERSION=5.6.0
ARG COMPOSE_SHA256_AMD64=40343e21ca777173e69cff5dbafeb37c6f81f3b0d57d9e597f036e95eb63e76a
ARG COMPOSE_SHA256_ARM64=733ec76717ceb59052a9609b9dadfb523b2df8eab57a54212872d10a58078ea2
ARG BUILDX_VERSION=0.38.2
ARG BUILDX_SHA256_AMD64=7992ec09413b80ff57ba4e081f56fc833d7bac1d5e71143c6c809e7e6065f6d6
ARG BUILDX_SHA256_ARM64=46c0f334772de3cb0b341cc415caf7339fb5cfc8b8438ebcb5a10e7f23800d36

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git util-linux \
    && rm -rf /var/lib/apt/lists/*
# git 2.40 or newer is a requirement of the product, not a convenience (bookworm ships 2.39): the check below keeps the base from going back to an older git.
# The base is trixie for that reason.
RUN v="$(git --version | sed 's/[^0-9.]//g')" && dpkg --compare-versions "$v" ge 2.40 || { echo "git $v is older than 2.40"; exit 1; }

# The docker CLI (the browser broker starts browser containers through the mounted socket), the
# compose v2 plugin (the settings executor and the installer) and the buildx plugin, which makes
# `docker build` use the daemon's BuildKit: the head image an install or an update stamps
# (`deploy/overlay/build.mjs`) took 406 s on the legacy builder and 15 s on BuildKit, same base, no
# cache (measured 2026-11-24). Static binaries, no daemon.
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) docker_arch=x86_64;  docker_sha="${DOCKER_SHA256_AMD64}"; compose_arch=x86_64;  compose_sha="${COMPOSE_SHA256_AMD64}"; buildx_sha="${BUILDX_SHA256_AMD64}" ;; \
      arm64) docker_arch=aarch64; docker_sha="${DOCKER_SHA256_ARM64}"; compose_arch=aarch64; compose_sha="${COMPOSE_SHA256_ARM64}"; buildx_sha="${BUILDX_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/docker.tgz "https://download.docker.com/linux/static/stable/${docker_arch}/docker-${DOCKER_VERSION}.tgz"; \
    echo "${docker_sha}  /tmp/docker.tgz" | sha256sum -c -; \
    tar -xzf /tmp/docker.tgz --strip-components=1 -C /usr/local/bin docker/docker; \
    mkdir -p /usr/local/lib/docker/cli-plugins; \
    curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-compose "https://github.com/docker/compose/releases/download/v${COMPOSE_VERSION}/docker-compose-linux-${compose_arch}"; \
    echo "${compose_sha}  /usr/local/lib/docker/cli-plugins/docker-compose" | sha256sum -c -; \
    chmod 755 /usr/local/lib/docker/cli-plugins/docker-compose; \
    curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-buildx "https://github.com/docker/buildx/releases/download/v${BUILDX_VERSION}/buildx-v${BUILDX_VERSION}.linux-${TARGETARCH}"; \
    echo "${buildx_sha}  /usr/local/lib/docker/cli-plugins/docker-buildx" | sha256sum -c -; \
    chmod 755 /usr/local/lib/docker/cli-plugins/docker-buildx; \
    rm /tmp/docker.tgz

# Where docker-guard's socket lives (src/install/docker-guard.mjs). A named volume mounted here starts as a copy of this directory,
# ownership included, which is what lets the guard (uid 1000) create the socket the browser broker connects to.
RUN mkdir -p /run/docker-guard && chown 1000:1000 /run/docker-guard
# The same for the code reader's copies (compose volume `code-reader-copies`).
RUN mkdir -p /var/lib/vera/code-reader && chown 1000:1000 /var/lib/vera/code-reader

COPY --from=install /opt/vera /opt/vera
WORKDIR /opt/vera
ENV VERA_REPO_ROOT=/opt/vera
USER 1000:1000
CMD ["node", "src/cli/bin/veractl.mjs", "--help"]
