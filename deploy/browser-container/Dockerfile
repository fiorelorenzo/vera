# LOR-529: the image a client voice's browser runs in (packages/harness-container).
#
# Build from the repo root, with this directory as the build context:
#   docker build -t assistant-browser:158.0.8127.36-mcp1.10.1 deploy/browser-container
#
# What is pinned, and why each pin is the kind it is:
#   - the base image by digest, so a moved `node:24-bookworm-slim` tag changes nothing here;
#   - Chrome by exact version AND sha256 of the archive. Google's apt repository serves only
#     the newest stable, so an apt pin stops existing within weeks; Chrome for Testing keeps
#     every version at a fixed URL, and the digest makes "exactly these bytes" checkable
#     (a pinned source, not a moving tag). CHROME_VERSION selects the
#     URL and CHROME_SHA256 must match what it serves, so bumping one without the other fails the
#     build instead of installing an unchecked file;
#   - chrome-devtools-mcp by `package-lock.json` (package.json beside this file names the one
#     dependency; `npm ci` installs exactly the locked tarball and fails on an integrity
#     mismatch). The package ships its dependencies bundled, so the tree is one tarball today;
#     the lockfile is what keeps it that way if a later release starts declaring any.
# The Debian packages Chrome needs float with the base image's own repository, which is the one
# thing here that is not byte-pinned; they are runtime libraries, not code this product calls.
#
# The screen (LOR-764): Xtigervnc is the X display Chrome runs on and the VNC server a person's handoff is carried from,
# xrandr resizes it for the full-screen fit, and openbox is what lets a window be maximised to it. Both are Debian packages of the base image's own repository, like the libraries above.
#
# The same image also runs the egress sidecar (egress-proxy.mjs, LOR-544): one pin, one build,
# and the sidecar gets the same non-root user and no more than node needs.
#
# Nothing in the image holds a secret: the per-instance bearer arrives as an environment
# variable at `docker run` (packages/harness-container/docker.mjs).
FROM node:24-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6

ARG CHROME_VERSION=158.0.8127.36
ARG CHROME_SHA256=dba9cc838e1ce269c33ea68170881127bd15d078fc3ca5891c90802819a4d7c7

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates unzip fonts-liberation \
        libasound2 libatk-bridge2.0-0 libatk1.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 \
        libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 \
        libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
        tigervnc-standalone-server x11-xserver-utils openbox \
    && rm -rf /var/lib/apt/lists/*

ADD https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/linux64/chrome-linux64.zip /tmp/chrome.zip
RUN echo "${CHROME_SHA256}  /tmp/chrome.zip" | sha256sum -c \
    && unzip -q /tmp/chrome.zip -d /opt \
    && mv /opt/chrome-linux64 /opt/chrome \
    && rm /tmp/chrome.zip

COPY package.json package-lock.json /opt/mcp/
RUN cd /opt/mcp && npm ci --omit=dev --no-audit --no-fund

COPY front.mjs screen.mjs entrypoint.mjs egress-proxy.mjs openbox-rc.xml /opt/browser/
# Made readable here, not taken from the checkout: a checkout made under a restrictive umask (install.sh --source on a hardened box) gave 0600 files
# the browser's own user could not read, and every instance exited at its first line (EACCES on /opt/browser/egress-proxy.mjs, measured 2026-11-01).
RUN chmod -R a+rX /opt/browser /opt/mcp

# A dedicated non-root user. The two directories are created and owned here because Docker
# seeds a new named volume from the image's directory, ownership included, which is what makes
# a fresh volume writable by this user and not by root.
RUN useradd --uid 10001 --user-group --no-create-home --shell /usr/sbin/nologin browser \
    && mkdir -p /data/profile /data/workspace \
    && chown -R browser:browser /data

USER browser
ENV HOME=/tmp
WORKDIR /opt/browser
EXPOSE 8931
HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=12 \
    CMD node -e "fetch('http://127.0.0.1:8931/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["node", "/opt/browser/entrypoint.mjs"]
