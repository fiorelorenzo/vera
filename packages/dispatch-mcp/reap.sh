#!/bin/bash
# The entry point of the `reap` compose service: the periodic reap of finished dispatch runs (reap.mjs). It only
# removes leftovers; nothing here ever starts work.
#
# Exists as a wrapper for two reasons a node entry cannot cover: two passes must never overlap (both would
# try to remove the same worktree), and the pass must never outlive its window.
set -euo pipefail

export TMPDIR="${TMPDIR:-${HOME}/.cache/tmp}"

# The tenant comes from the service's environment (compose.yml sets ASSISTANT_TENANT_DIR). No tenant is an error, never a guess.
if [ -z "${ASSISTANT_TENANT_DIR:-}" ]; then
  mkdir -p "${HOME}/.local/state"
  echo "$(date -u +%FT%TZ) reap.sh: no tenant: set ASSISTANT_TENANT_DIR" >> "${HOME}/.local/state/dispatch-reap.log"
  exit 1
fi
export ASSISTANT_TENANT_DIR

LOCK="${HOME}/.local/state/dispatch-reap.lock"
mkdir -p "$(dirname "$LOCK")" "$TMPDIR"

# -n: if a pass is still running, this one exits rather than queueing behind it.
exec flock -n "$LOCK" \
  timeout 3600 node "$(dirname "$(readlink -f "$0")")/reap.mjs" "$@"
