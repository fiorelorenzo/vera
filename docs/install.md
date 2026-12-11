# Installing the assistant on a machine with nothing but Docker

LOR-641. A fresh server needs Docker and nothing else. One command asks for the domain, sets up TLS
(a proxy with a public certificate, a proxy with its own authority, or a Cloudflare tunnel), builds the
head, creates the first admin and starts every service of the product. What is left is done from the
head's Settings area (`docs/servers/settings.md`).

```sh
# on the server, as a user who may use Docker
ANTHROPIC_API_KEY=sk-ant-... ./install.sh --registry ghcr.io/<owner> --head-image ghcr.io/<owner>/librechat:<tag> \
    --domain assistant.example.com --admin-email you@example.com
```

`install.sh` is `deploy/install/install.sh`; run it from a checkout, or from wherever you downloaded it.
It is the only part that runs on the host. Everything it starts is a container.

## What you need

- A Linux machine with a Docker engine (the socket at `/var/run/docker.sock`, the engine on this machine) and
  a user that may use it. Docker Compose does not have to be installed: the installer's image carries the plugin.
- Memory: 4 GB is enough for the head, its database and the services of the `minimal` preset; a coding-agent run and a browser each want
  about 2 GB more while they run. Memory (Hindsight, in `standard` and `full`) is a 4 GB image and holds up to 3 GB of RAM for its own
  database and embedders, so a machine that runs it wants 8 GB.
- For `acme` (the default): the name in `--domain` resolves to this machine and **ports 80 and 443 reach it from the
  internet**. For `internal`: a name your clients resolve and a CA file you install on them. For `tunnel`: a
  Cloudflare tunnel token, and no inbound port at all.
- The two product images, `assistant-services` and `assistant-worker`, from a registry (`--registry`), built from a
  checkout (`--source`), or already on the machine (`docker load`, for an air-gapped one), and the head's base
  image (`--head-image`: `<registry>/librechat:<base tag>`, which `node deploy/fork/base-image.mjs --push` builds from the fork in this
  repository and publishes under the same registry setting; the installer pulls it, or uses it when it is already local). The registry is
  an install-time setting with no default in the product (`ASSISTANT_REGISTRY`, for example `ghcr.io/<owner>`);
  `.github/workflows/install-images.yml` builds and pushes them as a release (below, "Publishing a release and installing it from the registry").
- **A private registry** (a GHCR package is private until its owner publishes it) needs a pull token on the fresh server: set
  `ASSISTANT_REGISTRY_USER` and `ASSISTANT_REGISTRY_TOKEN` (a token that may read packages) in the environment of `install.sh`. It logs in with the token on stdin into a
  temporary Docker config directory (never your own `~/.docker`), pulls the product images, gives the installer that directory read-only so that it can pull the head and
  browser images with the same login, and removes it when it ends: that is the logout. What the project runs is the digest of what was pulled, recorded in `install.env`;
  Caddy and cloudflared are pinned by digest in `packages/install/render-compose.mjs`. How to make that token: "The pull token", below.
- A model: an Anthropic API key, and optionally the address of an endpoint that speaks the Anthropic Messages API in front of it.

**Firewall.** Only 80 and 443 have to be open to the outside, and only for `acme` and `internal`. No other port is
published: every service listens on `127.0.0.1` (the compose project shares the machine's network namespace, so
that is how they find each other), and the one container that binds a wide address is the proxy, on 80 and 443.
If a host firewall is in front of Docker, remember that Docker's own published ports bypass `ufw`'s rules: here
there are none to bypass. A host firewall such as `ufw` needs no rule for the install, and none is added: its default (deny incoming, deny routed) drops every packet a container
sends to an address of the host itself, the bridge's gateway included (measured 2026-11-03: `[UFW BLOCK] IN=br-... SRC=172.30.5.3 DST=172.30.5.1 DPT=8335`), so no container reaches a service of the host by an address.
What a container reaches is a directory of Unix sockets, which a firewall never sees (below, "What a worker has", and `<root>/run/sockets/`), and Hindsight's model relay, a neighbour on its own bridge, reached by
bridge traffic that Docker accepts itself (it depends on Docker's default of allowing traffic between containers of one bridge, not `icc: false`). `assistant doctor` proves each of those paths from inside a container.

## The command

`install.sh` pulls or builds the images, gives the root directory to uid 1000 (the user every service runs as),
and starts the installer, `assistant install`, in a container of its own with the engine's socket and the root
mounted at the paths they have on the host. The installer asks for what the command line left out. Everything it
asks it also takes as an option, so `--yes` makes it never ask.

| Option | Meaning | Default |
| --- | --- | --- |
| `--domain` | the hostname the head is served on | asked |
| `--ingress` | `acme`, `internal`, `tunnel` or `none` | `acme` |
| `--acme-email` | contact of the certificate account | none |
| `--tunnel-token-file` | file with the Cloudflare tunnel token (`tunnel`) | |
| `--anthropic-api-key-file` | file with the API key | `$ANTHROPIC_API_KEY` |
| `--anthropic-base-url` | an Anthropic-compatible endpoint in front of the key (a proxy, a test double); the provider's `baseURL`, rendered as `ANTHROPIC_REVERSE_PROXY` | none |
| `--features` | `minimal`, `standard` or `full` (below) | `standard` |
| `--browser-host` | a host the chat voice's browser may reach (repeatable, `full`) | none |
| `--admin-email`, `--admin-name` | the first admin | asked |
| `--admin-password-file` | file with the admin's password | `$ASSISTANT_ADMIN_PASSWORD`, else generated and printed once |
| `--chat-model`, `--titles-model` | the model ids the head offers (what the endpoint behind it serves) | `claude-opus-5`, `claude-sonnet-5` |
| `--id`, `--persona`, `--locale` | tenant id, the assistant's name, the head's language | `assistant`, `Assistant`, `en-US` |
| `--head-image` | the head's base image | `$ASSISTANT_HEAD_IMAGE` |
| `--root` | where the machine keeps its files | `/srv/assistant` |
| `--no-memory` | the chosen preset with memory off: no Hindsight and no memory gate (a 4 GB image the installation does not pull) | |
| `--skip-up` | write and render everything, start nothing (no head, no first admin: a later run without it does both) | |
| `--dry-run` | print the steps, change nothing | |

**A secret is never an argument.** The model key, the tunnel token and the admin's password come
from a file, from the environment (passed to the installer by name, so the value is not on any command line) or from
a prompt that does not echo. There is no flag that takes one.

The presets are only a starting point for the Settings area:

| Preset | Runs beside the head |
| --- | --- |
| `minimal` | web search and reading (the one service with no flag) |
| `standard` | delegation to coding agents, the question channel (`escalation`), push to the phone, pages, artifacts, watches, notices of scheduled chats, and memory: Hindsight with each person's archive and the group's (below) |
| `full` | `standard` plus the browser (a Chrome in a container, allowed to reach only the hosts you list), the browser panel, the budget guard |

Skills (the learning loop pushes to a git repository of your own) are left to Settings in every preset. Memory is not: `standard`
and `full` run Hindsight as a service of the installation (next section) and make the installation's two archives.

## Publishing a release and installing it from the registry (LOR-752)

The images are published to `ghcr.io/<owner>`, private, and an installation reads them with a token that can do nothing else. The `Install images` workflow (`.github/workflows/install-images.yml`,
started by hand with `workflow_dispatch` and a `version`) builds, from the commit it runs on, the head's base image (`<registry>/librechat:<base tag>`, `node deploy/fork/base-image.mjs --push`),
`assistant-services`, `assistant-worker` and `assistant-browser`, pushes them with the workflow's own `GITHUB_TOKEN` (`packages: write`, never a person's CLI login; `deploy/install/publish-release.sh` builds on the machine's engine and pushes from a throwaway Docker-in-Docker engine with a temporary login, so the machine's own stored registry login is neither used nor overwritten), and ends with
`<registry>/assistant-release:<version>`, the manifest that names each by digest ("Releases", below). The registry is the repository variable `ASSISTANT_REGISTRY`, else `ghcr.io/<the repository's owner>`.
A published version is never moved: the first step after the checkout (`deploy/install/release-exists.mjs`) asks the registry for `assistant-release:<version>` and fails the run, before anything is built, when it exists or when the registry cannot say (LOR-906).
The services, worker and browser images are built side by side. The head's base changes only when `apps/librechat` does: when the registry already has `<registry>/librechat:<base tag>` built from the
same tree (its revision label; `node deploy/fork/base-image.mjs --published <registry>`), the release names that image by its digest and the base is neither built, streamed nor pushed again (LOR-965).
Every image carries `org.opencontainers.image.source`, which links its package to the repository: the repository's workflows read and write what they published. A package a hand build made earlier
is writable by the workflow only after its package settings list the repository (Manage Actions access). The images are linux/amd64; arm64 is not published yet.

```sh
gh workflow run install-images.yml -f version=1.4.0                  # publish, then prove it (below)
gh workflow run install-images.yml -f version=1.4.0 -f publish=false # prove a release that is already there
```

### The pull token

An installation pulls with a **personal access token (classic)** that has the `read:packages` scope and no other. (A fine-grained token cannot read GitHub Packages.) The owner makes it at
GitHub, Settings, Developer settings, Personal access tokens, Tokens (classic), Generate new token (classic): a name that says what it is for (`assistant install, <machine>`), an expiry, and only
`read:packages`. Its user is the GitHub login that made it. Two things are given to `install.sh`, in its environment and never as arguments:

```sh
ASSISTANT_REGISTRY_USER=<github login> ASSISTANT_REGISTRY_TOKEN="$(cat ~/pull-token)" \
  ./install.sh --registry ghcr.io/<owner> --release 1.4.0 --domain assistant.example.com --admin-email you@example.com
```

