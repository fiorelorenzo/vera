# AGENTS.md

> **This is the `legacy` branch: the first Vera, which people still use.** Since 31 December 2026 `main` holds a new product written from zero, and the two share nothing but the repository. Here only urgent fixes land: a broken installation, a security hole. A pull request for this code has `legacy` as its base, never `main`.
>
> - `ci` runs on pull requests to this branch. The nightly no longer runs by itself, because GitHub schedules only the default branch: it still runs on a `v*` tag, and by hand.
> - Dependabot looks at the default branch only, so nobody watches this code's dependencies: look at them when making a release.
> - Tags `v*` belong to this branch. Its images are now published as `ghcr.io/letsrebase/vera-*`; those up to `v1.0.0-rc.114` stay at `ghcr.io/fiorelorenzo`. After the first release from the new address, an installation needs `VERA_REGISTRY=ghcr.io/letsrebase` in its `install.env` to see it, and not before.

Orientation for any contributor and any coding agent (Claude Code, Codex, Cursor or another) working in this repository. It says what Vera is, how the repository is laid out, how a deployment runs, the rules that hold the architecture in place, and how to test and land a change. `CLAUDE.md` imports this file and adds nothing but Claude Code specifics. A fact here that stops being true belongs to whoever changes it: delete the stale sentence, do not soften it into a maybe.

Naming: the product is Vera. Its admin CLI is `veractl` (the machine client is `vera`), its environment variables start with `VERA_` and its images, services and paths are named `vera-*`. `LOR-n` references are the maintainers' tracker ids, kept because commit messages and docs cite them; a contributor can ignore them.

## Five answers first

A reader with only this repo should be able to answer all five without opening a shell:

1. **Which command deploys tenant X?** `node src/cli/bin/veractl.mjs up --tenant <id>`.
2. **Where does a credential live?** Never in this repo. `tenant.yaml`'s `credentials:` map
   holds a NAME; the value is a file under `<clients dir>/<tenant>/<name>` on the machine that
   runs it (`VERA_CLIENTS_DIR`, default `~/.config/vera/credentials`): a bare value, or, when it was
   typed in the head's Settings area, encrypted with its owner's key, a person's or the installation's (`src/secrets/vault.mjs`; keys are kept wrapped under `<config home>/vault-keys/`, `src/secrets/holder-keys.mjs`, and `owners.mjs` says whose a value is; an envelope names its key, `veractl vault rekey` moves every secret to a new one, and `<state>/settings/secret-index.sealed` lists everything the installation holds). A key
   a paired machine reads is named in `secrets:` (a typed entry, personal or shared by role: a credential or a sealed file of its own, with its grants, `src/secrets/secret-schema.mjs`) and
   comes back only as a short-lived lease from the secrets broker (`src/services/secrets-broker`, `docs/develop/servers/secrets-broker.md`), audited, through the head's `secrets` routes for a machine and the sandbox's lease relay for a job.
3. **How does a voice get a tool?** `tenant.yaml`'s `voices[].servers` names which of the
   tenant's `servers:` that voice mounts; `deny`/`keep` narrow it per server, `eager` decides
   whether a mounted tool arrives with its schema loaded or waits behind `tool_search`.
4. **What does `doctor` prove?** Not that a server's handshake succeeded: a healthy
   `[MCP][...] Initialized` banner proves nothing. It proves a real `tools/call`
   against every header-auth server that declares a healthcheck, the head's public hostname
   answering 200, and every compose service the tenant's features enable running and healthy.
5. **Where is a design decision recorded?** A paragraph in `docs/develop/decisions.md`, under its surface, stating the decision and its reason. An artifact or a rendered sheet is evidence for it, never the source of truth.

## What this repo is

Vera is one product serving several tenants. A tenant is a person or a team with its
own persona, one or more **voices** (agents bound to one identity, with that identity's tools
and nothing else), its own domain and its own credentials. Vera's installation runs no coding agent: a repository change is
done with the owner's own tools, and, once it is built, by Vera Code on the owner's own machines (`docs/develop/decisions.md`, "Vera does no coding"
and "Vera Code will work delegated tracker cards"). The product itself knows no person and no client:
everything that makes one deployment different from another is a file in that tenant's
directory (`<tenants root>/<id>/tenant.yaml`), and this repo's code is what turns that file into a
running deployment. The tenants are not in this repository: they are a separate private
repository the operator keeps, cloned under the tenants root (`VERA_TENANTS_ROOT`, default
`~/.config/vera/tenants`), and `docs/self-host/tenants.md` has the install-time settings and what the CLI says when a tenant is missing. `examples/tenants/example/` is a
complete invented tenant to read or copy.

The layers, each replaceable without touching the others:

1. **Head**: LibreChat (MIT, `docs/develop/fork.md`), one container per tenant, a PWA on the phone.
2. **Voices**: the tenant's agents in the picker, each with its own prompt, avatar and mounted
   tool subset (`tenant.yaml`'s `voices[]`).
3. **Brain**: the model, reached through the provider the tenant declares (`models.providers[]`): an API key, or
   the subscription proxy, where each person spends their own Claude or ChatGPT plan (`docs/operate/subscription-proxy.md`).
4. **MCP servers**: the tenant's own tool surface (`tenant.yaml`'s `servers[]`), each with its
   own transport, auth and identity.
5. **Memory**: Hindsight, self-hosted, one archive per person plus one group archive per
   installation, bound by the memory gate, never by trust.
6. **Escalation**: the channel an agent uses to ask a human back (a gate pushed to the owner's phone by
   Vera), all kept in a gate store the escalation service owns, and the service behind a mutating
   browser call's question, which is asked in the chat, not on the phone.
   Linear is not a channel of the chat: the chat never writes there as an app, and nothing there starts a
   conversation. Vera Code is the one decided exception, for delegated cards (`docs/develop/decisions.md`, not built yet).
7. **Browsers and the sandbox**: `features.browser` runs each client voice's Chrome in a container of the
   product's own images, and `features.workspace` gives each voice a file area and a sandbox container per
   call that runs files and scripts, never repository changes; the gates live in a store the escalation
   service owns. No orchestrator app sits under any of it.

## Layout

