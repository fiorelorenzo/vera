# The image a delegated run executes in (`vera-code-runner`): the pinned omp with what it and a repo's work need. The runner starts one container per run from it and drives
# omp over the container's stdin and stdout (`runner/rpc.mjs`); nothing of the runner or of the installation is inside.
#
# One image, two postures, chosen by the flags the container is started with (`matrix/matrix.mjs` holds them, and measures both):
#   strict   `--cap-drop ALL --security-opt no-new-privileges`, Docker's seccomp profile, a read-only root
#   nested   for repos whose tests start containers: default capabilities, `seccomp=unconfined`, `apparmor=unconfined`, `systempaths=unconfined`, `/dev/fuse` and
#            `/dev/net/tun`; never `--privileged`, never the host's socket. `vera-nested <command>` runs the command with a rootless Podman's Docker-compatible
#            socket at `DOCKER_HOST`.
#
# Build from the repo root, which is the build context (`Dockerfile.dockerignore` beside this file sends the daemon only what is copied):
#   docker build -t vera-code-runner -f deploy/runner/Dockerfile .
#   docker build --target chrome -t vera-code-runner-chrome -f deploy/runner/Dockerfile .   # the same with headless Chromium
#
# What is pinned: omp by version and by the sha256 of each architecture's binary (`runner/omp-pin.json` carries the same values; `deploy/pins/manifest.json` moves them
# together, from the release's signed checksum list, with the sha256 of its licence), the base image by digest, pnpm by version and integrity. The Debian packages float
# with the base image's own repository.
# Nothing in the image holds a secret: a run is given a token of its own, and takes keys from the secrets broker with `vera-lease`.
ARG NODE_IMAGE=node:26-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818

FROM ${NODE_IMAGE} AS omp
ARG OMP_VERSION=19.8.6
ARG OMP_SHA256_AMD64=db61442cb892ff15771242432255121a56adc16f8204dbe0f4fd8dc042e36d14
ARG OMP_SHA256_ARM64=f10129bb10f23627e532d045ea83163c5e6d02ed6d9c2579377f43488cc2f1db
ARG OMP_LICENSE_SHA256=16c45f9d667442781f03fa198914cc39abcaa48ec5ed8f644643e554ca2fbf63
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) asset=omp-linux-x64; sum="${OMP_SHA256_AMD64}" ;; \
      arm64) asset=omp-linux-arm64; sum="${OMP_SHA256_ARM64}" ;; \
      *) echo "omp has no pin for ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /omp "https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}/${asset}"; \
    echo "${sum}  /omp" | sha256sum -c -; \
    chmod 0555 /omp; \
    curl -fsSL -o /LICENSE "https://github.com/can1357/oh-my-pi/releases/download/v${OMP_VERSION}/LICENSE"; \
    echo "${OMP_LICENSE_SHA256}  /LICENSE" | sha256sum -c -

FROM ${NODE_IMAGE} AS base
ARG PNPM_VERSION=9.15.9
ARG PNPM_INTEGRITY=sha512-aARhQYk8ZvrQHAeSMRKOmvuJ74fiaR1p5NQO7iKJiClf1GghgbrlW1hBjDolO95lpQXsfF+UA+zlzDzTfc8lMQ==
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git jq openssh-client unzip xz-utils build-essential python3 poppler-utils \
        podman podman-docker crun uidmap libcap2-bin fuse-overlayfs passt netavark aardvark-dns nftables catatonit \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir /tmp/pnpm \
    && cd /tmp/pnpm \
    && npm pack --silent "pnpm@${PNPM_VERSION}" > /dev/null \
    && node -e 'const [file, want] = process.argv.slice(1); const got = "sha512-" + require("crypto").createHash("sha512").update(require("fs").readFileSync(file)).digest("base64"); if (got !== want) { console.error(file + " is " + got + ", not " + want); process.exit(1) }' "pnpm-${PNPM_VERSION}.tgz" "${PNPM_INTEGRITY}" \
    && npm install -g --no-audit --no-fund "./pnpm-${PNPM_VERSION}.tgz" \
    && cd / \
    && npm cache clean --force \
    && rm -rf /tmp/pnpm
# Root owns the binary and nothing may write it: a run cannot update or replace omp. omp is MIT: its notice goes where it goes. The gate is the extension a run's omp
# loads; from the image, a run cannot change it.
COPY --from=omp /omp /opt/vera/omp/omp
COPY --from=omp /LICENSE /opt/vera/omp/LICENSE
COPY --chmod=0444 runner/gate.mjs /opt/vera/gate.mjs
# The runner of the same release, which a paired machine's client takes out of the image it is told to run cards in (`runner/executor.mjs`).
COPY runner /opt/vera/runner
COPY deploy/lease/vera-lease /usr/local/bin/vera-lease
COPY deploy/lease/docker-credential-vera-lease /usr/local/bin/docker-credential-vera-lease
RUN chmod 0755 /usr/local/bin/vera-lease /usr/local/bin/docker-credential-vera-lease
# Rootless Podman inside the container, for the nested posture. The subordinate ids stay under 65536, so they exist where the container itself runs in a user namespace.
# There is no systemd and no delegated cgroup in the container: nested containers run without limits of their own, within the run container's.
COPY deploy/runner/containers.conf deploy/runner/storage.conf deploy/runner/registries.conf /etc/containers/
COPY --chmod=0755 deploy/runner/vera-nested /usr/local/bin/vera-nested
# `docker` is Podman's stand-in, for tests that call the command; without this file it says so on every call.
RUN touch /etc/containers/nodocker
# The two id mappers carry file capabilities instead of Debian's setuid bit: as setuid root they are not the owner of the run user's namespace, and without
# `CAP_SYS_ADMIN`, which no posture grants, the kernel refuses their write to `uid_map`.
RUN chmod u-s /usr/bin/newuidmap /usr/bin/newgidmap && setcap cap_setuid+ep /usr/bin/newuidmap && setcap cap_setgid+ep /usr/bin/newgidmap
RUN printf 'node:1:999\nnode:1001:64535\n' > /etc/subuid && cp /etc/subuid /etc/subgid \
    && mkdir -p /home/node/.local/share/containers /cache && chown -R node:node /home/node/.local /cache
# uid 1000, the `node` user of the base image.
USER node
WORKDIR /home/node
CMD ["/opt/vera/omp/omp", "--version"]

# The Chrome variant, for UI proofs: Debian's Chromium, which exists for amd64 and arm64 alike (a Mac's container engine runs arm64).
FROM base AS chrome
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-core fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*
# Chrome refuses its own sandbox inside an unprivileged container: the container is the sandbox.
ENV CHROME_BIN=/usr/bin/chromium
USER node

# The default target is the image without Chrome: a build with no `--target` gives the last stage.
FROM base AS runner
