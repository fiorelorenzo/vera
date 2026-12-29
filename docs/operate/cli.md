# The `veractl` CLI

`veractl` is the one binary that operates a Vera deployment. It installs a machine, renders a tenant's configuration, syncs the agents into the head, checks that the whole thing works, backs it up and updates it.

It has no framework dependency. Most commands take a tenant (`--tenant <id>`, see [tenants.md](../self-host/tenants.md)) and are parsed in `src/cli/lib/args.mjs`; `install`, `backup`, `restore`, `vault`, `coding-data`, `version`, `update` and `rollback` parse their own arguments, because their options are answers and secrets that must never be arguments. The decisions (what a tenant looks like, how to render it, what "healthy" means) live in `src/tenant`, `src/render` and `src/install`; the CLI resolves the tenant, calls them and reports.

## Running it

| Where | How |
| --- | --- |
| On a machine with only Docker | `deploy/install/install.sh` runs `install`, `backup`, `restore`, `coding-data`, `version`, `update` and `rollback` for you, in the installation's own container ([install.md](../self-host/install.md)). |
| From a checkout of this repository | `pnpm veractl <command> ...` or `node src/cli/bin/veractl.mjs <command> ...`. |
| Any other command on an installation | Run it in the installation's services image, with the root and the Docker socket mounted the way `install.sh` mounts them (see the last `docker run` in `deploy/install/install.sh`), or from the Settings area, which runs `apply` and `doctor` for you. |

Usage, as the parser prints it:

```
veractl <render [librechat|env|compose|avatars|all]|sync|doctor|up> --tenant <id> [--out <dir>] [--compose <path>] [--write] [--record] [--json] [--dry-run] [--offline] [--preflight]
veractl apply --tenant <id> --class <sync|render|access|doctor> [--roles] [--skip-doctor] [--skip-sync] [--compose <path>] [--dry-run]
veractl config <export|import|history|undo> --tenant <id> [--file <path>] [--commit <id>] [--as <email>] [--limit <n>] [--json] [--dry-run]
veractl browser <reset|token> --tenant <id> [--voice <name>]
veractl self-monitor --tenant <id> [--compose <path>] [--json]
veractl vault status --tenant <id> [--json]
veractl vault rekey --tenant <id> [--drop-old | --wrapping] [--json]
veractl vault drop-old-keys --tenant <id>
veractl auth sync-account|link-accounts|bind-owner --tenant <id> [--dry-run]   (company sign-in: sign-in.md)
veractl install [options]      (veractl install --help)
veractl backup|restore ...     (veractl backup --help)
veractl memory move [--tenant <id>] [--root <dir>] [--replace] [--dry-run]
veractl version|update|rollback ...   (veractl update --help)
veractl coding-data [list | remove [--export <file.tar.gz> | --no-export] [--yes]] [--tenant <id>] [--root <dir>]
```

An unknown flag, an unknown command or a missing `--tenant` is an error that prints the usage. Exit codes: 0 done, 1 something failed, 2 a refusal before anything started (a tenant that cannot be found, bad arguments).

## Which tenant

