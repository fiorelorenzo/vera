#!/bin/bash
# LOR-752: builds the images of a release and publishes it (docs/install.md, "Publishing a release and installing it from the registry"). The head's base image, the services, the worker and the
# browser image are built on this machine's engine (its layer cache makes a rebuild cheap), and then pushed from a throwaway Docker-in-Docker engine they are streamed into:
#
#   - a push from the machine's own engine was answered `denied` on its first run (2026-11-02), for the head's base and the browser image, in packages the repository's token may write.
#     What fits is a layer mount: the engine remembers which package a layer was last pushed to or pulled from and asks the registry to mount it from there, and a package the login may not
#     read (one a person pushed by hand with their own token) is refused for the whole push. [INFERENCE: the registry's answer names no cause.] A fresh engine only knows the packages this run pushed;
#   - the login (`ASSISTANT_REGISTRY_USER`, `ASSISTANT_REGISTRY_TOKEN`: the workflow's own `GITHUB_TOKEN`, `packages: write`) lives in a temporary Docker config directory that is removed at the
#     end, so the machine's own stored registry login is neither used nor overwritten.
#
#   deploy/install/publish-release.sh --registry ghcr.io/<owner> --version <1.4.0> [--from <oldest release that may update to this one>] [--source <repository url>]
#
# `--source` is the repository the images belong to (default: GITHUB_SERVER_URL/GITHUB_REPOSITORY when set): every image carries it as `org.opencontainers.image.source`, which links a GHCR
# package to its repository. Run from a checkout with the upstream `v*` tags (the head's base tag names the nearest one: `git fetch https://github.com/danny-avila/LibreChat.git 'refs/tags/v*:refs/tags/v*'`).
# The images are linux/amd64, the platform of the machine that builds them.
set -euo pipefail

