# Architecture

This page draws the layers of a Vera installation, how its parts talk to each other, what each part is allowed to reach, and where the state that a `git clone` will never give you back lives.

Vera has one way to run: a Compose project of containers on one machine ([install.md](install.md)). Everything below describes that installation.

## The layers

```mermaid
graph TD
    Person["A person: browser, installed app, phone"]
    subgraph head["Head"]
        LibreChat["api: the head (a LibreChat fork)<br/>behind head-switch, the door"]
        Mongo[("mongodb")]
    end
    subgraph voices["Voices and their servers"]
        V["tenant.yaml voices[]"]
        Mem["memory-gate, hindsight"]
        Dispatch["dispatch"]
        Browser["browser-broker, browser containers"]
        Other["settings, skills, pages, artifacts, watch,<br/>websearch, hosted Google, WhatsApp, Telegram,<br/>third-party servers"]
    end
    subgraph agents["Coding agents"]
        Worker["worker container: omp in a git worktree"]
    end
    subgraph gates["Questions and approvals"]
        Esc["escalation"]
        Store[("gate store: one file per gate")]
    end
    Guards["Docker guards: one per service that needs Docker"]
    Model["Model providers, subscription proxy"]
    Push["Web Push to the person's devices"]

    Person --> LibreChat
    LibreChat --> Mongo
    LibreChat -->|"the provider the tenant declares"| Model
    LibreChat --> V
    V --> Mem
    V --> Dispatch
    V --> Browser
    V --> Other
    Dispatch -->|"docker-guard-agents"| Guards
    Guards --> Worker
    Worker -->|"run.sock, memory.sock, relay.sock"| Dispatch
    Browser -->|"docker-guard"| Guards
    Esc --- Store
    Dispatch -->|"a worker's question"| Esc
    Browser -->|"a page asks for a person"| Esc
    Esc --> Push
    Push --> Person
```

**The head** is the interface: a fork of LibreChat in `apps/librechat`, stamped with the tenant's brand into an image ([overlay.md](overlay.md)). It authenticates people, keeps conversations in Mongo, renders approval cards and calls models. It listens on 3081 behind `head-switch` (the door, 3080), which is what lets an update run two heads side by side.

