# The secrets broker

The secrets broker is the one process that opens the value of a machine key (`secrets:`, "Machine keys" in `docs/servers/settings.md`) and hands it out. It hands it out only as a **lease**: a handle bound to the caller that asked, which lets that caller read the value for a bounded time and which can be ended. No surface reads a machine key's value from a file: not a paired machine's read, not a run's, not a sandbox job's.

## Where it runs

| | |
| --- | --- |
| Compose service | `secrets-broker` (container `vera-secrets-broker`), on `features.settings` |
| Code | `src/services/secrets-broker/` (`leases.mjs`, `ledger.mjs`, `reader.mjs`, `http.mjs`, `service.mjs`) |
| Port | `BROKER_PORT` (default 8336) on the host's loopback only |
| State | `<services' state>/broker/leases.json` (the ledger) and `audit.jsonl`, both 0600 |
| Auth | the broker's **service key** (`<state>/broker.key`, made once by `veractl render`, mounted read-only into dispatch and the broker; Settings reads it from the state directory it owns) and two narrower keys, one for each service of the sandbox: the egress service's (`<state>/sandbox-egress.key`) and the workspace service's (`<state>/sandbox-jobs.key`, below) |

## What it is given, and what it never sees

The broker mounts the vault key, the credentials folder and the tenant read-only (`deploy/compose/compose.yml`; `src/cli/compose.test.mjs` pins it): it is the one service besides Settings that may open the vault. A person, a run and a job never hold the service key. A caller never sends who it is: the services say it, or the caller's own token does.

## Configuration

The broker has no tenant block of its own. It runs with `features.settings`, and what it lends is decided by the grants of each key in the tenant's `secrets:` (`docs/servers/settings.md`, "Machine keys: `secrets:`"). A grant has an optional `mode`: `auto` (the default) or `ask` (see "Asking first").

## Checking it

`veractl doctor` reports `service vera-secrets-broker` like any other service of the install. A broker that does not answer is a 502 for a run, a 502 `SECRETS_UNAVAILABLE` for a machine and nothing else: no caller falls back to a value read elsewhere.

## Who asks, and how each proves it

| Caller | What it is | How it reaches the broker | What the broker is told |
| -- | -- | -- | -- |
| `machine` | a paired machine, for its person | `vera` → the head's relay (`/api/machines/remote/secrets/...`, the machine's `vm_` key) → the Settings service (the head's service key and the signed identity of the person) → the broker | `{ kind: "machine", machine, person }`; Settings checked that `owner` is the person the identity names |
| `run` | a coding agent's assignment, for its person | the agent asks its own run channel (`/worker/<id>/secrets`, `/leases...`, on the agents' socket) with the run's own key (`run-key.mjs`) → dispatch checks the key and that the run is live → the broker | `{ kind: "run", run, runId, person }` (the person is the run record's stamp, else the owner); never anything the agent sends |
| `job` | a sandbox run that named keys (`secrets` of `workspace_run`) | the workspace service mints the run's token (`jt_<64 hex>`, `POST /v1/job-tokens`, with its own key `sandbox-jobs.key`) and puts it in the container's environment; the run's `vera-lease` presents it through the lease socket of its person's directory (`src/services/sandbox-egress/lease-relay.mjs`, `docs/servers/workspace.md`, "Keys"), which carries the request to the broker as it is | nothing: the token says who the job is, which person's sandbox it is and which keys it named, and the broker ignores any `caller` in the body |
| `job`, `via: "egress"` | the proxy of a person's sandbox | the sandbox egress service, with its own key (`sandbox-egress.key`), not the service key | `{ kind: "job", job, person, via: "egress" }`: the one `job` caller a request body may name for a lease, only with that key (the service key is refused it, so Settings and dispatch cannot speak for a sandbox), and only for an injected key and one of its hosts |

The services (Settings, dispatch) present the broker's **service key** (`<state>/broker.key`, made once by `veractl render`, mounted read-only into dispatch and the broker; Settings reads it from the state directory it owns). A person, a run and a job never hold it. The sandbox egress service, which reads traffic that sandbox code writes, holds a key of its own instead (`<state>/sandbox-egress.key`, made the same way, mounted read-only into that service and the broker, `SANDBOX_EGRESS_KEY_FILE`): the broker accepts it for `POST /v1/grants`, `POST /v1/leases` and `POST /v1/leases/<id>/value`, and only with the caller `{ kind: "job", via: "egress" }`; every other route and every other caller is a 403. The service key is in turn refused that caller. A lost or leaked egress key is a person-by-person lease of injected keys for hosts they name, not the vault. The workspace service, which starts a sandbox run and so knows the person and the run, holds a third key (`<state>/sandbox-jobs.key`, made the same way, mounted read-only into that service and the broker, `SANDBOX_JOBS_KEY_FILE`) that the broker accepts for `POST /v1/job-tokens` and `POST /v1/job-tokens/<job>/revoke` and for nothing else: it can name a run's job and end it, never lease, read or list a key. The token it mints is what leases, for the person it names and the keys it names, and is judged by the grants like any other caller. The broker listens on the host's loopback only (`BROKER_PORT`, default 8336).

