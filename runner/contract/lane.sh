#!/bin/sh
# The lane of the pinned omp, where there is no network at all: `runner/contract/lane.sh <pinned omp>` runs `contract.test.mjs`, `hostile-repo.test.mjs` and `resume.test.mjs` in a network
# namespace that holds loopback and nothing else, so the model stub is the only thing there is to reach. The namespace is made without privileges where the machine allows
# it, with sudo where it does not (GitHub's runners), and the tests run as the caller either way.
set -eu
omp=$1
cd "$(dirname "$0")/../.."
node=$(command -v node)
tests='ip link set lo up && exec "$@"'
set -- env VERA_REAL_OMP="$omp" "$node" --import ./deploy/test-sandbox/setup.mjs --test runner/contract.test.mjs runner/hostile-repo.test.mjs runner/resume.test.mjs
if unshare --user --map-root-user --net true 2>/dev/null; then
  exec unshare --user --map-root-user --net sh -c "$tests" sh "$@"
fi
exec sudo unshare --net sh -c "$tests" sh setpriv --reuid="$(id -u)" --regid="$(id -g)" --init-groups env HOME="$HOME" PATH="$PATH" CI="${CI:-}" "$@"
