# LOR-641: the images a compose install runs the product's host services from.
#
# Build from the repo root (the build context is the repository, trimmed by .dockerignore):
#   docker build -f deploy/install/Dockerfile --target services -t assistant-services:dev .
#   docker build -f deploy/install/Dockerfile --target worker   -t assistant-worker:dev .
#
# Two targets, one lockfile:
#   services  every host service of the product (dispatch, escalation, the browser broker and live
#             reader, skills, watch, pages, routine-notify, artifacts, websearch, budget guard,
#             settings, the installer CLI) plus the tools they shell out to: git, flock, curl, the
#             docker CLI and its compose v2 and buildx plugins. No coding agent.
#   worker    services plus omp, the one coding agent a dispatched run starts (over its RPC protocol), and the
#             tools those runs use: gh, ripgrep, ssh, pnpm.
#
# What is pinned, and why each pin is the kind it is:
#   - the base image by digest (the index digest deploy/browser-container/Dockerfile pins too, node 24
#     as .nvmrc), so a moved `node:24-trixie-slim` tag changes nothing here;
#   - every npm dependency by pnpm-lock.yaml: `pnpm install --frozen-lockfile` fails on any drift, and
#     pnpm 9.15.9 itself (package.json `packageManager`) is fetched once and checked against the
#     registry's sha512 of that tarball before it runs;
#   - the docker CLI, the compose and buildx plugins, gh and omp by exact version AND the sha256 of the file
#     fetched; bumping a version without its digest fails the build instead of installing an unchecked
#     file. The docker CLI archive digest is the one this file's author measured on download.docker.com
#     (that site publishes none); the compose, buildx, gh and omp digests are the ones the projects' releases
#     list (omp's was checked against the release asset).
# The Debian packages (git, curl, ripgrep, openssh-client, util-linux) float with the base image's own
# repository, which is the one thing here that is not byte-pinned (git is checked to be 2.40 or newer, below).
#
# Runtime contract: the code is root-owned and read-only to the runtime user (uid/gid 1000), nothing
# is written under /opt/assistant or the image's HOME, so the image runs with `--read-only`, a tmpfs
# /tmp, `--cap-drop ALL`, `--security-opt no-new-privileges` and HOME pointed at a bind mount.
# No ENTRYPOINT: compose sets `command` per service.

ARG NODE_IMAGE=node:24-trixie-slim@sha256:7f486cabe892bff8fef04c0f7da8dba84a560be3e4e2740b7a86afc57ebec315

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
# The install tree: production dependencies of every workspace package, frozen to the lockfile.
# No build scripts run (nothing here needs
# a compiler: sharp ships prebuilt binaries as platform packages), and the pnpm store lives in /tmp
# of this stage and is deleted before anything is copied out.
FROM base AS install
COPY --from=pnpm /usr/local/lib/node_modules/pnpm /usr/local/lib/node_modules/pnpm
RUN ln -s ../lib/node_modules/pnpm/bin/pnpm.cjs /usr/local/bin/pnpm
WORKDIR /opt/assistant
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages ./packages
# Readable by everyone, writable by nobody but root.
RUN pnpm install --frozen-lockfile --prod --ignore-scripts --store-dir /tmp/pnpm-store \
    && rm -rf /tmp/pnpm-store /root/.cache /root/.local \
    && chmod -R go-w,a+rX /opt/assistant
COPY skills ./skills
COPY deploy ./deploy
COPY examples ./examples
# What was copied keeps the checkout's modes, and a checkout made under a strict umask has directories only its owner can open: the same rule as above, for the rest of the tree.
RUN chmod -R go-w,a+rX /opt/assistant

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
# git 2.40 or newer is a requirement of the product, not a convenience (bookworm ships 2.39): dispatch reads attributes for its own git calls from an empty tree
# (`GIT_ATTR_SOURCE`, 2.40), and refuses to start in a container harness without it (packages/harness-local/safe-git.mjs, `assertGitVersion`). The base is trixie for that reason.
RUN v="$(git --version | sed 's/[^0-9.]//g')" && dpkg --compare-versions "$v" ge 2.40 || { echo "git $v is older than 2.40"; exit 1; }

# The docker CLI (the browser broker starts browser containers through the mounted socket), the
# compose v2 plugin (the settings executor and the installer) and the buildx plugin, which makes
# `docker build` use the daemon's BuildKit: the head image an install or an update stamps
# (`deploy/overlay/build.mjs`) took 406 s on the legacy builder and 15 s on BuildKit, same base, no
# cache (measured 2026-11-24, LOR-962). Static binaries, no daemon.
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

