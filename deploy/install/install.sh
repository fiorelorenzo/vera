#!/bin/sh
# Installs Vera on a machine that has nothing but Docker (docs/self-host/install.md).
#
#   ./install.sh --registry ghcr.io/<owner> --head-image <ref> [installer options]
#   ./install.sh --source <checkout of this repository> --head-image <ref> [installer options]
#   ./install.sh [--root <dir>] backup  [--out <dir>] [--passphrase-file <f> | --key-file <f> | --new-key-file <f>]   (docs/operate/running.md)
#   ./install.sh [--root <dir>] restore <archive> [--passphrase-file <f> | --key-file <f>] [--force]
#   ./install.sh [--root <dir>] coding-data [list | remove [--export <file.tar.gz> | --no-export] [--yes]]   (what the coding work of earlier releases left on disk, and its removal after an export)
#   ./install.sh --registry <prefix> --release <version> [installer options]                       (a release: images pinned by digest)
#   ./install.sh [--root <dir>] export --out <dir> [--person <address>] [--encrypt]                  (the installation's data, or an ended person's, in open formats)
#   ./install.sh [--root <dir>] files migrate [--dry-run]                                           (move the files on this disk into the bucket of storage.files, docs/develop/servers/file-storage.md)
#   ./install.sh [--root <dir>] version [--check]                                                    (what runs, and the newest release)
#   ./install.sh [--root <dir>] update [--to <version>] [--dry-run]                                  (no downtime, goes back by itself when its own check fails)
#   ./install.sh [--root <dir>] rollback [--allow-downtime]                                          (back to the release the last update replaced)
#
# This script does the three things that cannot be done from inside a container: it gets the two product
# images (pulled from a registry, or built from a checkout), it gives the install root to the user the services
# run as (uid 1000), and it starts the installer, `veractl install`, in a container of its own with the
# Docker socket and the root mounted at the paths they have on the host. The installer asks for the rest
# (the domain, how the head is reached, the model, the first admin); everything it asks it also takes as an
# option, and a secret only ever from the environment or a file, never from an argument:
#
#   ANTHROPIC_API_KEY  MODEL_API_KEY  VERA_ADMIN_PASSWORD  OIDC_CLIENT_ID  OIDC_CLIENT_SECRET   (names; values are not echoed here;
#   none is required)
#
# Options of this script (the rest, up to the end, go to the installer: `veractl install --help`):
#   --root <dir>        where the box keeps its files (default /srv/vera)
#   --registry <prefix> pull <prefix>/vera-services (default: $VERA_REGISTRY);
#                       with neither a registry nor --source, the images must already be on the machine (docker load)
#   --version <tag>     the image tag to pull or to build (default: latest)
#   --release <version> install a release: `<registry>/vera-release:<version>` names the head, services, browser and sandbox images by digest (published by
#                       `node deploy/install/release.mjs publish`), and the installation records it as the version it runs. Needs a registry
#   --source <dir>      build the images from this checkout instead of pulling them
#   --head-image <ref>  the base image the head is built from (default: $VERA_HEAD_IMAGE)
#   --embedding-model <dir>  (an installer option) memory's embedding model from local files, for a host with no internet (docs/self-host/install.md)
#
# A private registry (a GHCR package is private until its owner publishes it): set VERA_REGISTRY_USER and VERA_REGISTRY_TOKEN
# (a token that may read packages); the script logs in with the token on stdin before it pulls. The head's base image is pulled
# by the installer itself with the same login, from `--head-image` (`<registry>/librechat:<base tag>`, which
# `deploy/fork/base-image.mjs --push` publishes).
#
# Needs: a running Docker engine reachable on its default socket, and the right to use it. Nothing else.
set -eu

ROOT="${VERA_ROOT:-/srv/vera}"
REGISTRY="${VERA_REGISTRY:-}"
VERSION="latest"
VERSION_GIVEN=""
RELEASE=""
SOURCE=""
HEAD_IMAGE="${VERA_HEAD_IMAGE:-}"

