# The image a sandbox run executes in (the run tool of the workspace service): a rich toolbox where code installs what else it needs.
#
# Build from the repo root, which is the build context (the image carries `deploy/lease/vera-lease`, which the worker image carries too):
#   docker build -t vera-sandbox -f deploy/sandbox/Dockerfile .                      # the base image
#   docker build --target chrome -t vera-sandbox-chrome -f deploy/sandbox/Dockerfile .   # the same with headless Chrome, which an administrator turns on (`sandbox.chrome`)
#
# Contents: Python 3 with uv and pandas, numpy, requests, openpyxl, matplotlib (headless, Agg), xlsxwriter, xlrd, python-docx, pillow, pypdf and pdfplumber, so a chart or a document needs no install; tesseract with Italian and English data and ocrmypdf, which turn a scan into text; Node 26 with npm and pnpm; a compiler toolchain, git, curl, jq, sqlite3, pandoc, ffmpeg,
# poppler-utils and fonts. The pip, uv and npm caches follow HOME (`sandbox-entry`), which a run mounts from the person's own home. A run has no network interface: where the installation runs the
# sandbox egress service the entry pipes 127.0.0.1:3128 to the person's own socket (`egress-forward.mjs`) and sets the proxy variables, so pip, npm, curl and git reach public sites through it. A run that
# was given keys (`secrets` of the run tool) also has `vera-lease`, which leases them through a second socket of the same directory (127.0.0.1:3129).
#
# What is pinned: the base image by digest (the same line `deploy/install/Dockerfile` carries, one pin entry in `deploy/pins/manifest.json`), pnpm and Chrome by exact
# version, Chrome also by the sha256 of its archive, the Python libraries by version (`requirements.txt`, which holds uv too). The Debian packages float with the base image's own repository.
# Nothing in the image holds a secret: a run is given a token of its own when it names keys, and the broker judges every lease.
# The Chrome variant's archive, one stage per architecture: `TARGETARCH` picks it.
ARG CHROME_VERSION=158.0.8127.36
ARG NODE_IMAGE=node:26-trixie-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818

FROM scratch AS chrome-amd64
ARG CHROME_VERSION
ADD https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/linux64/chrome-linux64.zip /chrome.zip

FROM scratch AS chrome-arm64
ARG CHROME_VERSION
ADD https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/linux-arm64/chrome-linux-arm64.zip /chrome.zip

FROM chrome-${TARGETARCH} AS chrome-archives

FROM ${NODE_IMAGE} AS base
ARG PNPM_VERSION=9.15.9

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates build-essential git curl jq sqlite3 pandoc ffmpeg poppler-utils unzip zip xz-utils \
        tesseract-ocr tesseract-ocr-eng tesseract-ocr-ita \
        python3 python3-venv python3-dev fonts-liberation fonts-dejavu-core fonts-noto-core fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

# uv and the data libraries live in one environment on PATH: `uv run --with <package>` and a plain `python` both find it.
COPY deploy/sandbox/requirements.txt /tmp/requirements.txt
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir "$(grep '^uv==' /tmp/requirements.txt)" \
    && /opt/venv/bin/uv pip install --python /opt/venv/bin/python --no-cache -r /tmp/requirements.txt \
    && rm /tmp/requirements.txt \
    && npm install -g --no-audit --no-fund "pnpm@${PNPM_VERSION}" \
    && npm cache clean --force

ENV PATH=/opt/venv/bin:$PATH \
    VIRTUAL_ENV=/opt/venv \
    UV_PYTHON=/opt/venv/bin/python \
    UV_LINK_MODE=copy \
    PYTHONDONTWRITEBYTECODE=1 \
    MPLBACKEND=Agg

COPY deploy/sandbox/sandbox-entry /usr/local/bin/sandbox-entry
COPY deploy/sandbox/egress-forward.mjs /usr/local/lib/vera/egress-forward.mjs
COPY deploy/lease/vera-lease /usr/local/bin/vera-lease
RUN chmod 0755 /usr/local/bin/sandbox-entry /usr/local/bin/vera-lease \
    && useradd --uid 10002 --user-group --create-home --home-dir /home/sandbox --shell /bin/bash sandbox
USER sandbox
WORKDIR /home/sandbox
ENTRYPOINT ["sandbox-entry"]
CMD ["bash"]

# The Chrome variant: Chrome for Testing at the version the browser image runs, with the libraries it needs.
FROM base AS chrome
ARG TARGETARCH
ARG CHROME_SHA256=dba9cc838e1ce269c33ea68170881127bd15d078fc3ca5891c90802819a4d7c7
ARG CHROME_SHA256_ARM64=f811b64a50cbc73f94fda7b3f3b3bf62be5d9409b3207e6ead9b61e6706afffe
USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libasound2 libatk-bridge2.0-0 libatk1.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 \
        libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 \
        libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
    && rm -rf /var/lib/apt/lists/*
RUN --mount=type=bind,from=chrome-archives,target=/tmp/archives \
    case "${TARGETARCH}" in \
      amd64) platform=linux64; sum="${CHROME_SHA256}" ;; \
      arm64) platform=linux-arm64; sum="${CHROME_SHA256_ARM64}" ;; \
      *) echo "Chrome for Testing has no pin for ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && echo "${sum}  /tmp/archives/chrome.zip" | sha256sum -c \
    && unzip -q /tmp/archives/chrome.zip -d /opt \
    && mv "/opt/chrome-${platform}" /opt/chrome \
    && ln -s /opt/chrome/chrome /usr/local/bin/chrome \
    && ln -s /opt/chrome/chrome /usr/local/bin/google-chrome
# Chrome refuses its own sandbox inside an unprivileged container: the container is the sandbox, so a run starts it with `chrome --no-sandbox --headless`.
ENV CHROME_BIN=/opt/chrome/chrome
USER sandbox

# The default target is the base image: a build with no `--target` gives the last stage, so the base is named last.
FROM base AS sandbox