# Where docker-guard's socket lives (packages/install/docker-guard.mjs). A named volume mounted here starts as a copy of this directory,
# ownership included, which is what lets the guard (uid 1000) create the socket the browser broker connects to.
RUN mkdir -p /run/docker-guard && chown 1000:1000 /run/docker-guard

COPY --from=install /opt/assistant /opt/assistant
WORKDIR /opt/assistant
ENV ASSISTANT_REPO_ROOT=/opt/assistant
USER 1000:1000
CMD ["node", "packages/cli/bin/assistant.mjs", "--help"]

# ---------------------------------------------------------------------------------------------
FROM services AS worker
ARG TARGETARCH
ARG OMP_VERSION=19.4.1
ARG OMP_SHA256_AMD64=475506912c5973958ceafb8ccfb1a52ef0208a46eb37daf74b726d7faad0a9cc
ARG OMP_SHA256_ARM64=6bedfa2586156e7afdea5885c994b4f46e9b60369cb044c67d7bdca8e36af320
ARG GH_VERSION=2.102.0
ARG GH_SHA256_AMD64=bb766f710eef8ede859c18578c72c327597cd4c8a85b06001b1f3843c6019386
ARG GH_SHA256_ARM64=7862c86c72f43df3a2d93ddde6f473285b4e2af61b494849846827e513ef6484

USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssh-client ripgrep \
    && rm -rf /var/lib/apt/lists/*

# gh from the release tarball (the apt repository serves only the newest build, which no digest can pin), installed under /usr/lib/assistant: the `gh` on PATH is the wrapper below.
# omp, the one coding agent, a binary, below.
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) omp_arch=x64;   omp_sha="${OMP_SHA256_AMD64}"; gh_arch=amd64; gh_sha="${GH_SHA256_AMD64}" ;; \
      arm64) omp_arch=arm64; omp_sha="${OMP_SHA256_ARM64}"; gh_arch=arm64; gh_sha="${GH_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/gh.tgz "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${gh_arch}.tar.gz"; \
    echo "${gh_sha}  /tmp/gh.tgz" | sha256sum -c -; \
    mkdir -p /usr/lib/assistant; \
    tar -xzf /tmp/gh.tgz --strip-components=2 -C /usr/lib/assistant "gh_${GH_VERSION}_linux_${gh_arch}/bin/gh"; \
    rm /tmp/gh.tgz; \
    curl -fsSL -o /usr/local/bin/omp "https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}/omp-linux-${omp_arch}"; \
    echo "${omp_sha}  /usr/local/bin/omp" | sha256sum -c -; \
    chmod 755 /usr/local/bin/omp

# LOR-813: a run on a repository the GitHub App covers is given no token to keep, only its channel's address and a key (ASSISTANT_RUN_CHANNEL, ASSISTANT_RUN_KEY). The git credential
# helper answers `git push` and `git fetch` by asking that channel for a fresh installation token (git's system configuration, so the agent's own home, a tmpfs, holds nothing of
# it), and the `gh` wrapper, which is the `gh` on PATH (the real binary is /usr/lib/assistant/gh), does the same before it runs `gh`. Both use curl, which the services image has.
RUN install -m 0755 /opt/assistant/deploy/install/git-credential-assistant-github /usr/local/bin/git-credential-assistant-github \
    && install -m 0755 /opt/assistant/deploy/install/gh /usr/local/bin/gh \
    && git config --system credential.helper assistant-github

# LOR-1152: `vera-lease`, the way a run uses a key it holds a grant on: it asks the same channel for a short LEASE and turns it into a git credential, an AWS `credential_process`, a Docker
# login, a variable or a file for one command (`docs/servers/secrets-broker.md`, "Using a leased key from a run"). Nothing is configured system-wide: a run says which key serves which tool.
# A node script of one file: the image's node runs it. The sandbox image of the plan does not exist yet; it takes the same two files.
RUN install -m 0755 /opt/assistant/deploy/install/vera-lease /usr/local/bin/vera-lease \
    && install -m 0755 /opt/assistant/deploy/install/docker-credential-vera-lease /usr/local/bin/docker-credential-vera-lease

# pnpm for a repo's `setupCommands`.
COPY --from=pnpm /usr/local/lib/node_modules/pnpm /usr/local/lib/node_modules/pnpm
RUN ln -s ../lib/node_modules/pnpm/bin/pnpm.cjs /usr/local/bin/pnpm

USER 1000:1000