die() { echo "install: $*" >&2; exit 1; }

# Our own options come first; the first one this script does not know starts the installer's arguments.
while [ $# -gt 0 ]; do
  case "$1" in
    --root) [ $# -ge 2 ] || die "--root needs a value"; ROOT="$2"; shift 2 ;;
    --registry) [ $# -ge 2 ] || die "--registry needs a value"; REGISTRY="$2"; shift 2 ;;
    --version) [ $# -ge 2 ] || die "--version needs a value"; VERSION="$2"; VERSION_GIVEN=1; shift 2 ;;
    --release) [ $# -ge 2 ] || die "--release needs a value"; RELEASE="$2"; shift 2 ;;
    --source) [ $# -ge 2 ] || die "--source needs a value"; SOURCE="$2"; shift 2 ;;
    --head-image) [ $# -ge 2 ] || die "--head-image needs a value"; HEAD_IMAGE="$2"; shift 2 ;;
    -h|--help) sed -n '2,/^# Needs:/p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) break ;;
  esac
done

# `backup`, `restore`, `coding-data`, `export`, `version`, `update` and `rollback` run the same container as the installer, with the same mounts, and the command of that name instead of `install`.
SUB="install"
case "${1:-}" in
  backup|restore|coding-data|export|files|version|update|rollback) SUB="$1"; shift ;;
esac
[ -z "$RELEASE" ] || [ "$SUB" = "install" ] || die "--release is for an installation (an update names its release with --to)"
[ -z "$RELEASE" ] || [ -z "$SOURCE" ] || die "--release and --source name two different sources of the images"

