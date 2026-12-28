<!-- reference: English only -->

# A PostgreSQL connector (dbhub)

An agent can query a Postgres database through `@bytebase/dbhub`, as a connector a person adds from the Connectors area: the catalog's **PostgreSQL** entry, `id: postgres`,
`auth.kind: "database"`. Whoever holds `connectors.add_supported` and `credentials.write` fills in a form, the wizard proves the connection, and the connector is a server of the tenant file
like any other, named after what the person called it (`postgres`, `postgres-2`, ...).

## Where it runs

There is no compose service of its own. `@bytebase/dbhub` speaks stdio, so it runs as a child process inside the head's container, started by the launcher `postgres-launch.mjs` from the head's own image (`deploy/overlay/Dockerfile` installs it under `/app/mcp`). The connection is one credential, sealed by the vault; the head's process is the only thing that ever holds it, and the model sees only the tool results.

## What the person fills in

Host, port (5432), database, user, password, SSL mode (`require` unless changed; `disable`, `require`, `verify-ca` and `verify-full` are dbhub's), whether the connector is **read only** (on by
default) and, when the database is only reachable through a jump host, an **SSH tunnel** (host, port 22, user, private key; a key with a passphrase is not supported). The name they give it
(Staging, Production) is the connector's title.

The wizard's Connect step is left only on a connection that works: **Check the connection** posts the connection to the head (`POST /api/tenant/connectors/postgres/test`,
`docs/develop/head/settings.md`), which starts the same launcher the saved connector will start, asks dbhub for its tools and for one `search_objects` call, and stops it. The answer is a verdict
(`ok`, the tool count, the schema count) or a code (`auth`, `host_not_found`, `unreachable`, `tls`, `ssh`, `database_missing`, `timeout`, ...) the page words; what the database or dbhub said is never
repeated. Typing again takes the verdict away. The Check step after the Add makes the same call as the person through the head's own connection, like any connector.

## What it becomes

```yaml
servers:
  - name: postgres-staging
    title: PostgreSQL Staging
    transport:
      kind: stdio
      command: node
      args: [/app/mcp/postgres-launch.mjs, --read-only]   # without --read-only when it is not read only
      env: { POSTGRES_CONNECTION: CONN_POSTGRES_STAGING_CONNECTION }
    auth: { kind: none }
    chatMenu: false
    timeout: 60000
    identity: postgres-staging
    gateUnclassified: true
    readTools: [search_objects, execute_sql]               # execute_sql only when read only
credentials:
  CONN_POSTGRES_STAGING_CONNECTION: conn_postgres_staging_connection.secret
```

Nothing secret is in the tenant file, in an argument or in the environment of anything but the launcher. The connection (host, port, database, user, password, SSL mode and the tunnel with its key) is **one
credential**: a JSON document, base64 encoded (`deploy/overlay/mcp/postgres-connection.mjs`: base64 is what keeps a password with a `$`, a quote or a `#`, or a key with its line breaks, intact through `secrets.env` and the
compose file). It is sealed by the vault like any key typed in the head (`src/secrets/vault.mjs`), listed as a credential the head may set or remove (`CONN_*`, one per connector), and reaches
the head's process through the stdio `env` field, which names the credential and renders as `${NAME}`, as for any stdio server. It is replaced by removing the connector and adding it again (the area says so); removing the
connector removes the credential.

`catalog.match(server)` recognises a database connector only when it is exactly what `serverFor` produces (`connector-catalog/database.mjs`): that command and launcher path, at most the one argument `--read-only`, one environment variable
naming a `CONN_*` credential, nobody signing in, no write or approval list, and `readTools` of `search_objects` plus `execute_sql` if and only if the launcher is told `--read-only`. A server that runs the launcher but is not exactly that is refused
from the head (a person may change what asks first on one that is there, never how it starts); any other command is the operator's, as it always was.

## The launcher

`@bytebase/dbhub` 2.3.0 runs over stdio, so it runs inside the head container, from the head's own image: the overlay build (`deploy/overlay/Dockerfile`) installs it under `/app/mcp` from the lockfile in
`deploy/overlay/mcp/` (`npm ci --ignore-scripts`, nothing resolved at a container start) and copies the launcher beside it (`postgres-launch.mjs` and the `postgres-connection.mjs` it imports; `deploy/overlay/stage.mjs` stages both
for a build whose context is not the checkout). A new dbhub version is a change to that `package.json` and its lockfile, and a new overlay build. A connector added before the image that carries the launcher is running fails its check
with "the database server is not available"; the update that brings this feature brings the image.

dbhub 2.3.0 takes a row cap and the read-only switch only from a `[[tools]]` entry of a TOML file, and that file carries the password. So the launcher, started with the credential in `POSTGRES_CONNECTION`, checks it (a field that is
wrong stops it with a sentence that names the field and never a value; a value holding `${` is refused because dbhub would read it as a variable of its own), writes the TOML and, for a tunnel, the key into a fresh `0700` directory under `/tmp`
(files `0600`), runs dbhub on it with the connection **removed** from dbhub's environment, forwards the stop signals and removes the directory when dbhub ends. The source is named `default` (the one name that keeps the tools
`execute_sql` and `search_objects`), both tools are declared (declaring only `execute_sql` drops the other) and `max_rows = 200` caps a result.

## Read-only, or not

`readonly = true` on the `execute_sql` tool is the only form dbhub 2.3.0 accepts (`--readonly` and `READONLY` exit with "no longer supported"). It refuses anything but `select`, `with`, `values`, `table`, `explain` and `show`,
and runs the statement in a read-only transaction (an `insert` and a data-modifying CTE are refused). The catalog makes it a decision per connector, written where both the launcher and the approval
list can see it (the `--read-only` argument and `readTools`), never in a credential: a person who may only replace a connection cannot turn a read-only connector into one that writes unasked.

- **Read only** (the default): `search_objects` and `execute_sql` run without asking, and the connector is safe to give to an agent that also reads the web and mail.
- **Not read only**: `search_objects` runs unasked; `execute_sql` asks first, every time, and a statement that changes data runs with whatever the database user may do. Check what role the user is
  (`has_database_privilege(..., 'CREATE')` and a DML grant): a master role can create, insert, update and delete. The better protection is a dedicated Postgres role with only the grants the agent needs.

`doctor` skips these servers' tool call (no healthcheck, `auth: none`); on a compose install it does check what they name: a command with a path outside the image is a failure naming the server (the launcher and dbhub are inside it).
The proof is the tool count `veractl sync` prints for the agent and the child processes in the container (`ps | grep dbhub`).