```
src/
  tenant/         the tenant schema and loader (`tenant.mjs`, `tenant-fields.mjs`, `capabilities.mjs`), the fields the product has retired, which make the
                  loader refuse a file naming one (`retired-fields.mjs`), the retired `dispatch` server (`assignment-tools.mjs`), tool costing inputs,
                  `tenant.example.yaml` and the two fixtures `tenant.homebase.fixture.yaml` and `tenant.acme.fixture.yaml`
  render/         what turns a tenant file into files: `librechat.yaml`, env files, prompts, legal pages, brand assets and avatars
                  (`render/brand/`), the agent sync (`sync-agents.mjs`: voices, mounts, eager sets, ceilings), the i18n parity check
  cli/            the `veractl` binary (`cli/bin/veractl.mjs`) and its commands in `cli/lib/`: render, sync, doctor, up, vault, browser
  install/        the compose installer (`veractl install`, `update`, `backup`, `restore`, `coding-data`), the compose renderer and the service table
                  (`service-spec.mjs`), the Docker allow-list policies (`docker-guard.mjs`: settings, jobs, monitor) and the doctor's compose rows
  providers/      the providers as a host service calls them (`provider-gateway.mjs`, `provider-client.mjs`), the model and the account of a job a service does for one person (`person-jobs.mjs`), the subscription proxy (`subscription-proxy.mjs`, docs/operate/subscription-proxy.md),
                  model access and grants, the spend ledger and usage windows
  secrets/        the vault (`vault.mjs`, `secret-rekey.mjs`), each holder's key, whose each value is and what wraps them (`holder-keys.mjs`, `owners.mjs`, `key-wrapper.mjs`), the typed secret schema and index, the signed identity (`identity*.mjs`), the broker's client and the browser gate's key
  browsers/       a client voice's Chrome: profiles, the broker's docker calls, `for-tenant.mjs` (every call answers `NotEnabled` when `features.browser` is off),
                  cookie injection, page close, the session reader; image under `deploy/browser-container/` (docs/develop/servers/browser-container.md)
  shared/         what several parts use and none owns: tool costing, durations, push helpers, socket forwarding, the egress proxy, CA and leases,
                  the head's database as one tenant's (`tenant-db.mjs`: a service reads and writes it only so, docs/develop/identity.md),
                  the step of a bounded research loop (`research/`),
                  the walk and the removal of a tree a script made, of any depth and size (`tree.mjs`),
                  and the runtime interface a service runs a program over somebody else's files through (`runtime/`)
  services/       one directory per service of an installation, each a compose service:
    escalation/     pushes an agent's question (or a handoff, or a password request) to the phone through Vera and takes the answer inside the app (question
                    cards, the browser panel's screen); holds the gate store (`gate-store.mjs`, a file-backed store this service owns) and the browser gate's
                    decision, whose question is asked in the chat (`browser-gate*.mjs`, `chat-decision`); pushes a chat's reply that ended while the person was not looking (`chat-reply-route.mjs`), pushes a new artifact once (`artifacts-watch.mjs`,
                    `features.artifacts`); serves the browser handoff tools (`request_handoff`, `end_handoff`, `list_browser_profiles`) to a voice's `escalation`
                    server, a browser mount's `--handoff-tools`, the panel's "take control" and a connected machine's relay (`handoff-mcp.mjs`)
    notify/         the push sender and the chat poster the other services share (`web-push.mjs`, `push-routing.mjs`, `librechat-say.mjs`); not a service of its own
    browser-broker/ the profile broker in front of Chrome (docs/develop/servers/browser.md)
    browser-live/   the live reader behind the head's browser panel (`features.browserPanel`, off by default)
    memory-gate/    the memory gate (`gate.mjs`, the model relay Hindsight reaches its model through) and Hindsight's compose and banks
                    (`hindsight-compose.mjs`, `banks.mjs`, docs/develop/servers/hindsight.md)
    memory-map/     the layout of the whole memory map, per archive (no memory text), read from Hindsight's database from inside its network namespace (docs/develop/servers/hindsight.md, "The map layout")
    secrets-broker/ the one reader of a machine key's value, which it hands out only as a lease bound to a paired machine or a sandbox job, bounded in time and revocable
                    (`features.settings`; docs/develop/servers/secrets-broker.md); a job uses one through `vera-lease` (`deploy/lease`, in the sandbox image)
    settings/       the Settings service (`features.settings`): the git-backed history of a tenant's configuration, the validated, capability-checked, audited
                    change an admin makes from the head, its apply plan (the same steps as `veractl up`) and the vault-written credentials; the head never writes
                    a host file (docs/develop/servers/settings.md). A Google account is added from the connector catalog (`google-accounts.mjs`, docs/develop/servers/gws.md).
                    The installation's GitHub App, people's sign-ins to it, the repositories projects link and their read tokens are here too
                    (`repositories.mjs`, `github-accounts.mjs`, docs/develop/servers/code-access.md)
    skills/         the self-learning skills loop: the git-backed skill store with its lint gate and scope rules, the reflection loop, the owner's chat tools
                    and the service that runs them (docs/develop/skills.md)
    workspace/      a file area per person with a folder per voice, `workspace_run`, one sandbox container per call (docs/develop/servers/workspace.md), and, experimental (`features.desktop`), throwaway desktops with no network and the `desktop_*` tools a voice works in them with (docs/develop/servers/desktop-container.md);
    sandbox-egress/ the proxy a sandbox run reaches the public internet through, and the lease relay for its keys
    websearch/      `web_search`, `web_fetch` and `web_research`, a search and a research run paid by the person who asks, and the one model relay the code reader's research goes through (docs/develop/servers/websearch.md)
    artifacts/      the one writer of the artifacts directory: an HTTP API and an MCP server over it, used by the head, the chat voice and a command-line client;
                    `features.artifacts`, off by default (docs/develop/servers/artifacts.md)
    watch/          watches a URL or price and alerts once per change; `features.watch`, off by default (docs/develop/servers/watch.md)
    code/           Vera Code's service: the one holder of the trackers' tokens, the claims and the queue of delegated cards; `features.code`, off by default (docs/develop/servers/code.md)
    code-reader/    a read-only copy of each repository a project links, brought to the branch's head and read from git's objects, the MCP tools a chat reads it with and the readers that answer a broad question about it; with `features.codeChecks` also `repo_check`, a command on a throwaway copy in the workspace's sandbox; `features.codeReader`, off by default (docs/develop/servers/code-reader.md)
    connect/        a hosted Vera's one return address: finishes every tenant's sign-ins with Vera's own apps, holds their client secrets and no token; no service of an installation at home, so not in the compose file (docs/develop/servers/connect.md)
    pages/          saves drafts and documents with version-checked writes: a stale `baseRevision` is refused, never merged over; `features.pages`, off by default (docs/develop/servers/pages.md)
    projects/       the pages of each project, one local git repository each, with version-checked writes and undo, answered to the signed-in person alone; `features.projects`, off by default (docs/develop/servers/projects.md)
    planning/       plans of a project that last for days: findings, questions and their answers, drawings and a proposal, in the head's database; an answer starts the plan's next turn in its chat once, and a yes files the proposal on the project's tracker as its person; `features.planning`, off by default (docs/develop/servers/planning.md)
    routine-notify/ polls the head's scheduled chats and pushes what they did to the phone; `features.routineNotify`, off by default (docs/develop/scheduling.md)
    budget-guard/   reads every subscription account's limit windows and the per-person spend, and pushes the person (`features.budgetGuard`)
    self-monitor/   the once-a-minute check of the installation that pushes the owner (`features.selfMonitor`)
    activator/      starts the services that wait for their first request and stops them after an idle period (docs/operate/running.md)
guard/            the stdio shim in front of Chrome (`mcp-shim.mjs`), the gate rules for its tools, the chat approval hook and the workspace tools a voice's mount offers
connect/          the client a person's machine runs to stay in step with their skills, rules, memory and connectors: `vera.mjs`, `connect.sh`; it installs three generic hooks
                  (sources in `hooks/`, embedded in `vera.mjs` by `embed-hooks.mjs`), runs the browser door for the person's Vera browsers and writes the person's Vera
                  connectors into the agents on that machine under their Vera names; plain Node, no dependencies; served by the head at `/connect.sh` and
                  `/connect/vera.mjs` (docs/develop/head/machines.md, "Machines: the client")
runner/           the machine side of delegated work, not used by an installation yet: the pin of omp (`omp-pin.json`, `fetch-omp.mjs`), its RPC client (`rpc.mjs`), the tools a run has that the runner executes (`host-tools.mjs`), one claim run to its end with its restarts and limits (`card-run.mjs`), the run's container, which omp and every git of a checkout the run wrote go through (`container.mjs`; the real engine's test is `container-run.test.mjs`, on `VERA_TEST_RUNNER_IMAGE`), the interface that container, a file run's and a browser's are held behind (`runtime.mjs`, `docs/develop/runtime.md`), a card's clone and when it may be removed (`checkout.mjs`), what a run's omp
                  is started with (`launch.mjs`), what Vera's settings say of a run compiled for it (`compile.mjs`, which refuses a key it does not know or one Vera sets itself; `schema.mjs`, the pinned omp's own settings and models), what a run is allowed whatever its repository carries (`policy.mjs`, the gate extension `gate.mjs`), the start that reads it all back and
                  refuses (`run.mjs`) and the contract lane (`contract.test.mjs` with the recorded transcripts in `contract/transcripts/` and the fake omp that plays them back,
                  `hostile-repo.test.mjs`); plain Node, no dependency and no import from `src/`; image under `deploy/runner/`. The lane needs the pinned binary and runs where there is
                  no network: `runner/contract/lane.sh "$(node runner/fetch-omp.mjs <dir>)"`; `node runner/contract/record.mjs <omp>` records after a bump
sidecars/         what runs inside the images of the hosted accounts: `gws/` (the Google Workspace supervisor, the account-pinning guard, and the one tool Vera adds to that server, a file's thumbnail, which the per-user `gws` service runs too; docs/develop/servers/gws.md), `telegram/`
                  (the supervisor, `pair.py` and `unlink.py` that Connections signs an account in and out with, docs/develop/servers/telegram.md) and `openwa/` (the WhatsApp gateway's env, docs/operate/running.md)
skills/           the product's own skills, three trees by audience: `shared` (the head's voices and a person's machines), `head` (the head only), `admin` (the
                  head, for the owner and administrators only); one lint
                  (`src/services/skills/lint-trees.mjs`, run by `pnpm run check`); docs/develop/skills.md
tools/            `evals/` (the deterministic eval run and its model double, docs/develop/evals-model-double.md), `proofs/` (the install, update, registry, sync, connector,
                  Google, browser-isolation and Vera Code proofs `deploy/install/*-proof.sh` start), `ci-boot.mjs`, `det-stack.mjs`, `oidc-proof.mjs` with its stack and provider double (`oidc/`), `memory-recall-compare.mjs`
deploy/
  compose/        compose.yml (parametric) and the LibreChat config template
  overlay/        brand assets stamped onto the fork image, per tenant
  install/        the installer (`install.sh`), the services image's Dockerfile, the release scripts and the install proofs
  browser-container/ the browser container's image
  desktop-container/ a LibreOffice desktop with NOCA's desktop controller behind a front of its own, experimental: the workspace service starts it (docs/develop/servers/desktop-container.md)
  sandbox/        the sandbox image a workspace run starts from (`Dockerfile`, `sandbox-entry`, `egress-forward.mjs`)
  runner/         the image a delegated run executes in, carrying the pinned omp, its two postures and `matrix/matrix.mjs`, which runs each kind of check in both
                  (docs/develop/servers/run-container.md)
  lease/          `vera-lease` and `docker-credential-vera-lease`, the clients of the secrets broker's leases
  fork/           for `apps/librechat`: `upstream.json` (the upstream release the fork is on), `dropped-paths.txt` (what of upstream's tree this repo does not
                  carry), `sync.mjs` (take an upstream release or fix in, the base rebuilt from the record), `base-image.mjs` (the base image, labelled with the
                  source tree) and `base-tag.mjs` (its tag)
  pins/           `manifest.json`, the one list of every pinned tool (where it is pinned, where its newest release is found, how its checksum or digest is computed)
                  and `bump.mjs`, which a person runs by hand when preparing a release to open one pull request per tool that is behind (`docs/develop/pins.md`, "Pins")
  ci/, test-sandbox/ the nightly report, the documentation check (`docs-check.mjs`, part of `pnpm run check`) with its pull request check that new words come with their page (`docs-reminder.mjs`), and the preload every host test runs under (a home, temp dir and `VERA_*` roots of its own, loopback only)
apps/librechat    the LibreChat fork, plain files, no upstream history; its own npm lockfile and build
examples/         `tenants/example/`, a complete invented tenant directory (`tenant.yaml`, `prompts/`, `legal/`, brand assets); the real tenants live outside this
                  repository (see "What this repo is")
docs/             one start page (`docs/README.md`) and a folder per reader, each listing its pages: `use/`, `administer/`, `self-host/` (install, `tenant.yaml`),
                  `operate/` (backup, updates, the CLI) and `develop/` (architecture, decisions, fork, `head/*`, `servers/*`, `agents/*`)
```

**`apps/librechat` is the LibreChat fork as a plain directory of this repo, without upstream's history**
(it used to be a submodule of a separate fork repository). It is apart from the
root's pnpm install, since the fork has its own npm lockfile and build,
and a change to it lands in the same PR as the change that needs it. Upstream comes in with
`node deploy/fork/sync.mjs` (`docs/develop/fork.md`). It is most of the source of this repo, plus its `node_modules` where installed, so scope a recursive grep to
`src`, `deploy` or `docs` instead of the repo root.
`escalation/*` asks the gate store and the browser profiles for the gate and the handoff, `src/services/budget-guard/budget-guard.mjs` measures the windows itself,
and every call that names `docker` lives in `src/browsers`, `src/install` or `src/services/workspace` (see "Reaching the box's own tools" below and `docs/develop/architecture.md`'s couplings table).

## How the deployment runs

`veractl render all --tenant <id>` writes `~/.local/state/vera/<id>/{librechat.yaml,
librechat.env, secrets.env (0600), meilisearch.env, gws.env, compose.env, agents.json, caddy/, svc/}` plus
`<tenantDir>/build/avatars`, always outside a git checkout. `deploy/compose/compose.yml` is
parametric (`name: vera`, `VERA_STATE`, `VERA_DATA`, `VERA_REPO`,
`VERA_PUSH_STATE`, `LIBRECHAT_IMAGE`, `TENANT_DOMAIN`) and runs with `--project-directory <state>
--env-file <state>/compose.env`; `compose.env` turns on one Compose profile per service the tenant's features run. There is one way to run, the compose
installation (`docs/self-host/install.md`): every service of the product is a service of that project, a proxy of its own terminates TLS, and the data stays under
the installation's root. There is no hand-made host layout, no `systemd` unit on the host.

`veractl up --tenant <id>` is the one command a fresh machine runs: render, `docker compose ...
up -d`, wait (bounded) for the containers it started that are not ready, such as a hosted Google account, then for `http://127.0.0.1:3080/health` (not `/api/health`, which 404s on this build),
`sync --write` (rewrites `modelSpecs` and remembers the voice -> agent map in
`<state>/agents.json`), restart the head so LibreChat reads that block (behind the door the head is rolled, not restarted in place: see below), `doctor`. Never `restart`
in place of `up -d` for an env change: `docker compose restart` does not re-read `env_file`,
(see Traps). The head reads `librechat.yaml` once, when it starts, and `up` restarts it before the sync when it did not start on the
file now rendered; what it started on is `<state>/head-config.json`, written whenever this tool restarts it, never a copy of the file taken at the start of a run (the installer
renders before it calls `up`). A server that came up after the head started is not a reason to restart it: the sync's reinitialize connects it, because the fork's
reinitialize route clears the connection layer's circuit breaker first (without that the head answered "unreachable" for minutes after the server was healthy, and each retry deepened the backoff).
The head's restart answers on 3080 the whole time (`src/cli/lib/head-roll.mjs`, LOR-1405): `api-next` starts on the head's own image on 3082, the door moves to it, `api` restarts on the file as it is now once its streams ended and its answers finished (bounded at two minutes), the door moves back, `api-next` goes. It is the update's own sequence (`src/install/update/head-switch.mjs`), and the Settings guard's policy allows what it asks of the daemon (`docker-guard-settings.test.mjs`). An installation with no door or no `api-next`, an update in the middle (`image.next`) or a door that does not answer for the head it names gets the plain `restart api` as before. A roll that stopped after the door moved leaves it on `api-next`, which answers, and the next apply finishes it. `up -d` itself still recreates `api` when its environment or image changed; that recreate is not rolled.
The syncs sign in once and keep the session (`src/tenant/head-session.mjs`, `<credentials>/librechat-session`): the head allows 7 sign-ins in 5 minutes, and a few applies in a row used to reach it.

The overlay image is not built by `up`: `node deploy/overlay/build.mjs --tenant <id>` stamps
the tenant's brand onto the fork image, tags it `<base tag>-<tenant>.<m>`,
writes the tag into `<state>/image`, and the next `render` reads it into `LIBRECHAT_IMAGE`. The
base image, `vera-librechat:<base tag>`, where `<base tag>` is `<upstream-tag>-product.<yyyymmddHHMM>.<tree7>`
(no patch count, `deploy/fork/base-tag.mjs`), is built separately again, by `node deploy/fork/base-image.mjs` from
`apps/librechat` of this checkout, which labels it with that directory's tree hash (`docs/develop/fork.md`).
Upstream comes in by merge with `deploy/fork/sync.mjs` (`docs/develop/fork.md`, "Taking in upstream"): no
ceiling, no trailers. With
`--platform`/`--push` the same overlay build goes through buildx for both arches and publishes
to `<registry>/vera-<tenant>` (the install's `VERA_REGISTRY` setting), recording the registry ref instead of the local
one; that publishing (`docs/develop/overlay.md`, `.github/workflows/release.yml`) never touches
the local flow when the flags are absent.

`veractl doctor --tenant <id>` is the only command that proves the deployment actually works,
not merely that it started: five read-only checks, in order. The tenants root and tenant id
resolve. The tenant file loads and validates. Every header-auth server that declares a
`healthcheck` answers a real `tools/call`, never trusting `initialize` alone (see Traps), and,
where it set `gateUnclassified`, advertises no tool the tenant file leaves unclassified. The
head's public hostname answers 200 within 10s. Every compose service the tenant's features enable is
running and, where its image says how to tell, healthy (`docker compose ps`).
It adds a row for each path a container takes to the host's services (`path agents -> ...`, `path Hindsight -> its model relay`), proved from inside a container.

`veractl self-monitor` (`features.selfMonitor`, the `self-monitor` service, once a minute) asks the same containers, the way in and the header-key servers
with the same functions, and pushes the owner when a check has failed twice in a row and again when it has passed twice in a row (`pushToEveryDevice`, never through the chat: the
head may be what is down). It leaves `<state>/self-monitor/state.json`, which Settings shows at the top of Features (`docs/operate/running.md`, "The installation tells you when a part stops working").

### A gate is how an agent asks a human back

A **gate** is a named-option question (or a typed password, or a screen handoff) an agent is blocked on. It is a file in the gate store
(`~/.local/state/agent-escalation/gates/`, `src/services/escalation/gate-store.mjs`): written once under a fresh id, answered by one exclusive create of
its `.resolved.json`, so two processes racing to answer it cannot both win and a restart loses nothing. It carries a `kind` (`gate`, `handoff`,
`password`, `plan` or `ask`) its creator sets, never read from the question's text. The escalation service (`src/services/escalation/server.mjs`) lists the
pending gates every few seconds and pushes each one to the owner's phone (`gate-delivery.mjs`): a password request is a push that opens the browser
panel on the request (`/c/new?browser=<profile>&ask=<gateId>`), a screen handoff opens the panel with its screen (`?browser=<profile>&control=1`), and any
other gate opens a question card in the head (`/c/new?ask=<gateId>`). The owner answers in the head, for every tenant (there is no switch and no decision
page), through the head's own routes and the escalation service's `/head/ask/*` routes (a URL and a key the model does not have), and the answer
resolves the gate. The owner answers once, the chat voice's model is not on the path, and a link never enters a conversation the model reads, which is what
keeps a page the model visits from approving its own action. That holds against the chat voice and a page; it is not a claim about another process of the
same uid, which could already write a gate's answer file. The path fails closed: an unreachable escalation service, a failing gate store call, a poll timeout or
an ambiguous resolution all refuse rather than assume yes. A gate nobody answers is closed as `expired` after `gates.pendingTtlHours` (48 by default) and an
answered one is deleted after `gates.resolvedTtlDays` (7), both tenant settings.

### A screen handoff is shown inside the head

A handoff (`request_handoff`, a connected machine's `vera browser handoff`, or the browser panel's "Take control") hands a Chrome profile's
screen to the owner, one open handoff per profile. There is no link to it: nothing is minted, pushed, logged or returned to a model. Each
browser container's front serves its screen at `/websockify` on the profile's own loopback port while a handoff is open, asking the
profile's bearer, and the handoff record keeps only that port; the escalation
service's loopback `/head/screen/*` (`src/services/escalation/screen-route.mjs`, the head's key and the person's signed identity,
`browser.use`, the handoff and the profile both theirs) is the one client of it, and the head bridges it to the page over a
same-origin WebSocket opened with a 20-second single-use ticket (`apps/librechat/api/server/routes/tenantScreen.js`) into the
browser panel's `ScreenView`. The push a handoff raises carries only an in-app path (`?browser=<profile>&control=1`). A closed handoff
cuts the socket within two seconds (`docs/develop/servers/handoff.md`, "The screen is shown inside the head").

### Vera learns from its own conversations

`src/services/skills` is one service per tenant (`skills` service, gated by
`features.skills`) that owns a git working copy of skills (a local git history, never pushed): each person's **library** (`people/<key>/skills/<name>/SKILL.md`, plus their always-on rules) and the team's skills (`team/`).
The head reads those directories read-only as hot-reloaded deployment skills, each library for its person alone (a fork patch,
`docs/develop/skills.md`), so writing a file deploys it. After a conversation goes quiet and clears a mechanical bar, a reflection pass reads it
and creates, edits or deletes skills of the voice that had it **in the library of the person whose conversation it was**, with **no approval by
design**: the lint gate, per-person and per-voice scope (a skill names its voices in its own frontmatter), a library cap, a daily change budget and a
commit per change with an undo are what bound it. The person manages it from the `chat` voice, and every tool call acts as the person
the head signed in (`x-vera-identity`, audience `skills`): `list_skills`, `skill_usage`, `get_skill`, `skill_history` and
`reflect_now` read; `write_skill`, `edit_skill` and `delete_skill` change the person's own skills for the voice of the conversation;
`manage_voice_skill` (audience, revert) is the one tool that changes who gets a skill, and it is in `approval.ask`, because `chat` also
reads the web and mail. Widening a skill's audience is the person's call alone and the learner is never given it. At its start the
service moves what was written before the libraries (the learned top level, the head's personal skills, the tenant's two prompt files) into
them, once (`docs/develop/skills.md`, "Each person's library"). `docs/develop/skills.md` has the whole account.

**The product's own skills are a separate thing**: `skills/shared`, `skills/head` and `skills/admin`
in this repo, linted by one gate and neutral (no person, client or path of one
installation: those live in the tenant or in a person's own library). The head
mounts the three read-only at `/skills-product` and lists them in `DEPLOYMENT_SKILLS_DIR`
before the team's `/skills/team`, so a commit to a product skill reaches the next message; a person's
machines get `shared` through their library bundle.
A library or team skill can never reuse a product name. `admin` is also in `DEPLOYMENT_SKILLS_OWNER_DIRS`, so only the owner and
administrators resolve it.

**Vera answers how she works from the guide** (`docs/use`, `docs/administer`, each page also in `it/`): the skills `how-vera-works`
(`head`) and `administering-vera` (`admin`) hold the table of pages, and `src/services/skills/guide.mjs` turns the pages into their
references, when the services image is built and, for a head that mounts a checkout, at `render`. A new page is a row of its skill's
table. Pictures come from the mock head, `npm run e2e:guide` in `apps/librechat` after a build, never in CI.

**The team's skills and personal skills.** An administrator writes skills for everyone from the Settings
area's Skills area: they live in `team/<name>/SKILL.md` of the skills repo the skills service owns, are written only through that
service's HTTP API (`src/services/skills/team-http.mjs`, `settings.write`, signed identity), pass the same lint and commit with
an undo, and the head lists `/skills/team` in `DEPLOYMENT_SKILLS_DIR`, so every person and voice gets them.
A role may let its people write **personal skills** on the head's own skills page with `skills.create` (off for members by default); in a
tenant of this product the page writes the person's library through the service's `/v1/library/` routes, and such a skill is
resolved and readable by its author alone and is never shared. `docs/develop/skills.md`, `docs/administer/multi-user.md`.

## Reaching the box's own tools

Every call that names `docker` lives in `src/browsers`, `src/install` or `src/services/workspace`, and a caller reaches it through the
one constructor of its tenant, never by naming the tool itself:

- `browserProfilesFor(tenant)` and `browserLifecycleFor(tenant)` (`src/browsers/for-tenant.mjs`) give the browser broker, the handoff, Settings and the live reader a
  tenant's browser profiles. A tenant with `features.browser` off has none, and each call answers `NotEnabled` (`src/shared/not-enabled.mjs`): a caller MUST check the result's
  `enabled` field.
- The gate store is `src/services/escalation/gate-store.mjs` (create, list, resolve, keyed by `kind`), which `src/services/escalation/served.mjs` hands to the
  escalation service; there is no run, task or worktree bookkeeping beside it.
- A model call (`translate`, `complete`) goes over HTTP with the tenant's key to the provider that carries the model (`src/providers/provider-gateway.mjs`, `provider-client.mjs`):
  `anthropic` (at its `baseURL` when it has one), `openai`, `google` or `openai-compatible`, or a plan through the subscription proxy. No vendor CLI is involved.

There is no `harness` field in a tenant file: what an installation runs is its `features` (`features.browser` and the others), and a tenant file that names `harness` does not load. Do not add a second
way to reach these tools in a caller.

## Installing on a machine with only Docker

The install needs nothing but Docker (`docs/self-host/install.md`): `deploy/install/install.sh`
gets the services image (`deploy/install/Dockerfile`, target `services`) and runs `veractl install` (`src/install`) in a
container, which scaffolds the tenant, makes the credentials, builds the head image, creates the first admin and runs `veractl up`. Every
service is a compose service of `deploy/compose/compose.yml` (profile = service name) running `src/install/run-service.mjs`,
whose command and environment come from `service-spec.mjs`; a test fails when `compose.yml` and that table disagree, so a new service is
added in both. The browser broker reaches Docker only through `docker-guard` (`src/install/docker-guard.mjs`): a change to what the
browser broker asks the daemon for is a change to the guard's policy and its fixture. `veractl backup` and `veractl restore` (`src/install/backup`, `docs/operate/running.md`, "Backup and restore") write and restore the whole of such an installation as one encrypted file
whose key is the owner's, never beside it: a new part of an installation's state is a new entry in `src/install/backup/sources.mjs` and a place for it in `restore.mjs`'s `treeTarget`, and a
row in `docs/develop/architecture.md`'s table of what is lost without what. The Settings area's Backup (owner only) runs the same code from `src/services/settings/backups.mjs`.

`veractl version`, `update` and `rollback` (`src/install/update`, `docs/operate/running.md`, "Updating, rolling back and the version") put a release (a version and its images by digest, published as `<registry>/vera-release:<version>`) in place with the head answering the whole time: on this profile 3080 is the door (`head-switch`, a Caddy), the head listens on 3081 and an update starts the next one beside it on 3082 (`api-next`), proves it, moves the door, runs `doctor` and only then lets the old head go; a failed check puts everything back (`plan.mjs` is the order and what undoes each step, `run.mjs` the only file that touches the machine). A migration only adds (`migrations.mjs`); a release that changes the embedding model Hindsight is rendered with re-embeds its vectors in the `data` step, with Hindsight stopped and its volume copied aside (`reembed.mjs`, `docs/develop/servers/hindsight.md`, "Embeddings and ranking"), since a migration never stops a service. The Settings area's Updates starts the updater through one container shape its Docker guard accepts (`update/helper.mjs`). Never pull or run an image of a release by a tag.

Every server a compose install's tenant mounts runs from the install itself (`docs/operate/running.md`, "Servers the install hosts"): the
head's image carries `/app/browser-guard` and `/app/mcp` (the database connector), a server entry with `hosted: { kind }` is a container of the
compose project (`gws-accounts`, `openwa`, `telegram-mcp` + `telegram-gate`, in `service-spec.mjs` as `HOSTED_CONTAINERS`, which a test keeps
equal to `compose.yml`), and `veractl doctor` fails, naming the server, one that names a host port or a path outside the install
(`src/tenant/install-reach.mjs`).

## Who reaches what

A tenant's `voices[]` are its agents, and each voice's `servers` list names which of the tenant's
top-level `servers:` it mounts (a voice reaches a server only by naming it), then `deny`/`keep`
narrow which of that server's tools it actually gets. A server appears in the top-level `servers:` once. A tenant of the personal shape has a `chat`
voice that carries the memory and the owner's own accounts, and may spawn its
client voices as named subagents, never itself (`allowSelf: false`; WhatsApp is the `openwa` server, `docs/develop/servers/openwa.md`, not a browser tab); each client voice carries its
own accounts, tracker, browser profile and nothing of anyone else's. Isolation
is the mount, not who owns the credential behind it, and the mount holds at execution too (the
fork refuses a call naming a tool the agent does not hold, `docs/develop/head/approvals.md`). The `homebase` and
`acme` fixtures (`src/tenant/tenant.*.fixture.yaml`) are the two shapes worked out, and
`docs/self-host/tenants.md` is where the schema and the per-shape rules live; the generic server kinds
(`docs/administer/tracker.md`, `browser-profile.md`, `handoff.md` (a flag of a browser mount), `shared-key-readonly.md`,
`per-user-server.md`, `database.md`) say how each kind of mount is built and what it may not do.

**A login wall is a handoff the voice makes itself.** `request_handoff` hands
one Chrome profile's screen to the owner and returns the link; `end_handoff` closes it when they
write that they are done. `chat` gets them from the `escalation` server and may name any profile it drives; a
client voice gets them from its own browser mount, which carries `--handoff-tools` and asks the same
process at `/handoff/<profile>`, where the profile is the mount's own (`docs/develop/servers/handoff.md`). The gate behind the phone
notification is pushed by the escalation service like every other gate (see "A gate is how an agent asks a human back"); a gate it cannot deliver for over a minute (no push subscription, every device refusing)
is what `doctor`'s `escalation-gates` row reports. `docs/develop/servers/handoff.md` has the
mechanics.
A bot challenge (Cloudflare, reCAPTCHA, hCaptcha, Turnstile, in English or Italian) is the one wall
the voice does not have to recognise: `browser-guard/mcp-shim.mjs` detects it in the result of a
read tool and asks for the handoff itself (`docs/develop/servers/browser.md`).
A password does not need a handoff at all: `request_secret` and `fill_secret` (two tools the shim
adds to the browser's own) have the person type just that field on their phone, outside the chat,
and fill it into the page from the escalation service's memory, so the model is never handed the
value through the tools, the transcript or a log (off by default: a mount enables it with `--secret-tools`
before the `--` in its `args`, and without that the shim is unchanged; `docs/develop/servers/browser.md`, whose "Not
covered" list is the bounded claim: a page's own script and server, a model with script on the origin
before the shim started, the filter's gaps, a same-uid process, and the value being in memory while it
is held). The attacker it is built against is the model itself: it is refused in a browser session
where the model ran `evaluate_script`, an init script, a `javascript:`/`data:` address or a tool the
guard does not know (then `request_handoff`), it blocks script, recorders and named files while a
password is held, clears the field when the hold ends, and withholds any tool result that carries the
value. Its claim key does not protect against another process of the same uid.

**Several users (`docs/administer/multi-user.md`).** There is one mode: the product always assumes several people, and a fresh
installation starts with its creator as `access.owner` and administrator (single-user mode no longer exists). The head signs the signed-in person's identity and tenant (`x-vera-identity`, with a private key the host
services only hold the public half of, `src/secrets/identity.mjs`, `docs/develop/identity.md`; a service signs only its own background
work, with its own key, and otherwise forwards what the head signed) into every call to escalation, the live
browser service and the watcher; no service reads a user id from a body, a query, a tool argument or `_meta`. A run, a gate, a
browser question, a push subscription, a watch, a memory bank, a browser profile, a page and an artifact belongs to the user it was made for
(`src/tenant/scope.mjs`; `src/erasure/owners.mjs` says whose each store's records are), a record with no stamp belongs to nobody (each service
gives the ones an earlier release wrote to the owner as it starts, `src/erasure/unowned.mjs`), and a record that is
not yours is "not found". What a person may do is the role they hold in the tenant file (`src/tenant/capabilities.mjs`:
`settings.read`, `settings.write`, `credentials.write`, `users.manage`, `browser.use`, `skills.create`, `connectors.add_supported`, `connectors.add_custom`, `browsers.add`, `secrets.write`, `sharing` (the first three additions held by `settings.write`, `browsers.add` by `browser.use`; `sharing` shares one's own chats with colleagues, read only, `docs/administer/multi-user.md`), plus the voices and
connectors a role gets); the role is read from the file by email, never from what the head sends.

**Subscriptions are a pool of accounts given to people (`docs/operate/subscription-proxy.md`).**
`features.subscriptionProxy` runs CLIProxyAPI (pinned by tag and digest) as a compose service on the host's loopback, never a published
port. An administrator connects any number of Claude and ChatGPT accounts under Settings, Models and accounts (one Add flow that ends in "Give it to") and gives each to one or more people
(a person may hold several per service, and may still connect their own); each account carries a prefix of its own (`accountPrefix`, an
HMAC of its credential name under the identity key) and a note naming who it is given to, and the proxy runs with `force-model-prefix`,
so only a request whose model is `<prefix>/<model>` is served, by that account alone. Before every request of a turn the head asks the
Settings service which accounts the verified session user may spend (`GET /v1/accounts/route`, the signed identity, never a client value
or a model's output) and puts one prefix in front of the model, the next account's when one answers with a limit; taking an account away
applies on the next request. A repeated sign-in to an account someone else holds asks before moving it. No token ever leaves the proxy,
which also reads each account's windows for that area's account rows and the budget guard.

**The memory rule.** Two archives (`docs/develop/decisions.md`): one bank per person, which every
agent of that person reads and writes (the chat voice, every client voice, every agent on a person's machine), and one group bank per
installation, `team-memory` (`memory: group`). Every mount is single-bank: no tool takes a `bank_id`, and the multi-bank
`/mcp/` endpoint is never mounted. Every agent reaches Hindsight only through the memory gate (`src/services/memory-gate/gate.mjs`), which
holds the real key; the head presents `MEMORY_GATE_KEY` and the bank the head filled for the verified user, the agents on a person's own machines reach it through a connected machine's key (`vm_`), which the head checks and then relays as itself with the person's bank and a `machine:<id>` tag (`docs/develop/head/machines.md`, "Machines: pairing and the relay"), so the gate knows one caller, the head, and holds no key store; and the gate adds the caller's tags to every write in code, never by a
prompt. A write to the group archive goes through the approval card only (the group server's write tools are in `approval.ask`;
saying yes in the chat approves nothing), and only a voice's group mount reaches the group archive. That every agent of a person reads all of that person's
archive, a client voice included, is an accepted, documented risk of the design (`docs/develop/servers/hindsight.md`): do not put per-client walls
back. The head's memory page (`/memory`) reads both archives with `TENANT_MEMORY_URL`,
`TENANT_GROUP_MEMORY_URL` and `TENANT_MEMORY_API_KEY`, which `render-env` writes from `tenant.yaml`, never by an argument from the
browser, and every request it makes to Hindsight is a `GET` (`docs/develop/head/memory.md`, "The memory page"), except removing a memory: an invalidation,
`PATCH /memories/<id>` with `state: invalidated` (`valid` restores it), never a delete, which the gate takes from the head's key, the only one it has. Its other write is the cleanup of the
person's own archive, which it asks the memory gate for (`TENANT_MEMORY_CLEANUP_URL`, `MEMORY_GATE_KEY`): the gate runs the
cleanup (`src/services/memory-gate/cleanup.mjs`) on the schedule of `memory.cleanup` and on that request, and it invalidates facts, never deletes
them; its merge step asks the memory model which facts state the same thing and stores one new memory for them before invalidating them
(`docs/develop/servers/hindsight.md`, "Cleaning an archive"); its themes step keeps a catalogue of themes per archive beside the cleanup's state, never in Hindsight, which the gate serves read-only to the head at `/themes/<bank>`. The head also asks it, with the same key and the session's bank, for the questions about memories that contradict each other (`/conflicts/<bank>`, the group archive's only for administrators) and for a person's own pause of their memory (`/pause/<bank>`), which the gate honours for every path of that person: while paused, a call answers "memory is paused" and reaches nothing. The gate also reads the cleanup's conflict records: it marks a recall result that is in an open conflict with its question and the conflict's id, and answers two tools it adds to every memory mount, `answer_memory_conflict` (the person's answer, which closes the conflict for every voice and machine) and `correct_memory` (memories that no longer hold are invalidated with an undo), which `veractl sync` mounts for a voice that keeps `recall` or `retain` and leaves deferred (`docs/develop/servers/hindsight.md`, "In the chat").

**The browser gate.** Two layers, because they catch different misses. `surfaces.md`
(rendered into every voice's prompt) makes the model present a draft before something leaves in the owner's
name or a payment is placed, and tells it to act in the browser without asking first.
Under that, `guard/mcp-shim.mjs` sits in the call path itself, in front of
`chrome-devtools-mcp`: every mutating call (`click`, `drag`, `fill`, `fill_form`, `type_text`,
`press_key`, `upload_file`, `handle_dialog`, `evaluate_script`, `navigate_page`, and
`fill_secret`) is judged by `judgeCall` (`guard/gate-rules.mjs`, the classes live in
`src/services/escalation/browser-gate.mjs`) on what the call acts on: the label of the clicked element
from the newest snapshot that named its uid (read from every result that carries a tree, not only
`take_snapshot`), the value typed, a uid it holds no label for (which asks once the profile was snapshotted),
Enter on a page with a pay or delete button, and for a call with no uid whether the page path is an
action page. The open tabs no longer decide (only `evaluate_script`, `upload_file` and `fill_secret` still
read the `RISKY_SURFACE` denylist), and a navigation is never asked about. On a match the call is
refused on the spot unless the chat has already got the owner's yes for that exact call. The question
is asked in the chat, not on the phone: a PreToolUse hook the head loads
(`guard/chat-approval-hook.mjs`, wired by `render-librechat.mjs`) asks the escalation
service (`/browser-gate/preflight`) before the call runs and the head pauses it with LibreChat's own
approval card, drawn inside the profile's browser card (or, with `features.browserPanel`, as an approval card of its own in the chat and in the panel); the owner's answer reaches the service
(`/browser-gate/chat-decision`, posted by the fork's resume path) as a ONE-SHOT approval for that call
that the shim's check uses up once, for ten minutes at most. No gate, no `/d/` page and no decision
link are involved; the push the owner gets only opens the chat (`docs/develop/servers/browser.md`, "Confirming a browser
action in the chat"). The approval is re-checked against the rules matching the
call (a call matched by a rule the yes was not given under is a new question), and a decline is
bound to the action, not its wording: a hash of tool, page and normalised arguments
(`src/services/escalation/call-binding.mjs`) refuses the same action for thirty minutes
and tells the model so, instead of opening a second question. Reads (`take_snapshot`, `list_pages`, console,
network) are not gated: gating Vera's eyes protects nothing. (While a password request is
open or a typed password is held the shim does refuse a few reads, `get_network_request` among
them, and withholds a result that carries the value; `docs/develop/servers/browser.md`.) While a handoff is
open on the profile every mutating call is refused (`HUMAN_HAS_CONTROL`), and after it ends the
first one is refused until `take_snapshot` ran again (`docs/develop/servers/browser.md`).
Every browser mount (`browser` and the client mounts) also keeps a picture of the page after each page-changing call, for the
head's browser card: `--page-frames` in each mount's `args`, a JPEG in the container's `/tmp` for 15 minutes and at most 40 (each tab's newest kept longest),
withheld while a handoff is open (fail closed), on a bot challenge, or while a password field holds a value, and, on a mount
with `--secret-tools`, while a password is held or asked for (`browser` has none, so that last guard is inert there). See
`docs/develop/servers/browser.md`, "A picture of each page the agent changed".
With `features.browserPanel` on (off by default; every browser mount has an `owner` and the panel shows each person only their own profiles) the card is replaced by a fixed right panel in the head
that shows every profile of the tenant live: `browser-live` service (`src/services/browser-live/live-server.mjs`) reads each
profile's own debugging port while a panel is open (tabs, navigation history, a picture of the front tab only, never raising a tab and
never starting a profile), withholds a picture where the shim withholds a frame and never photographs a non-web tab or a host on a closed list (password managers, banks, account and QR pairing pages), and the chat keeps one line per profile and the approval
card; the panel's one action is "take control", the same handoff `request_handoff` starts (`docs/develop/servers/browser.md`, "The browser panel").

**The per-tenant write list.** A tenant has no shim to phone
home to, so `tenant.yaml`'s `servers[].writeTools` names each server's mutating tools and the
renderer merges them (deduplicated) into LibreChat's own endpoint-level
`endpoints.agents.toolApproval.ask` plus a card `reason`: the click is the structural card
itself, evaluated outside the model, the same mechanism as the hand-curated `approval.ask`
lists already use on a single-owner box. Same curation rule as the browser paragraph above: a tool the
shim already gates must never appear in `writeTools` too. See `docs/self-host/tenants.md`'s `writeTools`
section and `docs/develop/write-approval-gate.md`. A server may instead set `gateUnclassified: true`
with a `readTools` list: every tool not read-listed asks, so a tool nobody
classified is a write; that renders `mode: default` plus an `allow` list rather than bypass.

**The no-open-port rule.** The public door is the installation's proxy (or one the operator brings), and nothing else of the project is published beyond loopback: the head's own port is on
`127.0.0.1` behind the `head-switch`, Mongo on `127.0.0.1:27018`. A host firewall stays default-deny incoming and nothing in this project needs an allow rule: a bind on `0.0.0.0` walks straight past the
firewall and is never how a new service here gets reached. Outside access goes through the proxy. The one path that reaches a service past the head is Vera Code's webhook (`/hooks/linear`, signed, `docs/develop/servers/code.md`).

**The tool budget and the eager ceiling.** Three accountings exist and every wrong number
anywhere in this project's history came from mixing them: `chars / 4` (nothing, 2.2x low),
LibreChat's own panel (nothing, about 3.1x what Anthropic bills, since it multiplies by
`ANTHROPIC_TOOL_TOKEN_MULTIPLIER`), and `contextUsage.breakdown` on a real assistant message
(everything, because it is what decides whether a message may leave). A tool earns a place in
a voice's `eager` list by passing one of three tests: it is the **door** to something asked for
regularly (without it the model says "I cannot do that" instead of going to look), it is called
**several times inside one answer** so a discovery round trip is not paid repeatedly, or a
**live process is waiting on it** (`answer_run`). Everything else is deferred behind
`tool_search`, which does not remove the capability: only a missing door does. A tool a skill names is loaded
when the skill is, and the answer to the `skill` call names it (at most 12 a skill, `docs/develop/head/mcp-calls.md`), so a skill's tools need no place in `eager` and
count against no ceiling, which prices only what a voice carries from its first call. Per voice,
measured against `tenant.yaml`'s own `ceiling`:

The per-voice figures (eager tools, budget tokens, ceiling, percentage used) are what `veractl sync
--tenant <id>` prints, not a `contextUsage.breakdown` from a live message; a voice with
`describeIntent` also sends the `intent` parameter, which `sync` does not price, so its real use is a
little higher than printed.

`src/render/sync-agents.mjs` fails and writes nothing when a voice's eager set crosses its
own ceiling, naming the expensive tools; raising a ceiling is a decision of the tenant's operator, not a fix.
One tool is eager without a voice's `eager` list naming it: `list_browser_profiles_mcp_escalation`, on every voice that mounts `escalation` and a browser mount
(`src/tenant/auto-eager.mjs`), counted against the ceiling like the rest; `deny.escalation` opts a voice out.

## How the maintainers track work

The maintainers track work in Linear, workspace and team in `.github/workflow.json` (the `LOR` prefix is the team's). You do not need an account: **a contributor opens a GitHub issue or a pull request**, and a maintainer files the matching card. What the card looks like, for anyone reading `LOR-n` in a commit or a PR:

- It is born with a project, a milestone, a priority, an estimate, exactly one label from the `type` group, the label `repo:vera` and at least one `area:*` label, all in the same create call. The `area:*` and `type` vocabularies, and the commit scopes derived from them, are in `.github/workflow.json`.
- Its body states an observable outcome, not a list of files to touch, and carries no `type(scope):` prefix (commits and PR titles keep Conventional Commits).
- This repository's own cards never start or resume work: the board is a record, not a trigger, until Vera Code is built and a card is delegated to it. A card moves to `Done` only once the PR is merged and verified.

The procedure for filing a card, writing on it, opening the PR and merging is the workflow kit's skills in `.agents/skills/` (`linear-ticket`, `linear-content`, `pr-creation`; a copy sits in `.claude/skills/` for Claude Code), reading the data in `.github/workflow.json`. `ci`'s `kit` job runs `python3 .github/kit/bin/kit.py check` and, on a pull request, `python3 .github/kit/bin/pr_lint.py --github`; a hook refuses a malformed Linear write before it is sent, in the coding agents the kit has a hook for (`.github/kit/README.md`). The kit's files are copies of a shared workflow kit: do not edit them here, change the source and sync. This repository's own steps for a PR are in `docs/develop/agents/pr-creation.md`.

## Design

The brief covers: subject, audience, the job, palette, type,
density, signature, states, constraints, non-goals, written before any pixel ships. Every
decision that follows it is a paragraph in `docs/develop/decisions.md`, under its surface; an artifact or a
rendered sheet is evidence for it, never the source of truth on its own.

**Token rule**: a hex value is written exactly once, inside a tenant's `brand.palette` in
`tenant.yaml` (each entry a light `fg`/`bg`/`ring` triple plus a `dark` counterpart, `fg` on
`bg` measuring at least 4.5:1). Every mark, avatar and rendered asset resolves a **named hue**
against that palette (`src/render/brand/avatar.mjs`); a raw hex anywhere else in this repo
or in the generator is the same defect twice.

**Render before you claim it.** The PWA icon is irreversible once a device installs it: no
clean refresh short of uninstalling, which loses the installed-app identity (notification
permissions, any OS-level association) a user already built up. A newly built overlay image is
installed on a real phone, or even just described as ready, only after the mark has been looked at on an
actual render first (a real login page, a real browser tab), never straight off a green build or a
description of what it should look like. The same goes for any change to the picker, an avatar or a
login page: look at it rendered before saying it looks right.

## How to test

Install with `pnpm install --frozen-lockfile` (what `ci` runs). `apps/librechat` has its own npm lockfile and install, outside the pnpm workspace.

- **`pnpm run check`**: `node --check` on every `.mjs` under `src`, `guard`, `connect`, `runner`, `tools` and `deploy`, the i18n parity check and the skills lint (`src/services/skills/lint-trees.mjs`). Run it before every push.
- **`pnpm test`**: the host unit suite, `node --import ./deploy/test-sandbox/setup.mjs --test` over `src`, `guard`, `connect`, `runner`, `tools`, `sidecars` and `deploy` (`**/*.test.mjs`). While working, run the one file you changed with the same preload (`node --import ./deploy/test-sandbox/setup.mjs --test src/<dir>/<file>.test.mjs`); CI runs the whole suite through the same preload. The preload gives each test file its own home, temp dir, XDG and `VERA_*` roots and an environment with no tenant, vault or credential variable of yours, and it refuses a connection to anything but loopback (the process exits non-zero). A test file still running after ten minutes names itself, says what holds it open and fails (`VERA_TEST_FILE_LIMIT_MS`): the runner prints files in order, so one that never ends would otherwise stop the report where it is until the job is cancelled. A test never reads the machine it runs on. A test that needs a binary or an engine the machine may lack takes `skip: needs(...)` or `needsBinary(...)` from `deploy/test-sandbox/prerequisites.mjs`: skipped with the reason on your machine, a failure when `CI` is set. Real binaries an opt-in test drives (`CHROME_BIN`, `CHROME_DEVTOOLS_MCP`, `VERA_REAL_OMP`) are the only variables of yours that get through.
- **The fork** (`apps/librechat`): `npm ci`, `npm run build:packages`, `npx eslint .`, `npm run typecheck` and `npm run test:ci` in each workspace are what CI runs on the fork: the `fork` job on a pull request (ESLint on the changed files, the type-check, jest on the related specs), the whole of it every night (`docs/develop/fork.md`, "Continuous integration").
- **`pnpm run eval:det`**: the deterministic eval tier, with the model and the MCP servers replaced by a double (`docs/develop/evals-model-double.md`).
- **`veractl sync --tenant <id>`** without `--write` prints each voice's tool budget against its ceiling; **`veractl doctor --tenant <id>`** is the only check that a running deployment works (see "How the deployment runs").

Rules for a test:

- It checks behaviour that matters to a consumer, not incidental structure, wiring or a string in the source.
- Fixtures are invented: the two fixtures `homebase` and `acme` (`src/tenant/tenant.*.fixture.yaml`) and `examples/tenants/example/` (`example.com` and `example.test` domains). A literal that looks like a key is never committed: build it at run time (`` `gate-head-key-${"g".repeat(36)}` ``).
- A host test never asks for a free port and starts a server on it later: listen on port 0 and read the port the server got (`src/shared/listening-server.fixture.mjs`, `startListeningServer`; `startDeadPort` for a service that is down). A test waits for a process or a state with a bounded wait for the condition, never a fixed sleep.

## Traps

Each of these cost someone time once. They are written as rules; `docs/` has the longer account where one exists.

- **An index built by hand is refused.** `packages/data-schemas/src/methods/documentdb.spec.ts` scans every backend workspace for a raw `createIndex` (a PR of the fork runs it with the other specs that read the sources as text): build one through `utils/retry.ts` (`buildIndexWithRetry`, `createIndexesWithRetry`) and run that spec with the change.
- **`docker compose restart` does not reload `env_file`.** `docker compose up -d` recreates the container and picks the new variables up; `restart` keeps the old environment (three tracker servers once reported `NO-AUTH` with zero tools after an env change).
- **A healthy `[MCP][...] Initialized` banner is not proof a credential resolved.** A server may validate its bearer at `tools/call`, not at `initialize`/`tools/list`, so a missing or wrong header still produces a full tool list in the startup log. `doctor` always performs the real call and reports pass/fail on that response, never on `initialize`.
- **Nothing in `doctor`'s server checks may hold the event loop.** The servers are asked side by side and each call has 10 s from the moment its request is made. The environment check used to run two `docker compose` calls per header-auth server with `spawnSync`, about half a second for the pair: on a tenant of 40 servers that held the loop for 20 to 27 s, the timers of the requests made first fired before their answers were read, and the closing `doctor` of `install.sh` reported the hosted Google accounts and the first servers after them as `initialize: This operation was aborted` while they answered in milliseconds. The check is asynchronous now and asks the head one server at a time (`checkServers`, `makeEnvVarCheck` in `src/cli/lib/doctor.mjs`); `src/cli/doctor-servers.test.mjs` fails when it blocks again.
- **The gws authorization server's fixed paths shadow same-name client routes.** `site.conf.tmpl`'s `{{#if gws}}` block (emitted whenever a tenant declares an `auth.kind: oauth-user` server) proxies `/register` to the AS, which answers a browser GET with a 405 where LibreChat's signup page used to render. Safe on the tenants that run it (an oauth-user tenant is a google-sso tenant; `ALLOW_REGISTRATION=false` already means that page is never shown), and a trap for anyone who turns the profile on for a tenant with email signup open. The paths are not configurable upstream (v1.28.0).
- **A bad skill file freezes the head's catalog, it does not break it.** The deployment-skill loader throws on a duplicate name or invalid frontmatter, and the hot reload then keeps the previous catalog and only logs a warning until the directory changes again (`docker logs vera-librechat | grep deploymentSkills`). The service writes only files the lint passed; a hand edit in the skills repo is the way to hit this. The layout is exactly `<dir>/<name>/SKILL.md`: a nested group directory is ignored without a word. The head reads a list of directories (`DEPLOYMENT_SKILLS_DIR=a:b:c`): a duplicate name inside one directory still freezes the catalog, but a name an earlier directory already has is skipped with a warning in the later one, so the product's trees (listed first) are never shadowed or frozen by a learned skill.
- **An `veractl up` that stops at `sync` leaves the head on the last synced agents, and a new voice broken.** `render` writes each voice's `agent_id` from `<state>/agents.json` (what the last `sync --write` remembered), so a sync that fails after `up -d` recreated the container does not empty every voice; a voice the sync never created still renders `agent_id: ""` and answers "Model spec mismatch" until a sync succeeds. The usual cause is a voice's eager set crossing its ceiling on schema drift alone (a tool's schema grew), or a connector mounted by no voice (Settings refuses that before saving). Run `veractl sync --tenant <id>` (no `--write`) before `up` when a tool's schema may have moved. Raising a ceiling is not the fix: defer a tool behind `tool_search` instead, and leave the ceiling to the tenant's operator.
- **Bumping one package in the fork's lockfile: pin the patched version, do not `npm update` it.** `npm update vite --package-lock-only` moves to the newest version the caret allows (8.3.5 went to 8.4.4, with a new rolldown), not the first patched one. Use `npm install <pkg>@<patched> --package-lock-only --ignore-scripts --workspace=<ws>` and read the lockfile diff for what else moved; that command also rewrites the workspace `package.json` (it dropped a duplicate key once), so review it too.
- **The `pull_request` CI event sometimes does not fire on a first push to a new branch.** Push an empty commit (`git commit --allow-empty -m "..."`) to retrigger it rather than assuming CI is broken.
- **`node --check a b` checks only the first file.** This repo's own `check` script (`package.json`) runs `find src guard connect tools deploy -name '*.mjs' ... | xargs -0 -n1 node --check` for exactly that reason: one invocation per file, never a batch.
- **`guard` is copied alone into the head's image (`/app/browser-guard`, `deploy/overlay/build.mjs`).** The shim and the approval hook run there with no package around them, so an import that leaves the directory is `ERR_MODULE_NOT_FOUND` at start and every browser mount dies, while the unit suite stays green: `veractl up` then stops at `sync` with the browser schemas unreadable. `standalone-mount.test.mjs` copies the directory alone and starts the shim from it; keep anything the container runs importing only relative paths.
- **`Page.printToPDF` answered "not implemented" in older headed Chromes (158 prints), and a Chrome that cannot print must still give a file.** `save_page_pdf_to_workspace` (`guard/workspace-tools.mjs`) therefore tries it and falls back to the page's pictures in a PDF (`guard/image-pdf.mjs`); a fake that always prints would hide that, so `fake-profile.fixture.mjs` has `printable: false`. The shim hands a file's bytes to the workspace service itself and the tool answers with facts only: a change that returns the bytes (or base64) in a result puts the file through the model again (`docs/develop/servers/browser.md`, "Saving a file from a profile into the person's workspace").
- **LibreChat's health endpoint is `/health`, not `/api/health`.** The latter 404s on this build; `doctor` and `up` both poll the real one.
- **The picker crops every avatar to a circle.** Anything outside a 224-of-256 safe radius is cut, which is why the mark generator scales the subject 1.14x to that radius on purpose.
- **A failed client build used to leave `docker build` of the fork green.** The fork's Dockerfile ran `npm run frontend; npm prune ...` (a `;`), so the RUN took the last step's exit code: a `packages/client` parse error shipped the previous local build's assets under a fresh tag (`COPY . .` carries the working tree's gitignored `client/dist`), and a data-schemas tsdown failure (`--isolatedDeclarations`, a missing explicit type) shipped an image with no `client/dist` at all. The Dockerfile is upstream's now, byte for byte, and its `&&` chain fails the image; `deploy/fork/base-image.mjs` checks the built image for a non-empty `client/dist/assets` from outside, and `fork-gate` runs the whole `npm run frontend` when a PR touches `packages/data-schemas` or `packages/data-provider`. Still grep the served chunk for a string you just changed after a base build.
- **Running `src/services/notify/librechat-say.mjs` against a throwaway container still touches live state.** Every path it uses is an env override with a *live* default: `LIBRECHAT_INBOX_URL` (loopback 3080, the real head of the machine) and `LIBRECHAT_PUSH_FILE` (`~/.local/state/librechat-push/subscriptions.json`, the real subscription list). A proof run that only overrides the URL still reads and rewrites the live subscription file, because the sender prunes a subscription the push service reports dead (410/404) on every send. Override both when pointing the client anywhere that is not the live stack.
- **The mock browser suite runs with the tenant layer on, and most of it only at night.** Its `TENANT_ACCESS` (`e2e/playwright.config.mock.ts`) means a shared link is never public and only a listed person can be found or given one, so a spec that shares signs a listed colleague in. Its accounts are made without the first minutes (`TENANT_FIRST_MINUTES: 'false'`), so a spec lands on the chat; `first-minutes.spec.ts` puts its own account in them. The model's copy of each message of the person starts with `[Sent …]`, so the fake model strips it before matching a prompt. A PR runs the smoke list and the specs it edits: a change to sharing, the model's messages or the app's boot can stay green until the nightly.
- **Playwright counts an `opacity: 0` element as visible.** Hide an app that is not ready with `visibility: hidden`, or specs read and click it under whatever covers it.
- **A spec that drops the device's boot copy leaves the app first.** A page still reading writes `boot-copy` back after a `localStorage.removeItem`, and the next load then draws the old config: a message sent in that window went to the stock model and the fresh config reset the chat to `/c/new` (`first-paint.spec.ts`, seen as a URL that never left `new`). Open `/health`, which runs no app, then remove it.
- **The first Chrome a hosted runner starts takes 5 to 10 s, and longer beside the host suite; the next one takes under half a second.** It is the install being read from disk (reading `/opt/google/chrome` beforehand brings the first start to about 1.5 s; Chrome flags change nothing). A test that drives Chrome makes one start to its end in a `before` hook, so that its own deadlines time Chrome (`deploy/browser-container/proxy-flags.test.mjs`).
- **Fork specs in a linked worktree need a node_modules of their own layout.** Symlinking the main checkout's `apps/librechat/node_modules` wholesale makes `@librechat/*` and `librechat-data-provider` resolve to the MAIN checkout's unbuilt packages ("Cannot find module '@librechat/data-schemas'"). Make `node_modules` a real directory of symlinks to main's entries, except `@librechat/*` (relative links to this worktree's `packages/*`) and `librechat-data-provider`, then `npm run build:data-provider`, `build:data-schemas` and `build:client-package` here. `vite build` then still fails at the service worker (ELOOP through the symlink); the bundle compiled by then. Also, an agent's `edit`/`read`/`grep` tools may resolve a RELATIVE path against the main checkout rather than the worktree: use absolute worktree paths.
  - The relative links are written from `apps/librechat/node_modules`: `librechat-data-provider` is `../packages/data-provider` (one level up), while `@librechat/client|data-schemas|api` are `../../packages/*` (from inside `node_modules/@librechat`); a wrong depth shows as "Cannot find module 'librechat-data-provider' from packages/client/dist".
  - Run client specs with `npx jest --coverage=false <files>`: the default coverage pass instruments every file and turns a four-file run into a 100 s timeout. A full multi-suite `npx jest` in `client/` takes over three minutes: start it async and wait once.
  - Also link `client/node_modules` and `api/node_modules` (and any `packages/*/node_modules`) to main's: without `client/node_modules` jest fails on a missing Babel plugin. The main checkout's own `apps/librechat/node_modules` can be stale too (a `tsdown` that is a link into a deleted worktree fails `build:data-provider` with `tsdown: not found`).
  - For a batch of worktrees, run one `npm ci` in a detached worktree at the same commit, build the workspace packages there once, and lay every worktree's `node_modules` out from it, copying its `packages/*/dist`. Never run `npm ci` in a worktree laid out that way: npm writes through a symlinked nested `node_modules` (`client/`, `api/`, `packages/*/`) and empties the shared base's copy, which every other worktree on it resolves through. Run the fork gate's steps in a worktree with an install of its own.
  - Since v0.8.9 the layout also needs `packages/chat` (copy its `dist`, link `packages/chat/node_modules`, and add `@librechat/chat` and `@librechat/channel-gateway` to `node_modules/@librechat` as `../../packages/*`): without them jest says `Could not locate module @librechat/chat`. The base checkout must be on the same upstream as the worktree (a base from before the merge lacks `packages/chat/dist`); lay out from a detached worktree with its own `npm ci` at the current main. A client spec sees a change under `packages/chat/src` only after `npx tsdown` there.
  - In a fork install `@jest/core`, `jest-config` and `jest-runtime` are not hoisted (they sit under `node_modules/jest/node_modules`): a script that needs them resolves `jest/package.json` from the workspace, then `@jest/core` from there, never `require('@jest/core')` directly.
  - `git worktree add ... && cmd &` backgrounds the whole chain, worktree creation included, so the next line races it: create the worktree first, then background only the install.
- **To render one component of the fork without the app, build a throwaway Vite entry inside `apps/librechat/client` (never committed) and import `../src/polyfills/storage` and `../src/polyfills/regeneratorRuntime` first.** Without the second the page stays blank with `regeneratorRuntime is not defined`, which only a `pageerror` listener shows. The entry also needs `initializeI18n()`, `@librechat/client/style.css`, `src/style.css`, the `~` alias and the client's PostCSS config; a Playwright `page.route` can serve the built files and fake the API, so no head and no session are involved. A config of your own for that entry adds `@vitejs/plugin-react`, or the build stops on "JSX syntax is disabled".
- **In that throwaway entry the `regeneratorRuntime` import can still lose to the bundle's order, and a locale other than English loads after the first paint.** Where the page says `regeneratorRuntime is not defined` although the polyfill is imported first, add `regenerator-runtime/runtime`'s text with Playwright's `addInitScript`; change language with `changeLanguageSafely`, never `i18n.changeLanguage`, and wait a few seconds after the text appears.
- **A full `tsc` of `packages/api` or `client` can run out of memory on a small shared box** (Node's 4 GB default). Check the changed files through a temporary `tsconfig` that extends the package's own with `include: []` and `files` naming them (the client also needs `src/**/*.d.ts` in `include`), then delete it; CI runs the whole check.
- **A failed `npm run build` in `apps/librechat/packages/chat` still leaves a usable `dist/*.cjs`, so client specs pass on it while `dist/*.d.ts` is missing.** The build declares types with `--isolatedDeclarations`: an exported component, hook or constant without an explicit type or return type (`forwardRef(...)` assigned to an untyped const, a function returning JSX) fails the `rolldown-plugin-dts` step with `TS9007` or `TS9010`, and `| tail` hides it. Read the whole output once, give every export of the new file an explicit type (`ReactNode`, `ForwardRefExoticComponent<...>`, a `Record<...>`), and rebuild until it prints "Build complete" with no ERROR: a second identical run changes nothing. Client specs resolve `@librechat/chat/components` through `dist`, so rebuild the package after every change to it before running them.
- **A build of a fork package killed half way leaves it without types.** `npm run build:data-provider` is `clean && tsdown && tsc` (the declarations come last, from `tsc`), so a run cut off by a short command timeout or a background deadline leaves `dist/` with JavaScript and no `dist/types`, and `npm run typecheck` in `packages/api` then reports hundreds of unrelated errors such as `has no exported member 'Agents'`. Run a package build in the foreground with a timeout of minutes, and confirm `dist/types` exists before reading a typecheck. A change to `packages/data-provider/src` needs that rebuild before `packages/api` can see it, and the `api/` specs need `npm run build:api` for `@librechat/api` (they load its `dist`).
- **A fork file that other specs load must not read `SystemRoles` (or another enum) from `librechat-data-provider` for a basic check.** Several specs replace that package with a partial mock that has no `SystemRoles`, so `SystemRoles.GUEST` threw "Cannot read properties of undefined" in three unrelated specs (`share`, `skillDeps`, `canAccessSkillResource`) on the `fork` job while the specs one wrote passed. `server/services/guestRole.js` writes the name out and a spec holds it equal to the enum; do the same for a new check in a widely required file, and run `share.spec.js` before pushing.
- **A test against a real container engine asserts only on what it made itself.** The host suite runs its files concurrently on one daemon, so a list by a shared label (`com.vera.sandbox`) holds other files' containers too: ask whether your handle is in it, never whether it is empty, and filter a leftover check by a name of your own. A run of one file alone does not show the failure.
- **A test that listens takes an ephemeral port, never a fixed one.** The host suite runs its files concurrently, and two suites can run on one machine (a CI run, an agent's own `pnpm test`), so a test listens on port 0 and reads the address (`server.address().port`), or, when a child it starts must be told the port before it binds (a fake `chrome-devtools-mcp`, `chrome --remote-debugging-port`), asks `freePort()` in `guard/free-port.fixture.mjs`; a Chrome the test only drives itself takes `--remote-debugging-port=0` and reads the port from `DevToolsActivePort` in its profile (`deploy/browser-container/proxy-flags.test.mjs`); code under test gets the address as an argument or environment variable, never from a production default (the shim's 9391, the 939x debugging range), and a number such as 9391 in a test is only data. A fixed port shows as `EADDRINUSE`, `no reply to tools/call` or `no reply to new_page` in files your change never touched. CI serializes the steps that still bind a fixed host port or own a fixed name (the fork's base image build, the deterministic stack's port, the mock e2e suite's ports, the images workflow's registry login, the Docker-in-Docker proofs) with `flock` on lock files that `.github/workflows/ci.yml` and the other workflows name; a run on the machine of a self-hosted runner takes the same locks the workflows take. A job that waits for a lock counts the wait against its `timeout-minutes`. The host unit suite takes none.
- **Never stop a process by pattern, and run local e2e on ports other than CI's.** `pkill -f` and `killall` match a spec name or a command fragment in other jobs' processes too (a selected spec's name is on every other command line that lists it). Stop only the pids you started. A local e2e run uses ports of its own, not CI's (3394, the 189xx and 190xx set, 19190 and 19191), so that a stray process of one never answers for the other.
- **A fork spec never mocks a module with `{ virtual: true }`, and a hook that boots the server takes `BOOT_TIMEOUT_MS`.** Jest shares one resolver across the spec files of a worker and caches a mock's id per requiring file, so a virtual mock of a module that exists is applied or silently missed depending on which specs shared the worker: the trunk suite failed in a different file on each of five pushes. `docs/develop/fork.md`, "Rules the specs follow", has the rest.
- **A wave of PRs runs on the hosted runners' own capacity.** A PR run is `check`, `fork` and `e2e` (the smoke specs and the ones the PR edited) plus `ci`, each on a VM of its own, so parallel PRs do not wait for one another and need no integration branch to save runner time. The whole fork suites, the image, `boot` and `det` run at night (`docs/develop/fork.md`, "Continuous integration"). Integrate a batch's branches into one branch when the PRs depend on each other (merge, not rebase, so each PR closes as merged). A draft PR runs only the secret scan and the kit checks; marking it ready runs the rest.
- **A secret-shaped literal in a batch branch cannot be fixed on the integration branch.** `secrets` scans the tree and then the PR's commits with `--first-parent`, which reads each merge as one diff: a merged literal still fails the commit scan after a later commit removed it, while the tree scan passes. Amend the branch that introduced it, rebuild the integration branch from `main`, and build fake keys at run time in tests (`` `gate-head-key-${"g".repeat(36)}` ``), which `gitleaks` does not read as a key.
- **LibreChat drops a tool name's prefix when it equals the server's name.** A tool `<server>_<x>` on the server `<server>` is mounted as `<x>_mcp_<server>`. A client match on the full name never fires; match the name as it is stored in a message.
- **A query restored with `updatedAt: 0` counts as never answered.** React Query (v4) sets its `status` back to `loading` for the whole refetch although the data is there, so whatever reads `status` or `isLoading` waits or draws a spinner. Restore with `COPIED_AT` (`client/src/components/Boot/bootCopy.ts`). Seen only by instrumenting a live load: the mock specs passed, the 5 s settle cap hiding it.
- **Signing in as the owner for an end-to-end check needs no password.** Mint a session inside the head with its own `createSession` (a script under `/app/api` that requires `~/db` and `~/models`, removed afterwards) and set `refreshToken` plus `token_provider=librechat` on the head's origin, in the browser tool or over an emulator's devtools socket. One session per browser: a refresh rotates the token, so two browsers sharing one sign each other out, and so does a test script that calls `/api/auth/refresh` itself. The browser tool's recorded requests show the `authorization` header redacted, so a check that needs an authenticated call drives the page's own controls (focus the button, press Enter) instead of calling the API with a copied bearer. The browser tool's tabs share one cookie jar, so two people are tested one after the other, not in two tabs. Delete each minted session by the `_id` the mint returned (`deleteOne({ _id })`), never by user or by time window: a real user's own devices hold sessions of the same user, and a `deleteMany` over a time window signs them out of every device.
- **A locale key that ends in `_one` or `_other` is a plural form to the fork's `Translation.spec.ts`.** It then requires the base key's `_one` and `_other` and no bare base key, so `com_memory_map_theme_other` (meaning "the Other theme") fails the `fork` job while the local i18n parity check passes. Put the word first: `com_memory_map_other_theme`. It cost two red CI runs on 19 December.
- **A `createStorageAtom` (jotai `atomWithStorage` with `getOnInit`) reads localStorage once, when its module loads.** A spec that seeds storage after the import still sees the default; seed it, then load the module inside `jest.isolateModules` (see `client/src/store/autoScroll.spec.ts`). The default is never written back on read, so a key nobody wrote can change its default for everyone who never chose; only a stored value is a choice.
- **A spec that fakes timers must run the timers due now after a query-cache write, and an atom's `onSet` runs after the children's effects.** React Query tells its observers from a zero-delay timer, so with jest's fake clock `client.setQueryData(...)` renders nothing until `jest.advanceTimersByTime(0)` runs inside the `act` (the activity and browser panel specs do it in `step`). And a Recoil atom effect's `onSet` fires after the effects of the components that set it have run: a flag a component resets in an effect is already reset when `onSet` looks, which is why the head's own opening of the browser panel is announced with a counter (`announceAutoPanelChange`, `store/rightPanel.ts`) and not with a second atom the effect reads.
- **A spec that fakes timers and waits for something to fold away (`Reveal`) advances them in several `act` calls.** A fold is a chain (a render, two animation frames, then the end of the movement), and each step schedules the next only after React has committed, so one `advanceTimersByTime`, however long, leaves the element on screen. Advance a few hundred milliseconds in each of four `act` calls.
- **A Settings page is rendered without any server: the built client, and Playwright's `context.route` answering `/api/*`.** It draws the rail only where `/api/config` says `settingsEnabled: true` and `settingsAccess: { read, write }`, an area is `/settings?area=<id>`, and the `state` and `schema` answers come from the real service (`makeSettings` of `src/services/settings/test-support.mjs` on an edited fixture), not from hand-written JSON. On a loaded box the first content takes 20 s or more: wait for a text of the area, never a fixed time.
- **Rendering the head from a worktree: build it, do not run the Vite dev server, and keep one browser per run.** On a loaded machine the dev server serves about 1,500 modules per page and Chrome fails some with `ERR_NETWORK_CHANGED`, so a headless page stays blank or shows "Failed to fetch dynamically imported module". Run `vite build --outDir <scratch>` (the service worker step errors, the bundle is complete) and serve it with a 20-line static server that proxies `/api` to `127.0.0.1:3080`. Every page load calls `/api/auth/refresh`, which rotates the `refreshToken`: a lost response logs the page out, and a second browser reusing the cookie does too. Launch one browser, set the minted cookie once, and re-mint (and delete each extra session by its `_id` afterwards) when a page lands on `/login`.

## Writing here

**Everything written here is in English**: docs, commit messages, config comments, and every
issue, project and milestone. Conversation with a user may happen in another
language; the artifacts do not. The one exception is not an exception to that rule: a voice's
`label` and `description` in `tenant.yaml` render in that tenant's own locale because they are
user-facing strings on a surface read by that tenant's users.
Every identifier stays English regardless: a voice's `id`, every file name, every comment in
this repo. Tools are named after the role, never the person (`tell_owner`, not a tool named
after whoever the owner is): the name is read by every agent in every repo and by any future
clone of this setup.

**No em dashes.** Comma, colon, parentheses.

**Documentation is laid out by reader and checked.** A page goes under the folder of whoever reads it and is listed on that folder's `README.md`. `pnpm run check`
fails when a page names a setting, command, service, route or file the sources no longer have, or links nowhere: fix the page, or, for something gone on purpose, mark it
`<!-- historic -->` (`<!-- external -->` for another program's key or file; `docs/README.md` says what a mark covers).

**The product names no person, box or client.** Product code, fixtures, tests and docs say "the
owner", "the user", "a client tenant", "the box", "Vera"; whatever makes one deployment
different (a name, a domain, a mount, a prompt) comes from the tenant's own directory or from an
install-time setting with a neutral default (`docs/self-host/tenants.md`). The only identities in this repo
are the invented ones in the fixtures and in `examples/tenants/example/` (`example.com` and
`example.test` domains). The same holds for prose: a tool or a config key never carries a person's
name. A real name in an issue's example becomes fixture data: use made-up ones.

**Never print a credential.** A `tenant.yaml` ref names a credential, it never carries the value:
name the path under `<clients dir>/<tenant>/` (`VERA_CLIENTS_DIR`), never read or echo its
content. The same goes for anything matching `*.pat`, `*.token`, `*.secret`, `.env`, `secrets.env`,
and every file under the clients dir.

**A new service listens on `127.0.0.1` and nowhere else** (see "The no-open-port rule"). Do not
restart a shared Hindsight to check a compose change while another session is writing to it: the
memory is shared by everything that uses that installation.

## Landing a change

1. **Start from an issue or say what is wrong.** Open a GitHub issue, or a pull request that states the problem; a maintainer files the tracker card. Work in a branch of your own, in a git worktree of its own when several agents or sessions share a checkout, never on `main`. An agent that works in a worktree gives its file tools absolute paths: a relative path can resolve against the main checkout.
2. **Conventional Commits** (`feat(memory): ...`, `docs(cli): ...`). A commit's scope is one of the `area:*` values in `.github/workflow.json` or one of the few others `commits.scopes` there lists (`fork`, `head`, `design`, `settings`, `tasks`, `escalation`, `multi-user`, `skills`, `integration`, `eval`, `evals`), never invented on the spot; `pr_lint.py` refuses another in a PR title, and a title is under 72 characters. The tracker card, when there is one, is the last line of the message (`LOR-n.`).
3. **Explicit pathspecs on every commit** (`git add <path> <path>`), never a bare `git add -A` or `git commit -a`: a shared checkout can carry another session's uncommitted work.
4. **The PR** uses `.github/PULL_REQUEST_TEMPLATE.md` (rendered from `.github/workflow.json`): What this changes, How I verified it, Anything a reviewer should look at twice, Screenshots. It is written in the first person, names the problem first, says the command you ran and what it said, and never deletes the Screenshots heading, which stays the last section (`pr_lint.py` refuses a heading after it: put anything else, such as what a live proof must check, under "Anything a reviewer should look at twice"): for anything a person could see, show a before and after, and if nothing visible changed say so. Its last line is `Linear: LOR-n.` with the card's id (or `Linear: milestone <name> (LOR-n, LOR-m)`); if you have no card, say so in the PR and a maintainer adds the line, since `pr_lint.py` requires it. Run `python3 .github/kit/bin/pr_lint.py` on the title and body before you open it; a red `pr_lint` step is fixed with `gh pr edit` and `gh run rerun <id> --failed`, no push needed. `docs/develop/agents/pr-creation.md` is this repository's part of the procedure.
5. **Trunk is `main`, landed through a PR**, merged with a merge commit (`gh pr merge <n> --merge --delete-branch`, not `--squash`: history here is merge commits) once the `ci` job is green. Do not merge on red or on pending. No review bot is configured.

**CI's `kit` job checks the workflow kit's copy and the PR's text.** `kit.py check` compares the
kit's files, `.claude/skills/` and the PR template with `.github/kit/manifest.json`, and on a pull
request `pr_lint.py --github` checks the title and body against `.github/workflow.json`. Both need
only `python3`. `python3 .github/kit/bin/preflight` is the kit's local, diff-scoped run of
`.github/preflight.json`; this repo has no such file yet, so it has nothing to run. <!-- external -->

**CI's secret scan scans for secrets**, the first steps of the `check` job. It runs on every pull request (and on a push
to `main`), with a pinned, checksum-verified `gitleaks` over the working tree and over the
commits the PR adds, configured by `.gitleaks.toml`: the default rule set, plus an allowlist that
names only the invented `example.com` and `example.test` values the fixtures and examples
carry. A finding is never allowlisted to make the job pass: remove the value, and if a real one
was committed, rotate it, since the history keeps it.

**The nightly's `boot` step (in the `image` lane) boots the artifact that ships**. `check` (syntax plus the unit
suite) proves nothing about what a browser receives, and the incident `docs/develop/overlay.md`
records is why the rule exists: `index.html.gz` inside the image still decoded to the upstream
`<title>LibreChat</title>` after the overlay stamp had rewritten the plain file beside it, behind a
green health check. So
`boot` renders the two invented fixtures (`homebase` and `acme`, never a real tenant), stamps the overlay brand layer onto the fork's base
image, boots the stack in a throwaway compose project, and requests `/health`, `/`,
`/login`, `/manifest.webmanifest`, both legal pages and `/api/config`, comparing the served
version against the tag the job just built (`tools/ci-boot.mjs`, whose own header
lists every CI substitution it makes and why). The base image is built by the same job (the `image` lane of `nightly.yml`, about three and a half minutes on a hosted runner, `deploy/fork/base-image.mjs`) and refused by `boot` and `det` when its
revision label names another tree. The fork's own checks run in the `fork` and `e2e` jobs of a pull request on what the change touched, and whole every night: every jest spec and every mock Playwright spec, in shards. A failing night opens an issue that names the test (`docs/develop/fork.md`, "Continuous integration").
A release is published without waiting for any suite, and installed only once the nightly run its tag starts (every lane but `install`) is green: `release.yml` publishes it on a `v*` tag, and the nightly's `install` lane proves an install from the registry.

**The nightly's `det` step (in the `image` lane) runs the deterministic eval tier**. `det` boots the same base image with the
model and the MCP servers replaced by `@copilotkit/aimock` (pinned exactly) and drives the
scenarios in `tools/evals/scenarios-det/` through the real approval card, a decline, a
subagent resumed after approval and a policy refusal (`pnpm run eval:det`,
`docs/develop/evals-model-double.md`). A voice's `deny` list and its mount list are enforced at
execution by the fork (a call naming a tool the agent does not hold gets `Tool X not found`,
`docs/develop/fork.md`), so a scenario for that is a plain pass, not a known gap.

**The nightly's `oidc` step (in the `image` lane) proves company sign-in**. `node tools/oidc-proof.mjs` boots the same base image with `auth.kind: oidc` rendered the way an installation renders it (the tenant's `ALLOW_EMAIL_LOGIN`, the template's `ALLOW_EMAIL_LOGIN_OVERRIDE` and the secrets `renderSecrets` writes, `OPENID_SESSION_SECRET` among them), a provider double (`tools/oidc/idp-double.mjs`, node's own modules, https with a certificate made for the run) as a sidecar of the head, and signs people in through the head's real OpenID strategy: the owner and a listed person in, an address the roster does not list refused with the roster's message, an outside and an unverified one with the generic message, access ended by the owner (before and after a first sign-in) refused, the provider changing a person's address, and the sync account's password. `--break session-secret` and `--break password-override` damage the render the way the card named them and must make the proof fail (`docs/administer/sign-in.md`, "Proving it").

**Changing a tenant.** A tenant is its own repository (the operator's tenants repository, cloned
under the tenants root, `docs/self-host/tenants.md`), so a change to one is an ordinary commit and push
there, reviewed however that repository is reviewed; this repository carries no pointer to it,
so there is nothing to bump here. A change that needs both (a new tenant field and the tenant
using it) lands the schema change here first, in a PR with the invented fixtures proving it.
