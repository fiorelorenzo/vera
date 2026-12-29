# The secrets broker

The secrets broker is the one process that opens the value of a machine key (`secrets:`, "Machine keys" in `docs/develop/servers/settings.md`) and hands it out. It hands it out only as a **lease**: a handle bound to the caller that asked, which lets that caller read the value for a bounded time and which can be ended. No surface reads a machine key's value from a file: not a paired machine's read, not a sandbox job's.

## Where it runs

| | |
| --- | --- |
| Compose service | `secrets-broker` (container `vera-secrets-broker`), on `features.settings` |
| Code | `src/services/secrets-broker/` (`leases.mjs`, `ledger.mjs`, `reader.mjs`, `http.mjs`, `service.mjs`) |
| Port | `BROKER_PORT` (default 8336) on the host's loopback only |
| State | `<services' state>/broker/leases.json` (the ledger) and `audit.jsonl`, both 0600 |
| Auth | the broker's **service key** (`<state>/broker.key`, made once by `veractl render`, mounted read-only into the broker; Settings reads it from the state directory it owns) and two narrower keys, one for each service of the sandbox: the egress service's (`<state>/sandbox-egress.key`) and the workspace service's (`<state>/sandbox-jobs.key`, below) |

## What it is given, and what it never sees

The broker mounts the vault key, the credentials folder and the tenant read-only (`deploy/compose/compose.yml`; `src/cli/compose.test.mjs` pins it): it is the one service besides Settings that may open the vault. A person and a job never hold the service key. A caller never sends who it is: the services say it, or the caller's own token does.

## Configuration

The broker has no tenant block of its own. It runs with `features.settings`, and what it lends is decided by the grants of each key in the tenant's `secrets:` (`docs/develop/servers/settings.md`, "Machine keys: `secrets:`"). A grant has an optional `mode`: `auto` (the default) or `ask` (see "Asking first").

## Checking it

`veractl doctor` reports `service vera-secrets-broker` like any other service of the install. A broker that does not answer is a 502 `SECRETS_UNAVAILABLE` for a machine and nothing else: no caller falls back to a value read elsewhere.

## Who asks, and how each proves it

