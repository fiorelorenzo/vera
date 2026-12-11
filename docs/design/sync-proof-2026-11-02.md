# Sync proof: a server that comes up after the head, and sign-ins that do not run out, 2026-11-02 (LOR-799)

`deploy/install/sync-proof.sh` (`docs/install.md`, "Proof") in a throwaway `docker:dind` with no bind mount, under the box's Docker-in-Docker lock, memory off (`--features minimal --no-memory`), ingress `none`,
removed afterwards (container, network, the services image). The services image is built from this branch, the head's base image is the one `deploy/fork/base-image.mjs` names for this source tree
(`assistant-librechat:src-3d5ff46888a2`, with the reinitialize change), and the Google Workspace image is the real one `compose.yml` pins.

## What was wrong

Two things, found by reproducing them in the same kind of install before changing anything.

**The head's circuit breaker.** With the hosted account's container stopped while the head started, and started again once the head was up, `GET /api/mcp/tools` listed 0 tools for it (twice, 5 s apart), and
`POST /api/mcp/gws-proof/reinitialize` answered `MCP server 'gws-proof' is still unreachable` twice, 11 s apart, the first one when the container's healthcheck had just passed; the third connected, 24 s in.
The head's log has three `[MCP] Connection failed` and `Failed to connect after 3 attempts` for each of those two reinitializes, and `Circuit breaker: too many cycles, cooling down for 15000ms` between them. The
connection layer keeps a circuit breaker in a static map keyed by server name (`apps/librechat/packages/api/src/mcp/connection.ts`): failed rounds inside two minutes back the server off for 30 s, doubling to five
minutes, and nothing tells it the server came back. `forceNew` clears it for a chat turn's connection; the reinitialize route did not, and its re-inspection of the start-up stub (`resolveMCPReinitializeConfig`)
connects through the same breaker. Every retry the sync made while it was open deepened the backoff, which is the observation of the card: a server healthy for minutes, `exposes no tools after three attempts`, and only a
restart of the head (which resets the static map) helped. The catalog read has a backoff of its own, five minutes after a failed passive discovery (`catalog/recovery.ts`), so waiting for the list to fill was no
way out either. The same install with the route clearing the breaker first: the first reinitialize connected in 1 s and the list had 87 tools.

**Sign-ins.** The head accepts 7 sign-ins in 5 minutes for an address (`api/server/middleware/limiters/loginLimiter.js`), successful ones included. Measured here: nine in a row answered `200 200 200 200 200 200 200 429 429`.
Each process of a run signed in for itself (the agent sync, the role sync, the cost audit) and the installer signs in once more for the first admin, so back to back applies reached the limit (`login failed: 429`).

## What changed

- `apps/librechat/api/server/routes/mcp.js`: the reinitialize route calls `MCPConnection.clearCooldown(serverName)` after the 404 for a server that is not configured and before it reconnects (`docs/fork.md`, "Reinitialize is a retry").
- `packages/core/head-tools.mjs`: the sync's read of a server's tools (it was `toolsOf` inside `sync-agents.mjs`). An empty list is followed by a reinitialize, and a second look at once when the head says it connected, instead
  of after a fixed pause; a pause (3 s, then 6 s) only after a reinitialize that did not connect; the error names what the head last answered.
- `packages/cli/lib/up.mjs`: `up` no longer restarts the head because a container had to be waited for (LOR-798's workaround). It still waits for the containers (the sync should not race them) and still restarts the head before the
  sync when the head did not start on the config now rendered (the head reads `librechat.yaml` once, when it starts; no reinitialize can add a server).
- `packages/core/head-session.mjs`: the agent sync, the role sync and the cost audit sign in through it. The access token is kept in `<credentials>/librechat-session` (0600, beside the login it belongs to), and used while its
  expiry has two minutes or more left and `GET /api/user` says the head still accepts it. A token of another account or head, one nearly expired, or one refused is not used. A directory that cannot be written costs the next process a sign-in.

## The run

```
install.sh from zero (minimal, no memory), exit 0, doctor passing
gws-proof added to the tenant file (hosted: google-workspace, an invented OAuth client file), then install.sh three times:
  run 1: exit 0 after 39 s; the head started 2 times (the config reload the new server needs, and the restart that reads the modelSpecs); the sync reused the session; 0 reinitializes
  run 2: exit 0 after 15 s; the head started 1 time; reused the session
  run 3: exit 0 after 13 s; the head started 1 time; reused the session
  3 runs took 67 s in all; sign-ins the head accepted over them: 3 (the installer's own check of the first admin, one per run)
gws-proof's container stopped, the head restarted, the head's list for it twice: tools: 0, tools: 0; then install.sh:
  exit 0; "waiting for gws-accounts to be ready" (it waited for the container); "gws-proof: no tools yet, reinitializing its connection (attempt 1)"; the sync found 87 tools;
  the head started 1 time (after the sync), never before it for the container
5 x assistant apply --class sync --roles: exit 0 each (9 to 10 s); the sync reused the session in both processes of each; sign-ins the head accepted over the five: 0
```

The first run of the first group did not sign in at all because the install that came before it (the trim) had, and its session was still good (this install's `SESSION_EXPIRY` is 24 h; the default is shorter, and the code reads the
expiry from the token). Before this change an apply signed in twice (the agent sync and the role sync, by the code), ten over the five applies, which is over the limit of 7.

## What this does not show

- The Google OAuth client is invented and no Google call is made: `doctor` proves the process answers `tools/list` (87 tools), as in `install-proof-2026-11-01.md`. The OpenWA and Telegram servers were not part of this run.
- The model is nothing and no chat turn was made. The worker image is the services image under another tag.
- A server that needs a person's own sign-in (an OAuth connector) is not covered: it never listed tools through the sync's account, and `sync-agents.mjs` mounts it by pin as before.
- The old behaviour of the sync's sign-ins was not run again as a whole; its limit is measured above (7, then 429), and the run shows the sync and the role sync, five applies in a row, using none of it.