`install.sh` logs in with the token on stdin into a temporary Docker config directory and removes it when it ends (the logout; nothing is written to the machine's own `~/.docker`), and the installer keeps
the pair as the credential `registry-login` (0600, in the installation's credentials directory, readable only by the installer and the Settings service) so that `assistant update` and the Settings area
pull the next release without being given it again. A token that expires or is revoked stops the next update at its pull, before anything runs: give a new one to `install.sh update` (the same two
variables) and it is kept in place of the old. The token is never in an argument, in `docker ps`, or in the installer's or a proof's log.

### Proof of the install from the registry

`deploy/install/registry-proof.sh --registry ghcr.io/<owner> --release <version>` (takes the box's one Docker-in-Docker lock; the login in the two variables above) starts a `docker:dind` host that holds no
image and no bind mount, a model double (`@copilotkit/aimock`) on a public Node image, and runs `install.sh --registry <prefix> --release <version>` in it, as a person on a fresh server would. Nothing
of this checkout's product is built or loaded: the head's base image, the services, the worker and the browser can only have come from the registry. It then checks that the engine holds each image of the
release by the digest the registry named, that `install.sh version` says it runs the release, `doctor --compose`, and a sign-in as the first administrator with a chat turn the double answers
(`isolation-steps.mjs chat`). It fails when the host was not empty, when an image of the release is on it by another way, and when the token is anywhere in its own log. In CI it runs in the same job
as the publish, right after it, so that it does not queue again for one of the two runners CI shares (LOR-965; the proof of rc.52 waited 24 minutes for one): its pull token is that job's `GITHUB_TOKEN`,
which may also write packages, where the proofs up to rc.53 ran with one that could only read them. Measured on the self-hosted runner (2026-11-02, release `0.1.0-rc.1`, `GITHUB_TOKEN` as the pull token): 8 minutes, 6 of them the install's pulls and the head's overlay build. It does not prove arm64, memory (`--no-memory`: the 6 GB Hindsight image
is the isolation proof's), or egress (`isolation-proof.sh` owns that, run by hand).

## Memory: Hindsight inside the installation (LOR-763)

`features.memory` on the compose profile means two more containers of the project, started together: `memory-gate` (the gate every agent
reaches memory through, `docs/servers/hindsight.md`) and `hindsight`. Nothing of the host is involved: no `~/infra`, no address outside the
project.

- **The service.** The full image (its own Postgres and local embedders, so the only call it makes outside is the model), pinned by
  tag and digest in `compose.yml`. Its data, database included, is the named volume `librechat_hindsight-data` (`docker volume ls`; back it up with the
  Docker tooling you already use, or `assistant backup`, which carries it; a copy of the credentials alone does not). It publishes no port: it sits on its own bridge (`assistant-memory`,
  `172.30.6.0/24`) at `172.30.6.10`, where the gate and the head's memory page, which share the host's network namespace, reach it, and no other machine does.
- **Its model.** Hindsight extracts what a retain keeps with a model, and that is the tenant's own **memory model** (`models.routing.memoryAgent`, a model of
  one of its `models.providers[]`), paid with that provider's key: an `anthropic`, `openai`, `google` or `openai-compatible` provider's key (an `anthropic` provider at its `baseURL` when it has one). `assistant render` opens the key from the vault and writes it, with Hindsight's own key
  (the `HINDSIGHT_API_KEY` credential the installer makes), to `<state>/hindsight.env` (0600, read only by the container's `env_file`). A `bedrock` or `vertex`
  memory model is refused by the render with the sentence that says so, since Hindsight cannot sign those requests. A key still to be given in Settings does not stop
  Hindsight from starting: a retain says why it failed.
- **A plan as its model (LOR-792).** A memory model on a plan (`subscription`) provider needs `features.subscriptionProxy`, which on this profile is the install's own
  `subscription-proxy` container. The proxy answers on the host's loopback, which Hindsight's bridge does not have, so Hindsight calls the memory gate's process
  instead (`packages/memory/model-relay.mjs`): it listens on a Unix socket, `<root>/run/sockets/memory/model-relay.sock` (no address of the host: a host firewall would drop it), and sends each call on as the proxy's client with the
  prefix of an account given to the memory role. A small container, `hindsight-relay` (compose profile of the same name, on only for a memory model on a plan; the services image, uid 1000, a read-only root, no capability), sits on Hindsight's bridge at `172.30.6.12`,
  mounts that directory read-only and forwards its port 8334 to the socket (`packages/install/socket-forward.mjs`); Hindsight's `HINDSIGHT_API_LLM_BASE_URL` is `http://172.30.6.12:8334`. It is a neighbour of Hindsight, not a sidecar in its network namespace and not a wrapper
  around its entrypoint, so Hindsight's container (a third party's image) is never touched and recreating or restarting it cannot leave the path dead. Hindsight's `hindsight.env` holds its own key as the model's key, never the proxy's key or an account. **The
  account is the memory role's**: an administrator gives it in Settings, Models and accounts, "Manage" on the account, ticking "Memory" (`service:memory`, next to the
  people and the other services); an account given to a person or to another service is never used for it, and with none given a retain fails with the sentence that
  says so (the relay answers 503; the same refusal a service makes, `docs/servers/subscription-proxy.md`). A limit (429) or a signed-out account (401, 403) moves to
  the next account given to the role. Giving or taking an account takes effect on the next call, with no restart of Hindsight.
- **The banks.** Before the rest of the stack comes up, the installer waits for Hindsight's first start (minutes: it migrates its database and warms the embedders), then
  creates the owner's archive (`<id>-owner`) and the group's (`<id>-team`) with Memory Defense on in redaction mode, straight to Hindsight with its own
  key (the gate refuses a config write on purpose). Another person's archive, `<id>-owner-<user key>`, is made by Hindsight on their first write.
  Re-running the installer changes none of this and loses nothing.
- **What a worker has.** A coding agent runs in a container of its own on the agents' bridge, where the host's loopback is not, and no address of the host answers it (a host firewall drops them). The install makes two directories of sockets under its root, `<root>/run/sockets/agents/` and `<root>/run/sockets/memory/` (uid 1000, mode 0755, sockets 0660; the installer and `assistant up` make them, `ASSISTANT_AGENT_SOCKETS` and `ASSISTANT_MEMORY_SOCKETS` in `compose.env`). In the agents' directory the dispatch service listens on `run.sock` (the run's channel) and the memory gate on `memory.sock`, for the per-run
  token alone (the head's key is refused there), and the dispatch service on `relay.sock` when the installation has the subscription proxy and Settings on: the relay through which omp spends the person's accounts of the pool with a token of their own run (`docs/servers/subscription-proxy.md`, "The agents spend the pool"). The agent's container mounts only the agents' directory, read-only, and
  starts a forwarder on its own loopback (`packages/harness-local/agent-entry.mjs`): `127.0.0.1:8319` to `run.sock`, `127.0.0.1:8333` to `memory.sock`, `127.0.0.1:8335` to `relay.sock`. The run's memory is `http://127.0.0.1:8333` in the container, as on a devbox. A run's token is bound to its person's archive as on a devbox (`docs/servers/hindsight.md`, "The memory gate").
- **What a voice has.** The `chat` voice mounts `hindsight` (the person's archive) and `team-memory` (the group's, every write behind the head's approval
  card) and keeps their read tools and the three that write; `prompts/memory.md` says which is which. The first-turn recall and the "Saved" rule are that file's.
- **For a person's own coding agents.** Each person makes memory keys on the memory page ("Connect coding agents", LOR-900): the person's own coding agents (omp, Claude Code, Codex), on this machine or any other, then read and write
  that person's own archive through the head's address (`/api/memory/remote`, the same door as the app) or, on this machine, the gate at `127.0.0.1:8333`, the gate's rules included (`docs/servers/hindsight.md`, "The memory gate").
  `memory.loopbackPorts: { api, ui }` (off by default) is the older door, for a tool that cannot be pointed at the gate: it publishes Hindsight's API and UI on the host's `127.0.0.1` only, through a small forwarder container on the
  memory bridge (`hindsight-loopback`, compose profile of the same name, ports in `compose.env`), so a coding agent that keeps a
  devbox's `127.0.0.1:8888` and the same API key keeps working against the install's one archive, past the gate (`docs/servers/hindsight.md`). Never on another interface.
- **Not here.** Moving the banks a devbox already holds into an installation is the migration (LOR-768); this installer starts a new archive.

## Backup and restore (LOR-778)

One command writes everything an installation holds as one encrypted file, and one command puts it back on a fresh installation:

```sh
# on the machine, as a user who may use Docker (the same wrapper as the installer; the images must be on the machine)
./install.sh backup --out /mnt/offsite --new-key-file ~/keys/assistant.key        # the first time: makes the key
./install.sh backup --out /mnt/offsite --key-file ~/keys/assistant.key
ASSISTANT_BACKUP_PASSPHRASE=... ./install.sh backup --out /mnt/offsite             # a passphrase instead of a key file

# on the new machine, after `install.sh --id <the same tenant id> ...` (an installation with nothing said in it yet)
./install.sh restore /mnt/offsite/assistant-<id>-20261101T030000Z.asbk --key-file ~/keys/assistant.key
```

`backup` and `restore` are `assistant backup` and `assistant restore` in the installer's container, with the root, the Docker socket, the secret file and the directory
named by the flags mounted (the key file read-only, `--out` read-write: made for uid 1000 when it does not exist, and otherwise it has to be writable by that user). The script's own
options (`--root`, `--registry`, `--version`) go before the word `backup` or `restore`, and name the same images the installation runs.

**The secret is the owner's, never the copy's.** A copy is encrypted with AES-256-GCM under a key from a passphrase (scrypt) or a key file of 32 random bytes that you hold
(`--new-key-file` makes one and refuses to replace an existing file). Nothing about the secret is written next to the copy: a key file in the directory a copy goes to, or in the
directory that holds the installation's own keys, is refused. A passphrase is never an argument: `--passphrase-file`, `ASSISTANT_BACKUP_PASSPHRASE`, or a prompt that does not echo.
**Without the secret a copy cannot be opened and nothing can recover it**; keep it on a machine that is not this one.

**What a copy holds** (`docs/architecture.md`, "State that lives outside the repo", lists what is lost without each):

| Part | What it is |
| --- | --- |
| the head's database | every conversation, message, account (with its password hash), agent, stored connector token and preference, by `mongodump` taken while the head is stopped |
| the head's files | uploads and images, Google Workspace tokens (`gws`, and the hosted accounts' sign-ins in `gws-accounts`), the subscription proxy's accounts, the head's `/app/data` volume |
| Hindsight | its volume, database included, taken while Hindsight is stopped (a file copy of a running database is not a copy of it) |
| keys and credentials | the vault key and the ring of retired vault keys (`vault-keys/`, once a rekey made one), the identity and audit keys, the push key pair, every credential file of the tenant (and the ones it takes from another directory by `path:`), the head's inbox token |
| the tenant | its directory and its git history (the Settings area's history and undo), and the Settings state: the audit trail, the jobs, the record of browser profiles, and the sealed index of every secret the installation holds (`secret-index.sealed`, `docs/servers/settings.md`, "The vault, the index and rekey") |
| browser profiles | every profile volume of the tenant's browsers, made ones included (a made profile is its volume and its labels, and both are carried), cookies and logins with them |
| the rest | saved artifacts, the skills working copy, push subscriptions, the agent id map, the escalation gate store and the services' working state (watches, pages, scheduled-chat notices) |

What it does not hold: the images (they are the product's: `install.sh` gets them), the search index (the head rebuilds it), caches, a coding agent's worktrees and repositories
(`home/projects`: they are git clones), and a made profile's Chrome cache. The proxy's certificates are carried, so a restored `acme` ingress does not ask the certificate
authority again.

**While it runs**, the head is stopped for the time it takes to read its database and files (seconds for a small one), Hindsight for the time it takes to read its volume, and a
browser for its own profile; each starts again by itself, also when the copy fails. Nothing else stops, and the other files are written whole (a temporary file and a rename), so a copy
of them is never half a file. Take a copy when nobody is in the middle of a long answer.

**Restore** refuses anything but a fresh installation: the tenant id in the copy has to be the installation's (`install.sh --id <id>`), and the installation must hold no
conversation, message or uploaded file, no saved artifact, no browser profile made in Settings, and no more than the two accounts the installer makes. `--force` replaces an installation that holds
something. In order: the whole file is read first (a wrong passphrase, a damaged or cut-off copy stops it here, with nothing changed), the installation is stopped, the tenant and its history, the
keys and the credentials are put back, `assistant render` runs with them, then every directory, the database (its data directory is emptied so it starts again with the restored password,
then loaded), and the volumes; the head's image is built again from the restored brand and `assistant up` starts everything and runs `doctor`. Sign in with the account you had: the
accounts are the copy's, not the installer's first admin. `--dry-run` reads the copy and says what it would replace; `--skip-up` stops after the files are in.

To prepare the target, run `install.sh --id <the copy's tenant id> [--features full, for a copy with browser profiles] --skip-up`: it writes and renders the installation and builds the images, and starts nothing. `restore` then starts only what it asks questions of, the database, and puts the files, the database and the volumes (browser profiles included) in; it needs no head running.

**From the Settings area** the owner (the installation's `access.owner`, not an administrator) has a Backup area: "Back up now", the folder the copies go to (any directory of the machine,
written through a container that mounts it, which must be writable by uid 1000), a schedule (every day or week at a time, how many copies to keep) and the key the product holds so that
a scheduled copy needs nobody. The first copy makes that key (`<config home>/backup/<id>.key`, 0600) and shows it once; it is in no copy, a copy is never written where it is,
and `restore --key-file` opens every copy made from the area. The copies are restored with `restore`, on a fresh installation, not from the area.

### Moving this box's devbox into a compose installation (one time)

`assistant backup --from-devbox --tenant <id>` reads a devbox layout (`~/.config/assistant`, the credentials directory `install.env` names, `~/.local/state/assistant/<id>`, the head's
data directory with its database, Hindsight's, OpenWA's and Telegram's volumes, the services' state under `~/.local/state`, and one Chrome user-data directory per profile under
`~/.local/share/chrome-profiles`) into the same kind of file. It is read-only on the source:

- the database is dumped by the running database container, or, when that is not running, from a **copy** of its data directory opened by a throwaway container;
- a volume that a running container uses is refused (`--quiesce` stops that container for the copy and starts it again); stop the writers first, as the cutover checklist does;
- the Google sign-ins of the hosted accounts (`hosted: { kind: google-workspace, email: ... }` servers of the tenant file) are carried too: for each such server, the file the devbox's server wrote when the person signed in, `~/.local/state/agents-mcp/<client>/google*/credentials/<address>.json`
  (found by the address), is put at `data/gws-accounts/<server name>/credentials/<address>.json`, where the account's container reads it. Each file is read where it is (nothing on the devbox is written); a server with no `email`,
  or whose address has no sign-in here, is named in the log and carries nothing (sign in again from the head), and an address signed in under two clients is refused;
- a Chrome profile is copied without its caches and locks (`--profile personal=chat` carries the devbox directory `personal` as the browser profile `chat`, which is how a voice of the compose tenant names its own browser; without `=` the directory's own name is the profile's), and is put into a browser profile volume of the compose installation on restore (`install.sh --features full`, so that the tenant has a
  `containerBrowser`), owned by the browser's user. Cookies that Chrome encrypted with a keyring of the devbox's login session do not open in the container: sign those profiles in again
  with a cookie export in Settings. The container's Chrome keeps its secrets in Chrome's basic store (`--password-store=basic`), so a profile whose devbox Chrome used the basic store opens as it is.

On the new machine run `install.sh --id <the tenant's id> ...`, then `install.sh restore <copy>`. A devbox copy brings the devbox's tenant file (`deploy.profile: tunnel`, which no longer loads): restore
puts everything in place and does **not** start the installation, since that tenant is not a compose one; make it one (`deploy.profile: compose`), run `install.sh` again to make the
credentials the compose services need (it keeps every credential that exists, derives each browser voice's bearer from the install's master secret, and leaves a marker, reported, for a token it cannot make, such as a vendor's), then `assistant up`. When the tenant the copy carries is already a compose one (the cutover's: its file is taken from the tenants root named when the copy was made), restore does that part itself: before it renders it makes the credentials the tenant names that the copy does not have (a browser voice's bearer from the install's master secret, a generated key, a marker for a vendor's token), keeps every one the copy has, and starts the installation. A volume of the devbox's other projects is read from its own name; `--hindsight-volume`, `--openwa-volume` and `--telegram-volume` name a copy of it instead (a live volume is copied first with `docker run --rm -v <volume>:/src:ro -v <copy>:/dst alpine cp -a /src/. /dst/`, so nothing is stopped). The credentials the installer made that the copy does not have are kept.

Proofs and limits: `docs/design/backup-proof-2026-11-01.md`.

## Updating, rolling back and the version (LOR-779)

An installation runs a **release**: a version and a set of images pinned by digest, the head's base image, the services, the worker (the coding agents) and the browser. An update puts the
next release in place while the head keeps answering, and the installation goes back to the one it came from by itself when its own check fails.

```sh
./install.sh version --check            # what runs, what a rollback returns to, the newest release the registry offers
./install.sh update                     # the newest release (or --to <version>); --dry-run says what it would do
./install.sh rollback                   # back to the release the last update replaced
```

The same three are `assistant version`, `assistant update` and `assistant rollback` (`docs/cli.md`). In the Settings area, **Updates** (administrators: `settings.write`) shows the running version, that a
newer one exists, the progress of an update in the person's language, and has "Update" and "Go back". A release is the one thing an update takes: nothing is ever pulled by a tag that can move.

### Releases

`<registry>/assistant-release:<version>` is a small image of labels, built from nothing (`com.assistant.release.version`, `.head`, `.services`, `.worker`, `.browser`, each `<name>@sha256:<digest>`; `.from`,
optional). It exists only once its images do (`node deploy/install/release.mjs publish --registry <prefix> --version 1.4.0 --head <image> --services <image> --worker <image> [--browser <image>] [--from <version>]`
pushes each image, reads the digest from the registry's own answer and pushes the manifest last; the `Install images` workflow does the same, building each image, with its `version` and `from` inputs). A label set is what
`install.sh` reads with `docker image inspect`, what `assistant update` and the Settings service read over the registry's HTTP API with the pull token the installer kept, and what a person reads with
`docker image inspect`: no one of them parses more than a string. `install.sh --registry <prefix> --release 1.4.0` installs one: the images it runs are those digests, and `release.json` records the version.
`ASSISTANT_REGISTRY` is the one setting that says where releases come from (`ghcr.io/<owner>`; a private registry needs `ASSISTANT_REGISTRY_USER` and `ASSISTANT_REGISTRY_TOKEN`, a token that may read packages, given to
`install.sh` once: the installer keeps them as the credential `registry-login`, 0600, so that `assistant update` and the Settings area need nobody to give them again).

An installation made without `--release` (from a checkout, or by tag) has no version: `version` says so, and any release is newer than none. It is **pulled and run by digest**, never by the tag the release was
published under, and the browser image is no exception: the tag the broker starts containers from is moved to the digest the release names, so an update replaces the browser's front by content (the installer used to
skip the browser image when its tag was already on the machine, which kept an older front until it was rebuilt: it now pulls or builds every time, and `docker pull` of an unchanged tag costs seconds).

### How an update keeps the head answering

Everything reaches the head at `127.0.0.1:3080` (the services, the proxy or the tunnel, a proxy of your own). 3080 is **the door**, `head-switch`, a Caddy pinned like the proxy, and the head
itself listens on `3081`. An update starts the release's head as a second container, `assistant-librechat-next`, on `3082` beside the running one, and moves the door between them by reloading Caddy: a request already in
flight finishes on the head that took it, and the next one goes to the other. In order (`packages/install/update/plan.mjs`; each is one step of the update):

1. The release is read and refused if it is not newer (or reaches past a release that removes what an earlier one added, `from`); its images are pulled by digest.
2. What the update changes is copied aside (`<state>/update/previous/`): `install.env`, the head's image files and the product's files.
3. The product's files, `install.env` and the head image (the tenant's brand on the release's base) are put in place; the release's migrations that only add run (below); everything is rendered again by the release's own code.
   **A service whose image migrates its own data when it starts (OpenWA's `main.sqlite`, Hindsight's Postgres schema) is copied aside first** (the `data` step, LOR-1088, LOR-905): when the release moves one of them to another image,
   it is stopped and its volume is copied into a volume of its own (`<volume>.pre-update`, by the services image of the release, as root, with no network) before the new image first starts. The service is down for the copy (seconds for OpenWA,
   as long as the database takes to read for Hindsight; it needs as much free disk as the volume holds). A copy that cannot be made stops the update here, and the service starts again on its own image and data. A service whose image the release does not move is not stopped or copied.
   The head image is built by the daemon's BuildKit, through the buildx plugin the services image carries: about 15 s, where the legacy builder paid 30 to 45 s for each of the overlay's steps and took 3 to 10 minutes (LOR-962).
4. The services are replaced: a changed one is recreated, an unchanged one is left alone. Not the heads and not the door; the agent service (dispatch, its guard, `reap` and `agents-probe`) only when no coding agent is working, else at step 10. The update then waits, up to the
   health deadline (180 s), until every replaced service with a healthcheck is healthy: a recreated Hindsight takes about 25 s, and the next head would otherwise find its servers with no tools.
5. The browsers are brought up on the release's browser image (the `browsers` step, LOR-930), one profile after another. Every browser profile of the tenant that is not whole on the image the browser's tag names now (a container on
   another image, running or stopped: the broker's idle sweep stops browsers, so most of them are stopped when an update runs; or its browser container missing with only its egress sidecar left, which a start that did not finish leaves, LOR-1084)
   is started on it through the broker and waited for until Chrome answers. The deadline is the health deadline (180 s) times how loaded the box is: once more for each full core's worth of load, up to four times (load 13 on 8 cores gives 360 s),
   since a Chrome that starts in under a minute on a quiet box did not in 180 s at a load of 12 to 16 (LOR-1091). The update log says for each browser how long it took and where: stopping it, the broker waiting for memory, the broker starting its
   containers and Chrome, and the rest. A running one is stopped first (its profile and workspace volumes stay; its sidecar is left when it is on the image already); one a person holds the screen of is left as it is. A profile already whole is not touched, so the step does nothing the second time. Without it the sync below asked the broker to start the browser, Chrome was not up within the sync's
   ten seconds, the browser's tools were missing and the update rolled back (the update to 0.1.0-rc.40). A failure here is a failed update: it goes back like the others, and the browsers are put back on the previous image last.
6. The next head starts beside the running one; it must answer its page and its configuration. The agents (voices and their tools) are synced through it, and it starts again only when the
   sync changed which agent a voice opens: the sync writes the picker's block in another shape than the render, and comparing the text restarted it in every update (LOR-964).
7. The door moves to it. `assistant doctor` runs against the installation as it now is (and again, after a pause, if a just-replaced service was still settling): **a failed check is a failed update**, the door goes back to the
   head that never stopped, the next head is removed, the files and the services of the release it came from are put back, and the data is exactly as it was: a service the `data` step copied aside (OpenWA, Hindsight) is stopped and its volume put back from the copy before the services of the release it came from are made again, so the older image never starts on data a newer one migrated.
   The copies are removed when the update stays or is undone. The update says so (`rolled-back`) in the CLI and in Settings.
8. Only then the head that was running is let go. The door has already moved away from it, so the update first asks the head to end the long-lived connections that every open page holds (the inbox, the browser panel, a task's log, a subagent's activity: `kill -USR2` on the head's own process, through `docker exec`, the pid in `/tmp/librechat-head.pid`); each page opens them again, on the head the door sends it to now, and the person notices nothing. A chat answer being written is not one of them and goes on. Then the update waits until no connection is established to it (a streaming answer finishes there; the cap is `--drain`, 600 s by default) and makes its container again from the release's image. Those page connections never end by themselves, which is why an update used to wait the whole cap here (measured 2026-11-23: 600 s with 15 open). A head that cannot be asked (an older release that writes no pid file) is logged once and waited for as before; this never fails the update.
9. The door moves back to it and the next head goes: the same request to end the page connections is made to the next head first, then the update waits for its own connections to end.
10. The agent service, when a coding agent was working at step 4, is replaced once none is. A rollback puts back the agent service it replaced and removes a service the release added.

**What survives it.** A request loop of one every 100 ms against the door saw no failed request in the proof below (the update, a failed update and a rollback). A chat answer streaming when the door moves finishes: its
generation lives in the memory of the head that started it, which is why that head stays until its connections end. A coding agent is a process of the `dispatch` container, so `dispatch`, the reaper that shares its processes
and the agents guard (the connection every agent's input and output goes through) are not replaced while a run is working; the update waits (`--wait-agents`, six hours by default) and then replaces them. If the wait runs out the
release is in place but for those three: the update says `waiting`, `assistant version` names what is not replaced, and `assistant update` again finishes it (Settings: "Update" again).

### What cannot be run twice, and what it does instead

| Part | Why it cannot be doubled | What an update does |
| --- | --- | --- |
| The head's scheduler | two heads would fire the same scheduled chat, and the one that stops loses a run it started | the next head runs with `SCHEDULES_DISABLED=true` (only for the minutes it answers beside the other); creating or editing a schedule while it answers is refused, and a schedule that fell due in those minutes fires when the replaced head starts |
| The head's streams | a generation's state is in the memory of the process that runs it (no Redis) | the head that started an answer stays until its connections end (`--drain`); an answer longer than the cap is cut with the head and the page's own reconnect finds no job. The page connections that are not an answer (inbox, browser panel, task log, subagent activity) are ended by the update once the door has moved away, and each page reconnects by itself (the inbox replays what it missed by `Last-Event-ID`) |
| A browser profile's Chrome | one Chrome holds a profile's directory; the profile volume cannot be mounted twice | the browser image's tag is moved to the release's digest, and the `browsers` step (step 5) brings each profile whose container is on another image up on it, stopping a running one first (volumes stay) and leaving one a person holds the screen of; that one keeps its image until it is stopped (the broker's idle sweep) or asked for again |
| A screen handoff that is open | it is a WebSocket from the person's page through the head to the browser container's display | the handoff itself lives in the escalation service and the browser container, not in a head. The page's socket stays on the head it opened on until that head goes (`--drain`, then it closes); the page reconnects through the new head with a new single-use ticket to the same handoff, which no update closes |
| The coding agents | the supervisor of a run is a process of the `dispatch` container | replaced last, when no run is working (above) |
| The database, Hindsight, OpenWA, telegram-mcp | one data directory, or one login that a second client unlinks | not replaced unless the release changes their image, and then in place, in the services step: the head cannot reach its database for the seconds its container takes (the head reconnects), and a memory call fails and says so. OpenWA and Hindsight are copied aside first when their image moves (step 3) |
| The door | it is what keeps the head answering | never replaced by an update; its image is pinned in `compose.yml`, and a release that moves the pin is applied by the next `assistant up` |

**The first update of an installation made before the door existed** puts the door up: the next head is started and proven beside the head that answers on 3080, then the head stops (to give up the port), the door starts on it
and forwards to the next head. That is the one gap an update has, about a second, once. `assistant rollback` to a release that predates the door says so and asks for `--allow-downtime`: it stops the head for the seconds it takes to
make it again on 3080.

### Migrations: expand first

The release that runs now keeps answering while an update runs, and keeps working on whatever the update leaves, so a migration only **adds** (a column, a collection, an index, a file beside the old one; `packages/install/update/migrations.mjs`,
written to be run twice). The step that removes what an earlier release added is a later migration, in a release whose manifest says `from` that earlier release: `assistant update` refuses to reach it from before, and by then the
release that needed the old shape is not the one a rollback goes to. A rollback never migrates. The product has no data migration yet; the registry is where the first one goes, with a test that runs it twice.

### Rolling back

`assistant rollback` is an update to the release the last update replaced, done the same way (the same door, the same check), so it keeps the head answering too. The release it leaves becomes the one a second
rollback returns to. Its images are on the machine (an update removes the images of the release two back, never the previous one's). It needs no migration and loses no data: migrations only add.

**What a rollback keeps and what it refuses.** A rollback never restores a service's data: what OpenWA and Hindsight kept since the update would be lost with it. So a rollback across a release that moved the image of one of them (OpenWA or Hindsight)
is **refused before anything is pulled or changed**, and says which release it cannot go back past and what moved (`this cannot go back past release 0.1.0-rc.30: it moved hindsight hindsight:0.9.2 to hindsight:1.2.1 ...`): the newer image migrated
the service's data when it started, and the older one does not read it (OpenWA refuses a `main.sqlite` a newer release migrated; Hindsight would start on a schema it does not know). The way back is a backup taken before that update (`restore`, above),
or an update to a newer release. The data of an update that is undone by itself, in the same run, is put back (step 7): that copy is the only one, and it lives for the length of the update.

### From Settings

An update replaces the services the Settings service runs in, so it does not run there. The service asks its Docker guard for **one container** of the installation's services image, named `assistant-update-<16 hex>`, that runs
`assistant update --from-settings` (or `rollback`) against the installation's root and outlives everything it restarts; the page follows the file it writes (`<state>/update/status.json`), never a connection, so the few seconds the
Settings service itself restarts in are a quiet "Reconnecting". That container mounts the engine's own socket and the root (it is the one thing the guard hands the socket to), so the guard (`packages/install/docker-guard.mjs`)
accepts only the exact shape `packages/install/update/helper.mjs` defines, which the service builds with the same function, and refuses exec, stop and kill of it. What it can do is what `assistant update` can do: put a release of the
registry the installation names in place, with that registry's login. It cannot be made to run anything else.

### Where it keeps its state

`<state>/update/`: `data-copies.json` (the volumes copied aside while an update runs), `release.json` (what runs: version, images, the head image, since when, `pending` when something was not replaced), `previous/` (what a rollback restores), `status.json` (how far an update has got and its
heartbeat; one with no heartbeat for three minutes is a dead updater and is shown as failed), `update.log`, `plan.json`, `migrations.json`, `newest.json` (the last look at the registry). `<state>/head-switch/` is the door's configuration
(`active` names the head it forwards to; a render keeps it). A release is read over the registry's HTTP API with no daemon, which is how the Settings area looks for a newer one every six hours without being able to pull.

### Proof of the update

`deploy/install/update-proof.sh --head-image <base image>` (takes the box's one Docker-in-Docker lock) builds three releases of this checkout, publishes them to a registry started inside the dind, installs the first with
`install.sh --release`, and runs: `version --check`; an update of the second started from the Settings service as the head calls it, with a request loop, a slow streamed chat answer and a running stub agent in flight;
an update to a third release whose `routine-notify` never stays up (its check fails and it is taken out by itself); and `rollback`. It fails when a request of the loop fails, when the stream was not in flight at the moment the door moved,
when the agent's assignment does not end finished, when a container does not run the release it should, or when the conversation made before is not as it was (`docs/design/update-proof-2026-11-01.md`).

## Pins and their manual bumps (LOR-1128)

Everything the product installs or pulls from outside this repository is pinned to an exact version and to the checksum or digest of what that version is, so a build fails on bytes that are not the ones that were read, and a moved
tag changes nothing. `deploy/pins/manifest.json` is the one list of them, and a test (`deploy/pins/manifest.test.mjs`) fails when a file pins a digest or a Dockerfile `ARG` that no tool of the manifest records, so a new pin cannot be
added without a bump for it.

| Pinned | Where | Pinned to |
| --- | --- | --- |
| omp, `gh` | `deploy/install/Dockerfile` (worker image) | version and the sha256 of the release asset, per architecture |
| the Docker CLI, Compose and Buildx plugins | `deploy/install/Dockerfile` (services image) | version and the sha256 of the download, per architecture |
| pnpm | `package.json`, `deploy/install/Dockerfile` | version and the registry's integrity value, held to the 9 line |
| the base images of the services, worker and browser images (`node:24-trixie-slim`, `node:24-bookworm-slim`), Caddy, the Docker-in-Docker image of the isolation proof | `Dockerfile`s, `compose.yml`, `render-compose.mjs`, `service-spec.mjs`, `isolation-image.mjs` | the tag, which does not move, and the digest of its manifest list, which does |
| cloudflared, Hindsight, OpenWA, the Google Workspace server, the subscription proxy | `compose.yml` and the constants of `packages/core`, `packages/memory`, `packages/install` | version and digest of the manifest list |
| telegram-mcp | `compose.yml`, `packages/core/hosted-servers.mjs` | version and the commit of its tag (upstream publishes no image, compose builds from the commit) |
| MongoDB, Meilisearch | `compose.yml` | version alone, held to the 8.0 line and the 1.35 patches |
| Chrome (Chrome for Testing) | `deploy/browser-container/Dockerfile` | version and the sha256 of the archive; the browser image's tag names it |
| chrome-devtools-mcp | `deploy/browser-container` (`package.json`, `package-lock.json`) | exact version, the lockfile pins the tree |
| the model double (`@copilotkit/aimock`) | `package.json`, `pnpm-lock.yaml` | exact version |
| gitleaks | `.github/workflows/ci.yml` | version and the sha256 of the tarball |

What is not in the manifest: the Debian packages of the base images (they float with the image's own repository, which the Dockerfiles say), the actions a workflow `uses`, the dependency tree of `apps/librechat` (its own lockfile,
Dependabot) and `apps/librechat` itself (`upstream-probe.yml` below), the Node version of `.nvmrc`, and the devbox's own compose files under `packages/memory` (held at the Hindsight version its one-time merge script is written
against), `packages/openwa` and `packages/telegram`, of which only the OpenWA and telegram-mcp lines follow the manifest.

**The manifest.** One entry per tool, nothing in the code names one. `sites` are the places it is pinned: a file and a regular expression whose named groups (`version`, `digest`, `amd64`, `sha256`, `commit`...) are the values, and
which is read and rewritten at every place it occurs in the file. `source` says where the newest release is found (a GitHub release or tag, npm, a listing page, a JSON document, Docker Hub's tags, or a floating tag whose digest is the
pin), `hashes` the downloads whose sha256 is computed here, and `image` the registry image whose manifest digest is read; `versionPattern` holds a tool to a line, `post` regenerates a lockfile, `scope` is the Conventional Commits scope
of the pull request and `notes` what a reviewer has to do that CI does not (a migration to read, a table to read again). To pin something new, add its entry (`deploy/pins/manifest.mjs` documents every field); a pattern that
matches nothing, or two places that disagree about a value, fail loudly in the test and in the run.

**The manual run.** Pins are bumped by hand, never on a schedule: there is no workflow, no token and no standing card (owner's decision of 2026-12-03). When a Vera release is being prepared, the owner or the integrator runs
`node deploy/pins/bump.mjs --dry-run` to see what is behind (it touches nothing), then `node deploy/pins/bump.mjs --tool <id> --card LOR-n` for each tool to move, with the local `gh` login (`--card` is required outside a dry run:
the pull request's last line names it). For each tool it reads the pin on `main`, asks the origin for the newest release, and when that is newer (for a floating tag: when the digest moved) it opens one pull request,
`chore(<scope>): bump <tool> to <version>`, on the branch `bump/<tool>-<version>`, with the pin, its checksum or digest and its regenerated lockfile in one commit. The body follows the pull request template, says old to new with a
link to the changes, says where each value came from (the digest as the registry serves it, the sha256 as computed from the download), lists the other places that still say the old version, and carries the tool's `notes`; it is
checked with `pr_lint.py` before it is sent. Merge it, then release. CI and the proofs then run on it like on any change, which is the point: nothing here updates an installation, and a release that contains the merged pull request is what an installation takes.

- A tool whose release is not published yet (a tag whose image is still being built) is skipped until a later run. A release older than the pin is no move.
- An open pull request of the tool is **reused**: for a newer release its branch is rebuilt on `main`, force-pushed and the pull request edited, never a second one. A branch to which a person has added a commit is left exactly
  as it is (the run says so): the bump of chrome-devtools-mcp, whose tool table must be read again by hand, is the case this is for.
- A pull request closed without merging for exactly one version is a decision: that version is not proposed again, the next one is. An open pull request that `main` has overtaken (the pin was moved by hand) is closed with the reason.
- A tool that fails (an origin that cannot be reached, a pattern that no longer matches its file) makes the command exit non-zero and names it, and the others are still done.
- Some bumps are held to a line on purpose: pnpm to 9, MongoDB to 8.0, Meilisearch to 1.35 (a new line is an upgrade with a dump or a backup, by hand). A new major of anything else opens a pull request like any other,
  and its `notes` and its red checks are the review: the Google Workspace server's isolation is a property of one release, Hindsight migrates its database on start.
- Two tools can pin on neighbouring lines of one file (the Docker CLI, Compose, Buildx and `gh` share a block of `deploy/install/Dockerfile`), and git calls neighbouring changes a conflict: after one of those pull requests is merged the others show
  a conflict until the next run rebuilds them on `main` (or a run by hand does, from the Actions tab).

**The token and the card.** A pull request opened, or a branch pushed, with the workflow's own token starts no workflow, so `ci` would never run on it, and a change to a workflow file (gitleaks) is refused it; the repository's setting that
lets Actions open pull requests is off too. The job therefore uses the secret `PIN_BUMPS_TOKEN`, a fine-grained personal access token for this repository with Contents, Pull requests and Workflows at read and write, and fails at its first
step without it. `pr_lint.py` requires the last line of every pull request to name a card, and an automated bump has none of its own: the pull requests name the manifest's `card` (a tool's own `card`, or the `card` input of a run
by hand, take precedence). It is a standing card, changed in the manifest when the owner prefers another.

### A stdio package is a pin of the installation (LOR-1161)

A tenant's `stdio` server that runs a package from a registry (`npx -y mcp-discord@1.5.4`) is pinned in the tenant file, which `loadTenant` enforces (`docs/tenants.md`, "A stdio server that runs a package"): a file that names the package with no exact version does not load.
It is a pin of **this installation**, not of the product, so it is not in `deploy/pins/manifest.json` and `bump.mjs` does not move it: the tenant file is the one place that names the version, and it lives in the owner's tenants repository, not in this one.
To bump it, change the version in the server's `transport.args` (`npm view <name> version` prints the newest), commit it in the tenants repository, and build the head image again, because the image is what carries the package:

```sh
node deploy/overlay/build.mjs --tenant <id>      # fetches the pinned `npx` packages into the head's image; `assistant update` does the same as part of its step 3
node packages/cli/bin/assistant.mjs up --tenant <id>
```

`assistant up` alone, on a tenant file whose pin moved, starts the head on the old image, where the new version is not yet: the head downloads it once, when it starts, which is what the pin exists to avoid. The next `assistant update` builds the image from the tenant file as it then is,
so a bump made between two releases reaches the head with the release. `bump.mjs --dry-run` does not report these pins (it reads the product's `main`, never a tenant); `npm view <name> version` against the version in the file is the whole check.

**LibreChat is not in the manifest.** `upstream-probe.yml` does a different job: it merges an upstream tag into a throwaway branch to measure what taking it in would cost (a clean merge or the conflicting files) and files a Linear
issue, because a fork is taken in by merge with history (`deploy/fork/upstream.mjs`, `docs/fork.md`) and never by replacing a value. The two do not overlap.

## What the installer does, in order

1. Makes the directories under the root (below) and copies the three parts of the product the compose project mounts
   from the host into `<root>/product`: the compose file, the head's browser guard and the product skills.
2. Writes `install.env` (the image names, the Docker group; absolute paths only).
3. Writes the tenant: `tenant.yaml`, prompts, legal stubs and a mark, from the answers (`packages/install/scaffold.mjs`),
   as a git repository of its own (the Settings area commits every change to it). The legal pages say nothing about
   your data practices: replace them before other people use the head.
4. Makes every credential: the head's keys, a bearer for every service, the Web Push pair, the browser containers'
   master secret. 0600 files in a 0700 directory, never overwritten, never printed. A credential you did not
   provide (the model key, say) is a marker the head renders with and the installer reports.
5. Builds the head's image: the tenant's brand stamped on the base image (`deploy/overlay/build.mjs`).
6. Builds the browser image (pulls `<registry>/assistant-browser:<tag>` when there is a registry) when the tenant has a browser.
7. Renders and starts the head and its database alone.
8. Creates the first admin with the head's own `create-user` script, the password on stdin, and proves it signs in as
   an `ADMIN` through the HTTP API a browser uses. The admin's id becomes the user the services post to.
9. With memory: starts Hindsight and the memory gate first, waits for Hindsight (its first start takes minutes: the agent sync of the next step reads the
   memory tools through it) and makes the installation's two archives with Memory Defense on (above).
10. Runs `assistant up`: render again, `docker compose up -d` for every service the features enable, agent sync,
   restart the head, `doctor`. It fails if `doctor` does.

It is idempotent. A second run keeps the tenant, every credential and the admin, brings the
project to what `tenant.yaml` says, and builds the head again when `--head-image` (or `ASSISTANT_HEAD_IMAGE`) names a different base than the one the head was built on
(a credential left as a marker is replaced when a later run is given its value); to move to a new product version use `install.sh update` ("Updating", above), which
keeps the head answering and goes back by itself when its check fails: running the installer again with a new `--version` also replaces the images, with the head stopping while its container is made again.

The first admin is found, not made again: the installer signs in with the password stored in `librechat-login` (or the one given). If that does not work and `access.ownerUserId` already names that
account, the run says `the admin <email> already exists: left as it is` and goes on to render, `up`, the sync and `doctor`. The account is never reset, its stored login is kept.

On the compose profile every command that needs the compose file (`up`, `apply`, `doctor`, `self-monitor`) takes the product's own `<ASSISTANT_REPO_ROOT>/deploy/compose/compose.yml`, with the install's
`--project-directory` and `--env-file`; an install has no `~/infra` and needs no `--compose`.

## Where things are

The machine's files are under the root (default `/srv/assistant`), in two homes that are not one directory with two names:

```
/srv/assistant/
  product/                     the files the compose project mounts from the host (replaced at each install)
  admin/                       HOME of the installer and of the Settings service: the administrator's side
    .config/assistant/
      install.env              the box's install settings (images by digest, the Docker group)
      tenants/                 a git repository; tenants/<id>/ is the tenant (tenant.yaml, prompts, brand)
      credentials/<id>/        every credential, 0600 (back this up: nothing can regenerate it)
      librechat-vapid.json     the Web Push private key
    .local/state/assistant/<id>/   what `render` writes: librechat.yaml, secrets.env, image, compose.env, Caddyfile, hindsight.env,
                                   svc/<service>/credentials/ (each service's own copy, below); data/ holds the head's database
  home/                        HOME of every other service: working state only
    .local/state/agent-*       run records, the gate store, handoffs, receipts
    projects/                  the repositories a coding agent may work in (see below)
    .cache/tmp/                scratch
```

Everything stateful is in the box's root and in the engine's volumes, and `assistant backup` writes all of it as one encrypted file ("Backup and restore",
below); copying two directories is not a backup (it leaves out the volumes, the database's consistency and the vault key's meaning without the credentials).
`openwa-data` and `telegram-data` (volumes of the compose project) ARE the WhatsApp and Telegram logins, so whoever reads a copy of them is that person on that service, and a Google account's stored sign-in is in
`data/gws-accounts/`: keep any backup of these as private as a credential. They are not regenerated by the install. The proxy's certificates (`proxy-data`), the head's `/app/data` (`librechat-data`) and the browser profiles can be regenerated or re-issued.
Moving a login from an existing install's own containers is the carry-over below.

## The services

One compose service per service of the product, behind a compose profile of the same name, so
the tenant's features decide what runs (`docker compose ps` in `home/.local/state/assistant/<id>/`, or
`assistant doctor --tenant <id>`):

| Service | What it is | Image |
| --- | --- | --- |
| `api`, `mongodb` | the head and its database (always) | head image, `mongo` |
| `head-switch` | the door the head is reached at, `127.0.0.1:3080`: it forwards to the head on 3081, or to the next head (`api-next`, `assistant-librechat-next`, 3082, a profile of its own) while an update is checked ("Updating") | `caddy` |
| `dispatch` | delegation to coding agents | worker |
| `escalation` | a worker's question, a gate, a handoff, the push to the phone | services |
| `browser-broker`, `docker-guard` | starts a Chrome container per voice, and the only Docker it may call | services |
| `browser-live` | the live reader behind the head's browser panel | services |
| `websearch` | page reading, and a search for a voice whose model cannot search the web itself (`docs/servers/websearch.md`) | services (it needs no coding agent) |
| `skills`, `watch`, `pages`, `routine-notify`, `artifacts` | the learning loop, URL and price watches, saved documents, notices of scheduled chats, the artifacts service | services |
| `settings`, `docker-guard-settings` | the Settings area's apply path (`features.settings`, on in `standard` and `full`), and the only Docker it may call | services |
| `memory-gate`, `hindsight` | the memory gate every agent reaches memory through, and Hindsight behind it with its database in a volume (`features.memory`, on in `standard` and `full`; the section above). `hindsight` is a third party's image and a container of the project like `gws`: no `run-service.mjs`, no row in `service-spec.mjs`, a profile from the feature flag, a file of its own rendered by `assistant render` | services, `ghcr.io/vectorize-io/hindsight`, pinned |
| `budget-guard`, `reap` | the two timers, run by `run-service.mjs` on the schedule of their unit. `reap` is the hourly pass that removes the worktree a killed worker left (a run's own end removes its own at once); it follows `dispatch`, joins its process namespace to tell a live run from a dead one, and holds no credential | worker, worker |
| `self-monitor`, `docker-guard-monitor` | the installation's own check (`features.selfMonitor`, on in `standard` and `full`; "The installation tells you when a part stops working", below) and the read-only Docker it asks which containers run, a fifth timer on a one-minute schedule | services |
| `proxy` or `tunnel` | the ingress | `caddy`, `cloudflared` |
| `subscription-proxy` | each person's own Claude and ChatGPT plan, served to the head with no API key (`features.subscriptionProxy`, off by default; `docs/servers/subscription-proxy.md`). A container of the project like `gws`, not a `run-service.mjs` one: it has no unit, so it is not in `service-spec.mjs`; its profile comes from the feature flag on every deploy profile | `eceasy/cli-proxy-api`, pinned |
| `gws-accounts` | one Google account per `hosted: { kind: google-workspace }` server, each its own process on its own loopback port and pinned to its account by a guard; the accounts' sign-ins are in `data/gws-accounts/` (`docs/servers/gws.md`, "Several accounts") | `ghcr.io/taylorwilsdon/google_workspace_mcp`, pinned |
| `hindsight-relay`, `agents-probe` | the paths a container takes to the host's services, as containers of their own. `hindsight-relay` (profile of the same name, only with a memory model on a plan) forwards port 8334 at `172.30.6.12` on Hindsight's bridge to the memory gate's `model-relay.sock`; `agents-probe` (profile `dispatch`) is shaped like a coding agent's container (the agents' network, the agents' directory of sockets read-only, `agent-entry.mjs`) and its healthcheck asks each channel of the agents at the loopback address an agent is given. Both are healthchecked, as are `dispatch` (`run.sock` accepts) and `memory-gate` (`memory.sock`) | services |
| `openwa` | WhatsApp, for the servers with `hosted: { kind: openwa }`: one container, one session and one operator key limited to it for each person who linked theirs (`docs/servers/openwa.md`) | `ghcr.io/rmyndharis/openwa`, pinned |
| `telegram-mcp`, `telegram-gate`, `telegram-login` | Telegram, for the servers with `hosted: { kind: telegram }`: `telegram-mcp` is a supervisor with one process of upstream's server for each person who signed in (on a network of its own), in front of it a gate on loopback that answers 401 to any request without a person's bearer and sends each bearer to that person's own process, and an idle container of the server's image that the Connections page signs each person's account in with (`docs/servers/telegram.md`) | `telegram-mcp` built from the commit of its v3.3.1 tag, and `caddy` |

The last three rows are the **servers the install hosts** (below): third parties' images, so no `run-service.mjs` and no unit, like `gws` and `subscription-proxy`. They are in `service-spec.mjs` all the same, as `HOSTED_CONTAINERS`,
and a test fails when that table and `compose.yml` disagree on a container's profile, image, published address or state.

What a service runs, and with which environment, is `packages/install/service-spec.mjs`, computed from the tenant
with the same function the unit renderer uses; a test reads every unit template and fails when the two disagree.
Every service is confined the same way (`deploy/compose/compose.yml`): uid 1000, a read-only root filesystem with a
tmpfs `/tmp`, no Linux capability, no privilege gain, the credentials and the tenant mounted read-only over the home.

### What holds the Docker socket

Four services reach Docker, none with the daemon's own socket in a place a model's code or a request can reach. Each connects to the socket of a guard (`packages/install/docker-guard.mjs`, one container per mode) that forwards to the daemon only what that service makes, and the guards are the only containers of the project that mount the daemon's socket. Every call that changes something is logged by the guard with the object it names, and so is every refusal with the reason.

- **`browser-broker`** starts and stops the browser containers (`features.browser`, `docs/servers/browser-container.md`).
  It connects to **`docker-guard`'s** socket, which forwards to the daemon only the
  calls the browser containers need, on objects it labelled, and refuses a container create whose shape is not the confined
  one the harness asks for: the browser image and nothing else, no privilege, no host path, no host namespace, every capability
  dropped, a read-only root, an internal network, a port published only on loopback and only for one of the tenant's browsers (a voice's port, or one of the range a profile made in Settings takes).
  It also lists volumes, but only this tenant's own, by label. It is not a sandbox for the broker (a compromised broker can still start and stop
  the tenant's own browsers, which is its job).
- **`dispatch`** starts a coding agent in a container of its own through **`docker-guard-agents`** (the agents policy, below).
- **`settings`** runs `docker compose up` for the apply path, makes the volumes of a browser profile a person creates in Settings and starts and stops it for a cookie import, starts the container in which a person signs a coding agent in, and makes the owner's backup (both below). It connects to **`docker-guard-settings`'s** socket (`DOCKER_GUARD_MODE=settings`), which allows three things and nothing else:
  the browser harness's own calls, judged by exactly the browser policy above (so a made profile's volumes, network and containers, never another tenant's), the sign-in containers (the agents policy's confinement, without the user namespaces a run's container is given: the worker image, the agents' bridge, no host path, one agent's directory of the logins' volume, one of the agents' own sign-in commands; or, with no network and no volume, the one command that lists the agents the image has), the backup's containers (below), and the administration of this compose project: its containers, networks and
  volumes by label (`com.docker.compose.project`), from the images the install runs and with the directories it mounts. A container the project creates carries the project's label and a name of the install's, runs an image from the list the guard was
  started with, and has no privilege, no host namespace (a process namespace only of another container), no device, no capability beyond the proxy's, a host path only under the install's own directories (the two directories of sockets, `ASSISTANT_AGENT_SOCKETS` and `ASSISTANT_MEMORY_SOCKETS`, are named as roots, never the install's whole root), a volume only of the project's (and the logins' volume, the one fixed name), and the daemon's
  socket only if it is a guard running the guard. A verb on a container, network or volume that does not carry the project's label is refused at the daemon (another tenant's container, another project's), and so is any change to `docker-guard-settings`
  itself: the installer recreates the guard, the service it confines cannot stop or replace it. `docker run` of an arbitrary image, a build, a pull of an image the install does not run, a list of every container and the rest of the API are refused (the backup's containers are the one `docker run` it makes).
  The lists the guard is given (the images, the host directories, the project name) are in the guard's own environment in `compose.yml`, which the Settings service cannot rewrite: a change to what the install runs (a new image) needs
  the installer to recreate the guard. It is a guard for what the service may ask the daemon for, not a sandbox for the service: it still administers the project, with its tenant, its credentials and its home. Its API is the narrow interface: loopback, a bearer key the head holds, a signed
  identity per change, a fixed set of steps (render, sync, up, restart an allowlisted service, rebuild) and no way for a request
  to name a command. A change is committed to the tenant's history with the admin as author and audited before it is applied.
- **`self-monitor`** (LOR-783) asks which containers of the project run, and nothing else, through **`docker-guard-monitor`'s** socket (`DOCKER_GUARD_MODE=monitor`): the one call it forwards is the list of the project's containers, filtered by `com.docker.compose.project`, with each one's state and health. No create, start, stop, exec or log; another project's list and an unfiltered list are refused.

  **What "Back up now" may ask the guard for** (`packages/install/backup/helper.mjs` is the one definition, and the guard imports it, so the argument lists a backup builds and the shapes the guard accepts cannot drift apart; `docker-guard-settings-backup.test.mjs` replays the calls the real docker CLI sent). Settings reads the install's files itself: it mounts the administrator's home read-write and the services' home read-only, and a file the installation keeps under either is read there, with no container. What it cannot reach it asks the guard for, and the guard allows exactly this, nothing more:

  - the container list filtered to this project's label, or to this tenant's browsers by the harness's labels, and the volume list the browser policy already allows;
  - stop and start of the project's containers (the head, Hindsight) and the tenant's browsers, which the administration of the project and the browser policy already allow, each checked for its label at the daemon;
  - throwaway containers of one image, the install's services image, named `assistant-backup-<16 hex>` and labelled `com.assistant.backup=true` (a verb on one is refused at the daemon unless it carries the label), with no network, a read-only root, no privilege, no environment, `no-new-privileges`, removed when they end, and exactly one mount, of one of two kinds:
    - a **volume read**: a volume of this project (not the agents' logins) or one of this tenant's browser profiles, mounted **read-only**, read by root with the single capability `DAC_READ_SEARCH`, running `tar` of the whole volume to its output and nothing else;
    - a **directory helper**: the one bind of the directory the owner configured for copies, read-write, as uid 1000 with no capability, running one of six fixed commands on it (probe it, write a copy's `.part` from its input, rename it, discard it, list the copies, remove named copies; a copy's name is one this product makes, so `..` and a path never match). The command is not a shell string the caller writes: the guard accepts only the exact scripts of `TARGET_COMMANDS` with arguments of the shape each takes.

  The directory is read, at each call, from the Settings service's record (`<state>/settings/backups.json`, its directory mounted read-only into the guard; the default `<home>/backups` while the record names none) and judged again by the rule Settings applies when the owner sets it: absolute, no `..`, not a system directory, not where the install keeps its keys. Settings puts a new directory on record before it tries to write it, and takes it off again when it cannot. A volume is never mounted read-write through the guard and no second host path is: a **restore** is the owner's command on the machine (`assistant restore`), which uses the daemon's own socket, never the guard's. A directory of the installation outside the two homes (a data, skills or artifacts directory the installer was told to put elsewhere) is not read through a container either: the backup stops and names it, and `assistant backup` on the machine copies it. A refused call is an error with the guard's words, never a quietly smaller copy. This is a decision about what the socket allows, not about the interface, so it is recorded here and not in `docs/design/DECISIONS.md`.

  **What "Update" may ask the guard for** (LOR-779; `packages/install/update/helper.mjs` is the one definition and the guard imports it; `docker-guard-settings-update.test.mjs` replays the calls the real docker CLI sent). One kind of container, **the updater**: the install's services image (`DOCKER_GUARD_UPDATE_IMAGE`), named `assistant-update-<16 hex>` and labelled `com.assistant.update=true`, on the host's network, as uid 1000 with the engine's socket group, auto-removed, with exactly two binds (the install's root at its own path, which is `DOCKER_GUARD_UPDATE_ROOT`, and the daemon's own socket), exactly five environment variables, and exactly the command `node packages/cli/bin/assistant.mjs <update|rollback> --from-settings --root <root> --tenant <id> [--to <version>]` (a version only for `update`, and only a release version). It is the one container the guard hands the daemon's socket to, so every field is pinned, the body is judged as a set (the docker CLI does not order its environment or its binds), and anything else is refused with the reason. Start, wait, inspect, logs and removal of it are allowed by name or by the id the guard handed out; exec, stop, kill and the rest are refused: an update is not interrupted from the Settings service, the updater ends itself.

The installer (`install.sh`, one container that ends with the install) is not a service of the project: it mounts the socket to bring the project up, and is gone when it ends.

### Servers the install hosts, and what a server may name (LOR-766)

A tenant's server is an address the head calls (`transport.url`) or a command it runs (`stdio`). On a box that is only Docker, neither may belong to the box underneath: there is no `gws-personal.service` on a loopback port, no
`~/.config`, no package someone dropped into the head's data volume. Every server kind the tenant file allows therefore has an in-install form:

| A server that used to be | Becomes | Where it lives |
| --- | --- | --- |
| a `gws-*.service` on a host port, one per Google account | the same entry with `hosted: { kind: google-workspace, clientFile: <file> }`; the url keeps its port | `gws-accounts`, one process per account, stores in `data/gws-accounts/<server name>/` |
| `dbhub-*`, started from `/app/data/mcp/node_modules/@bytebase/dbhub` | the same command with `/app/mcp/node_modules/@bytebase/dbhub` | the head's image: the overlay build installs it from `deploy/overlay/mcp/package-lock.json`, so a rebuilt data volume loses nothing. A hand-written `dbhub-*` server becomes the catalog's PostgreSQL connector with `assistant connector migrate-postgres` (LOR-834, `docs/servers/database.md`) |
| `npx -y <package>`, unpinned, fetched into the head's cache at every start | the same command with the package at an exact version (`<package>@1.2.3`): the tenant file refuses it otherwise (LOR-1161) | the head's image: the overlay build fetches each pinned `npx` package into the `npx` cache once (`deploy/overlay/mcp/warm-npx.mjs`), so no start of a head, the running one or the next an update starts beside it, downloads or writes into a shared cache |
| a browser mount through `/app/browser-guard/mcp-shim.mjs` from the checkout | the same command; the shim is in the head's image (`deploy/overlay/build.mjs` copies `packages/browser-guard`), and compose.yml mounts nothing of the checkout into the head | the head's image |
| OpenWA, a container of its own compose project | `hosted: { kind: openwa, account }` and an `owner` on each person's server at `http://127.0.0.1:2785/mcp` | `openwa`, each person's WhatsApp login (a session of their own) in the volume `openwa-data` |
| telegram-mcp and its gate, a container pair of its own compose project | `hosted: { kind: telegram, account, apiIdFile, apiHashFile }` and an `owner` on each person's server at `http://127.0.0.1:2786/mcp` | `telegram-mcp` and `telegram-gate`, each person's Telegram login in its own directory of the volume `telegram-data` (`/app/data/<account>/`) |

A `hosted` server turns its container's compose profile on at render (`COMPOSE_PROFILES`), and `assistant render` writes the files that container reads under the state directory (`gws-accounts.json`, `openwa.env`, `telegram.env`,
`telegram/Caddyfile`, `telegram/accounts.json`; the ones that hold keys are 0600). Every file a hosted server names (`clientFile`, `adminKeyFile`, `apiIdFile`, `apiHashFile`) is a name under the credential root, never a path; a Google account's OAuth client reaches its container as a copy
of its own, never through `secrets.env`, so the head does not hold it. Nothing here is on by default: a tenant with no `hosted` server starts none of these containers.

**A Google account is added in Settings too (LOR-800).** Connectors, Add a connector, Google Workspace: the steps to make a Google OAuth client of type Desktop app, the client file (sealed by the vault, shown no more), the account's Google address, the voices that use it, the change applied (`up` recreates the `gws-accounts` container on the new account), the Google sign-in on a browser's screen inside the installation (or, with no browser, the address the person's own browser ended on, pasted) and a check. Each run adds one account, on a port from 8771 to 8779. It needs `connectors.add_supported` and `credentials.write`; `docs/servers/gws.md`, "Adding an account from the Settings area", has the steps and `docs/servers/settings.md`, "A Google account from the catalog", the routes.

**Each person links their own WhatsApp and Telegram from the Connections page, not in a terminal (LOR-782, LOR-937).** On a compose install, Connections, Connectors, Add, WhatsApp or Telegram makes the person's own server (`whatsapp-<key>`, `telegram-<key>`, the key a slug of their email before the `@`; their `owner`, an `account` of theirs inside the one container, mounted on the voices they may use) and then links it: WhatsApp with a QR code the head shows (or a code typed into WhatsApp under Linked devices), Telegram with the phone number, the code Telegram sends to its own app and, if the account has one, the two-step password. The row's state (linked as, not linked, expired, service not running) is read back from the server; a person links again or removes their own and nobody else's, and an administrator sees everyone's in Settings, Connectors, read only, with the owner. Adding needs `connectors.add_supported`. `docs/servers/settings.md`, "Linked accounts", has the whole account; what an install must give it:

- WhatsApp: one admin key for OpenWA, a file of the credential root (`openwa-admin.secret`, or the file every `hosted.adminKeyFile` of an OpenWA server names) with 32 or more characters, which seeds OpenWA's admin key at its first start. The Settings service makes it (random, 0600) when the first WhatsApp account is added and the file is not there. It uses it to make each person's session, read the QR code and mint that person's operator key (limited to their one session, so one person's key cannot read another's chats); it is never given to a person or a voice. The operator key a person's `whatsapp-<key>` server uses is minted on their first link and written to the credential `auth.ref` names (an empty file until then).
- Telegram: the API id and hash of the installation's own Telegram application (my.telegram.org/apps; the product ships none), the same for every person. An administrator enters them once (Connections, when adding Telegram and none is held, or Settings, Connectors); they are the two files `hosted.apiIdFile` and `hosted.apiHashFile` name (`telegram-api-id.secret`, `telegram-api-hash.secret`), which every telegram server names alike. The first person to add Telegram finds them there. Each person's bearer of the gate is made when they add the account (a random value, sealed under the credential `auth.ref` names).
- No terminal, no `login.sh`: each sign-in runs in the install's idle `telegram-login` container (the server's image and volume), through the settings guard, on the person's own session. The session lands in the person's directory of `telegram-data` and their process starts on it by itself (no container is restarted); the backup and "Carrying a login over" below already cover it: one volume, one directory a person.

**`assistant doctor` fails a compose install whose server names the box.** `install-server <name>: fail (...)` for each server whose `streamable-http` url or `stdio` command names a loopback port nothing of the project serves, an address of the box's own network
(a LAN or tailnet address, a name only a local resolver knows), a path of the box's home or any path outside the head's image, or anything in the head's data volume (`/app/data`). The ports the install serves are the product's own services the tenant's features turn on,
the memory gate, the hosted servers, a browser container's port (a voice's, or the range a profile made in Settings takes). A vendor's own address (`https://mcp.linear.app`) is not judged. `doctor` also asks each hosted container (running, and healthy where its image says how to tell: `telegram-mcp` is unhealthy when a person who is signed in has no process answering) and proves a hosted Google account answers `tools/list`. A person's WhatsApp or Telegram server declares no
`healthcheck`: an account its owner has not linked yet would fail a call every minute, and the row of the Connections page reads the real state.

**Carrying a login over from an existing install.** The OpenWA and Telegram logins are the account's: re-pairing is the alternative, a copy is the shortcut. With the old containers stopped (a second client on one Telegram session is refused, and two on one WhatsApp
session unlink it), create the new volume without starting anything, then copy. The result has to match the per-person layout (LOR-937): the copied OpenWA volume already holds the session, whose name is the account the person's server names (`hosted.account`; the operator key limited to that session is the one the server's `auth.ref` holds); a Telegram login is files in the volume's root, which belong in the person's directory:

```sh
cd /srv/assistant/admin/.local/state/assistant/<id>
C="docker compose -f /srv/assistant/product/deploy/compose/compose.yml --project-directory . --env-file compose.env"
$C up --no-start openwa telegram-mcp                       # makes librechat_openwa-data and librechat_telegram-data
docker run --rm -v openwa_openwa-data:/from:ro -v librechat_openwa-data:/to alpine cp -a /from/. /to/
docker run --rm -v telegram_telegram-data:/from:ro -v librechat_telegram-data:/to alpine cp -a /from/. /to/
# a standalone project holds ONE login in the volume's root: it belongs to the person whose server names <account> (`hosted.account`), in their own directory
docker run --rm -v librechat_telegram-data:/d alpine sh -c 'mkdir -p /d/<account> && mv /d/telegram.session* /d/aliases.json /d/transcripts /d/linked.json /d/<account>/; chown -R 1000:1000 /d/<account>'
$C up -d
```

`openwa_openwa-data` and `telegram_telegram-data` are the names the standalone compose files of `packages/openwa` and `packages/telegram` gave their volumes (`docker volume ls` shows what the old install named them); the new ones are prefixed by this project's name, `librechat_`. A file that is not there (`linked.json` exists only for a login made from Settings) is not an error, the `mv` says so and the rest moves. A WhatsApp session carried over keeps its name: the server of that person names it as its `hosted.account`, and the key limited to it (`auth.ref`) is the one they already have.
A Google account's stored sign-in is a file: copy `~/.local/state/agents-mcp/<client>/google*/credentials/<address>.json` to `data/gws-accounts/<server name>/credentials/`, owned by uid 1000. `docs/servers/gws.md`, "Several accounts".

### What each service can see, and what it cannot

This is the boundary the compose install draws (`deploy/compose/compose.yml`, "Two homes"; the tests in `packages/cli/compose.test.mjs` pin each line):

- **The secrets broker is the one exception to "a copy of exactly the credential files it uses" (LOR-1149).** It holds the vault: the whole credentials folder, the vault key and the directory of retired keys, and the tenant, all read-only, plus its own directory under the services' home and its service key (`docs/servers/secrets-broker.md`; `packages/cli/compose.test.mjs` pins the list). It is the only reader of a machine key's value, and it is given no identity key, no state directory and no socket of the agents.
- **A service never mounts the administrator's home.** It has the services' home (working state), the tenant read-only at `/run/assistant/tenant`, and a
  copy of exactly the credential files it uses at `/run/assistant/credentials`, read-only (`packages/install/service-spec.mjs`, `SERVICE_CREDENTIALS`; `render`
  re-copies them at every run). A service reads its copy once, when it starts, so a credential replaced (by hand, from Settings or by an update) reaches it only when the next `assistant up` starts it again: each service carries a digest of the
  content of its own copies, and of the tenant blocks it reads (`TENANT_INPUTS`, `containerBrowser` for the browser services), as the label `com.assistant.inputs`, so compose recreates exactly the services that read what changed and leaves the rest running (LOR-904). `watch` holds the watch bearer and the inbox token; `pages` its own bearer; none of them holds the head's keys
  (`JWT_SECRET`, `CREDS_KEY`), the vault key (the secrets broker alone holds it besides Settings, read-only, LOR-1149: `docs/servers/secrets-broker.md`), another service's bearer, `secrets.env` or `<state>/image`; the Settings key is held by `dispatch` alone (it signs the person's
  identity for each call). `skills` holds only its own bearer, which Settings accepts for one route, the token of the skills repository (`docs/servers/settings.md`).
- **The push key** (`librechat-vapid.json`) is mounted only into the four services that push to a phone (`dispatch`, `escalation`, `watch`, `routine-notify`), the
  browser-gate key only into `dispatch` and `escalation`, the artifacts directory read-write into `artifacts` and read-only into `escalation`.
- **`<state>/image`** (the head's image reference that the next `docker compose up` runs) and `compose.env` are in the administrator's state, which only the installer
  and the Settings service mount. No service and no coding agent can write them.
- **A coding agent is not a service.** `dispatch` (a trusted process) keeps each run's record, gates and finish step, and starts the agent in a container of its own,
  through the agents guard (`docker-guard` in `agents` mode): the worker image, no capability, no new privileges, a read-only root, a tmpfs `/tmp`, uid 1000 (and nothing else of the hardening relaxed but the two that a sandbox inside the container needs, LOR-822, which nothing uses since Codex went, LOR-1111: the repository's seccomp profile, Docker's default plus `clone`, `unshare`, `mount`, `umount2` and `pivot_root` without a capability, so an unprivileged process can make a user namespace and mount inside it, and no AppArmor profile; the guard allows exactly those security options for an agent's container, `docs/servers/dispatch.md`), only the run's worktree
  and its repository's git directory (and the skills overlay, read-only) mounted (a research run, which has no repository, gets its scratch directory read-write and no git mount), the agents' directory of sockets, read-only and nothing else of the host (the one bind the guard allows beyond those: that directory at `/run/assistant/agent-sockets`, mode `ro`), plus ONE agent's directory of the logins' volume (its own login, never the volume), and only the environment the tenant's `containerHarness.workerEnv` names, by
  value from the credential files at the start of the run (none of the installation's keys when it spends the pool). It is on the internal `assistant-agent-runs` network, and the one thing with a route out is its run's egress proxy (`docs/servers/dispatch.md`, "A run's way out"): the internet (the model, git, a package registry) through it, and no
  route to the host's loopback, so no database and no service answers it; the one thing of the host it is given is the agents' directory of sockets (read-only, forwarded to its own loopback), where dispatch serves that run's channel
  (`/worker/<run>`) and nothing else. It cannot reach Mongo (loopback only), the Settings service (loopback only), a credential, the state or the Docker socket.
- **What git runs.** The agent commits into its repository's git directory and writes its worktree, so it could write a `core.fsmonitor`, a hook or a `filter` that the next
  `git status` on the trusted side would run, or point its worktree's `.git` file at a git directory of its own (a bare directory with a `filter.x.clean` in its config and a
  `.gitattributes` in the worktree that names it). Three things close it (`packages/harness-local/worktree-pin.mjs`, `safe-git.mjs`, `agent-container.mjs`):
  1. When dispatch makes a worktree it records, under `<worktree root>/.pins/` (mounted into no agent), which git directory and common directory are the worktree's. The agent's
     container mounts are taken from that record, never from the `.git` file; a worktree with no record is not given a container.
  2. Every git call dispatch makes on a worktree (the reaper) runs with `GIT_DIR`, `GIT_COMMON_DIR` and `GIT_WORK_TREE` from the record, so the `.git` file and `commondir` the
     agent can edit are not read; it refuses (and the reaper keeps the worktree) when they no longer say what was recorded. The worktree's own `.gitattributes` is not read (attributes
     come from the empty tree), each setting that names a program is overridden on the command line, no global or system configuration is read, no prompt is possible.
  3. In the agent's container the repository's `config`, `hooks` and `info`, the worktree's `.git` pointer and the entry's `gitdir` and `commondir` are read-only (a file mounted over
     cannot be replaced; the entry directory is a mount of its own, so it cannot be renamed away). `HEAD` stays writable: a commit or a checkout needs it. So a `git push -u`, `git remote add` or `git config` fails inside the agent;
     the worker prompt says to use `git push origin HEAD` and `gh pr create --head <branch>`.
  4. Trusted git never descends into a submodule (`--ignore-submodules=all` on every status, diff and log, and `submodule.recurse=false`): a submodule's git directory lives inside the worktree's entry, which the agent writes. If the repository enables `extensions.worktreeConfig`, the entry's `config.worktree` is recorded with its digest and mounted read-only in the agent's container, and a later change (or the extension being switched on after the record) is refused.
  5. A repository's `setupCommands` run only in a worktree the call just made, never in a kept one an agent has written in.
  git 2.40 or newer is required (attributes from the empty tree): the services and worker images are Debian trixie (git 2.47), the build fails on an older git, and dispatch does not start in a container harness without it (`git cannot be run` / `git X is older than 2.40`).
  Git on the repository itself (the fetch (with `--no-recurse-submodules`) and `worktree add` of a new run) uses the administrator's own git configuration, because a fetch needs its credential helper: the repository's
  configuration is the part the agent cannot write. A worktree made before records existed has none: it is run as before, with the neutral configuration, and only a fresh install has no such worktree.
- **The database authenticates.** On the compose profile Mongo runs with `--auth` and one user; its password is a credential (`MONGO_PASSWORD`) that the head's connection
  string (`compose.env` under the names `ASSISTANT_DB_AUTH_MODE`, `ASSISTANT_DB_URI`, `ASSISTANT_DB_USER`, `ASSISTANT_DB_PASSWORD`, written explicitly whichever the mode; mode 0600, administrator's state; the installer and the Settings service drop those names from their own environment so a shell's value cannot outrank the file) and the copies of `skills` and `routine-notify` hold, and no other service. Only a new database
  gets it (`<state>/mongo-auth` remembers the decision): an install made before this keeps `--noauth` on loopback until you move it (create the user in the running
  database with `mongosh`, delete nothing, then add the marker file and render).
- **Audit.** The Settings service's audit chain key is made by the installer under the administrator's config home and is mounted into no other service.
- **What this does not do.** A service still shares the services' home with the others (a compromised `watch` can read the run records), and holds the credentials it
  uses. A bridge container can reach whatever the host's bridge gateway routes to, including a cloud provider's metadata address: on a machine where that matters, block it
  at the host firewall (`iptables -I DOCKER-USER -s 172.30.5.0/24 -d 169.254.169.254 -j DROP`). A repository's own setup command (`dispatch.setupCommands`, a lockfile's
  scripts) runs in the `dispatch` container, not in the agent's: treat a repository you do not trust as you would on any machine. The `settings` service holds the
  administrator's home, so it can change the tenant, the credentials and the project, and it reaches Docker only through its guard (above): it holds no daemon socket.

## Model access

The head and the services reach the model the way `models.providers` says (`docs/tenants.md`); a service reaches the `anthropic` provider, and none other:

- `anthropic` (an API key): the head holds `ANTHROPIC_API_KEY`; the services that call a model (`translate` of a run's report,
  the skills loop) read the same credential file. With a `baseURL` on the provider they call that address, and omp in a run is given it as `ANTHROPIC_BASE_URL`.

omp, the one coding agent (over its RPC protocol, LOR-1111, LOR-1115), runs in a container of its own, started by `dispatch`, in git worktrees
under `home/.local/state/agent-pickup`. It is paid for in one of two ways, and both work on the same install.

- **A subscription.** omp spends the Claude and ChatGPT accounts an administrator gives the person under Models and accounts, the same accounts the chat
  spends, through a relay in the dispatch service; it has no sign-in of its own. Nothing on the machine is signed in: no `~/.claude`, `~/.codex` or `~/.omp` of the host is read.
- **An API key**, with the environment `containerHarness.workerEnv` names (credential names, never values):
  the installer sets `ANTHROPIC_API_KEY` for an API key; add `OPENAI_API_KEY` from Settings. A run that spends the pool is not also given that
  key; one with no account runs on the key. (A pull request needs no variable here: the installation has one GitHub app and each person connects their own GitHub, below.)

omp's memory is the person's bank behind the gate (below).

A run finds a repository under the services' `home/projects` (`dispatch.repoRoots`). You do not clone one by hand, and you do not set `GH_TOKEN` by hand: the installation has **one GitHub
app** (LOR-813), made from Settings, Connections, Repositories, and each person connects their own GitHub account to it. There is no token to paste and none to rotate.

What you do, once, as the owner:

1. **Create the app.** In Settings, Connections, Repositories, "Create the GitHub app". Type the name of the GitHub organisation that should own it, or leave it empty for your own account, and press the
   button: your browser goes to GitHub, which asks you to confirm the app (its name, the three permissions: contents and pull requests read and write, and metadata, and no webhook), and sends
   you back. The app is made public, so any organisation can install it, and its private key and secrets are sealed by the installation's vault and never shown. This needs the installation's
   public address (`domain`) to be the address your browser reaches it at, because GitHub sends you back there (`https://<domain>/api/tenant/github/...`). On a GitHub Enterprise
   server (`dispatch.repoHost`) the area asks which of the two hosts to make it on.
2. **Install it on each account that owns a repository the agents will work on.** The area shows where it is installed and a link, "Install it on another account": on GitHub you pick the
   repositories, or all of them. **An organisation owner has to approve it there**: if you are not one, GitHub sends them the request, and the area shows the app on that organisation once they
   have.
3. **Add the repositories** (by their GitHub address, `https://github.com/<owner>/<repository>`). The installation clones each with a token of the app, narrowed to that one repository
   and read only (nothing for a repository the app is not installed on: the area says so on its row), keeps it fetched, reads its setup command and shows it, and offers it to the coding agents
   (`list_repos`), to every role or the roles you choose. Removing it, in the same area, deletes the folder.

What each person does, once, an administrator included: open their own Connections page, Repositories, and connect their GitHub account (a sign-in at GitHub that asks them to let the app
act for them). From then on a run of theirs on a repository works only if their own GitHub says they can push to it and the app is installed there; otherwise the assistant says what to do
(connect GitHub, or ask an owner of the organisation to install the app). The run's agent is given a token of the app for that one repository, and gets a fresh one whenever the first runs out
(a run can go on for hours); it pushes its branch, and **the pull request is opened as the person**, with their own GitHub access, which the agent never holds (`docs/servers/dispatch.md`,
"The GitHub App"). A person disconnects in the same place.

Updating from a release that had the token connection (LOR-781): a tenant file that still names `dispatch.github`, or a key on a repository (`dispatch.repos[].credential`), does not load and
says which line to delete; delete them (and the credentials they name, `CONN_GITHUB`, `CONN_REPO_*`), then make the app. A migration only adds, so the file is yours to edit.

A GitHub Enterprise server is one more host you name in the tenant file (`dispatch.repoHost`), and the app is then on that host or on github.com, one of the two;
`docs/servers/dispatch.md`, "Repositories added from Settings".

## Browsers

With the `full` preset (or `features.browser` and a `containerBrowser` block), the chat voice has a Chrome in a hardened container
of its own: its own profile volume and bearer, an internal network with no route out, and an egress sidecar that lets it reach
only the hosts in `containerBrowser.voices.chat.egress`. The list is empty until you give it hosts (`--browser-host`, or Settings):
**a browser that may reach nothing is the safe default, not a bug.** The browser has a display: a person takes its screen from the head ("Take control") and signs in by hand,
the same way for every browser (`docs/servers/browser-container.md`, "The screen a person takes over"). Nothing about the screen is published beyond the loopback port
the browser already has. A cookie export imported in Settings is the other way to a signed-in page. A profile made in Settings (Browsers) is a Chrome of its own with its own volume, like the
chat voice's, and reaches only the hosts `containerBrowser.created.egress` lists (`docs/servers/browser-container.md`, "Profiles made from Settings").

## Public access

| `deploy.ingress.kind` | What runs | What you do |
| --- | --- | --- |
| `acme` | `proxy` (Caddy) asks Let's Encrypt for `domain` | point the name at the machine; open 80 and 443 |
| `internal` | `proxy` signs a certificate with its own authority | install its CA on the clients: `docker cp assistant-proxy:/data/caddy/pki/authorities/local/root.crt .` |
| `tunnel` | `tunnel` (cloudflared) dials out | remotely managed: create the tunnel and a public hostname pointing at `http://127.0.0.1:3080`, give the installer its token. Locally managed: give it the credentials file and the tunnel's id (below) |
| `none` | nothing | the head is on `127.0.0.1:3080`; bring your own proxy |

A `tunnel` is run one of two ways, and the tenant file names one (LOR-768):

```yaml
deploy:
  profile: compose
  ingress:
    kind: tunnel
    tunnelTokenRef: TUNNEL_TOKEN          # remotely managed: the routes are set in Cloudflare's dashboard
```

```yaml
deploy:
  profile: compose
  ingress:
    kind: tunnel
    tunnelCredentialsRef: TUNNEL_CREDENTIALS   # locally managed: the credential is the file `cloudflared tunnel create` wrote
    tunnelId: 2f6c1d0e-8b3a-4c57-9e41-0a7d5b6c3f18
credentials:
  TUNNEL_CREDENTIALS: cloudflared-tunnel.json
```

A locally managed tunnel is the shape a devbox's `~/.cloudflared/config.yml` plus `<id>.json` already has: copy `<id>.json` to `<clients dir>/<tenant>/cloudflared-tunnel.json` (0600), name it as above, and
`assistant render` writes the routing table itself, `<state>/tunnel/config.yml`: one rule per hostname of the tenant (`domain`, then `domainAliases`) to the head on `http://127.0.0.1:3080`, and a 404 for any
other name. The credentials are not in that file: they are `TUNNEL_CRED_CONTENTS` in the 0600 `tunnel.env`, and a file that is not this tunnel's (its `TunnelID` is not `tunnelId`) stops the render. Nothing is set in the
dashboard: the DNS records of the hostnames already point at the tunnel. A second connector for the same tunnel id shares the traffic with the first, so stop the old one (a devbox's `assistant-tunnel.service`, `deploy/tunnel/config.yml`) before this one starts.

The proxy sets security headers, upload ceiling and
long timeouts for a streamed answer, and the authorization server's fixed paths for a tenant with an `oauth-user` server
(`packages/install/caddy.mjs`).

## The installation tells you when a part stops working (LOR-783)

With `features.selfMonitor` on (`standard` and `full` turn it on; Settings, Features, "Tell me when something stops working"), the `self-monitor` service runs `assistant self-monitor` once a minute
(`packages/cli/lib/self-monitor.mjs`). Each pass asks what `assistant doctor` asks on this profile, with the same functions: every container the features enable is running and not unhealthy
(the daemon's list of the project through `docker-guard-monitor`), the way in answers (the proxy's own certificate for `internal`, the public name for `acme` and `tunnel`, the head's loopback port for `none`), and,
every five minutes, every header-key server that declares a `healthcheck` and is not on the install's own loopback answers a real `tools/call`, which is how a connector whose key expired is seen. The install's own
servers are not called that way: their containers are watched, and one stopped service is one notice, not two. A daemon that cannot be asked is one check of its own, `docker`, and leaves the containers at their last result. The eval's container counts only if it exists.
On a compose install it also reads the health of `agents-probe`, `hindsight-relay`, `dispatch` and `memory-gate`: an unhealthy one is a failed check that says what it means (the run's channel, the memory gate or Hindsight's model relay cannot be reached from where its client is), pushed after two failures in a row like any. `assistant doctor` on the compose profile adds a row for each path, `path agents -> the run's channel (dispatch)`, `path agents -> the memory gate`, `path agents -> the agents' model relay (dispatch)` (by `docker exec` in `agents-probe`) and `path Hindsight -> its model relay` (by `docker exec` in Hindsight's own container), each pass or fail with the path named; the Settings service's doctor runs them too, since `docker exec` on a project container is allowed by its guard. The check itself cannot run a container (its guard only lists).

What the owner is told, and when:

- **A break**: a check that fails twice in a row. The push says it in the check's own sentence, `assistant-pages is not working: container is exited.` (Italian for an Italian installation), once. It is not repeated while the check stays broken.
- **A recovery**: a broken check that passes twice in a row, once, `assistant-pages is working again.` A break that healed before it was told is not announced as a recovery. The two share a notification tag, so on a phone the recovery replaces the break.
- **Several at once** (the daemon went away, a restart of the whole project) are one push, listing four and counting the rest.
- **A flap** (failing, passing, failing) never reaches the phone: one failed pass is nothing, and recovery needs two.
- **A push that reached no device** is not marked as told and is tried again on the next pass. A tenant with no `access.ownerUserId` is told nothing (the first administrator sets it) and the changes stay owed.

The push is `pushToEveryDevice` of `packages/dispatch-mcp/librechat-say.mjs`, the one the budget guard's alerts use: every device of the owner, signed with the push key the other pushers mount. It opens `/settings?area=features`. It does not
go through the chat: the head is one of the things that may be down. The service mounts the push directory and key, the tenant, a copy of the keys of the servers it calls, the guard's socket and `<state>/self-monitor/`, where it leaves
`state.json` (the counters and the last result of every check). The Settings service reads that file for the panel at the top of the Features area (`GET /v1/health`, `docs/servers/settings.md`). The tenant loader refuses
`features.selfMonitor` off the compose profile: the check asks the compose project what runs. Stopping one service of a Docker-in-Docker install pushed the owner within two minutes and starting it again pushed the recovery: `docs/design/self-monitor-proof-2026-11-01.md`.

## Operating it

```sh
cd /srv/assistant/admin/.local/state/assistant/<id>
docker compose -f /srv/assistant/product/deploy/compose/compose.yml --project-directory . --env-file compose.env ps
docker logs assistant-dispatch
docker exec assistant-librechat ...            # the head
```

`assistant doctor --tenant <id>` (from the installer image, or any service container with the same mounts) proves the stack
works: every enabled service is a running container, every header-auth server answers a real `tools/call`, the head answers
through the proxy for the tenant's own name (against its own certificate for `internal`). The installer runs it last and fails if
it fails. Changing a setting from the head runs `assistant apply`, the same render, sync and `up` this installer uses.

To upgrade, `install.sh update` ("Updating, rolling back and the version"). To remove the install: `docker compose ... down -v`, then delete the root.

## One way to run

Vera has one way to run: this installation (LOR-1126). There is no host profile: no `systemd --user` units, no `cloudflared` or nginx on the host, no `~/infra/librechat`, no
`assistant render systemd`. A tenant file is `deploy.profile: compose` (the default); a file that names the old `tunnel` or
`ec2-nginx` profile or `deploy.credentialRoot` fails to load with a message saying to use `compose`. `containerHarness` is refused without `features.dispatch`. A box that ran the old devbox layout moves in with the one-time migration above.

## Proof: the install in a host with nothing of this machine (LOR-769)

`deploy/install/isolation-proof.sh` installs from zero in a Docker-in-Docker host that has no bind mount and no route to this machine, uses what it installed,
and fails when any container of the installation tried to reach outside the public internet. It ran in CI every night until 2026-12-02 (LOR-1105); the release's own
proof above covers the install now, so run this one by hand before a change to the install path, to egress or to what an installation reaches, on a checkout with Docker, `flock`, Node and `pnpm install` done
(the model double, `@copilotkit/aimock`, is a development dependency):

```sh
deploy/install/isolation-proof.sh [--head-image <ref>] [--features minimal|standard|full] [--no-memory] [--keep] [--inject-reach gateway] [--only doctor,chat,memory,handoff,repo-task,accounts,profile-wizard] [--log <file>]
```

The head's base image defaults to the one `deploy/fork/base-image.mjs` names for this source tree (the `base` job builds it). The script takes the box's one Docker-in-Docker lock
(`~/.cache/tmp/dind.lock`, `ISOLATION_LOCK_FILE`) for its whole run, so a second proof queues instead of sharing the machine's memory with it.

`deploy/install/github-proof.sh [--head-image <ref>] [--log <file>]` is the proof of the GitHub app (LOR-813): in the same kind of host, with a stand-in for a GitHub Enterprise server and a stub coding agent, it shows the app made through the manifest flow and installed, two people connecting their own GitHub (a state of another person's flow completing nothing), a person allowed on one repository and refused on another, the clone with a token of the app, a run's token narrowed to one repository and renewed after it ran out, a push and `gh` after that, the pull request opened as the person, and no secret or token anywhere it should not be (`docs/design/github-proof-2026-11-03.md`; the first proof, of the token connection of LOR-781, is `docs/design/github-proof-2026-11-01.md`). It takes the same lock.

`deploy/install/sync-proof.sh [--head-image <ref>] [--runs <n>] [--keep] [--log <file>]` is the proof of the agent sync (LOR-799): in the same kind of host, memory off, a hosted Google account is added and `install.sh` run three times in five minutes, then once with the account's container stopped while the head starts, then five `assistant apply --class sync --roles` in a row. Each exits 0, the head is not restarted for a container that had to be waited for, and the sync signs in once and reuses the session after (`docs/design/sync-proof-2026-11-02.md`). It takes the same lock.

**The host.** `docker:dind`, pinned by tag and digest (`packages/install/isolation-image.mjs`) and pulled only when this machine does not already hold that digest, on a network of its own (a random `192.168.x.0/24`), public resolvers only, IPv6 off, started with `--privileged` and one anonymous volume (`/var/lib/docker`):
the script reads the container's mounts back and fails on any bind. Its network namespace carries the egress policy (`packages/install/isolation-egress.mjs`), which every container of
the installation crosses (the services share that namespace, the bridges are routed through it): packets towards `100.64.0.0/10`, `10.0.0.0/8`, `172.16.0.0/12` (the dind's own
bridges never leave it, so this is "outside the dind"), `192.168.0.0/16`, link-local, loopback, and every address of the machine under the dind are logged (NFLOG, read with `tcpdump`) and rejected.
Everything else, the registries and GitHub included, goes through. The same namespace also carries a host firewall like `ufw`'s default: the INPUT policy is DROP, accepting loopback, established and related connections and tcp 4410 (the model double, which stands for an API outside the machine); every other new connection to an address of the host is logged (NFLOG group 9) and dropped. Before the install, canaries prove the policy bites (a private address from the dind itself and from a container on a bridge
must be refused and show in the log), that a container on a bridge cannot reach a listener on that bridge's gateway while the same listener answers from the dind's own host, and that the public internet answers; the refusals after that point are what the proof asserts on. The earlier proof passed because its dind had no firewall.

**What goes in.** The product images (`assistant-services`, the worker, the browser) are built from the checkout and streamed in with `docker save | docker load`, as is the head's base image and what
`compose.yml` pins by tag alone (Mongo, Meilisearch). What it pins by digest (Hindsight, 6 GB) the dind pulls from its registry, over the public internet. The model is a double,
`@copilotkit/aimock`, started inside the dind and given as the Anthropic provider's `baseURL`; the worker image is the real one with one change, the `omp` binary is a stub agent
(`packages/omp-rpc/fake-omp.fixture.mjs`) that answers every prompt with "done".

**What it does**, in order, each printed with its own PASS line:

1. `install.sh` from zero, preset `full` (memory on), `--ingress none`, the first admin and a browser. It ends in `assistant doctor`, which fails the install when it fails.
2. `doctor --compose` again, on its own, with its rows for the paths a container takes to the host's services.
3. A chat turn through the head's HTTP API as the administrator; the reply must be the double's.
4. A memory round trip through the memory gate: a retain (Hindsight extracts it with the memory model, which is the double) and a recall that returns it, and a refused clear of the bank. The memory model is on a plan, with a stand-in subscription proxy, so the extraction goes through Hindsight's model relay.
5. A browser handoff opened as the person's "take control" does: the head asks dispatch, the browser container starts, the screen route issues a ticket and a WebSocket carries the display's RFB greeting.
6. A repo task: `https://github.com/octocat/Hello-World` added to `dispatch.repos`, cloned by the dispatch service from the internet, and an assignment given to the stub agent, run in a worker container, that must end `finished`; the stub agent reaches the run's channel from inside its container. omp is ready on a compose install when the person holds an account of the pool or the installation gives it a key, and the proof does not weaken that check: this step is run after the plan step of 4 (the stand-in proxy's accounts, which `--only` adds when it names `repo-task` alone), so the run is served the way a pool installation serves it. The model is a gateway, whose bearer is the agents' key (`ompAgentEnv`): the GitHub proof and the update proof, which have no pool, run on it and give the installation no key of their own.
7. A browser profile's accounts (LOR-775): a profile made through the Settings service and given cookies for two known services (GitHub and Notion, values made at run time) shows both at once; its browser is started and the periodic read finds both in the running browser's own store; one cookie taken out of the running browser drops that service within the refresh interval; and no cookie value is in the record, the audit trail, the service's log or the list's answer. `--no-memory` leaves out step 4 and the 6 GB Hindsight image.
8. The refusal log: any refused connection after the canaries fails the proof, and the connection is named (`source -> destination:port`, and whether the dind's host network or a container on a bridge made it).

`--inject-reach gateway` shows the proof catches a reach: after the steps a container of the installation connects to the machine's end of the dind's network, and the run ends `FAILED: 1 connection(s) of the installation were refused`.

**Cleanup** is in a `finally` and on SIGINT and SIGTERM: the dind with its volume, the network, the images the run built and its temporary directories go, and the last lines say whether anything is left.
`--keep` leaves the dind for a look (the last line names it and the command that removes it); `--attach <name> --tag <tag> --rebuild` carries on in it, for iterating on one step. A run is cut off at 45 minutes.

**Measured**, on this machine (8 cores, 16 GB) with the image layers cached: 10 minutes end to end, about 3 of them streaming images in, 6 for the install (the head's overlay build
and Hindsight's first start are most of it) and under 1 for the steps. A cold runner pays the pulls of Hindsight and the build of the images on top.

What it does not prove: a real model, a real coding agent or a real Google, WhatsApp or Telegram account (the proof is of the install, not of the services' upstreams), the `acme` and `tunnel` ingress
(`--ingress none`: there is no name for a certificate authority to find), and arm64. The hosted servers are measured in `docs/design/install-proof-2026-11-01.md`.

## Known limits

- The services share one home (above).
- `eval` and `budget-guard` run in host-network containers: Mongo's password, not the network, is what keeps them from the database.
- A repository's own `.git/config` is read-only to the agent: an agent that wants to push does `git push origin HEAD`, not `git push -u`.
- The release images are linux/amd64 only (LOR-752): there is no arm64 head, services, worker or browser image, and none was run on arm64 hardware.