REGISTRY="${ASSISTANT_REGISTRY:-}"
VERSION=""
FROM=""
SOURCE=""
if [ -n "${GITHUB_SERVER_URL:-}" ] && [ -n "${GITHUB_REPOSITORY:-}" ]; then SOURCE="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY"; fi
die() { echo "publish-release: $*" >&2; exit 1; }
while [ $# -gt 0 ]; do
  case "$1" in
    --registry) [ $# -ge 2 ] || die "--registry needs a value"; REGISTRY="$2"; shift 2 ;;
    --version) [ $# -ge 2 ] || die "--version needs a value"; VERSION="$2"; shift 2 ;;
    --from) [ $# -ge 2 ] || die "--from needs a value"; FROM="$2"; shift 2 ;;
    --source) [ $# -ge 2 ] || die "--source needs a value"; SOURCE="$2"; shift 2 ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done
[ -n "$REGISTRY" ] || die "--registry <prefix> (or ASSISTANT_REGISTRY) is required"
[ -n "$VERSION" ] || die "--version is required"
[ -n "${ASSISTANT_REGISTRY_USER:-}" ] || die "ASSISTANT_REGISTRY_USER is not set"
[ -n "${ASSISTANT_REGISTRY_TOKEN:-}" ] || die "ASSISTANT_REGISTRY_TOKEN is not set"
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
cd "$repo"
node -e 'import("./packages/install/update/release.mjs").then((m) => { if (!m.isVersion(process.argv[1])) { console.error(`"${process.argv[1]}" is not a release version (1.4.0, or 1.4.0-rc.1)`); process.exit(1); } })' "$VERSION"

label=()
if [ -n "$SOURCE" ]; then label=(--label "org.opencontainers.image.source=$SOURCE"); fi
chrome="$(sed -n 's/^ARG CHROME_VERSION=//p' deploy/browser-container/Dockerfile)"
mcp="$(node -p "require('./deploy/browser-container/package.json').dependencies['chrome-devtools-mcp']")"
browser="assistant-browser:$chrome-mcp$mcp"

# The head's base is the largest image of a release (4.3 GB) and changes only when `apps/librechat` does: when the registry already has this tree's base (an earlier release's), the
# release names that one, and it is neither built, streamed nor pushed again (LOR-965).
published="$(node deploy/fork/base-image.mjs --published "$REGISTRY" | sed -n 's/^published //p')"
if [ -n "$published" ]; then echo "the registry has this source's base already: $published"; fi

echo "== building the images on this machine's engine"
src=""
if [ -z "$published" ]; then
  node deploy/fork/base-image.mjs --ensure
  src="$(node --input-type=module -e 'import { defaultBaseImage } from "./deploy/fork/base-image.mjs"; console.log(defaultBaseImage());')"
fi
# The three images are built side by side (the engine's BuildKit shares the stages services and worker have in common), each into its own log, printed whole when it ends.
logs="$(mktemp -d)"
builds=()
for target in services worker; do
  docker build "${label[@]}" -f deploy/install/Dockerfile --target "$target" -t "assistant-$target:$VERSION" . >"$logs/$target.log" 2>&1 &
  builds+=("$!:$target")
done
docker build "${label[@]}" -t "$browser" deploy/browser-container >"$logs/browser.log" 2>&1 &
builds+=("$!:browser")
failed=""
for build in "${builds[@]}"; do
  if ! wait "${build%%:*}"; then failed="$failed ${build#*:}"; fi
  echo "--- the ${build#*:} image"
  cat "$logs/${build#*:}.log"
done
rm -rf "$logs"
[ -z "$failed" ] || die "building failed:$failed"

echo "== a throwaway engine to push from"
dind="assistant-publish-$$"
config="$(mktemp -d)"
# The throwaway engine is a container of the machine's own engine: DOCKER_HOST points at the former by then, so the removal must not use it.
cleanup() { env -u DOCKER_HOST docker rm -fv "$dind" >/dev/null 2>&1 || true; rm -rf "$config"; }
trap cleanup EXIT INT TERM
dind_image="$(node --input-type=module -e 'import { DIND_IMAGE } from "./packages/install/isolation-image.mjs"; console.log(DIND_IMAGE);')"
docker image inspect "$dind_image" >/dev/null 2>&1 || docker pull -q "$dind_image" >/dev/null
docker run -d --name "$dind" --privileged --label assistant-publish=1 -e DOCKER_TLS_CERTDIR= -p 127.0.0.1::2375 -v /var/lib/docker "$dind_image" >/dev/null
port="$(docker port "$dind" 2375/tcp | head -n 1 | sed 's/.*://')"
export DOCKER_HOST="tcp://127.0.0.1:$port"
for i in $(seq 1 60); do
  docker info >/dev/null 2>&1 && break
  [ "$i" -lt 60 ] || die "the throwaway engine did not answer in 60 s"
  sleep 1
done
echo "streaming the images into it"
env -u DOCKER_HOST docker save ${src:+"$src"} "assistant-services:$VERSION" "assistant-worker:$VERSION" "$browser" | docker load >/dev/null

echo "== pushing from it, logged in with a temporary config"
export DOCKER_CONFIG="$config"
printf '%s' "$ASSISTANT_REGISTRY_TOKEN" | docker login "${REGISTRY%%/*}" -u "$ASSISTANT_REGISTRY_USER" --password-stdin >/dev/null
if [ -n "$published" ]; then
  head="$published"
else
  log="$(mktemp)"
  node deploy/fork/base-image.mjs --ensure --push "$REGISTRY" ${SOURCE:+--source "$SOURCE"} | tee "$log"
  head="$(sed -n 's/^pushed //p' "$log" | tail -n 1)"
  rm -f "$log"
fi
[ -n "$head" ] || die "the base image push printed no reference"
node deploy/install/release.mjs publish --registry "$REGISTRY" --version "$VERSION" ${FROM:+--from "$FROM"} ${SOURCE:+--source "$SOURCE"} \
  --head "$head" --services "assistant-services:$VERSION" --worker "assistant-worker:$VERSION" --browser "$browser"