**Voices** are the agents in the picker, declared in `tenant.yaml` (`voices[]`). Each voice names the servers it mounts and nothing else: a tool that is not mounted on a voice is not there for the model to find, so a voice for one identity (a mailbox, a client's tracker) cannot reach another identity's tools. A tenant's `servers[]` are MCP servers the head calls over streamable HTTP, or commands it runs (`stdio`).

**The installation's own services** are containers of one image, `vera-services`. Each is one directory under `src/services/` and is described in `docs/servers/`:

| Service | Job |
| --- | --- |
| `dispatch` | starts and supervises coding-agent runs, keeps their records, serves each run's channel |
| `escalation` | keeps, delivers and answers the questions an agent or a browser asks a person; sends the push |
| `memory-gate` | the one door to Hindsight; binds every caller to one archive |
| `browser-broker`, `browser-live` | start a Chrome container per voice or profile; feed the head's browser panel |
| `settings`, `secrets-broker` | the host side of the Settings area; the one reader of a machine key's value |
| `skills`, `watch`, `pages`, `artifacts`, `routine-notify`, `websearch` | the learning loop, URL and price watches, saved documents, published artifacts, notices of scheduled chats, web search and page reading |
| `workspace` | every person's files, one folder per voice, behind the `workspace_*` tools on loopback (the head signs the voice into each call); `features.workspace` |
| `budget-guard`, `self-monitor`, `reap` | scheduled jobs: limit windows, the installation's own check, cleaning worktrees |

**Coding agents** run in a container of their own, started by `dispatch` through a Docker guard, in a plain git worktree. Everything that names `docker` or `omp` lives in `src/agents` (the worker runner, the supervisor, the container shape, the gate store) and `src/browsers` (browser containers); a new call into either belongs there, never in a caller. That keeps the rest of the code neutral about how an agent or a browser is run.

**Gates.** A write tool, a browser action that changes something, a coding agent's question or a request for a password pauses outside the model until a person answers. The head draws the card; for an agent or a browser the question is a file in the gate store (`src/services/escalation/gate-store.mjs`): written once under a fresh id, answered by creating `<id>.resolved.json` exclusively, so two processes answering one gate cannot both land and no lock exists to leave behind. The escalation service sends the person a single-use decision link as a push. See [write-approval-gate.md](write-approval-gate.md).

## How the parts talk

| From | To | How |
| --- | --- | --- |
| a person | the head | HTTPS through the proxy or the tunnel, to the door on 3080 |
| the head | a voice's servers | MCP over streamable HTTP on loopback with a per-service bearer, or a `stdio` child of the head (the browser guard shim is one) |
| the head | the person's identity, for a service | a signed header, `x-vera-identity`, made per request and verified by the service ([multi-user.md](multi-user.md)) |
| a service | a person's chat | the head's inbox route, with a per-sender token (`inbox.senders`) |
| a service | a person's phone | Web Push, signed with the installation's VAPID key (`librechat-vapid.json`), mounted only into the services that push |
| `dispatch` | a coding agent | `docker run` through `docker-guard-agents`; afterwards a Unix socket per run channel |
| a coding agent | `dispatch`, the memory gate, the model relay | Unix sockets in `<root>/run/sockets/agents/`, forwarded to the agent's own loopback (`127.0.0.1:8319`, `8333`, `8335`) |
| a coding agent | the internet | one egress proxy per run on an internal network; nothing else has a route out |
| `workspace` | a sandbox run | one container per `workspace_run` call through `docker-guard-sandbox`, with no network interface; gone when the call ends |
| `workspace` | `sandbox-egress` | `POST /ensure` on `control.sock` in `<root>/run/sockets/sandbox/`, before a run starts: the person's socket is made and their keys are read |
| a sandbox run | the internet | the person's own socket, bound read-only into the run: one proxy per person on `<root>/run/sockets/sandbox/u-<id>/egress.sock`, public addresses only, no DNS from the run |
| `sandbox-egress` | `secrets-broker` | a lease, as the person's sandbox, for each key that person's sandbox is granted with `inject`, one per key and host, judged again at each request |
| `browser-broker` | a browser container | `docker run` through `docker-guard`; afterwards loopback HTTP to the container's front with its own bearer |
| a browser container | the internet | an egress sidecar that lets it reach only the hosts the tenant lists |
| the head and the services | the model | the provider `models.providers` declares; an `anthropic` provider's `baseURL` is rendered as `ANTHROPIC_REVERSE_PROXY` |
| every agent | memory | the memory gate, which holds Hindsight's real key and binds each caller to one archive |

A tenant with `features.browser` off has no browser profiles and every call answers "not enabled". Nothing needs an orchestrator: the gate store is a directory the escalation service owns.

### Which module names which tool

| Module | Depends on | Names a tool of the machine? |
| --- | --- | --- |
| `src/agents/worker-runner.mjs`, built by `tenant-runner.mjs` | `git worktree`, the repository's setup command, a scan of the tenant's repository roots, the issue tracker's API, and a detached `worker-supervisor.mjs` that speaks omp's RPC protocol (`src/agents/omp-rpc`) to omp in a worker container | `docker`, `git`, `omp` |
| `src/browsers/index.mjs` with `docker.mjs`, `token.mjs`, `for-tenant.mjs` | the `docker` CLI (one browser container per voice from `deploy/browser-container/Dockerfile`, an internal network and an egress sidecar), and the container's own front over loopback HTTP; a browser's bearer is an HMAC of the master secret | `docker` |
| `src/services/dispatch` | `workerRunnerFor(tenant)` for worktrees, workers and repositories; a model gateway for the report of a finished run | neutral |
| `src/services/escalation` | the gate broker; the browser profiles object for handoffs (list, up, handoff, handoff end) | neutral |
| `src/services/browser-broker/profile-broker.mjs` | a profiles object given by its constructor | neutral |
| `src/services/memory-gate` | Hindsight's HTTP and MCP endpoints and the people's memory keys | neutral |
| `src/services/budget-guard`, `src/providers` | the subscription proxy's readings and the spend ledger | neutral |
| `src/render/sync-agents.mjs` | `tenant.yaml` and the head's HTTP API | neutral |
| `src/cli` | `docker compose`, the proxy's and tunnel's own HTTP endpoints | neutral |

## What each service can reach

The boundary the Compose installation draws (`deploy/compose/compose.yml`; the tests in `src/cli/compose.test.mjs` pin each line):

- **Confinement.** Every service runs as uid 1000 with a read-only root filesystem, a tmpfs `/tmp`, no Linux capability and no privilege gain. The credentials and the tenant are mounted read-only.
- **A service never mounts the administrator's home.** It has the services' home (working state), the tenant read-only at `/run/vera/tenant`, and a copy of exactly the credential files it uses at `/run/vera/credentials` (`SERVICE_CREDENTIALS` in `src/install/service-spec.mjs`; `render` copies them again on every run). A service reads its copy when it starts, so each service carries a digest of the content of its copies and of the tenant blocks it reads as the label `com.vera.inputs`: Compose recreates exactly the services that read what changed and leaves the rest running.
- **The vault.** The secrets broker is the one exception: it holds the whole credentials folder, the vault key and the retired keys read-only, and is the only reader of a machine key's value ([servers/secrets-broker.md](servers/secrets-broker.md)). It is given no identity key and no state directory.
- **Keys with a narrow reach.** The push key is mounted only into the four services that push (`dispatch`, `escalation`, `watch`, `routine-notify`); the browser-gate key only into `dispatch` and `escalation`; the head's keys (`JWT_SECRET`, `CREDS_KEY`) into no service; the Settings service's key into `dispatch` alone, which signs the person's identity for each call; the broker's service key into `dispatch` and the broker, and a second, narrower key (`sandbox-egress.key`, the lease routes for a person's sandbox and no other caller) into `sandbox-egress` and the broker alone, since that service reads traffic from sandbox runs, and a third (`sandbox-jobs.key`, which only mints and ends the token of one sandbox run) into `workspace` and the broker alone. `<state>/image` and `compose.env` are in the administrator's state, which only the installer and the Settings service mount.
- **The database authenticates.** Mongo runs with `--auth` and one user; its password is the credential `MONGO_PASSWORD`, held by the head, `skills` and `routine-notify` and no other service. Only a new database gets it (`<state>/mongo-auth` remembers the decision).
- **Audit.** The Settings service's audit-chain key is made by the installer under the administrator's config home and mounted into no other service.

### What holds the Docker socket

Six services reach Docker, none with the daemon's own socket where a model's code or a request could reach it. Each connects to the socket of a guard (`src/install/docker-guard.mjs`, one container per mode) that forwards to the daemon only what that service makes. The guards are the only containers of the project that mount the daemon's socket, and each logs every change with the object it names and every refusal with its reason.

| Service | Guard | What the guard allows |
| --- | --- | --- |
| `browser-broker` | `docker-guard` | the browser containers' own calls on objects it labelled: the browser image, no privilege, no host path, every capability dropped, a read-only root, an internal network, a port published only on loopback for one of the tenant's browsers; volumes listed only by this tenant's label |
| `dispatch` | `docker-guard-agents` | a coding agent's container, in the shape below |
| `workspace` | `docker-guard-sandbox` | one container per `workspace_run` call, of the one sandbox image, named `vera-sandbox-<tenant>--<12 hex>` and labelled `com.vera.sandbox=true`: uid 1000, no network interface, no capability, Docker's default seccomp, a read-only root, two binds (one voice's folder and that voice's home, of one person, under the workspace directory) and, where the egress service runs, a third: that same person's socket directory, read-only, under `VERA_SANDBOX_SOCKETS` (the proxy's socket and the lease socket of a run that named keys); memory, CPU and log held to the tenant's `workspace.jobs`, and one of `python3 -c`, `node -e` or `bash -c` as the command |
| `settings` | `docker-guard-settings` | the browser policy; the sign-in containers; the backup containers (below); the administration of this Compose project by label, from the images the install runs, with host paths only under the install's own directories; and one updater container (below). `docker run` of an arbitrary image, a build, a pull of an image the install does not run and the rest of the API are refused |
| `self-monitor` | `docker-guard-monitor` | one call: the list of the project's containers with state and health |
| `activator` | `docker-guard-lazy` | the state of, a start of and a stop of exactly seven named containers (the request-only services below and what the workspace needs), `t` the only argument of a stop, no body; no create, exec, log, kill or remove, and no other container by name or by id |

The lists a guard is given (the images, the host directories, the project name) are in the guard's own environment in `compose.yml`, which the Settings service cannot rewrite. A change to what the install runs needs the installer to recreate the guard. A guard limits what a service may ask the daemon for; it is not a sandbox for the service.

**Backup containers.** "Back up now" asks `docker-guard-settings` for throwaway containers of one image (the install's services image, named `vera-backup-<16 hex>`, labelled `com.vera.backup=true`, no network, a read-only root, no privilege, exactly one mount). The mount is either a volume of this project or one of the tenant's browser profiles, read-only, read by `tar` with the single capability `DAC_READ_SEARCH`; or the directory the owner configured for copies, read-write as uid 1000, running one of six fixed commands (probe, write a copy's `.part`, rename it, discard it, list the copies, remove named copies). The argument lists a backup builds and the shapes the guard accepts come from one definition (`src/install/backup/helper.mjs`), so they cannot drift. A volume is never mounted read-write through the guard: a restore is the owner's command on the machine, which uses the daemon's own socket.

**The updater.** "Update" asks for one kind of container: the install's services image, named `vera-update-<16 hex>` and labelled `com.vera.update=true`, on the host's network, with exactly two binds (the install's root and the daemon's socket), exactly five environment variables and exactly the command `node src/cli/bin/veractl.mjs <update|rollback> --from-settings --root <root> --tenant <id> [--to <version>]` (`src/install/update/helper.mjs`).

### Request-only services start on their first request

`pages`, `artifacts`, `websearch`, `browser-live` and the workspace with its way out (`sandbox-egress`) and its Docker guard (`docker-guard-sandbox`) only answer requests, so they do not run all day (LOR-1399). Each keeps the loopback address its clients already use (the head, the tenant file's server URLs, the CLI), and that address belongs to the **activator**, one small always-on service (`src/services/activator`). Its first connection starts the container through `docker-guard-lazy` and, once the service takes connections on its backend port (8341 to 8345, fixed in `src/install/lazy-services.mjs`, the service listens on it and not on its clients' port), hands the connection over; the bytes the client sent meanwhile are kept and delivered. It forwards bytes and reads no request, so a service sees exactly what its client sent. A service with no byte in either direction for the idle period (`VERA_LAZY_IDLE_MINUTES` in `install.env`, 15 by default, `0` never stops one) and no request still waiting for its answer (a workspace run is silent as long as it takes, up to two hours) is stopped, its silent connections closed, and the next connection starts it again. The workspace is one unit: its way out and its Docker guard are started with it (all of them at once, in order) and stopped after it. A first request waits for the service itself to be healthy and listening, and for a container it needs only until it runs, or for five seconds while its health is still starting; a request that arrives while a service is being stopped waits for the stop and starts it again. The addresses are refused, in the tenant file and in the activator's targets, when one is 8340 to 8345 or two services share one.

- **No open port.** The activator listens on the host's loopback only, like every service; its status answers on `127.0.0.1:8340`.
- **It starts nothing else.** Its guard allows `inspect`, `start` and `stop` of those seven containers and refuses every other call; a container someone else started (`docker compose up -d` starts every service of the project) is noticed within half a minute and gets the same idle clock, so an `up` or an update leaves nothing running that nobody uses.
- **A feed is not use.** The head keeps `browser-live`'s activity feed (`GET /live/activity`, a server-sent stream) open in every visible tab, panel or not, and its own keepalive bytes used to keep the service running for as long as a tab was open (LOR-1406). A target may name such paths as *passive* (`passive` in `src/install/lazy-services.mjs`): a passive request never starts the service, its opening, bytes and closing never reset the idle clock, and it is not work in progress. While the service runs it is joined to it; when it is stopped the request is held open here with an empty stream and ended as soon as the service starts, so its client opens it again on the real one; the idle stop ends the joined ones the same way and the clients' retries are held, not a restart. An event of the feed that says a browser is in use (a person holds a running profile's screen, or a running profile's tabs changed within a minute: `FEED_RULES`) counts as activity, so a browser being driven keeps the service up. The cost: while the service is stopped, a tab does not learn that a worker started driving a browser between turns until the next real request (a panel opened, a handoff, a paired machine's call) starts it; the chat's own browser calls need no feed. `GET /status` on 8340 says, per target, how many requests are real (`connections`), how many are feeds (`feeds`) and when the last real activity was (`lastActivity`).
- **What `doctor` and the installation's check say.** A request-only service that is stopped is healthy when the activator says it is idle, and broken when the activator says its last start on a request failed (its reason is in the line), or when the activator does not answer: nothing then starts it. A service that always runs gets no such allowance. A request that arrives while a service cannot start is answered `503` with the reason.
- **What it costs.** The activator and its guard are two small Node processes that always run. Only artifacts is woken without a request, once a day, so that it sweeps expired artifacts.
- **MCP sessions.** The head's MCP client (SDK 1.32.1) does not start a new session on a 404 for a stale `mcp-session-id`: it logs the loss and fails until its next connection check. So the MCP servers among them are stateless streamable HTTP: `initialize` issues no session id, no request needs one, a standing GET stream is a 405, and a process started after an idle stop answers a client that never reconnected (`src/services/skills/mcp-http.mjs` for pages, workspace and artifacts, `src/services/websearch/server.mjs`; `src/services/activator/mcp-restart.test.mjs` drives the real SDK client through a stop and a start). Nothing in them is per session: no server-initiated message, no resumability.

### A coding agent is not a service

`dispatch` is a trusted process: it keeps each run's record, gates and finish step, and starts the agent in a container of its own through `docker-guard-agents`.

- The worker image, no capability, no new privileges, a read-only root, a tmpfs `/tmp`, uid 1000. The seccomp profile is Docker's default plus the calls a user namespace needs (`src/agents/agent-seccomp.json`), without a capability.
- Only the run's worktree and its repository's git directory are mounted, plus the skills overlay read-only. A research run, which has no repository, gets its scratch directory and no git mount.
- The agents' directory of sockets is mounted read-only and is the one thing of the host the agent is given. The environment is only what the tenant's `containerHarness.workerEnv` names, by value from the credential files at the start of the run.
- It runs on the internal `vera-agent-runs` network. The one thing with a route out is the run's own egress proxy: the internet (the model, git, a package registry) through it, and no route to the host's loopback. The agent cannot reach Mongo, the Settings service, a credential, the state or the Docker socket.

**What git runs.** The agent commits into its repository's git directory and writes its worktree, so it could write a `core.fsmonitor`, a hook or a `filter` that the next trusted `git status` would run, or point its worktree's `.git` file at a git directory of its own. Closed by `src/agents/worktree-pin.mjs`, `safe-git.mjs` and `agent-container.mjs`:

1. When dispatch makes a worktree it records, under `<worktree root>/.pins/` (mounted into no agent), which git directory and common directory are the worktree's. The agent's container mounts come from that record, never from the `.git` file; a worktree with no record gets no container.
2. Every git call dispatch makes on a worktree runs with `GIT_DIR`, `GIT_COMMON_DIR` and `GIT_WORK_TREE` from the record, and is refused when they no longer say what was recorded. The worktree's `.gitattributes` is not read (attributes come from the empty tree), every setting that names a program is overridden, no global or system configuration is read and no prompt is possible.
3. In the agent's container the repository's `config`, `hooks` and `info`, the worktree's `.git` pointer and the entry's `gitdir` and `commondir` are read-only. `HEAD` stays writable. So `git push -u`, `git remote add` and `git config` fail inside the agent; it uses `git push origin HEAD` and `gh pr create --head <branch>`.
4. Trusted git never descends into a submodule, and a worktree-config file is recorded with its digest and mounted read-only.
5. A repository's `setupCommands` run only in a worktree the call just made, never in a kept one an agent has written in.

git 2.40 or newer is required (attributes from the empty tree); the images carry 2.47.

### What this does not do

A service shares the services' home with the others, and holds the credentials it uses. A repository's own setup command runs in the `dispatch` container, not in the agent's. The `settings` service holds the administrator's home, so it can change the tenant, the credentials and the project, and it reaches Docker only through its guard.

## State that lives outside the repo

A fresh machine loses all of this unless it is restored. The paths below are on an installation, under its root (`/srv/vera` by default); `admin/` is the administrator's home and `home/` the services'.

| Path | Holds | If lost |
| --- | --- | --- |
| `admin/.config/vera/tenants/<id>/` | the tenant file, prompts, legal pages, brand, and the git history the Settings area's undo walks | the tenant has to be rebuilt by hand; with the history gone, no undo |
| `admin/.config/vera/credentials/<id>/` | every credential: the head's keys, the database password, every service's bearer, model and connector keys, the browser master secret, the first admin's login | irrecoverable: nothing can regenerate a real credential. Without `CREDS_KEY` and `CREDS_IV` every stored connector token in the database is unreadable |
| `admin/.config/vera/vault.key`, `vault-keys/` | the key credentials typed in Settings are sealed with, and the keys a rekey retired | the credentials typed in Settings are envelopes nothing opens, and each is typed again |
| `admin/.config/vera/identity/<id>.key`, `audit/<id>.key` | the key the head signs a person's identity with; the audit chain's key | a new identity key signs everyone out of every service; a new audit key makes the existing trail fail its check |
| `admin/.local/state/vera/<id>/` | what `render` writes (`librechat.yaml`, env files, `compose.env`, `image`, `caddy/`, `svc/`), `agents.json` (voice to agent id), the Settings service's state, the update state | regenerated by the next `render`, except `agents.json` (a lost one makes the next sync create duplicate agents) and the Settings audit trail |
| `admin/.local/state/vera/<id>/data` (`VERA_DATA`) | the head's Mongo, uploads, images and Google Workspace tokens; its `workspace/` folder holds every person's workspace files (`features.workspace`) | irrecoverable: a fresh `up` starts a new, empty head; without `workspace/`, the people's files in their workspace |
| the Hindsight volume `vera_hindsight-data` | every archive of the installation's memory | irrecoverable: memory starts empty |
| browser profile volumes (`vera-browser-<id>--<profile>--profile`, `--workspace`) | Chrome's cookies and logins of every browser | logins are lost (each needs a cookie export or a sign-in again); a made profile ceases to exist |
| `admin/.config/vera/librechat-vapid.json`, `push/` | the push key pair and the phones' subscriptions | a new key pair makes every phone subscribe again |
| `home/.local/state/` | run records, the gate store, watches, pages, scheduled-chat notices, the secrets broker's ledger of leases | ephemeral by design: at worst a question already answered is asked again |

### What a backup carries

`veractl backup` writes the rows below as one encrypted file and `veractl restore` puts them back on a fresh installation of the same tenant id ([install.md](install.md#backup-and-restore)).

| Part | Lost for good without it |
| --- | --- |
| the head's database (dumped as one archive, while the head runs) | conversations, messages, accounts and their password hashes, agents, stored connector tokens: a new, empty head with no one able to sign in |
| `credentials/<id>/` and the files a `path:` ref names | every credential |
| `vault.key` and `vault-keys/` | the credentials typed in Settings |
| `identity/<id>.key`, `audit/<id>.key` | everyone is signed out of every service; the audit trail fails its check |
| Hindsight's database (a `pg_dump`, taken while it runs; its volume's files only when it is not running) | memory |
| the OpenWA and Telegram volumes (`openwa-data`, `telegram-data`, copied while they run, only when the tenant hosts those servers) | every linked WhatsApp account and signed-in Telegram account, and the OpenWA keys: each person links and signs in again |
| the browser profile volumes (copied as they are, running or stopped) | the logins; a made profile |
| the tenant directory and its history | the tenant, and undo |
| the Settings state (`settings/`, except `settings/github`, `agents.json`, `browser-gate.key`, `broker.key`, `sandbox-egress.key`, `sandbox-jobs.key`) | the audit trail and jobs; the record of made profiles; the sealed index of every secret (made again at the next start, it holds no value); a lost `agents.json` makes the next sync duplicate agents |
| artifacts, the skills working copy, `push/`, `librechat-vapid.json` | artifacts and learned skills; push subscriptions and the key pair |
| `workspace/` of the data directory (only with `features.workspace`) | every person's workspace files, trash included |
| the head's files (`uploads`, `images`, `gws`, `subscription-proxy`) | uploads; the Google and subscription accounts must be signed in again |
| `home/.local/state/`, except `agent-pickup` (broker ledger and audit chain, gate store, watches, pages, notices) | watches and pages; the broker's leases end and its audit chain starts over |
| `proxy-data` | re-issued on start; a fresh ACME account counts against the certificate authority's limits |

Not in a copy, because each can be made again: the images, the search index and caches. Not in a copy either, because the coding work that wrote them is gone: the run records and worktrees of earlier releases (`home/.local/state/agent-pickup`), their repository clones (`home/projects`) and the sealed GitHub App records (`settings/github`); `veractl coding-data` exports the run records and removes the three ([cli.md](cli.md#coding-data)). A restore of an older copy that carries them reads past them. The update state (`<state>/update/`, `head-switch/`) is not in a copy either: a restored installation has no update history and runs what `install.env` names until the next update. The pull token for the registry (`credentials/<id>/registry-login`) is in the credentials, and has to be given again if the registry has revoked it.