| Caller | What it is | How it reaches the broker | What the broker is told |
| -- | -- | -- | -- |
| `machine` | a paired machine, for its person | `vera` → the head's relay (`/api/machines/remote/secrets/...`, the machine's `vm_` key) → the Settings service (the head's service key and the signed identity of the person) → the broker | `{ kind: "machine", machine, person }`; Settings checked that `owner` is the person the identity names |
| `job` | a sandbox run that named keys (`secrets` of `workspace_run`) | the workspace service mints the run's token (`jt_<64 hex>`, `POST /v1/job-tokens`, with its own key `sandbox-jobs.key`, for job ids `ws-<12 hex>`) and puts it in the container's environment; the run's `vera-lease` presents it through the lease socket of its person's directory (`src/services/sandbox-egress/lease-relay.mjs`, `docs/develop/servers/workspace.md`, "Keys"), and the relay presents it to the broker **with the egress service's key and the person who owns that socket** (`x-vera-job-token`, `x-vera-person`) | nothing: the token says who the job is and which keys it named, and the broker ignores any `caller` in the body. A token presented alone, by the service that minted it or by anyone on loopback, is a 401, and so is one whose person is not the socket's |
| `job`, `via: "egress"` | the proxy of a person's sandbox | the sandbox egress service, with its own key (`sandbox-egress.key`), not the service key | `{ kind: "job", job, person, via: "egress" }`: the one `job` caller a request body may name for a lease, only with that key (the service key is refused it, so Settings cannot speak for a sandbox), and only for an injected key and one of its hosts |

The services (Settings) present the broker's **service key** (`<state>/broker.key`, made once by `veractl render`, mounted read-only into the broker; Settings reads it from the state directory it owns). A person and a job never hold it. The sandbox egress service, which reads traffic that sandbox code writes, holds a key of its own instead (`<state>/sandbox-egress.key`, made the same way, mounted read-only into that service and the broker, `SANDBOX_EGRESS_KEY_FILE`): the broker accepts it for `POST /v1/grants`, `POST /v1/leases` and `POST /v1/leases/<id>/value`, and only with the caller `{ kind: "job", via: "egress" }`; every other route and every other caller is a 403. The service key is in turn refused that caller. A lost or leaked egress key is a person-by-person lease of injected keys for hosts they name, not the vault. The workspace service, which starts a sandbox run and so knows the person and the run, holds a third key (`<state>/sandbox-jobs.key`, made the same way, mounted read-only into that service and the broker, `SANDBOX_JOBS_KEY_FILE`) that the broker accepts for `POST /v1/job-tokens` and `POST /v1/job-tokens/<job>/revoke` and for nothing else: it can name a run's job (`ws-<12 hex>` only, once: an id that was minted is never written over) and end it or, at the sweep of a restart, every live token of that prefix, and never lease, read or list a key. The token it mints is what leases, and only through the relay: the broker honours a job token solely together with the egress service's key and the person of the socket it came in on, so the service that mints tokens cannot redeem one, and a token that reached another person's socket is refused. The mint's answer says which of the names asked for are granted (the token names those and no others), which are keys the egress proxy adds to requests (with their hosts) and which are refused, so the minter learns what it needs without redeeming anything. The broker listens on the host's loopback only (`BROKER_PORT`, default 8336).

## The lease API

All JSON, `Cache-Control: no-store`. A body is at most 64 KB. An error is `{ code, message }`; a refusal about a key that is not there and one about a key not granted are the same 404, so a caller learns of no key it does not hold.

| Route | Who | Does |
| -- | -- | -- |
| `POST /v1/grants` `{ caller }` | service, job | the keys the caller may lease: `{ secrets: [{ name, type, note, path }] }`, never a value |
| `POST /v1/leases` `{ caller, secret, ttlSec?, reveal?, scope? }` | service, job | 201 `{ lease }`; with `reveal`, also `{ name, type, path, value }` (an issue and a first use in one answer, for a caller that holds the lease only so that it can be given back: a machine's command) |
| `POST /v1/leases/<id>/value` `{ caller }` | service, job | `{ lease, name, type, path, value }` while the lease is alive and the grant still holds |
| `POST /v1/leases/<id>/release` `{ caller }` | service, job | the holder gives the lease back |
| `POST /v1/leases/revoke` `{ id \| machine \| person \| job \| secret, by? }` | service | ends every live lease that matches: `{ revoked }` |
| `GET /v1/leases?state=&machine=&person=&job=&secret=` | service | the leases, never a value |
| `POST /v1/approvals` `{ person, secret, kind, scope?, caller? }` | service | 201 `{ approval }`: a person's yes to a lease ("Asking first")|
| `GET /v1/approvals?state=&person=&secret=&kind=` | service | the approvals, never a value |
| `POST /v1/approvals/<id>/withdraw` | service | takes an approval back and ends the leases lent under it |
| `GET /v1/access?secret=&person=&since=&limit=` | service | who held which key and when, from the audit chain ("The access record") |
| `POST /v1/job-tokens` `{ person, job, secrets, ttlSec? }` | service, the workspace key | 201 `{ token, job, expiresAt, secrets }`; the token is returned once and kept as a hash |
| `POST /v1/job-tokens/<job>/revoke` | service, the workspace key | ends the job's token and every lease it holds |
| `POST /v1/job-tokens/revoke` `{ prefix, except? }` | service, the workspace key (prefix `ws-`) | ends every live token whose job id starts with `prefix` bar those of `except`: what a restart of the workspace service sweeps |

A lease is `{ id: "ls_<24 hex>", name, type, path, holder: { kind, person, machine? | job? }, issuedAt, expiresAt, state: "active" | "expired" | "revoked" | "released", endedAt?, reason?, uses, lastUsedAt, scope?, approval? }`.

- **Bounded.** `ttlSec` defaults to 120 s for a machine (at most 600) and 300 s for a job (at most 900); a job token lives at most 1,830 s, which is the longest a sandbox run may last (the tenant's `workspace.jobs.timeoutSeconds` is at most 1,800) and a little more: the run's end is what ends it, and the lease a job holds is as short as above. A caller holds at most 32 live leases (429 `too_many`). A lease that ran out is refused (409 `lease_ended`) and recorded; a caller asks again and is judged again.
- **Judged at every use.** The grant is decided by `src/secrets/secret-schema.mjs` on the tenant file as it is now, not as it was when the lease was made: a grant taken away (or a personal key that is no longer the caller's) ends the lease at its next use. A machine is the surface `machine:<id>`, a job is the surface `sandbox`; a job is further narrowed by its token's list. A personal key is its owner's alone (an administrator's machine cannot lease another person's), a shared key belongs to its roles, and what Settings withholds (the installation's own credentials, a person's own connector key) is withheld here too (`src/services/settings/secret-withheld.mjs`).
- **Bound to the holder.** A lease can be used and given back only by the caller it was made for. Another caller's lease is a 404.
- **Ends with its holder.** A lease that was revoked (an operator's revoke, a machine taken out, a job's end) is refused at its next use (409 `lease_ended`). A lease also ends by its own clock.
- **Revoked from outside.** `POST /v1/leases/revoke`, or the Settings area (`GET /v1/leases`, `POST /v1/leases/<id>/revoke`, which take `settings.read` and `secrets.write`; a lease on another person's personal key is not shown to an administrator and is a 404 to revoke).

## Asking first, and standing approvals

A grant (`src/secrets/secret-schema.mjs`) has an optional `mode`: `auto`, the default, lends the key at once, as every key lent before; `ask` lends it only against an **approval**. When more than one grant meets a read, the key is lent at once if any of them is `auto` and asks if all of them do (`grantMode`). Without an approval the issue is a 409 `approval_required`, recorded as a refused `lease.issue` ("asks first"). Asking the person is the work of the service that holds the caller, which then records the answer here:

| Approval | Is for | Lasts | Used by |
| -- | -- | -- | -- |
| `once` | one caller (a machine or a job) and one key, and a scope if the lease names one | 5 minutes, and one lease | that caller's next lease for that key and scope |
| `standing` | one person, one key and **one scope**: `host:<name>` or `repo:<owner/name>` | **30 days**, renewed by approving again | every lease of that person for that key and scope, whoever holds it (a scheduled chat's job), with no question |

A lease says which approval served it (`approval: { kind, id }`) and the scope it was for. A scope is what the lease is for: a host or a repository the caller names. A standing approval needs a scope, and a lease with none can only be served by a `once`. The key must be one the person holds (a personal key of someone else is a 404) and must ask for the caller (409 `not_asked` otherwise), so no approval is left that nothing will use. **Withdrawing** a standing approval (`POST /v1/approvals/<id>/withdraw`, Settings' "Withdraw") ends it and every live lease lent under it, so the next lease asks. An approval that is not used ends by its clock (`approval.expire`). Every grant, withdrawal and expiry is an audit entry (`approval.grant`, `approval.withdraw`, `approval.expire`); the approvals are in the ledger, so a restart of the broker keeps them.

**A sandbox job and a paired machine** are refused with `approval_required` until a yes is recorded for them (`POST /v1/approvals`, by the service that asked); a standing approval serves them with no question. **The chat's card** (`client/src/components/Chat/Asks/LeaseFacts.ts`): a gate carries `form: { lease: { secret, scope, asker } }` (`src/services/escalation/gate-store.mjs` accepts that form on a `gate` and no other), the head's question list passes it on as `lease` (`src/services/escalation/head-ask-route.mjs`, the strings only), and the card says which key, for which host or repository and who asks, with the three answers in the person's language; the answer is still the option's position. A sandbox job's ask will open such a gate for the person (no run, so the chat shows the card), then record the yes with `POST /v1/approvals` and lease again; the sandbox that names keys in `run_job(secrets)` does not exist yet, so nothing opens one for a chat today.

## Injected into a sandbox's requests

Some keys a sandbox should *use* and never *hold*: a tracker's or a SaaS API's bearer. A `token` that says `inject: { hosts, header, prefix? }` (`docs/develop/servers/settings.md`, "Credentials") is delivered by the sandbox egress proxy and by nothing else: the proxy adds `header: <prefix><value>` to the sandbox's HTTPS requests for the hosts the key names and to no other, so the code calls the API with a key it never sees. This is what the broker does for it.

- **A caller of its own.** A `workspace_run` is asked on behalf of by the sandbox egress service (`src/services/sandbox-egress`, `docs/develop/servers/workspace.md`, "Network") with its own narrow key, as `{ kind: "job", job: "sandbox-<person>", person, via: "egress" }`: the same principal rule (a sandbox job asking for an injected key itself is refused 403 `egress_only`, and cannot use the proxy's lease), judged as `surface: sandbox`. The proxy asks for a lease with scope `host:<one host the key names>` (any other host, or none, is a 403 `egress_only`) and asks again, quietly, when its clock runs out; each request reads the value from the lease, so the broker judges the grant at each one and writes one `lease.use` row (the key, the holder with `via: egress`, the lease and the scope, never the value). There is no channel in between, so a key whose grant asks first is lent only against a standing approval for the host (nothing can ask the person during a run), and the lease is 5 minutes, made again quietly.
- **Cut off when the lease ends.** A lease the broker ended before its clock (an operator's revoke, a standing approval withdrawn, the grant taken away, the job's end) stops the next request at once, on a connection that is already open too: the request is a 403 that never reaches the host, and the proxy closes that host for the rest of the run instead of asking for another lease on a key that was taken from it. A lease that merely ran out is made again.

## Cloud and database keys: `aws` and `dsn`

Two types are for a run that has to reach a cloud account or a database without ever holding what opens it for good (decided with LOR-1173).

**`aws`** is an IAM access key of which the broker never gives out a byte. Its sealed value is JSON or `name=value` lines (`src/secrets/aws-secret.mjs`): `accessKeyId` and `secretAccessKey`, and optionally `roleArn`, `region` (`us-east-1` when not said), `durationSeconds` (900 to 3600, 900 when not said) and `sessionPolicy` (an inline session policy, JSON, which needs a role). Settings checks it as it is set and names the field that is wrong, never the value (`vera secret set <name> --type aws < file`). The broker exchanges it with STS (`src/services/secrets-broker/sts.mjs`, a request it signs itself with Signature Version 4, so the installation depends on no AWS library): `AssumeRole` with the role, the session name `vera-<lease id>` (which CloudTrail shows) and the session policy when the key has a role, `GetSessionToken` when it has none.

- **A use of the lease is an exchange.** What a caller reads from an `aws` lease is the credentials STS made from the key at that moment, as the JSON of a `credential_process` (`{ Version: 1, AccessKeyId, SecretAccessKey, SessionToken, Expiration }`), for a machine and for a sandbox job alike. Each use is a new exchange, so a long run refreshes within its lease, and the `lease.use` entry says the mode and when the credentials end (`sts`), never the key or the credentials. The long key is in no answer, no ledger row and no audit entry.
- **Length.** The credentials live for the lease's own length: `ttlSec` as asked, at least 900 s (STS makes nothing shorter) and at most the key's `durationSeconds`, which is also what a lease gets when it asks nothing. The usual limits of a lease (120 s and 300 s by default) do not apply to this type, which would otherwise always be the floor.
- **Ending.** STS cannot take a session back, so the end of a lease is the end of the minting, not of what was minted: a lease that was given back, ran out or was revoked (a run's end, a withdrawn grant or approval, a machine taken out) is refused before AWS is asked, and what was made earlier dies by its own clock within the key's duration. To cut that shorter, give the key a short `durationSeconds` and a `sessionPolicy`; the role itself should carry nothing the run does not need.
- **A failure** to exchange (AWS refuses, does not answer, answers with no credentials) is a 502 `mint_failed` that names AWS's own error code, an entry `failed` in the chain, and no lease when it was the first use of an issue with `reveal`. The broker needs outbound HTTPS to `sts.<region>.amazonaws.com` (it runs on the host's network).

**The head's Bedrock credentials.** When the tenant's `bedrock` provider names a credential (`models.providers[].credential`, an `aws` value; `docs/self-host/tenants.md`), the broker also keeps what the head calls Bedrock with, without the head ever holding the long key. The broker makes that directory itself when it starts (compose would make a bind source as root, which the broker's user cannot write), and no service is given the long key: only the broker reads it. Every minute `bedrock-credentials.mjs` checks the file `<services' state>/broker/bedrock/credentials.json` and, when it is missing, when the key, its role or its duration changed, or when a third of the credentials' length is gone, exchanges the key as above (the session name `vera-head-bedrock`) and replaces the file whole (0600, by rename) with the `credential_process` JSON. The head mounts that directory read-only at `/run/vera/bedrock` and reads Bedrock's credentials from the profile `vera-bedrock` of the config file beside it (`credential_process = cat /run/vera/bedrock/credentials.json`, `BEDROCK_AWS_PROFILE` and `AWS_CONFIG_FILE` in `librechat.env`), which the AWS SDK it calls Bedrock with reads again whenever the credentials have less than five minutes left. So the head holds only credentials that end by their own clock (at most `durationSeconds`, 15 minutes when the value says none), the long key is in the broker's memory for the time of a call, and `secrets.env` has no line for it. A failed exchange keeps the file the head has (it is good until it ends) and is a `warn` in the broker's log once, naming AWS's error code; a credential taken from the provider removes the file. The credentials are of the IAM user (`GetSessionToken`, which Bedrock accepts) or of its `roleArn`. Tests: `bedrock-credentials.test.mjs` runs the real minter against a stand-in for STS that recomputes the Signature Version 4 signature and refuses a request that does not match.

**`dsn`** is a connection string. A run is lent one that the tenant file marks `readOnly: true` (a role that cannot write) at once, and one that is not marked only against the person's yes, whatever its grant says (`grantMode`, `src/secrets/secret-schema.mjs`): a run's write access to a database is never a default. The yes is the usual approval, standing for one host (`--host <db host>` of `vera-lease`) for 30 days or once; a sandbox cannot ask, so a writable string is lent to a run against a standing approval or not at all. A paired machine reads either kind as it always did. A string is a connection string and nothing more: the broker cannot take a login back from the database, so what ends with the lease is the reading of it. For a login that stops working, give the database a role of its own for the run and rotate its password in the key.

## The access record

`GET /v1/access` says who held which key and when, from the broker's audit chain rather than the ledger (which forgets an ended lease after a day): one row per lease with the key, the holder (a machine or a job, and the person), when it was issued, how often it was used and when last, when and how it ended (released, revoked and by whom, expired), the scope and the approval that served it; and one row per refused ask, with its reason. It can be narrowed by `secret`, `person` (the holder) and `since`, newest first, at most 1,000 rows. It holds no value, because the chain holds none. `src/secrets/secret-access.mjs` counts the rows per key (who held it, how often) and per person (which keys), which is what the Access views draw.

## What a service asks for

A service of the installation asks for the credentials it uses instead of being given copies of their files (`asked.mjs`, `src/secrets/asked-reader.mjs`).

- `POST /v1/credentials { name }` answers `{ name, value }`; `GET /v1/credentials` says whether each of the service's names can be given, with no value, which is
  what `veractl doctor` asks (`asks <service>`). A name with no file at all is a provider nobody gave a key: `doctor` says it is not provided and passes. A file
  that is there and does not open fails it.
- The service proves itself with a key of its own, `<state>/ask/<service>.key`, made by `render`: it is mounted with that one file and the broker with the folder.
  The key opens these two routes and no other, and no other key opens them. To replace it, write a new one into the same file, or delete it and run `veractl up`,
  which makes one and starts the service again on it.
- A service may ask only for the names the render would otherwise copy to it (`askedRefs`, `src/secrets/asked-names.mjs`).
- The service holds a value for 30 s with no ask, then asks again, so a changed or revoked key is seen within that with no restart. A refusal drops the held value
  at once. A broker that does not answer is no revocation: the held value stays in use for up to **15 minutes** from when it was last given, **which is the longest a
  revoked or changed key can live while the broker is down**. With none to hold, the ask is tried again after 250 ms, 1 s and 2 s (2 s for each attempt) and then
  fails, saying the broker does not answer. A job nobody is waiting for (the skills learner, project notes) then waits and is taken up again, with no try counted
  against it. A broker that runs but answers 5xx counts as no answer too: while the tenant file does not load it answers 503, and what a service holds stays in
  use for those 15 minutes, a revoked key included.
- The audit chain holds (`credential.ask`) the first refusal of each service and reason as it happens, a key that is no service's included, and the others of its hour
  as one line with their count; and what was given as one line for each service and name in an hour, with the count. The counted lines are written when the hour
  ends or the broker stops (a broker that is killed loses the open hour's). Never a value. A refusal is answered even when its line cannot be written.
- While an update is under way its render keeps the copies the containers before it still read; they are removed when it finishes, or when it fails so late that
  the release stays. A rollback's render, and the one
  that undoes a failed update, is the release's own: one from before writes its copies again.

## Audit

The broker keeps an audit chain of its own (`<services' state>/broker/audit.jsonl`, keyed by `audit.key` beside it, the same chain as the Settings service's: `src/services/settings/audit.mjs`, 0600, appended only, each entry carries the MAC of the one before). Every issue (`lease.issue`), use (`lease.use`), release, revoke (`lease.revoke`, with who ended it), expiry (`lease.expire`, written by a sweep every 15 s or when the lease is next touched) and job token (`job.mint`, `job.revoke`) is an entry, a refusal too, and no answer is given if its entry cannot be written. An entry names the key (as `target`), the holder, the lease and how it ended; never the value and never a token. The Settings service writes its own `secret.read` entry for a machine's lease as before (with the lease id).

## State and failure

The ledger (`<services' state>/broker/leases.json`, 0600, rewritten whole after every change) holds no value and no token: a lease is an id, its holder, its key's name and its times; a job token is kept as a SHA-256. It is read when the broker starts, so a restart of the broker (an `up` that recreates its container in the middle of a run) loses no lease and forgets no revocation. It is in the services' state, so a backup carries it (`svc-state`), and a restore brings leases that end by their clocks.

The broker holds the vault key, the ring beside it (`vault-keys/`, with the wrapped keys and the wrapping key), the credentials folder and the tenant read-only (`compose.yml`; `src/cli/compose.test.mjs` pins it: it is the one service besides Settings that may open the vault), and the folder of the asking services' keys. Settings still seals a value into a key's file when a person sets it (it reads none to give it on). A broker that does not answer is a 502 `SECRETS_UNAVAILABLE` for a machine and nothing else: no caller falls back to a value read elsewhere. `veractl doctor` reports a broker that is not running like any other service of the install.

## Using a leased key from a sandbox run: `vera-lease`

A sandbox run is given no key in its environment. What it is given, at its start, is a job's token for that one call (`VERA_LEASE_TOKEN`), which the image's entry gives `vera-lease` with the address of the lease socket (`docs/develop/servers/workspace.md`, "Keys"). `vera-lease` (`deploy/lease/vera-lease`, in the sandbox image) turns a lease through that socket into what a tool expects:

| Command | For |
| -- | -- |
| `vera-lease list` | the keys the run may lease |
| `vera-lease env [--as NAME] <key>... -- <command>` | a variable, for that command only (a key that is a whole `.env` sets its lines; `PATH`, `HOME`, loader and `VERA_*` variables are refused) |
| `vera-lease file <key> <path> -- <command>` | a file, 0600 from its first byte, removed when the command ends however it ends |
| `git config credential.helper '!vera-lease git-credential --host <host> <key>'` | git over https: answers for that host only, `x-access-token` or `--username` |
| `vera-lease aws [--ttl S] <key>` | an AWS `credential_process`: the `credential_process` JSON of STS credentials the broker made from an `aws` key; refused on a terminal unless `--show` |
| `vera-lease aws-config [--profile P] [--region R] <key> -- <command>` | the command with a private profile (`AWS_CONFIG_FILE` in a 0700 directory of the run's temporary files, `AWS_PROFILE`, and no `AWS_ACCESS_KEY_ID` or the like) whose `credential_process` is `vera-lease aws <key>`; the file holds the key's NAME and no credential, and is removed when the command ends |
| `vera-lease dsn [--as VAR] <key> -- <command>` | a `dsn` key in `VAR` (`DATABASE_URL`) for that command only; the lease is held while the command runs and given back when it ends (it is asked for 15 minutes unless `--ttl`, and a longer command keeps the string it already has); write the command as `sh -c '... "$DATABASE_URL" ...'` so that the variable is expanded by it and not by the caller's shell |
| `credential_process = vera-lease aws-credential-process <key>` | an AWS profile for a `cloud` key, which holds an access key itself as JSON or `aws_access_key_id=` lines: that key is in the run, so prefer `aws` |
| `vera-lease docker-login <registry> <key>` | Docker: records the key's NAME for the registry (never the value) and points `~/.docker/config.json` at the helper |
| `vera-lease get <key> [--show]` | the value on standard output, for `$(...)`; refused on a terminal |

Every command that leases takes `--host <name>`, the host it is for (what a standing approval is tied to; git and Docker say it by themselves). A key that asks first (above) makes the command wait for the person's answer.

Each use is its own lease (60 s unless `--ttl`; an `aws` key's is as long as its credentials), given back as soon as the value has been handed on (`dsn` holds it for its command), so a run holds none while it idles and the audit says what was used and when. It fails closed: no channel, a key that is not granted, a refused token, a job that has ended or a broker that does not answer gives no value and a sentence, and nothing falls back to anything else. A sandbox run that named keys has the same two variables and the same four routes, through a socket (`docs/develop/servers/workspace.md`, "Keys"); the token it holds is a job's, minted for that one call, and a key that asks first is lent there only against a standing approval for the host, since a sandbox cannot ask.

Tests: `src/services/sandbox-egress/lease-relay.test.mjs` runs the real helper against the real broker through the sandbox's lease socket (a value, a file, a variable, a key that is not named, not granted, injected or asking first, another person's token, the run's end), and `src/services/workspace/sandbox-lease-docker.test.mjs` does it in a real container.

## Where the code is

- `src/services/secrets-broker/leases.mjs` the engine; `ledger.mjs` the ledger; `reader.mjs` the one reader of a value; `http.mjs` the surface; `service.mjs` the process; `bedrock-credentials.mjs` the head's Bedrock credentials (with `src/secrets/bedrock-credentials.mjs`, the shared names and writers).
- `src/secrets/broker-client.mjs` the client Settings uses; `broker-key.mjs` the service key; `secret-files.mjs` where a key's sealed file is.
- `src/services/settings/secrets.mjs` a machine's, and the Access views and approvals of Settings; `src/secrets/secret-access.mjs` the counts of the Access views.
- `src/shared/egress-leases.mjs`, `egress-proxy.mjs`, `egress-ca.mjs` the proxy, its authority and the leases it holds (a person's sandbox); tests `src/services/secrets-broker/egress.test.mjs` (who may lease an injected key and for which host).
- `src/services/sandbox-egress/lease-relay.mjs` the lease socket of a person's sandbox: four routes, a job's token carried to the broker as it is (the person's directory under `VERA_SANDBOX_SOCKETS` holds it beside the egress socket); `src/services/workspace/sandbox.mjs` mints the token for a run that names keys and ends it with the call.
- `src/services/sandbox-egress/broker-channel.mjs` the person's sandbox side: the keeper's three routes answered from the broker client; tests `src/services/sandbox-egress/egress.test.mjs` (a key added to a person's requests and in nothing the run sees, another person's sandbox without it, a grant taken away).
- `src/secrets/aws-secret.mjs` the value of an `aws` key; `src/services/secrets-broker/sts.mjs` the exchange with STS; tests `sts.test.mjs` (the signature against AWS's own published example, the request, a refusal), `cloud.test.mjs` (the exchange at each use, the end of a lease or a run stopping it, the long key in nothing, read-only and writable strings) and `src/services/sandbox-egress/lease-cloud.test.mjs` (the real `vera-lease` of the image against the real broker with STS faked: `aws`, `aws-config`, `dsn`).
- Tests: `src/services/secrets-broker/leases.test.mjs` (every caller kind, a `run` caller refused, expiry, revoke, a grant taken away, restart, personal and shared keys, withheld keys), `http.test.mjs` (the door), `approvals.test.mjs` (asking first, standing approvals, the access record), `src/services/settings/secrets*.test.mjs`.
