#!/bin/sh
# LOR-772, LOR-773: the connector wizards' proof. Runs packages/install/connector-proof.mjs under the box's one Docker-in-Docker lock, so two proofs
# (this one, the GitHub proof, the isolation proof, a backup proof, a CI run) never share the machine's 16 GB. The lock is held for the whole run and released by the shell that took it, also when
# the proof fails or is interrupted.
#
#   deploy/install/connector-proof.sh [options]      (`--help` lists them)
#
# ISOLATION_LOCK_FILE overrides the lock (default ~/.cache/tmp/dind.lock); ISOLATION_LOCK_WAIT_SECONDS how long to queue for it (default 5400, longer than the mock e2e suite, which holds the lock for about an hour).
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
lock="${ISOLATION_LOCK_FILE:-${XDG_CACHE_HOME:-$HOME/.cache}/tmp/dind.lock}"
mkdir -p "$(dirname "$lock")"
command -v flock >/dev/null 2>&1 || { echo "connector-proof: flock is not installed" >&2; exit 1; }
command -v docker >/dev/null 2>&1 || { echo "connector-proof: docker is not installed" >&2; exit 1; }
command -v openssl >/dev/null 2>&1 || { echo "connector-proof: openssl is not installed (it makes the throwaway CA)" >&2; exit 1; }
exec flock -w "${ISOLATION_LOCK_WAIT_SECONDS:-5400}" "$lock" node "$here/../../packages/install/connector-proof.mjs" "$@"
