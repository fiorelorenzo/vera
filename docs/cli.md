# The `assistant` CLI

`assistant` (`packages/cli`, LOR-373) is the one binary that operates a tenant's deployment:
render its config, sync its agents, check that it actually works, or do
all three in sequence on a fresh box.
It has no framework dependency; its commands and a handful of flags are parsed by hand in
`packages/cli/lib/args.mjs`. Every real
decision (what a tenant looks like, how to render one, what "healthy" means) lives in
`packages/core`'s own modules (LOR-370/LOR-368/LOR-372) or in this package's own `lib/`; the
CLI only resolves a tenant, wires flags to those modules, and reports the result. It never
restarts anything: `render` and `sync` only ever print the next command an operator runs
(`systemctl --user daemon-reload`, `docker compose up -d`), and `doctor` only ever reads.

```bash
corepack pnpm assistant -- render all --tenant homebase
corepack pnpm assistant -- sync --write --tenant homebase
corepack pnpm assistant -- doctor --tenant homebase
corepack pnpm assistant -- up --tenant homebase
```

(or `node packages/cli/bin/assistant.mjs <command> ...` directly, which every example below
uses for brevity).

## `render [librechat|env|compose|avatars|all] --tenant <id> [--out <dir>]`

Loads `<tenants root>/<id>/tenant.yaml` (or `ASSISTANT_TENANT_DIR`, see below) and writes the requested
target into `--out` (default `~/.local/state/assistant/<id>/`, always outside a git checkout so
`renderSecrets`'s own refusal to write a credential into one never fires against the default):

| target | writes |
| --- | --- |
| `librechat` | `librechat.yaml` (and, LOR-412, one printed line per registered-client OAuth server: the redirect URL to paste into that vendor's console) |
| `env` | `librechat.env` and `secrets.env` (mode `0600`) |
| `compose` | `compose.env` (the variables `compose.yml` interpolates and the Compose profiles the tenant's features turn on), each service's own copy of its credentials under `svc/`, the proxy's `caddy/Caddyfile` (or the tunnel's files) and Hindsight's env file |
| `all` (default) | all of the above |

Nothing here ever runs `docker` itself; `render systemd` was removed with the host profiles (LOR-1126).

`render` resolves a ref under `<clients dir>/<tenant>/` (or an object ref's own `{ path }` under the
clients root), where the clients dir is `ASSISTANT_CLIENTS_DIR` (default
`~/.config/assistant/credentials`; set it in `install.env` for a box that keeps credentials
elsewhere). `ASSISTANT_TENANT_DIR` does the same job for the tenant directory.

Two more targets since the cutover: `avatars` draws every voice's avatar PNG (and the PWA icon
set) into `<tenantDir>/build/`, which is what `sync --write` uploads; `compose` writes
`<out>/compose.env`, the interpolation variables `deploy/compose/compose.yml` reads (state dir,
data dir, repo, push state, `LIBRECHAT_IMAGE` from `<out>/image` when present). `all` does both.

`--preflight` renders everything except the credentials (no `secrets.env`, no key created): what the Settings
service (`docs/servers/settings.md`) runs on a scratch copy of a changed tenant to see that the change renders before it saves it.
A credential typed in the head is a vault file; `render env` decrypts it into `secrets.env` (`packages/core/vault.mjs`).

## `apply --tenant <id> --class <sync|render|doctor> [--roles] [--skip-doctor] [--skip-sync] [--compose <path>] [--dry-run]` (LOR-634, LOR-659)

What the Settings service asks the host to do after it committed a change, as one command so the service never composes host
steps itself. `--class sync`: `sync --write`, restart the head's api container, wait for it. `--class render`: exactly `up`
(render, recreate, sync, restart api, doctor). `--class doctor` is only the health check, and `--skip-doctor` makes `render` everything `up` does except its doctor: the Settings service runs the doctor last, after it has installed the units a feature switch added. `--skip-sync` stops `render` once the head runs what was rendered: the Settings service restarts the units the change names and then runs `--class sync`, so a service that reads the tenant once at start (the browser broker, which a new browser's tools need) runs the change before the sync asks the head for its tools; a picture the render drew is recorded in the state directory for that sync. `--roles` also runs `sync-roles --write`. An operator can run it by hand; `--dry-run`
prints the steps.

## `config <export|import|history|undo> --tenant <id> [--file <path>] [--commit <id>] [--as <email>] [--limit <n>] [--json] [--dry-run]` (LOR-634)

`tenant.yaml` as import and export, and the same history the head's Settings area shows, with no service needed.
`export` prints the file (or writes `--file`); `import --file` validates a whole file with the loader, applies it as one change
credited to `--as` (default `operator@localhost`) and runs the steps its restart class needs (`--dry-run` only validates);
`history` lists the versions (`--json` for the full records); `undo --commit <id>` undoes one. A shell is the operator: these are
bound by the schema, not by what the head may write. Commits and the rules are in `docs/servers/settings.md`.

## `sync [--write] [--record] --tenant <id>`

Wraps `node packages/core/sync-agents.mjs`, pointing it at this tenant's directory via its own
`ASSISTANT_TENANT_DIR` env var and forwarding `--write`/`--record`. No agent-sync logic is
duplicated here.

## `doctor --tenant <id> [--json] [--compose <path>] [--offline]`

Six checks, all read-only, in order:

1. **The tenants root and this tenant id resolve at all.** `docs/tenants.md` names three
   ways they can not: no tenants root or an empty one, a populated root with no directory
   for this id, or a tenant directory whose `tenant.yaml` fails the schema. The first two exit 2
   with the exact fix, never a bare `ENOENT`.
2. **The tenant loads and validates.** A zod failure surfaces the loader's own
   field-and-message text, not a stack trace.
3. **Per server with header auth and a `healthcheck` field:** the credential's env var is
   non-empty in the running container (`docker compose -f <compose> exec -T api sh -c
   'test -n "$VAR" || exit 3'`, expanded by the head's own shell, names only; an unset or empty variable fails the row before any call, a head that cannot be asked fails it as such),
   **and** one real `tools/call` of `healthcheck.tool` with
   `healthcheck.args`, made directly against the server from the host (streamable-http only:
   `initialize`, then the call, both JSON-RPC, see `lib/mcp-probe.mjs`). Today that is
   `linear-homebase`, `linear-studio`, `linear-acme` (`get_workspace`) and
   `staffhub-acme` (`attendance_week`). A header-auth server with no `healthcheck` yet, or an
   oauth/none-auth server, is reported `skipped`, never a false `pass`; see the `initialize`
   note below for why a partial check would be worse than an honest skip.
   A server that also sets `gateUnclassified: true` (LOR-510) gets one more call once the
   `tools/call` passes: `tools/list`, paged to the end. The row fails, naming the server and
   every tool matched by none of `readTools`, `writeTools`, `approval.ask` or `approval.deny`
   (first ten, then a count), so a tool added upstream turns it red until someone classifies
   it. A tool advertising `readOnlyHint: true` is still listed, tagged "add to readTools":
   the hint is the server's claim, and the gate honours only what the tenant file says.
   Doctor never edits the lists. Servers that did not opt in are not held to this, since for
   them an unlisted tool is the bypass default the tenant chose.
   The servers are asked side by side, each call limited to 10 seconds from its own request. The environment
   check asks the head one server at a time and never holds the process while it waits, so the checks of the servers
   after a request cannot time it out (LOR-798): a server that answers passes however many servers the tenant has, and
   one that is stopped or does not answer fails with the reason the call gave.
4. **The head's public hostname answers 200** within 10 seconds.
5. **Every compose service this tenant's features enable runs and is healthy** (`docker compose ps` of the installation's project), and the containers of the servers the install hosts are the ones the project says.

6. **The subscription proxy, with `features.subscriptionProxy`** (`subscription-proxy` row):
   the compose service runs (and is healthy, where the image defines a check: it has none, so
   running is the check), the proxy's management API answers on loopback to the management key
   (`<credential root>/subscription-proxy-management.key`) and lists its accounts (none signed
   in yet is a pass), and nothing answers on the box's other interface (`docs/servers/subscription-proxy.md`).

Credential VALUES are never printed: only pass/fail/skipped and a reason built from the
server's own response. Exits 1 if anything actually failed (a `skipped` is not a failure);
step 1's own exit 2 covers the absent-tenant states.

`--offline` (LOR-408) replaces checks 3-5 above, plus the `google-sso` OIDC discovery check,
the `meilisearch` compose healthcheck and the subscription proxy row, with a
`skipped (offline)` line each: for a tenant
with no live deployment to point at yet (no host, no compose stack), those
checks cannot honestly pass or fail, only report that they were never asked. Checks 1-2 and
the per-feature `planFeatureChecks` lines stay real either way; neither ever touches the
network.

### The `initialize` lesson: `initialize` succeeding proves nothing

Measured twice, 2026-09-11 and again 2026-09-17: a missing or wrong header credential still
produces a healthy `[MCP][...] Initialized` banner with a full tool list, because a server like
a staff hub validates the bearer only when a tool is actually called, not at the handshake. A
check that stops at `initialize`, or at "the container's env var is non-empty", reports green
on a deployment that fails the moment a person actually asks it something. `doctor` exists
because of that gap: it always performs the real `tools/call` and reports pass/fail on *that*
response, never on the `initialize` response, even though it has to run `initialize` first to
get a session (see `lib/mcp-probe.mjs`'s own header comment).

## `up --tenant <id> [--compose <path>] [--dry-run]`

The one command a fresh box runs, and the one the cutover of 2026-09-17 used (LOR-386):

1. `render all` into the state dir (`~/.local/state/assistant/<id>/`).
2. `docker compose -f <compose> --project-directory <state> --env-file <state>/compose.env up -d`.
   The `--env-file` here feeds compose's own interpolation (`ASSISTANT_STATE`, `ASSISTANT_DATA`,
   `ASSISTANT_REPO`, `ASSISTANT_PUSH_STATE`, `LIBRECHAT_IMAGE`); the CONTAINER reads
   `librechat.env` and `secrets.env` through the service's `env_file:` entries in
   `deploy/compose/compose.yml`, which point into `${ASSISTANT_STATE}`. Two different things,
   and the distinction decides whether a variable is seen by compose or by LibreChat.
   `up -d`, never `restart`, for the env: `docker compose restart` does not re-read `env_file`
   (measured 2026-09-11 and 2026-09-17).
   When it returns, `up` waits (at most 180 s) for every container it started that is not ready yet, a hosted Google account for instance, which answers its healthcheck
   about 45 s after it starts: the sync asks the head for the server's tools, so a server that is not ready then is `no tools after three attempts`. A container still not
   ready at the end is reported and `up` goes on; `doctor` says what is wrong with it. The head is not restarted for a server that came up after it started: the sync reinitializes
   the server's connection when the head lists no tools for it (`packages/core/head-tools.mjs`), and the fork's reinitialize route clears the connection layer's circuit breaker first, so the first
   reinitialize after the server is healthy connects (LOR-799; the head answered "unreachable" for minutes before). When `librechat.yaml` is not the file the head started on, the head is
   restarted (once the containers are ready) before the sync. What the head started on is recorded in `<state>/head-config.json` each time this tool restarts it (the head reads the file once, when it starts, so neither the file nor a
   copy taken at the start of the run says what it holds, and the installer renders before it calls `up`); a head that is not the one recorded is restarted.
3. Wait for `http://127.0.0.1:3080/health` to answer 200 (`/api/health` is a 404 on this
   LibreChat; polling up to 60s).
4. `sync --write`, which rewrites the `modelSpecs` block of the RENDERED `librechat.yaml` and
   remembers the voice -> agent map in `<state>/agents.json`. On a compose install the skills service reads that same file (compose mounts it read-only
   and names it with `ASSISTANT_AGENTS_FILE`; `render` makes it `{}` before the first start).
5. `docker compose ... restart api` so LibreChat reads that block (the env did not change, so a
   restart is right here), wait for `/health` again.
6. `doctor`.

The project name is fixed to `librechat` in `compose.yml`, so the containers and the named volume keep their identity across updates. Data stays under the installation's root (`ASSISTANT_DATA`).

The overlay image is not built by `up`: `node deploy/overlay/build.mjs --tenant <id>` builds it
from the fork image and writes the tag into `<state>/image`, which `render` reads into
`LIBRECHAT_IMAGE`. `--platform`/`--push` build that tag through buildx for one or both arches
and publish it to ghcr, recording the registry ref instead of the local one (`docs/overlay.md`,
LOR-415); `.github/workflows/images.yml` is the CI shape of the same call.

`--dry-run` prints the exact sequence and runs none of it.

Every command that takes `--compose` (`up`, `apply`, `doctor`, `self-monitor`) resolves it the same way when it is not given: the product's own
`deploy/compose/compose.yml` (under `ASSISTANT_REPO_ROOT`, else the CLI's own tree).

## `browser <reset|token> --tenant <id> [--voice <name>]`

For a tenant with `features.browser` on (`docs/servers/browser-container.md`); any other
tenant exits 2.

- `reset` removes the voice's browser container, its egress sidecar and its network, and deletes its
  profile volume (cookies, logins, history), so the next call starts a clean browser; the workspace volume is kept. Without
  `--voice` it resets every browser the tenant file names; `--voice <profile>` also takes a profile made in Settings, which is emptied and kept (LOR-765). Prints one line per voice saying what existed.
- `token` derives the voice's bearer from the master secret (`containerBrowser.secretFile` in
  the credential root) and writes it to `browser-<voice>.token` (0600) beside it, so the voice's
  MCP mount can name it in `credentials:` and `transport.env`. Prints the path, never the value.
  Re-run it after rotating the master.

## `skills forget-database-copies --tenant <id> [--dry-run] [--discard-files]` (LOR-920)

After the skills service copied every personal skill of the head's database into its author's library (`docs/skills.md`, "The cutover"), this deletes the database copies of the people whose copy is recorded as complete, and prints what it deletes. Nothing calls it automatically. A person whose skills left files the library could not carry is skipped unless `--discard-files` is given; `--dry-run` deletes nothing.

## `library import --tenant <id> --person <email> --from <dir> [--machine <id> --machine-skills <a,b,c>] [--notes <file>] [--dry-run]` (LOR-925)

Puts a skills corpus into one person's library through the skills service, as that person, and lists what it did not import. `docs/skills.md`, "Importing a corpus", has the rules. Exit 0 when the import ran, even if some skills were refused (they are listed with their reasons); a person the installation does not know, a missing key file or an unreachable service stops it with one sentence.

## `vault` (LOR-1148)

```
assistant vault status --tenant <id> [--json]
assistant vault rekey --tenant <id> [--same-key] [--drop-old] [--json]
assistant vault drop-old-keys --tenant <id>
```

Own parser. `status` lists every secret the installation holds (the index of `docs/servers/settings.md`, "The vault, the index and rekey") with its type, class and how it is sealed: the envelope's version and
the key it names, `plain` for a bare value, `container` for what a hosted container keeps; it changes nothing. `rekey` makes a new vault key and moves every sealed value and the index to it, keeping the old key in
`vault-keys/`; run again after a stop it finishes the same rekey. `--same-key` makes v1 envelopes v2 without a new key. `drop-old-keys` removes the retired keys once nothing needs one. Exit 1 when a value could not be
moved (named in the output) or is sealed under a key the installation does not hold.

## `backup` and `restore` (LOR-778)

```
assistant backup  [--tenant <id>] [--root <dir>] [--out <dir>] [--passphrase-file <f> | --key-file <f> | --new-key-file <f>] [--dry-run]
assistant backup  --from-devbox --tenant <id> [--out <dir>] <the same secret flags> [--quiesce] [--mongo-container <name>] [--chrome-dir <dir>] [--profile <name>]...
assistant restore <archive> [--tenant <id>] [--root <dir>] [--passphrase-file <f> | --key-file <f>] [--force] [--dry-run] [--skip-up]
```

Own parser, like `install`: a passphrase is never an argument, and the commands name an installation by its root (`--root`, `$ASSISTANT_ROOT`, default `/srv/assistant`), not through the tenants root.
On a machine with nothing but Docker they are run as `install.sh backup ...` and `install.sh restore ...`. `docs/install.md`, "Backup and restore", has what a copy holds, what restore refuses and
how the devbox is moved.

## `version`, `update` and `rollback` (LOR-779)

```
assistant version  [--check] [--json] [--root <dir>] [--tenant <id>]
assistant update   [--to <version>] [--dry-run] [--drain <seconds>] [--wait-agents <seconds>] [--root <dir>] [--tenant <id>]
assistant rollback [--allow-downtime] [--dry-run] [--root <dir>] [--tenant <id>]
```

Own parser, like `install`, naming an installation by its root. On a machine with nothing but Docker: `install.sh version|update|rollback ...`, which runs them in the installation's own services image. `update` reads the
release from `ASSISTANT_REGISTRY` (`install.env`), pulls its images by digest with the login the installer kept (`ASSISTANT_REGISTRY_USER` and `ASSISTANT_REGISTRY_TOKEN` in the environment replace and update it), and runs the rest in
a container of the release's own services image (`assistant update --apply`, internal). Exit 0: done; 1: the update failed or was rolled back by its own check; 3: the release is in place and the agent service waits for a coding agent
to end (run `update` again); 2: a refusal before anything started (a `rollback` across a release that moved OpenWA's or Hindsight's image is one: it names the release it cannot go back past). `docs/install.md`, "Updating, rolling back and the version", has the order, what survives and what cannot be doubled.

## Resolving a tenant: `ASSISTANT_TENANT_DIR`

Every command resolves `--tenant <id>` to `<tenants root>/<id>/tenant.yaml`, where the tenants
root is an install-time setting (`ASSISTANT_TENANTS_ROOT`, default `~/.config/assistant/tenants`; see
`docs/tenants.md`, "Install-time settings"), never a directory of this repository.
`ASSISTANT_TENANT_DIR`, if set, overrides the directory entirely: it names exactly one tenant's
directory and skips the tenants-root checks (used by this package's own tests, by the compose project's services, and handy to point a command at `examples/tenants/example`).
There is no default tenant id: a command with neither `--tenant` nor `ASSISTANT_TENANT_DIR` exits 2
saying so.

The CLI's entry point reads `<config home>/install.env` first (`ASSISTANT_CONFIG_HOME`, default
`~/.config/assistant`): `KEY=value` lines that set the install-time variables
(`ASSISTANT_TENANTS_ROOT`, `ASSISTANT_CLIENTS_DIR`, ...) for a box that keeps them somewhere
else, without overwriting anything already in the environment. `ASSISTANT_REPO_ROOT` is not a setting: the repo root is
auto-detected from `bin/assistant.mjs`'s own location.
