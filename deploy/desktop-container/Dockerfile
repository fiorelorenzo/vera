# A throwaway desktop for one app: LibreOffice on its own X display, NVIDIA NOCA's desktop controller, and a front on a Unix socket that is the
# one way in (docs/develop/servers/desktop-container.md). EXPERIMENTAL: the workspace service may open one (`features.desktop`), no release publishes it.
#
# Build from the repo root, with this directory as the build context:
#   docker build -t vera-desktop:noca0.0.2 deploy/desktop-container
#
# What is pinned, and why each pin is the kind it is:
#   - the two base images by digest, so a moved tag changes nothing here: Ubuntu for the desktop, and the Node image the browser container
#     uses, of which only the `node` binary is taken (Ubuntu 24.04's own `nodejs` is an end-of-life line);
#   - NOCA by the commit of its release tag AND the sha256 of that commit's archive. It publishes binaries, but they unpack themselves under
#     /tmp and do not start where it is mounted noexec, so the controller is installed from source; only the desktop controller is taken;
#   - its Python dependencies by `requirements.lock`, every file by hash (requirements.in says how to write it again).
# The Ubuntu packages (LibreOffice among them) float with the base image's own repository, as the browser image's Debian libraries do.
#
# Nothing in the image holds a secret: the per-desktop bearer arrives as `DESKTOP_TOKEN` at `docker run`.
FROM node:26-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS node

FROM ubuntu:24.04@sha256:541f4bc68ba6724c7bbf055e3f8e9fd1be134f690a5521a22e7904249ed82f09 AS base

# The controller and its dependencies, assembled where pip and a build backend may be: neither reaches the final image.
FROM base AS controller
ARG NOCA_VERSION=0.0.2
ARG NOCA_COMMIT=0807956d52a0da2664259973ceb5d1e9122dd00f
ARG NOCA_SHA256=78c5f605b140d1b16ea3c78115c2c4fc5dd0c6d2008fbb30363c0586c72f6424
# A few dependencies are source-only (pyautogui and its parts): they build with Ubuntu's own setuptools, never one pip downloads unchecked.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates python3 python3-pip python3-setuptools python3-wheel \
    && rm -rf /var/lib/apt/lists/*
COPY requirements.lock /tmp/requirements.lock
RUN pip install --require-hashes --no-deps --no-build-isolation --no-cache-dir --break-system-packages --target /opt/noca/deps -r /tmp/requirements.lock
ADD https://github.com/NVIDIA/NOCA/archive/${NOCA_COMMIT}.tar.gz /tmp/noca.tgz
RUN echo "${NOCA_SHA256}  /tmp/noca.tgz" | sha256sum -c \
    && tar -xzf /tmp/noca.tgz -C /opt/noca --strip-components=2 \
        NOCA-${NOCA_COMMIT}/controllers/computer_controller NOCA-${NOCA_COMMIT}/controllers/service_transport.py \
        NOCA-${NOCA_COMMIT}/controllers/LICENSE NOCA-${NOCA_COMMIT}/controllers/NOTICE NOCA-${NOCA_COMMIT}/controllers/THIRD_PARTY_NOTICES.md \
    && echo "NOCA ${NOCA_VERSION} (${NOCA_COMMIT}), https://github.com/NVIDIA/NOCA" > /opt/noca/VERSION \
    && cd /opt/noca/computer_controller && rm -rf tests scripts legacy packaging docs \
    && python3 -m compileall -q /opt/noca/computer_controller \
    && PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=/opt/noca:/opt/noca/deps python3 -c "import computer_controller.main"

FROM base
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        openssl libatomic1 \
        tigervnc-standalone-server xauth openbox dbus-daemon at-spi2-core \
        python3 python3-gi python3-pyatspi gir1.2-atspi-2.0 gir1.2-gtk-3.0 \
        libreoffice-writer libreoffice-calc libreoffice-impress libreoffice-gtk3 fonts-liberation \
    && rm -rf /var/lib/apt/lists/*

COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/LICENSE /usr/local/share/doc/node/LICENSE
COPY --from=controller /opt/noca /opt/noca
# Macros never run, no first-start dialog, no question about linked content: final, so neither a document nor a user profile changes it.
# (Ubuntu's LibreOffice has no update checker at all.)
COPY lockdown.xcd /usr/lib/libreoffice/share/registry/zz-lockdown.xcd
COPY entrypoint.mjs front.mjs document.mjs watch.py /opt/desktop/
# Made readable here, not taken from the checkout, which a restrictive umask may have made 0600.
RUN chmod -R a+rX /opt/desktop /opt/noca /usr/lib/libreoffice/share/registry/zz-lockdown.xcd

# Uid 1000 (Ubuntu's own `ubuntu`), the user of the service that owns the desktop's two directories and removes them.
# The document directory and the one the front's socket is in are the caller's to bind.
RUN mkdir -p /data/documents /run/desktop \
    && chown 1000:1000 /data/documents /run/desktop

USER 1000:1000
ENV HOME=/tmp
WORKDIR /opt/desktop
HEALTHCHECK --interval=5s --timeout=3s --start-period=15s --retries=6 \
    CMD node -e "require('node:http').get({socketPath:'/run/desktop/front.sock',path:'/health'},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"
ENTRYPOINT ["node", "/opt/desktop/entrypoint.mjs"]