`--tenant <id>` resolves to `<tenants root>/<id>/tenant.yaml`. The tenants root is an install-time setting, `VERA_TENANTS_ROOT`, default `~/.config/vera/tenants` ([tenants.md](../self-host/tenants.md#where-a-box-keeps-things)). `VERA_TENANT_DIR`, when set, names exactly one tenant's directory and skips the tenants-root checks; it is how the services of an installation and the tests find their tenant, and it is handy for pointing a command at `examples/tenants/example`. There is no default tenant id.

Before it parses anything, the entry point reads `<config home>/install.env` (`VERA_CONFIG_HOME`, default `~/.config/vera`): `KEY=value` lines for the install-time variables (`VERA_TENANTS_ROOT`, `VERA_CLIENTS_DIR`, ...). A variable already in the environment is never overwritten. The repository root is detected from the binary's own location (`VERA_REPO_ROOT` overrides it for an installation, where the product's files are under `<root>/product`).

A tenant that cannot be loaded is reported, never a stack trace: no tenants root or an empty one, a populated root with no directory for the id (the ids that do exist are listed), or a `tenant.yaml` that fails the schema (the loader's field-and-message text).

## `install`

Sets up a machine as Vera: the tenant, the credentials, the head's image, every service, TLS and the first admin. It runs in a container started by `install.sh`; every option is also asked for on a terminal.

```
veractl install [--domain <host>] [--ingress acme|internal|private|none] [--acme-email <address>]
                [--apps-host <host>] [--listen-address <ip>]... [--listen-port <n>] [--trusted-proxy <range>]...
                [--anthropic-api-key-file <f>] [--anthropic-base-url <url>]
                [--features minimal|standard|full] [--no-memory] [--embedding-model <dir>] [--browser-host <host>]...
                [--admin-email <address>] [--admin-name <name>] [--admin-password-file <f>]
                [--auth email|oidc] [--oidc-provider google|entra|generic] [--oidc-issuer <url>] [--oidc-tenant-id <id>]
                [--oidc-client-id-file <f>] [--oidc-client-secret-file <f>] [--oidc-label <text>]
                [--allowed-domain <domain>]... [--join-policy roster|domain]
                [--provider anthropic|bedrock|openai-compatible] [--region <aws region>] [--residency eu]
                [--base-url <url>] [--model-api-key-file <f>] [--max-context-tokens <n>] [--max-output-tokens <n>]
                [--chat-model <id>] [--titles-model <id>] [--id <id>] [--persona <name>] [--locale <tag>]
                [--head-image <ref>] [--root <dir>] [--yes] [--skip-up] [--dry-run]
```

[install.md](../self-host/install.md#the-command) has the meaning and default of each. Run again over an installation, it refuses a release older than the one that runs (`rollback` goes back). A secret is never an argument: `ANTHROPIC_API_KEY`, `MODEL_API_KEY`, `TUNNEL_TOKEN` and `VERA_ADMIN_PASSWORD` come from the environment, or from the `--...-file` options, or from a prompt that does not echo.

## `render [librechat|env|compose|avatars|all]`

Loads the tenant and writes the requested target into `--out` (default `~/.local/state/vera/<id>/`, always outside a git checkout, so the refusal to write a credential into a checkout never fires against the default):

| Target | Writes |
| --- | --- |
| `librechat` | `librechat.yaml`, and one printed line per registered-client OAuth server: the redirect URL to paste into that vendor's console |
| `env` | `librechat.env` and `secrets.env` (mode 0600) |
| `compose` | `compose.env` (the variables `compose.yml` interpolates and the Compose profiles the tenant's features turn on), each service's own copy of its credentials under `svc/`, the proxy's `caddy/Caddyfile` and Hindsight's env file |
| `avatars` | every agent's avatar PNG and the PWA icon set, into `<tenant dir>/build/` |
| `all` (default) | all of the above |

`render` never runs `docker`. Credential refs resolve under `<clients dir>/<tenant>/` (`VERA_CLIENTS_DIR`, default `~/.config/vera/credentials`). A value typed in the Settings area is a vault file; `render env` decrypts it into `secrets.env`.

`--preflight` renders everything except the credentials (no `secrets.env`, no key created). The Settings service runs it on a scratch copy of a changed tenant to see that the change renders before it saves it.

## `sync [--write] [--record]`

Runs `src/render/sync-agents.mjs` for the tenant: it creates or updates one record in the head per agent and rewrites the `modelSpecs` block of the rendered `librechat.yaml`, remembering which head record each agent id has in `<state>/agents.json`. Without `--write` it only prints what it would do. Both also name every prompt and skill that describes a tool as it no longer is ([skills.md](../develop/skills.md), "When a tool changes under a skill"). `--record` forwards to the sync script.

## `up [--compose <path>] [--dry-run]`

The one command a fresh machine runs after `install`:

1. `render all` into the state directory.
2. `docker compose -f <compose> --project-directory <state> --env-file <state>/compose.env up -d`. The env file feeds Compose's own interpolation; the head's container reads `librechat.env` and `secrets.env` through the service's `env_file:` entries. `up -d`, never `restart`, because `docker compose restart` does not re-read `env_file`. `up` then waits (at most 180 seconds) for every container it started that is not ready yet. A container still not ready at the end is reported and `up` goes on; `doctor` says what is wrong with it.
3. Waits for `http://127.0.0.1:3080/health` to answer 200 (the head's door; the head itself answers on 3081).
4. `sync --write`. When `librechat.yaml` is not the file the head started on (recorded in `<state>/head-config.json` each time the CLI restarts the head), the head is restarted first. A server that came up after the head is reinitialized by the sync rather than by a restart.
5. Restarts the head so it reads the new `modelSpecs`, and waits for `/health` again.
6. Converges the head's roles and their members onto the tenant file (`src/render/sync-roles.mjs --write`), so a role document and the built-in member role follow every update and not only a role change made in Settings. It fails `up` with the script's message.
7. `doctor`.

`--dry-run` prints the sequence and runs none of it. The Compose project is named `vera` in `compose.yml`, so containers and volumes keep their identity across updates. Every command that takes `--compose` (`up`, `apply`, `doctor`, `self-monitor`) falls back to `deploy/compose/compose.yml` of the product.

The head's image is not built by `up`: `node deploy/overlay/build.mjs --tenant <id>` stamps the tenant's brand on the base image and writes the tag into `<state>/image`, which `render` reads into `LIBRECHAT_IMAGE` ([overlay.md](../develop/overlay.md)).

## `doctor [--json] [--compose <path>] [--offline]`

Read-only. It proves the deployment works, not that it looks configured:

1. The tenants root and the tenant id resolve (exit 2 with the exact fix when they do not).
2. The tenant loads and validates.
3. For every server with header auth and a `healthcheck`: the credential's variable is non-empty in the running head, and one real `tools/call` of `healthcheck.tool` with `healthcheck.args` succeeds against the server itself. A server with header auth and no `healthcheck`, or with another kind of auth, is reported `skipped`, never a false pass: a server that checks its bearer only when a tool is called passes `initialize` with a wrong key, so the check always makes a real call.
   For a server that sets `gateUnclassified: true` the check also pages through `tools/list` and fails, naming every tool matched by none of `readTools`, `writeTools`, `approval.ask` or `approval.deny`, so a tool added upstream turns the row red until someone classifies it. `doctor` never edits the lists.
4. The head's public hostname answers 200 within 10 seconds, through the proxy (against the proxy's own certificate for `internal`).
5. Every compose service the tenant's features enable runs and is healthy (`docker compose ps`), and the containers are the ones the project says. The paths a container takes to the host's services (the memory gate and the model relay; Hindsight to its model relay) are proved from inside a container, each row naming its path. With memory on, one more row asks from Hindsight's container (it is on a bridge) whether the cloud metadata address `169.254.169.254` answers, and is a warning with the firewall line when it does.
6. With `features.subscriptionProxy`: the proxy runs, answers its management API on loopback and nothing answers on another interface.
7. The feature rows: one `feature <name>: skipped (feature disabled)` line per flag that is off, and the checks of each flag that is on (the escalation service reports no gate that failed to deliver for over a minute, the Meilisearch healthcheck, an `access` row that proves the identity key exists and is private, and so on).
8. A server of the tenant that names the machine underneath (a loopback port nothing of the project serves, a path of the host's home) fails the install: `install-server <name>: fail (...)`.
9. `people-addresses`: the head's accounts are read as the sync account, and an account whose address no roster lists, while the file keys an inbox sender (or `access.ownerUserId`) of its id to another address, makes the row a warning (never a failure, so it cannot fail an apply). It reports counts only, of the agents, servers with their browser profiles, keys and push routes those accounts lost: a person renamed at the provider and not in the file is a member now and has lost them. It is read-only; People's "Change address" is the repair (`docs/administer/multi-user.md`, "A person's address changes"). A head that does not answer, or a sync login that is missing, is `skipped`.
10. `team-accounts`: how many accounts are only in a team. A warning where there are some and Settings is off, since they add the API key their chats run on there. Each server that keeps a person's records is asked with an identity of somebody outside the installation, and one that answers it fails the row.

Credential values are never printed. `--json` prints the report as JSON. `--offline` replaces the checks that need live infrastructure (3, 4, 5 and the sign-in discovery) with `skipped (offline)` lines, for a tenant that is not stood up yet.

## `apply --class <sync|render|access|doctor>`

What the Settings service asks the host to do after it committed a change, as one command so the service never composes host steps itself.

| Class | Does |
| --- | --- |
| `sync` | `sync --write`, then the head takes the new `librechat.yaml` as it runs where it can (`POST /api/tenant/config/reload`); where it cannot, its `api` container is restarted behind the door without a gap (`head-roll.mjs`) |
| `render` | exactly `up`: render, recreate, sync, restart, doctor |
| `access` | people were added to roles and nothing else: writes `live/access.json`, which the running head reads, and converges the roles, with nothing restarted; when the roles cannot be set the file is put back and the command fails. A head made by an earlier release is brought up as for `render` |
| `doctor` | only the health check |

`--skip-doctor` makes `render` do everything `up` does except its doctor (the Settings service runs the doctor last, after it installed the units a feature switch added). `--skip-sync` stops `render` once the head runs what was rendered, so the Settings service can restart the units a change names and then run `--class sync`. `--roles` also runs the role sync (`src/render/sync-roles.mjs --write`), once: `up` already runs it, so `--class render` without `--skip-sync` adds nothing. `--dry-run` prints the steps. An operator can run it by hand.

## `config <export|import|history|undo>`

`tenant.yaml` as import and export, and the same history the Settings area shows, without the service running. With `VERA_SETTINGS_SOURCE=database` the history is the database's and the commands are the same ([tenant settings](../develop/tenant-settings.md)).

- `export` prints the file, or writes `--file`.
- `import --file <path>` validates a whole file with the loader, applies it as one change credited to `--as` (default `operator@localhost`) and runs the steps its restart class needs. `--dry-run` only validates.
- `history` lists the versions (`--limit <n>`, `--json` for the full records).
- `undo --commit <id>` undoes one version.

A shell is the operator, so these are bound by the schema, not by what a person's role may write in the head. The commit rules are in [servers/settings.md](../develop/servers/settings.md).

## `browser <reset|token>`

For a tenant with `features.browser` on ([servers/browser-container.md](../develop/servers/browser-container.md)); any other tenant exits 2.

- `reset` removes an agent's browser container, its egress sidecar and its network, and deletes its profile volume (cookies, logins, history) so the next call starts a clean browser. The workspace volume is kept. Without `--voice` it resets every browser the tenant file names; `--voice <profile>` also takes a profile made in Settings, which is emptied and kept. It prints one line per agent saying what existed.
- `token` derives an agent's bearer from the master secret (`containerBrowser.secretFile` in the credential root) and writes it to `browser-<voice>.token` (0600) beside it, so the agent's MCP mount can name it in `credentials:`. It prints the path, never the value. Run it again after rotating the master.

## `self-monitor [--json]`

One pass of the installation's own check: the same checks as `doctor` on the compose profile (containers running and healthy, the way in, the connectors that declare a healthcheck). The `self-monitor` service runs it every minute with `features.selfMonitor` on and pushes the owner when a break has lasted five minutes, never while the installation is being changed ([install.md](running.md#the-installation-tells-you-when-a-part-stops-working)).

## `vault`

`veractl auth` is the accounts side of company sign-in (`auth.kind: oidc`): `sync-account` makes the local account the installation's syncs sign in with, `link-accounts` (with `--dry-run` to list) turns the password accounts of an installation that changes kind into the provider's, and `bind-owner` makes the owner, once they have signed in, an administrator of the head and records their id in the tenant file; `veractl up` runs it for a tenant whose `access.ownerUserId` is not set. See [sign-in.md](../administer/sign-in.md).

`veractl vault status` lists every secret the installation holds (the index described in [servers/settings.md](../develop/servers/settings.md)) with its type, its class and how it is sealed: the key its envelope names, `plain` for a bare value, `container` for what a hosted container keeps; and whose each key is, a person's or the installation's, with the earlier ones. It changes nothing.

`vault rekey` gives everybody a new key and moves every sealed value, the index and the GitHub sign-ins to their owner's, keeping the earlier keys. Run again after an interruption, it finishes the same rekey. `--drop-old` removes the earlier keys once every value moved; `vault drop-old-keys` does the same later, and refuses, naming what still needs one, when a value does. `vault rekey --wrapping` changes the wrapping key instead: every key is wrapped again and no value changes. Exit 1 when a value could not be moved or is sealed under a key the installation does not hold. No service has to stop for any of them; `rekey` and `drop-old-keys` also read the head's database for the GitHub sign-ins, so it has to be running, and `rekey` and `drop-old-keys` are refused while a backup runs, and a backup while they do. `vault rename --from <address> --to <address> [--join]` is for a person's address changed by hand in the tenant file (Settings does it itself): their key goes by the new one, so their secrets stay theirs (`--join` where a secret was typed again under the new address first).

## `backup` and `restore`

```
veractl backup  [--tenant <id>] [--root <dir>] [--out <dir>] [--passphrase-file <f> | --key-file <f> | --new-key-file <f>] [--dry-run]
veractl restore <archive> [--tenant <id>] [--root <dir>] [--passphrase-file <f> | --key-file <f>] [--force] [--dry-run] [--skip-up]
```

These name an installation by its root (`--root`, `$VERA_ROOT`, default `/srv/vera`), not through the tenants root. The tenant is optional when the root holds exactly one. The passphrase can also come from `VERA_BACKUP_PASSPHRASE` or a prompt; it is never an argument. On a machine with only Docker, run them as `install.sh backup ...` and `install.sh restore ...`. What a copy holds and what restore refuses is in [install.md](running.md#backup-and-restore).

## `export`

```
veractl export --out <dir> [--person <address>] [--encrypt | --passphrase-file <f>]
```

The data of the whole installation, or of one account whose access ended, written to `<dir>` in open formats. On a machine with only Docker, run it as `install.sh export ...`. What is in it is in [Exporting an installation's data](running.md#exporting-an-installations-data).

## `memory`

```
veractl memory move [--tenant <id>] [--root <dir>] [--replace] [--dry-run]
```

Copies the memory from where it is to where `tenant.yaml`'s `memory.database` now puts it, or back to the bundled database when the setting is gone, with the installation stopped, and switches only when ids, texts and vectors are the same ([running.md](running.md#a-database-of-your-own-for-the-memory)). `--replace` loads over a database that already holds memories of this installation; `--dry-run` checks and changes nothing. Exit codes: 0 moved, 1 refused or failed (the memory is where it was).

## `coding-data`

```
veractl coding-data [list] [--tenant <id>] [--root <dir>]
veractl coding-data remove [--tenant <id>] [--root <dir>] [--export <file.tar.gz> | --no-export] [--yes]
```

Vera no longer does coding work, but the releases that did left files on the machine, and an update never deletes them: the run records are the only account of past assignments. This command is the one way to remove them. It names the installation by its root like `backup` does (`--root`, `$VERA_ROOT`, default `/srv/vera`; the tenant is optional when the root holds one), and on a machine with only Docker it is `install.sh coding-data ...`.

- `list` (the default) shows the three places that exist, each with its size and number of files, and changes nothing: the run records, transcripts and git worktrees (`<services' home>/.local/state/agent-pickup`), the repository clones (`<services' home>/projects`) and the sealed GitHub App records (`<state>/settings/github`).
- `remove` writes the run records to a `tar.gz` first, then deletes the three places. On a terminal it asks whether to write the export and where (the default is `<admin home>/backups/coding-runs-<tenant>-<stamp>.tar.gz`, beside the backups), writes it, and deletes only when you type `delete`. `--export <file>` names the archive (an absolute path ending in `.tar.gz`, outside the three places; an existing file is never replaced), `--no-export` skips it. The export holds `agent-pickup` without its worktrees, is read back to its end before anything is deleted, and is private to the user (0600); a failed export stops the command with nothing deleted.
- `--yes` is the answer to the confirmation, for a run with no terminal: it writes the export to the default place (unless `--export` or `--no-export`) and deletes. Without `--yes` and without a terminal `remove` refuses (exit 2) before it writes anything.

Exit codes: 0 done (or nothing left), 1 the export or a deletion failed, or the confirmation was not given, 2 a refusal before anything started. A path that could not be deleted (a file owned by another user) is named with the `rm -rf` to run by hand. Backups do not carry these places, and a restore of an older copy that has them reads past them; `veractl update` says in its log that the command exists for as long as any of the three is on disk.

## `version`, `update` and `rollback`

```
veractl version  [--check] [--json] [--root <dir>] [--tenant <id>]
veractl update   [--to <version>] [--dry-run] [--drain <seconds>] [--root <dir>] [--tenant <id>]
veractl rollback [--allow-downtime] [--dry-run] [--root <dir>] [--tenant <id>]
```

On a machine with only Docker: `install.sh version|update|rollback`. `update` reads the release from `VERA_REGISTRY` (`install.env`), pulls its images by digest with the login the installer kept (`VERA_REGISTRY_USER` and `VERA_REGISTRY_TOKEN` in the environment replace it), and runs the rest in a container of the release's own services image.

Exit codes: 0 done; 1 the update failed or went back by itself because its own check failed; 3 no longer returned: it meant the release was in place while the agent service of a release that ran coding agents waited for a run to end (the update now waits a bounded time for such a run and then removes the service); 2 a refusal before anything started (a rollback across a release that moved Hindsight's or OpenWA's image names the release it cannot go back past). The order of an update, what survives it and what cannot be doubled are in [install.md](running.md#updating-rolling-back-and-the-version).
