#!/bin/sh
# The erasure's proof. Runs tools/proofs/erase-proof.mjs under the box's one Docker-in-Docker lock, so two proofs never share the machine's memory. The lock is
# held for the whole run and released by the shell that took it, also when the proof fails or is interrupted.
#
#   deploy/install/erase-proof.sh [--head-image <ref>] [--keep] [--log <file>]
#
# It needs about 12 GB of free memory. ISOLATION_LOCK_FILE overrides the lock (default ~/.cache/tmp/dind.lock); ISOLATION_LOCK_WAIT_SECONDS how long to queue for it.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
lock="${ISOLATION_LOCK_FILE:-${XDG_CACHE_HOME:-$HOME/.cache}/tmp/dind.lock}"
mkdir -p "$(dirname "$lock")"
command -v flock >/dev/null 2>&1 || { echo "erase-proof: flock is not installed" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || { echo "erase-proof: docker is not installed" >&2; exit 1; }
exec flock -w "${ISOLATION_LOCK_WAIT_SECONDS:-5400}" "$lock" node "$here/../../tools/proofs/erase-proof.mjs" "$@"