## The lease API

All JSON, `Cache-Control: no-store`. A body is at most 64 KB. An error is `{ code, message }`; a refusal about a key that is not there and one about a key not granted are the same 404, so a caller learns of no key it does not hold.

| Route | Who | Does |
| -- | -- | -- |
| `POST /v1/grants` `{ caller }` | service, job | the keys the caller may lease: `{ secrets: [{ name, type, note, path }] }`, never a value |
| `POST /v1/leases` `{ caller, secret, ttlSec?, reveal?, scope? }` | service, job | 201 `{ lease }`; with `reveal`, also `{ name, type, path, value }` (an issue and a first use in one answer, for a caller that holds the lease only so that it can be given back: a machine's command) |
| `POST /v1/leases/<id>/value` `{ caller }` | service, job | `{ lease, name, type, path, value }` while the lease is alive and the grant still holds |
| `POST /v1/leases/<id>/release` `{ caller }` | service, job | the holder gives the lease back |
| `POST /v1/leases/revoke` `{ id \| run \| runId \| machine \| person \| job \| secret, by? }` | service | ends every live lease that matches: `{ revoked }` |
| `GET /v1/leases?state=&run=&machine=&person=&job=&secret=` | service | the leases, never a value |
| `POST /v1/approvals` `{ person, secret, kind, scope?, caller? }` | service | 201 `{ approval }`: a person's yes to a lease ("Asking first")|
| `GET /v1/approvals?state=&person=&secret=&kind=` | service | the approvals, never a value |
| `POST /v1/approvals/<id>/withdraw` | service | takes an approval back and ends the leases lent under it |
| `GET /v1/access?secret=&person=&since=&limit=` | service | who held which key and when, from the audit chain ("The access record") |
| `POST /v1/job-tokens` `{ person, job, secrets, ttlSec? }` | service, the workspace key | 201 `{ token, job, expiresAt, secrets }`; the token is returned once and kept as a hash |
| `POST /v1/job-tokens/<job>/revoke` | service, the workspace key | ends the job's token and every lease it holds |

A lease is `{ id: "ls_<24 hex>", name, type, path, holder: { kind, person, machine? | run, runId? | job? }, issuedAt, expiresAt, state: "active" | "expired" | "revoked" | "released", endedAt?, reason?, uses, lastUsedAt, scope?, approval? }`.

- **Bounded.** `ttlSec` defaults to 120 s for a machine (at most 600), 900 s for a run (at most 3,600) and 300 s for a job (at most 900); a job token lives at most 1,830 s, which is the longest a sandbox run may last (the tenant's `workspace.jobs.timeoutSeconds` is at most 1,800) and a little more: the run's end is what ends it, and the lease a job holds is as short as above. A caller holds at most 32 live leases (429 `too_many`). A lease that ran out is refused (409 `lease_ended`) and recorded; a caller asks again and is judged again.
- **Judged at every use.** The grant is decided by `src/secrets/secret-schema.mjs` on the tenant file as it is now, not as it was when the lease was made: a grant taken away (or a personal key that is no longer the caller's) ends the lease at its next use. A machine is the surface `machine:<id>`, a run is the surface `run` and the run itself (a grant `{ run: "PROJ-42" }` is that assignment's), a job is the surface `sandbox`; a job is further narrowed by its token's list. A personal key is its owner's alone (an administrator's run cannot lease another person's), a shared key belongs to its roles, and what Settings withholds (the installation's own credentials, a person's own connector key) is withheld here too (`src/services/settings/secret-withheld.mjs`).
- **Bound to the holder.** A lease can be used and given back only by the caller it was made for: for a run, that run instance (an assignment dispatched again is another run and cannot use the earlier run's lease). Another caller's lease is a 404.
- **Ends with its run.** Dispatch refuses a run that is not live (410) before it asks the broker, so a run that died without a word loses its leases at once, and when a run ends, fails to start or is reaped dispatch revokes every lease it holds (`run-lease.mjs`, `endRun`). A lease also ends by its own clock.
- **Revoked from outside.** `POST /v1/leases/revoke`, or the Settings area (`GET /v1/leases`, `POST /v1/leases/<id>/revoke`, which take `settings.read` and `secrets.write`; a lease on another person's personal key is not shown to an administrator and is a 404 to revoke).

## Asking first, and standing approvals

A grant (`src/secrets/secret-schema.mjs`) has an optional `mode`: `auto`, the default, lends the key at once, as every key lent before; `ask` lends it only against an **approval**. When more than one grant meets a read, the key is lent at once if any of them is `auto` and asks if all of them do (`grantMode`). Without an approval the issue is a 409 `approval_required`, recorded as a refused `lease.issue` ("asks first"). Asking the person is the work of the service that holds the caller, which then records the answer here:

| Approval | Is for | Lasts | Used by |
| -- | -- | -- | -- |
| `once` | one caller (a run instance or a job) and one key, and a scope if the lease names one | 5 minutes, and one lease | that caller's next lease for that key and scope |
| `standing` | one person, one key and **one scope**: `host:<name>` or `repo:<owner/name>` | **30 days**, renewed by approving again | every lease of that person for that key and scope, whoever holds it (a scheduled chat's job, a wave's run), with no question |

A lease says which approval served it (`approval: { kind, id }`) and the scope it was for. A scope is what the lease is for: a host the caller names, or a run's repository, which dispatch reads from the run's record and never from the agent. A standing approval needs a scope, and a lease with none can only be served by a `once`. The key must be one the person holds (a personal key of someone else is a 404) and must ask for the caller (409 `not_asked` otherwise), so no approval is left that nothing will use. **Withdrawing** a standing approval (`POST /v1/approvals/<id>/withdraw`, Settings' "Withdraw") ends it and every live lease lent under it, so the next lease asks. An approval that is not used ends by its clock (`approval.expire`). Every grant, withdrawal and expiry is an audit entry (`approval.grant`, `approval.withdraw`, `approval.expire`); the approvals are in the ledger, so a restart of the broker keeps them.

**A run** (`src/services/dispatch/run-lease.mjs`): the broker's 409 becomes a gate on the run, the task panel's own question, with the options *Allow once*, *Allow for 30 days* (only when there is a scope) and *Deny*, and the agent is answered 202 `{ ask }`; `vera-lease` asks again with that id every few seconds, for up to ten minutes, until the gate is answered. The same key and scope is one question however often it is asked. A yes is recorded as the person's (`once` for that run, or `standing`), then the lease is made as for any key; a no, or any reply that is not an option, is a 403 `declined` and approves nothing; a run that ends closes its open questions. **A sandbox job and a paired machine** are refused with `approval_required` until a yes is recorded for them (`POST /v1/approvals`, by the service that asked); a standing approval serves them with no question. **The chat's card** (`client/src/components/Chat/Asks/GateAsk.tsx`, `LeaseFacts.tsx`): a gate carries `form: { lease: { secret, scope, asker } }` (`src/services/escalation/gate-store.mjs` accepts that form on a `gate` and no other), the head's question list passes it on as `lease` (`src/services/escalation/head-ask-route.mjs`, the strings only), and the card says which key, for which host or repository and who asks, with the three answers in the person's language; the answer is still the option's position. A run's gate carries it too. A sandbox job's ask will open such a gate for the person (no run, so the chat shows the card), then record the yes with `POST /v1/approvals` and lease again; the sandbox that names keys in `run_job(secrets)` does not exist yet, so nothing opens one for a chat today.

## Injected into a run's requests

Some keys a run should *use* and never *hold*: a tracker's or a SaaS API's bearer. A `token` that says `inject: { hosts, header, prefix? }` (`docs/servers/settings.md`, "Credentials") is delivered by the run's **egress proxy** and by nothing else of the run: the proxy adds `header: <prefix><value>` to the run's HTTPS requests for the hosts the key names and to no other, so the run calls the API with a key it never sees. The proxy is one container per run, on the internal network the agent is on (`docs/servers/dispatch.md`, "What a worker sees: a container of its own"); this is what the broker does for it.

- **A caller of its own.** The proxy asks the run's channel with the run's **egress key** (`src/services/dispatch/run-key.mjs`, a derivation of its own: the agent's key does not open what it opens, and it does not open the agent's), and dispatch asks the broker as the run with `via: "egress"`. That is a different principal: a run cannot use, release or see the lease the proxy holds. A run asking for an injected key itself is refused (403 `egress_only`, whose sentence names the hosts); `vera-lease list` shows it with where the proxy adds it.
- **One lease per key and host.** The proxy asks for a lease with scope `host:<one host the key names>` (any other host, or none, is a 403 `egress_only`) and asks again, quietly, when its clock runs out (900 s by default). A key whose grant asks first (`mode: ask`) opens the run's gate as for `vera-lease`, worded "The run's egress proxy asks to add the key ..., the run never holds it", and a standing approval for the host is the same standing approval.
- **A use for every request.** The proxy reads the value from its lease for each request, so the broker judges the grant at each one and writes one `lease.use` row: the key, the holder (`via: egress`, the run), the lease and the scope `host:<host>`, never the value. The access record and the Settings Access views show the proxy as the holder.
- **A person's sandbox has a proxy of its own.** A `workspace_run` is asked on behalf of by the sandbox egress service (`src/services/sandbox-egress`, `docs/servers/workspace.md`, "Network") with its own narrow key, as `{ kind: "job", job: "sandbox-<person>", person, via: "egress" }`: the same principal rule (a sandbox job asking for an injected key itself is refused 403 `egress_only`, and cannot use the proxy's lease), judged as `surface: sandbox`. It reuses the run proxy's keeper and certificate authority unchanged; there is no channel in between, so a key whose grant asks first is lent only against a standing approval for the host (nothing can ask the person during a run), and the lease is 5 minutes, made again quietly.
- **Cut off when the lease ends.** A lease the broker ended before its clock (an operator's revoke, a standing approval withdrawn, the grant taken away, the run's end) stops the next request at once, on a connection that is already open too: the request is a 403 that never reaches the host, and the proxy closes that host for the rest of the run instead of asking for another lease on a key that was taken from it (the run starts again to use it again). A lease that merely ran out is made again.

## The access record

`GET /v1/access` says who held which key and when, from the broker's audit chain rather than the ledger (which forgets an ended lease after a day): one row per lease with the key, the holder (a run, a machine or a job, and the person), when it was issued, how often it was used and when last, when and how it ended (released, revoked and by whom, expired), the scope and the approval that served it; and one row per refused ask, with its reason. It can be narrowed by `secret`, `person` (the holder) and `since`, newest first, at most 1,000 rows. It holds no value, because the chain holds none. `src/secrets/secret-access.mjs` counts the rows per key (who held it, how often) and per person (which keys), which is what the Access views draw.

## Audit

The broker keeps an audit chain of its own (`<services' state>/broker/audit.jsonl`, keyed by `audit.key` beside it, the same chain as the Settings service's: `src/services/settings/audit.mjs`, 0600, appended only, each entry carries the MAC of the one before). Every issue (`lease.issue`), use (`lease.use`), release, revoke (`lease.revoke`, with who ended it), expiry (`lease.expire`, written by a sweep every 15 s or when the lease is next touched) and job token (`job.mint`, `job.revoke`) is an entry, a refusal too, and no answer is given if its entry cannot be written. An entry names the key (as `target`), the holder, the lease and how it ended; never the value and never a token. The Settings service writes its own `secret.read` entry for a machine's lease as before (with the lease id).

## State and failure

The ledger (`<services' state>/broker/leases.json`, 0600, rewritten whole after every change) holds no value and no token: a lease is an id, its holder, its key's name and its times; a job token is kept as a SHA-256. It is read when the broker starts, so a restart of the broker (an `up` that recreates its container in the middle of a run) loses no lease and forgets no revocation. It is in the services' state, so a backup carries it (`svc-state`), and a restore brings leases that end by their clocks.

The broker holds the vault key, the credentials folder and the tenant read-only (`compose.yml`; `src/cli/compose.test.mjs` pins it: it is the one service besides Settings that may open the vault). Settings still seals a value into a key's file when a person sets it (it reads none to give it on). A broker that does not answer is a 502 for a run, a 502 `SECRETS_UNAVAILABLE` for a machine and nothing else: no caller falls back to a value read elsewhere. `veractl doctor` reports a broker that is not running like any other service of the install.

## Using a leased key from a run: `vera-lease`

A run is given no key and no token in its environment. What it is given, at its start and by name (`docker run -e NAME`, the values in the supervisor's environment and in no file), is the address of its own channel (`VERA_RUN_CHANNEL`, which `agent-entry.mjs` forwards to the channel's socket) and its own key for it (`VERA_RUN_KEY`), on every run that is not a research run; a run on a repository the GitHub App covers has `VERA_GITHUB_HOST` besides. `vera-lease` (`deploy/lease/vera-lease`, in the worker image at `/usr/local/bin` with `docker-credential-vera-lease`, and in the sandbox image with no Docker helper, which has no Docker to serve) turns a lease through that channel into what a tool expects:

| Command | For |
| -- | -- |
| `vera-lease list` | the keys the run may lease |
| `vera-lease env [--as NAME] <key>... -- <command>` | a variable, for that command only (a key that is a whole `.env` sets its lines; `PATH`, `HOME`, loader and `VERA_*` variables are refused) |
| `vera-lease file <key> <path> -- <command>` | a file, 0600 from its first byte, removed when the command ends however it ends |
| `git config credential.helper '!vera-lease git-credential --host <host> <key>'` | git over https: answers for that host only, `x-access-token` or `--username` |
| `credential_process = vera-lease aws-credential-process <key>` | an AWS profile: a `cloud` key as JSON or `aws_access_key_id=` lines |
| `vera-lease docker-login <registry> <key>` | Docker: records the key's NAME for the registry (never the value) and points `~/.docker/config.json` at the helper |
| `vera-lease get <key> [--show]` | the value on standard output, for `$(...)`; refused on a terminal |

Every command that leases takes `--host <name>`, the host it is for (what a standing approval is tied to; git and Docker say it by themselves). A key that asks first (above) makes the command wait for the person's answer.

Each use is its own lease (60 s unless `--ttl`), given back as soon as the value has been handed on, so a run holds none while it idles and the audit says what was used and when. It fails closed: no channel, a key that is not granted, a refused run key, a run that has ended or a broker that does not answer gives no value and a sentence, and nothing falls back to anything else. A sandbox run that named keys has the same two variables and the same four routes, through a socket instead of dispatch (`docs/servers/workspace.md`, "Keys"); the token it holds is a job's, minted for that one call, and a key that asks first is lent there only against a standing approval for the host, since a sandbox cannot ask. The product skill `using-leased-keys` (`skills/worker`) tells a run when to use it.

Tests: `src/services/sandbox-egress/lease-relay.test.mjs` runs the real helper against the real broker through the sandbox's lease socket (a value, a file, a variable, a key that is not named, not granted, injected or asking first, another person's token, the run's end), and `src/services/workspace/sandbox-lease-docker.test.mjs` does it in a real container. `src/services/dispatch/vera-lease.test.mjs` runs the real helper against the real dispatch service and broker, through the port forward `agent-entry.mjs` makes: a real `git ls-remote` that needs the token as a password, an environment variable, a file, an AWS credential process and a Docker login, and then looks for the values in what the run was given, in every file of its home and of the service's, and in the broker's audit.

## Where the code is

- `src/services/secrets-broker/leases.mjs` the engine; `ledger.mjs` the ledger; `reader.mjs` the one reader of a value; `http.mjs` the surface; `service.mjs` the process.
- `src/secrets/broker-client.mjs` the client Settings and dispatch use; `broker-key.mjs` the service key; `secret-files.mjs` where a key's sealed file is.
- `src/services/dispatch/run-lease.mjs` a run's side, with the gate of a key that asks first; `src/services/settings/secrets.mjs` a machine's, and the Access views and approvals of Settings; `src/secrets/secret-access.mjs` the counts of the Access views.
- `src/shared/egress-leases.mjs`, `egress-proxy.mjs`, `egress-ca.mjs` the proxy, its authority and the leases it holds (a run's and a person's sandbox); `src/agents/egress-sidecar.mjs` the run's process of it; tests `src/services/secrets-broker/egress.test.mjs` (who may lease an injected key and for which host, for a run and for a person's sandbox) and `src/services/dispatch/egress-injection.test.mjs` (a run, a fake API on two hosts, the lease ending).
- `src/services/sandbox-egress/lease-relay.mjs` the lease socket of a person's sandbox: four routes, a job's token carried to the broker as it is (the person's directory under `VERA_SANDBOX_SOCKETS` holds it beside the egress socket); `src/services/workspace/sandbox.mjs` mints the token for a run that names keys and ends it with the call.
- `src/services/sandbox-egress/broker-channel.mjs` the person's sandbox side: the keeper's three routes answered from the broker client; tests `src/services/sandbox-egress/egress.test.mjs` (a key added to a person's requests and in nothing the run sees, another person's sandbox without it, a grant taken away).
- Tests: `src/services/secrets-broker/leases.test.mjs` (every caller kind, a lease that outlives its run, expiry, revoke, a grant taken away, restart, personal and shared keys, withheld keys), `http.test.mjs` (the door), `approvals.test.mjs` (asking first, standing approvals, the access record), `src/services/dispatch/run-lease.server.test.mjs` (a run at the real service's door), `src/services/settings/secrets*.test.mjs`.