command -v docker >/dev/null 2>&1 || die "docker is not installed or not on PATH"
docker info >/dev/null 2>&1 || die "the Docker engine does not answer: is it running, and may this user use it?"
case "$ROOT" in /*) ;; *) die "--root must be an absolute path (it is mounted at the same path inside the installer)" ;; esac
[ -z "${DOCKER_HOST:-}" ] || die "DOCKER_HOST is set: the installer and the services mount the engine's own socket, so the engine must be on this machine"
[ -S /var/run/docker.sock ] || die "/var/run/docker.sock is not the engine's socket on this machine"
DOCKER_GID="$(stat -c %g /var/run/docker.sock)"
# The one fact of the host's disk the installer's container cannot read: the space free where Docker keeps its images and volumes. `veractl install` judges it (its preflight warns, it never refuses).
DOCKER_ROOT_DIR="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
DOCKER_ROOT_FREE_KB=""
if [ -n "$DOCKER_ROOT_DIR" ]; then DOCKER_ROOT_FREE_KB="$(df -Pk "$DOCKER_ROOT_DIR" 2>/dev/null | awk 'NR==2 { print $4 }')" || DOCKER_ROOT_FREE_KB=""; fi

# A private registry: the user and a token come from the environment (the token on stdin, never an argument). The login lives in a
# temporary Docker config directory that is removed when this script ends (the logout), and that same directory is what the installer
# container is given, read-only, so that it can pull the head and browser images with the login too. Nothing is written to the
# user's own ~/.docker.
DOCKER_CONFIG_MOUNT=""
if [ -n "$REGISTRY" ] && [ -n "${VERA_REGISTRY_USER:-}" ] && [ -n "${VERA_REGISTRY_TOKEN:-}" ]; then
  # A private parent (0700, mktemp's own) holds the config directory: nobody else on this machine can walk to the file, and the installer container, which the
  # daemon starts and which sees only the inner directory, can read it as uid 1000 (0711 and 0644 inside).
  LOGIN_PARENT="$(mktemp -d)"
  trap 'rm -rf "$LOGIN_PARENT"' EXIT INT TERM
  LOGIN_DIR="$LOGIN_PARENT/docker"
  mkdir "$LOGIN_DIR"
  printf '%s' "$VERA_REGISTRY_TOKEN" | DOCKER_CONFIG="$LOGIN_DIR" docker login "${REGISTRY%%/*}" -u "$VERA_REGISTRY_USER" --password-stdin >/dev/null
  chmod 0711 "$LOGIN_DIR"
  chmod 0644 "$LOGIN_DIR"/config.json
  export DOCKER_CONFIG="$LOGIN_DIR"
  DOCKER_CONFIG_MOUNT="-v $LOGIN_DIR:/run/install-docker-config:ro -e DOCKER_CONFIG=/run/install-docker-config"
fi

# Run again over an installation with an older version, this script would put old images over data the newer release has migrated: refused here, before anything is pulled.
# The installation's own image is asked, which holds the record of what runs and knows how two versions compare. `veractl install` refuses it too.
WANTED="$RELEASE"; [ -n "$WANTED" ] || [ -z "$VERSION_GIVEN" ] || WANTED="$VERSION"
INSTALLED_ENV="$ROOT/admin/.config/vera/install.env"
if [ "$SUB" = "install" ] && [ -n "$WANTED" ] && [ -f "$INSTALLED_ENV" ]; then
  RUNNING_IMAGE="$(sed -n 's/^VERA_SERVICES_IMAGE=//p' "$INSTALLED_ENV" | tail -n 1)"
  OLDER='
const fs = require("node:fs");
const [root, wanted, image] = process.argv.slice(1);
import("./src/install/update/release.mjs").then(({ isVersion, compareVersions }) => {
  const states = root + "/admin/.local/state/vera";
  let running = (/(?:^|\/)vera-services:([^@\/]+)$/.exec(image) || [])[1];
  for (const id of fs.existsSync(states) ? fs.readdirSync(states) : []) {
    try { running = JSON.parse(fs.readFileSync(states + "/" + id + "/update/release.json", "utf8")).version; } catch {}
  }
  if (!isVersion(running) || !isVersion(wanted) || compareVersions(wanted, running) >= 0) return;
  console.error("install: this installation runs " + running + " and this command names " + wanted + ", which is older. Nothing was changed. Run it with " + running + ", or go back with `veractl rollback` (`install.sh rollback`)");
  process.exit(3);
});
'
  if [ -n "$RUNNING_IMAGE" ] && docker image inspect "$RUNNING_IMAGE" >/dev/null 2>&1; then
    guard=0
    docker run --rm --user 1000:1000 --network none -v "$ROOT:$ROOT:ro" --entrypoint node "$RUNNING_IMAGE" -e "$OLDER" "$ROOT" "$WANTED" "$RUNNING_IMAGE" || guard=$?
    [ "$guard" -ne 3 ] || exit 1
  fi
fi

SERVICES_IMAGE="vera-services:$VERSION"
PRELOADED=""
BROWSER_REF=""
SANDBOX_REF=""
SANDBOX_CHROME_REF=""
DESKTOP_REF=""
RUNNER_REF=""
RUNNER_CHROME_REF=""
INSTALL_ENV="$ROOT/admin/.config/vera/install.env"
case "$SUB" in
  version|update|rollback|coding-data|export|files)
    # An installation that exists runs these in its own services image (`veractl update` pulls the release's images itself, with the login the installer kept).
    [ -f "$INSTALL_ENV" ] || die "$SUB: no installation under $ROOT (no $INSTALL_ENV)"
    SERVICES_IMAGE="$(sed -n 's/^VERA_SERVICES_IMAGE=//p' "$INSTALL_ENV" | tail -n 1)"
    [ -n "$SERVICES_IMAGE" ] || die "$SUB: $INSTALL_ENV names no VERA_SERVICES_IMAGE"
    docker image inspect "$SERVICES_IMAGE" >/dev/null 2>&1 || die "$SUB: the installation's services image $SERVICES_IMAGE is not on this machine"
    ;;
  *)
# `backup` and `restore` on an installation that exists run in the image it runs, whatever its tag: only `--version` or `--source` asks for another.
INSTALLED=""
case "$SUB" in
  backup|restore)
    if [ -z "$VERSION_GIVEN$SOURCE" ] && [ -f "$INSTALL_ENV" ]; then INSTALLED="$(sed -n 's/^VERA_SERVICES_IMAGE=//p' "$INSTALL_ENV" | tail -n 1)"; fi ;;
esac
if [ -n "$INSTALLED" ] && docker image inspect "$INSTALLED" >/dev/null 2>&1; then
  SERVICES_IMAGE="$INSTALLED"
  [ -n "$REGISTRY" ] || PRELOADED=1
  echo "using $SERVICES_IMAGE, the installation's own"
elif [ -n "$INSTALLED" ] && [ -z "$REGISTRY" ]; then
  die "$SUB: the installation's services image $INSTALLED is not on this machine: docker load it, or pass --version <tag> or --registry <prefix>"
elif [ -n "$SOURCE" ]; then
  [ -f "$SOURCE/deploy/install/Dockerfile" ] || die "$SOURCE is not a checkout of this repository (no deploy/install/Dockerfile)"
  echo "building $SERVICES_IMAGE from $SOURCE ..."
  docker build -f "$SOURCE/deploy/install/Dockerfile" --target services -t "$SERVICES_IMAGE" "$SOURCE"
elif [ -n "$RELEASE" ]; then
  # A release: one small image of labels names the head, services, browser and sandbox images, each by digest. What runs is those digests, and the installation
  # records the version, so `veractl update` knows what it is updating from.
  [ -n "$REGISTRY" ] || die "--release needs --registry <prefix> (or VERA_REGISTRY)"
  REGISTRY="${REGISTRY%/}"
  echo "reading release $RELEASE from $REGISTRY ..."
  docker pull "$REGISTRY/vera-release:$RELEASE" >/dev/null || die "there is no release $RELEASE in $REGISTRY, or the login may not read it"
  release_label() {
    value="$(docker image inspect --format "{{ index .Config.Labels \"com.vera.release.$1\" }}" "$REGISTRY/vera-release:$RELEASE")"
    [ "$value" != "<no value>" ] || value=""
    printf '%s' "$value"
  }
  [ "$(release_label version)" = "$RELEASE" ] || die "the image tagged $RELEASE is not release $RELEASE"
  SERVICES_IMAGE="$(release_label services)"
  BROWSER_REF="$(release_label browser)"
  SANDBOX_REF="$(release_label sandbox)"
  # The Chrome variant is only recorded: it is pulled when an administrator turns it on (`sandbox.chrome`), and by `veractl update` then.
  SANDBOX_CHROME_REF="$(release_label sandbox-chrome)"
  # Pulled only where desktops are on (`features.desktop`), by the installer and the updates.
  DESKTOP_REF="$(release_label desktop)"
  # The images of a delegated run are only recorded: the paired machines that work cards pull them.
  RUNNER_REF="$(release_label runner)"
  RUNNER_CHROME_REF="$(release_label runner-chrome)"
  [ -z "$HEAD_IMAGE" ] || [ "$HEAD_IMAGE" = "$(release_label head)" ] || die "--head-image names another head than release $RELEASE does: a release names its own"
  HEAD_IMAGE="$(release_label head)"
  for ref in "$SERVICES_IMAGE" "$HEAD_IMAGE" "$BROWSER_REF" "$SANDBOX_REF"; do
    [ -n "$ref" ] || continue
    case "$ref" in *@sha256:*) ;; *) die "release $RELEASE names an image that is not pinned by digest: $ref" ;; esac
    echo "pulling $ref ..."
    docker pull "$ref" >/dev/null
  done
elif [ -z "$REGISTRY" ]; then
  # No registry: the images must already be here (an air-gapped machine: `docker load` them first).
  docker image inspect "$SERVICES_IMAGE" >/dev/null 2>&1 \
    || die "no registry and no $SERVICES_IMAGE here: pass --registry <prefix> (or set VERA_REGISTRY), --source <checkout> to build it, or docker load it first"
  echo "using $SERVICES_IMAGE, already on this machine"
  PRELOADED=1
else
  REGISTRY="${REGISTRY%/}"
  echo "pulling $REGISTRY/vera-services:$VERSION ..."
  docker pull "$REGISTRY/vera-services:$VERSION"
  docker tag "$REGISTRY/vera-services:$VERSION" "vera-services:$VERSION"
  # What the project runs is the digest of what was pulled, not the tag: a tag can move under a running install. The digest is recorded in
  # install.env by the installer, so a later `up` and the Settings service run exactly these bytes.
  SERVICES_IMAGE="$(docker image inspect --format '{{index .RepoDigests 0}}' "$REGISTRY/vera-services:$VERSION")"
fi
    ;;
esac

# The root is made, and owned, by a container that runs as root: this user may have no right to create it.
PARENT="$(dirname "$ROOT")"
docker run --rm --user 0 --network none -v "$PARENT:$PARENT" --entrypoint sh "$SERVICES_IMAGE" -c \
  "mkdir -p '$ROOT/admin' '$ROOT/home' '$ROOT/product' && chown 1000:1000 '$ROOT' '$ROOT/admin' '$ROOT/home' '$ROOT/product'"

# A directory this script has to make (the one a backup is written to, the one a new key file goes in) is made for uid 1000, the user the installer runs as in its container.
# One that already exists is left exactly as it is: it has to be writable by that user.
make_dir() {
  if [ -d "$1" ]; then return 0; fi
  mkdir -p "$1" || die "cannot make $1"
  docker run --rm --user 0 --network none -v "$1:/d" --entrypoint chown "$SERVICES_IMAGE" 1000:1000 /d || die "cannot give $1 to the installer's user"
}

# A secret file named on the command line is mounted read-only into the installer under a path of its own.
# The arguments are rotated through "$@" so that an argument with a space in it stays one argument.
MOUNTS=""
n=0
prev=""
archive_seen=""
count=$#
while [ "$count" -gt 0 ]; do
  arg="$1"
  shift
  case "$prev" in
    --anthropic-api-key-file|--model-api-key-file|--admin-password-file|--oidc-client-id-file|--oidc-client-secret-file|--passphrase-file|--key-file)
      [ -f "$arg" ] || die "$prev: $arg is not a file"
      n=$((n + 1))
      MOUNTS="$MOUNTS -v $(cd "$(dirname "$arg")" && pwd)/$(basename "$arg"):/run/install-secrets/$n:ro"
      set -- "$@" "/run/install-secrets/$n" ;;
    --new-key-file|--export)
      # A file that does not exist yet (a new key, the export of `coding-data`): its directory is mounted at its own path, so the file lands where the person named it (never beside the backup: the command refuses that).
      case "$arg" in /*) ;; *) arg="$(pwd)/$arg" ;; esac
      make_dir "$(dirname "$arg")"
      dir="$(cd "$(dirname "$arg")" && pwd)"
      MOUNTS="$MOUNTS -v $dir:$dir"
      set -- "$@" "$dir/$(basename "$arg")" ;;
    --embedding-model)
      # A directory of the host. The installer reads it at a path of its own (mounted at its own path it could sit under a directory the container's user may not
      # enter, such as /root), and is told the host's path too, which is what the engine copies it from.
      [ -d "$arg" ] || die "$prev: $arg is not a directory"
      dir="$(cd "$arg" && pwd)"
      MOUNTS="$MOUNTS -v $dir:/run/install-model:ro -e VERA_EMBEDDING_MODEL_HOST_DIR=$dir"
      set -- "$@" /run/install-model ;;
    --out)
      # A bucket (`s3://...`) is the installer's to reach: nothing of this machine is mounted for it.
      case "$arg" in s3://*) set -- "$@" "$arg"; prev="$arg"; count=$((count - 1)); continue ;; esac
      case "$arg" in /*) ;; *) arg="$(pwd)/$arg" ;; esac
      make_dir "$arg"
      dir="$(cd "$arg" && pwd)"
      MOUNTS="$MOUNTS -v $dir:$dir"
      set -- "$@" "$dir" ;;
    *)
      # The archive `restore` names is the one argument that is not a flag's value: it is mounted read-only.
      case "$SUB:$arg:$archive_seen" in
        restore:-*:*|restore::*|*:*:1) set -- "$@" "$arg" ;;
        restore:s3://*:) archive_seen=1; set -- "$@" "$arg" ;;
        restore:*:)
          case "$prev" in
            --tenant|--root) set -- "$@" "$arg" ;;
            *)
              [ -f "$arg" ] || die "restore: $arg is not a file"
              archive_seen=1
              n=$((n + 1))
              MOUNTS="$MOUNTS -v $(cd "$(dirname "$arg")" && pwd)/$(basename "$arg"):/run/install-secrets/$n:ro"
              set -- "$@" "/run/install-secrets/$n" ;;
          esac ;;
        *) set -- "$@" "$arg" ;;
      esac ;;
  esac
  prev="$arg"
  count=$((count - 1))
done

TTY=""
if [ -t 0 ] && [ -t 1 ]; then TTY="-it"; elif [ -t 0 ]; then TTY="-i"; fi

# The names of the secrets are passed through by name: the value never appears on a command line.
PASS=""
for name in ANTHROPIC_API_KEY MODEL_API_KEY VERA_ADMIN_PASSWORD OIDC_CLIENT_ID OIDC_CLIENT_SECRET VERA_BACKUP_PASSPHRASE VERA_EXPORT_PASSPHRASE VERA_REGISTRY_USER VERA_REGISTRY_TOKEN AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_REGION AWS_ENDPOINT_URL_S3; do
  eval "set_p=\${$name+x}"
  [ -z "$set_p" ] || PASS="$PASS -e $name"
done

# shellcheck disable=SC2086  # MOUNTS and PASS are built above from values this script checked
# Not `exec`: this shell has to be here when the installer ends, for the trap that removes the registry login.
docker run --rm $TTY --network host $DOCKER_CONFIG_MOUNT --user 1000:1000 --group-add "$DOCKER_GID" \
  -v "$ROOT:$ROOT" -v /var/run/docker.sock:/var/run/docker.sock $MOUNTS \
  -e HOME="$ROOT/admin" -e VERA_SVC_HOME="$ROOT/home" -e VERA_ROOT="$ROOT" -e VERA_REPO_ROOT="$ROOT/product" \
  -e VERA_SERVICES_IMAGE="$SERVICES_IMAGE" \
  -e DOCKER_GID="$DOCKER_GID" ${DOCKER_ROOT_FREE_KB:+-e VERA_DOCKER_ROOT_FREE_KB="$DOCKER_ROOT_FREE_KB"} ${REGISTRY:+-e VERA_REGISTRY="$REGISTRY"} ${PRELOADED:+-e VERA_IMAGES_PRELOADED="$PRELOADED"} ${HEAD_IMAGE:+-e VERA_HEAD_IMAGE="$HEAD_IMAGE"} \
  ${RELEASE:+-e VERA_RELEASE_VERSION="$RELEASE"} ${BROWSER_REF:+-e VERA_BROWSER_IMAGE_REF="$BROWSER_REF"} \
  ${SANDBOX_REF:+-e VERA_SANDBOX_IMAGE_REF="$SANDBOX_REF"} ${SANDBOX_CHROME_REF:+-e VERA_SANDBOX_CHROME_IMAGE_REF="$SANDBOX_CHROME_REF"} ${DESKTOP_REF:+-e VERA_DESKTOP_IMAGE_REF="$DESKTOP_REF"} \
  ${RUNNER_REF:+-e VERA_RUNNER_IMAGE_REF="$RUNNER_REF"} ${RUNNER_CHROME_REF:+-e VERA_RUNNER_CHROME_IMAGE_REF="$RUNNER_CHROME_REF"} $PASS \
  "$SERVICES_IMAGE" node src/cli/bin/veractl.mjs "$SUB" --root "$ROOT" "$@"
status=$?
exit "$status"
