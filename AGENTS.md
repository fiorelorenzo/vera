# AGENTS.md

Orientation for any contributor and any coding agent (Claude Code, Codex, Cursor, omp or another) working in this repository. It says what Vera is, how the repository is laid out, how a deployment runs, the rules that hold the architecture in place, and how to test and land a change. `CLAUDE.md` imports this file and adds nothing but Claude Code specifics. A fact here that stops being true belongs to whoever changes it: delete the stale sentence, do not soften it into a maybe.

Naming: the product is Vera. Its admin CLI is `veractl` (the machine client is `vera`), its environment variables start with `VERA_` and its images, services and paths are named `vera-*`. `LOR-n` references are the maintainers' tracker ids, kept because commit messages and docs cite them; a contributor can ignore them.

## Five answers first

A reader with only this repo should be able to answer all five without opening a shell:

1. **Which command deploys tenant X?** `node src/cli/bin/veractl.mjs up --tenant <id>`.
2. **Where does a credential live?** Never in this repo. `tenant.yaml`'s `credentials:` map
   holds a NAME; the value is a file under `<clients dir>/<tenant>/<name>` on the machine that
   runs it (`VERA_CLIENTS_DIR`, default `~/.config/vera/credentials`): a bare value, or, when it was
   typed in the head's Settings area, encrypted (`src/secrets/vault.mjs`, key in `<config home>/vault.key`; an envelope names its key, `veractl vault rekey` moves every secret to a new one, and `<state>/settings/secret-index.sealed` lists everything the installation holds). A key
   a paired machine reads is named in `secrets:` (a typed entry, personal or shared by role: a credential or a sealed file of its own, with its grants, `src/secrets/secret-schema.mjs`) and
   comes back only as a short-lived lease from the secrets broker (`src/services/secrets-broker`, `docs/servers/secrets-broker.md`), audited, through the head's `secrets` routes for a machine and the run channel for a run.
3. **How does a voice get a tool?** `tenant.yaml`'s `voices[].servers` names which of the
   tenant's `servers:` that voice mounts; `deny`/`keep` narrow it per server, `eager` decides
   whether a mounted tool arrives with its schema loaded or waits behind `tool_search`.
4. **What does `doctor` prove?** Not that a server's handshake succeeded: a healthy
   `[MCP][...] Initialized` banner proves nothing. It proves a real `tools/call`
   against every header-auth server that declares a healthcheck, the head's public hostname
   answering 200, and every compose service the tenant's features enable running and healthy.
5. **Where is a design decision recorded?** A paragraph in `docs/decisions.md`, under its surface, stating the decision and its reason. An artifact or a rendered sheet is evidence for it, never the source of truth.

## What this repo is

Vera is one product serving several tenants. A tenant is a person or a team with its
own persona, one or more **voices** (agents bound to one identity, with that identity's tools
and nothing else), its own domain, its own credentials, and, where it turns the feature on, its
own assignments to coding agents. The product itself knows no person and no client:
everything that makes one deployment different from another is a file in that tenant's
directory (`<tenants root>/<id>/tenant.yaml`), and this repo's code is what turns that file into a
running deployment. The tenants are not in this repository: they are a separate private
repository the operator keeps, cloned under the tenants root (`VERA_TENANTS_ROOT`, default
`~/.config/vera/tenants`), and `docs/tenants.md` has the install-time settings and what the CLI says when a tenant is missing. `examples/tenants/example/` is a
complete invented tenant to read or copy.

The layers, each replaceable without touching the others:

1. **Head**: LibreChat (MIT, `docs/fork.md`), one container per tenant, a PWA on the phone.
2. **Voices**: the tenant's agents in the picker, each with its own prompt, avatar and mounted
   tool subset (`tenant.yaml`'s `voices[]`).
3. **Brain**: the model, reached through the provider the tenant declares (`models.providers[]`): an API key, or
   the subscription proxy, where each person spends their own Claude or ChatGPT plan (`docs/servers/subscription-proxy.md`).
4. **MCP servers**: the tenant's own tool surface (`tenant.yaml`'s `servers[]`), each with its
   own transport, auth and identity.
5. **Memory**: Hindsight, self-hosted, one archive per person plus one group archive per
   installation, bound by the memory gate, never by trust.
6. **Dispatch**: a script, not an agent, that turns a Linear issue (`dispatch_issue`) or a
   one-line description (`dispatch_repo_task`) into an assignment for a coding agent (omp, the only one, over its RPC protocol), done in its own git worktree by a detached supervisor, and a research
   question (`dispatch_research`) into a report omp writes from the web, in a scratch directory.
   Words: a person and a voice say "assignment" (it: "incarico") for the work and "agent" (it: "agente") for
   who does it; "run", "worker" and "dispatch" stay internal (`docs/servers/dispatch.md`, "Words").
7. **Escalation**: the channel an agent uses to ask a human back (a gate pushed to the owner's phone by
   Vera, or a `worker-ask` question), all kept in a gate store the escalation service owns, and
   the service behind a mutating browser call's question, which is asked in the chat, not on the
   phone.
   Linear is never a channel: nothing writes there as an app, and nothing there starts
   or resumes work.
8. **Agents and browsers**: `features.dispatch` runs each coding agent, and `features.browser` each client voice's Chrome, in a container of the
   product's own images; the gates live in a store the escalation service owns. No orchestrator app sits under any of it.

## Layout

```
packages/
  core/           tenant schema + loader, the agent sync (voices, mounts, eager sets,
                  ceilings), tool costing, brand rendering
  cli/            the `veractl` binary: render, sync, doctor, up
  omp-rpc/        a small client for omp's RPC protocol (`omp --mode rpc`, v2) over stdio (it replaced the ACP client):
                  what a dispatch run needs and nothing else (ready and protocol negotiation, open_session, set_event_filter,
                  prompt with its prompt_result, abort, extension dialogs), and the scripted fake omp the tests drive
  harness/        what the browser and the run share and neither owns: the typed run-event log (`run-events.mjs`), cookie injection, page close, the session reader
  harness-container/ a client voice's Chrome and chrome-devtools-mcp in a hardened container of its own (docs/servers/browser-container.md); `for-tenant.mjs` builds one tenant's
                  profiles (every call answers `NotEnabled` when `features.browser` is off); image under `deploy/browser-container/`
  harness-local/  what `features.dispatch` runs: `gate-broker.mjs` (a file-backed store the escalation service owns, no orchestrator behind it),
                  `tenant-runner.mjs` (a tenant's worker runner and the environment its agents are given), `budget-guard.mjs` and the worker runner, which starts each
                  coding agent as `docker run` of the worker image (`agent-container.mjs`, `agent-stage.mjs`; `docs/servers/dispatch.md`); what omp is configured with in a run is `dispatch.agent` of the tenant file, turned into the run's `config.yml` by `omp-config.mjs`.
                  Every call to `omp` lives here; the host's own PATH and `~/.omp` are never read
  dispatch-mcp/   MCP server that gives coding agents their assignments and reads them back
  escalation/     pushes an agent's question (or a handoff, or a password request) to the phone through
                  Vera and takes the answer inside the app (question cards, the browser panel's screen); holds the browser gate's
                  decision, whose question is asked in the chat (`preflight`, `chat-decision`)
                  and pushes a new artifact once (`artifacts-watch.mjs`, `features.artifacts`)
                  and serves the browser handoff tools (`request_handoff`, `end_handoff`, `list_browser_profiles`) to a voice's `escalation` server, a browser mount's `--handoff-tools`,
                  the panel's "take control" and a connected machine's relay (`handoff-mcp.mjs`; the dispatch service still answers the same tools until LOR-1257)
  browser-guard/  the stdio shim and the profile broker in front of Chrome, and the live reader behind
                  the head's browser panel (`live-server.mjs`; `features.browserPanel`, off by default,
                  docs/servers/browser.md)
  memory/         Hindsight compose, the memory defenses and the memory gate (`gate.mjs`, run tokens, the
                  key every agent reaches Hindsight through); Hindsight
                  is a service of the install (`hindsight-compose.mjs`: its
                  address, its env file; `banks.mjs`: the installer's two archives, docs/servers/hindsight.md)
  openwa/         OpenWA, the WhatsApp gateway behind a person's own `openwa` server (the install runs it itself, one
                  `hosted: { kind: openwa }` server and one session per person, docs/install.md)
  telegram/       telegram-mcp behind a bearer gate, each person's Telegram account behind their own
                  `telegram` server: `accounts.py` (the supervisor, one process a person started on the first call, with `lazyproxy.py`), `pair.py` and `unlink.py` (Connections signs an account in and out with them) (docs/servers/telegram.md)
  gws/            what runs inside the Google Workspace image for the accounts an install hosts: the supervisor
                  (`accounts.py`), the account-pinning guard (`guard.py`) and the container's healthcheck; docs/servers/gws.md
  broker/         the secrets broker (the `secrets-broker` compose service, on `features.settings`): the one reader of a machine key's value, which it hands out only as a lease bound to a run,
                  a paired machine or a sandbox job, bounded in time and revocable; a run uses one through `vera-lease` (`deploy/lease`, in the worker and the sandbox images), with no value in its environment
                  (docs/servers/secrets-broker.md)
  settings/       the Settings service (the `settings` compose service, `features.settings`): the
                  git-backed history of a tenant's configuration, the validated, capability-checked, audited change an admin
                  makes from the head, its apply plan (the same steps as `veractl up`) and the vault-written credentials;
                  the head never writes a host file (docs/servers/settings.md). A Google account is added
                  from the connector catalog (`google-accounts.mjs`: its client file through the vault, its sign-in on a browser's screen, docs/servers/gws.md)
  connect/        the client a person's machine runs to stay in step with their skills, rules, memory and connectors: `vera.mjs`, `connect.sh`; since 1.2.0 it also installs three generic hooks (sources in `hooks/`,
                  embedded in `vera.mjs` by `embed-hooks.mjs`) and runs the browser door for the person's Vera browsers; since 1.3.0 it writes the person's Vera connectors into the agents under their Vera names;
                  plain Node, no dependencies; served by the head at `/connect.sh` and `/connect/vera.mjs` (docs/head/machines.md, "Machines: the client")
  skills/         the self-learning skills loop: the git-backed skill store with its
                  lint gate and scope rules, the reflection loop, the owner's chat tools and the
                  service that runs them (docs/skills.md)
  routine-notify/ polls the head's scheduled chats and pushes what they did to the phone; `features.routineNotify`, off by default, docs/scheduling.md
  artifacts/      the artifacts service: the one writer of the artifacts directory, an HTTP API
                  and an MCP server over it, used by the head, the chat voice, any coding agent and a command-line
                  client; `features.artifacts`, off by default,
                  docs/servers/artifacts.md
  watch-mcp/      MCP server that watches a URL or price and alerts once per change;
                  `features.watch`, off by default, docs/servers/watch.md
  pages-mcp/      MCP server that saves drafts and documents with version-checked writes: a stale `baseRevision` is refused, never merged over;
                  `features.pages`, off by default, docs/servers/pages.md
skills/           the product's own skills, three trees by audience: `shared` (the head's voices and the
                  dispatched workers), `head` (the head only), `worker` (dispatched workers only); one lint
                  (`src/services/skills/lint-trees.mjs`, run by `pnpm run check`); docs/skills.md
deploy/
  compose/        compose.yml (parametric) and the LibreChat config template
  overlay/        brand assets stamped onto the fork image, per tenant
  install/        the installer (`install.sh`), the services and worker images' Dockerfile and the install proofs
  browser-container/ the browser container's image
  fork/           for `apps/librechat`: `upstream.json` (the upstream release the fork is on), `dropped-paths.txt`
                  (what of upstream's tree this repo does not carry), `sync.mjs` (take an upstream release or
                  fix in, the base rebuilt from the record), `base-image.mjs` (the
                  base image, labelled with the source tree) and `base-tag.mjs` (its tag)
  pins/           `manifest.json`, the one list of every pinned tool (where it is pinned, where its newest release is
                  found, how its checksum or digest is computed) and `bump.mjs`, which a person runs by hand
                  when preparing a release to open one pull request per tool that is behind (`docs/install.md`, "Pins")
apps/librechat    the LibreChat fork, plain files, no upstream history; outside the pnpm workspace
examples/         `tenants/example/`, a complete invented tenant directory (`tenant.yaml`, `prompts/`,
                  `legal/`, brand assets); the real tenants live outside this repository (see
                  "What this repo is")
docs/             architecture, fork, tenants, cli, overlay, design, servers/*,
                  write-approval-gate
```

**`apps/librechat` is the LibreChat fork as a plain directory of this repo, without upstream's history**
(it used to be a submodule of a separate fork repository). It is outside the
pnpm workspace, since the fork has its own npm lockfile and build,
and a change to it lands in the same PR as the change that needs it. Upstream comes in with
`node deploy/fork/sync.mjs` (`docs/fork.md`). It is most of the source of this repo, plus its `node_modules` where installed, so scope a recursive grep to
`packages`, `deploy` or `docs` instead of the repo root.
`dispatch.mjs` asks `workerRunnerFor(tenant)` for its worktrees and workers, `browser-guard/profile-broker.mjs` asks `browserLifecycleFor(tenant)` for its `list`/`up`,
`escalation/*` asks the gate store and the browser profiles for the gate and the handoff, and `src/services/budget-guard/budget-guard.mjs` measures the windows itself. omp is
the one coding agent: nothing outside `src/agents` shells out to it. The places that name it are `src/tenant/capabilities.mjs` (the agent list) and its messages
(see "Reaching the box's own tools" below and `docs/architecture.md`'s couplings table).

## How the deployment runs

`veractl render all --tenant <id>` writes `~/.local/state/vera/<id>/{librechat.yaml,
librechat.env, secrets.env (0600), compose.env, agents.json, caddy/, svc/}` plus
`<tenantDir>/build/avatars`, always outside a git checkout. `deploy/compose/compose.yml` is
parametric (`name: vera`, `VERA_STATE`, `VERA_DATA`, `VERA_REPO`,
`VERA_PUSH_STATE`, `LIBRECHAT_IMAGE`, `TENANT_DOMAIN`) and runs with `--project-directory <state>
--env-file <state>/compose.env`; `compose.env` turns on one Compose profile per service the tenant's features run. There is one way to run, the compose
installation (`docs/install.md`): every service of the product is a service of that project, a proxy of its own terminates TLS, and the data stays under
the installation's root. There is no hand-made host layout, no `systemd` unit and no `cloudflared` on the host.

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
`apps/librechat` of this checkout, which labels it with that directory's tree hash (`docs/fork.md`).
Upstream comes in by merge with `deploy/fork/sync.mjs` (`docs/fork.md`, "Taking in upstream"): no
ceiling, no trailers. With
`--platform`/`--push` the same overlay build goes through buildx for both arches and publishes
to `<registry>/vera-<tenant>` (the install's `VERA_REGISTRY` setting), recording the registry ref instead of the local
one; that publishing (`docs/overlay.md`, `.github/workflows/release.yml`) never touches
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
head may be what is down). It leaves `<state>/self-monitor/state.json`, which Settings shows at the top of Features (`docs/install.md`, "The installation tells you when a part stops working").

### Delegation has three entrances, one cap

The dispatch server no longer lists the tools below to a voice (LOR-1258: Vera takes coding out; the service itself goes in later cards): a tenant file that still names them loads, and the loader drops each name with a logged line (`src/tenant/assignment-tools.mjs`). What follows is how the service works until it is removed.

`dispatch_issue` carries a Linear issue to a PR with green CI, which a person merges: asking for it from Vera is the consent,
and nothing on the Linear side (a label, a comment, a mention) ever starts or resumes a run
(the `agent`-label pickup loop and the comment-reply inbox are retired). A worker writes
to Linear as the owner, with the owner's own key. `dispatch_repo_task` takes a repo the tenant offers (`list_repos`) plus a sentence
and opens a PR that never merges on its own; an ad-hoc task has no card, so its final message
is the whole answer. `dispatch_research` takes a question and answers with a report: a coding agent that searches the web and reads the pages
in a scratch directory it alone writes in (no repo, no PR, a permission policy that only allows or denies, never asks),
whose final message is the report; the scratch directory goes with the run, the report stays in its event log (`docs/servers/dispatch.md`, "Research runs"). All three reserve through the same `flock`, share one cap of live runs (`dispatch.maxLiveRuns`, two by default), and are a script, not an agent: querying Linear, filtering, resolving the
repo and moving state is mechanical work a model gets intermittently wrong, so judgement stays
inside the worker. omp is the one coding agent; dispatch refuses a reservation when it is not ready for the person (the worker image is in place and the person holds a usable account of the subscription pool or a key), `docs/servers/dispatch.md`, "Workers over omp's RPC protocol, in plain worktrees". `list_repos` is the read that tells `chat` which repos exist and what each
one already does, so a job a repo already automates is matched by name before a browser or
a credential is asked for; it is deferred behind `tool_search`, and `chat.md` names it.
The three worker contracts are `src/services/dispatch/dispatch-issue-prompt.md`,
`dispatch-task-prompt.md` and `dispatch-research-prompt.md`. A finished run's worktree (a research run's scratch directory) is removed by
`src/services/reap/reap.mjs`, the moment the worker ends and again every hour (the `reap` service of the compose project), which only cleans up and
never starts anything; an issue run is kept until its issue is Done with a merged PR.
A coding agent's container is given no address of the host (a host firewall such as UFW may drop them): it mounts only the agents' directory of Unix sockets, read-only (`<root>/run/sockets/agents/`; Hindsight's model relay has `<root>/run/sockets/memory/`, reached through the `hindsight-relay` container), and `src/agents/agent-entry.mjs` forwards `127.0.0.1:8319`, `8333` and `8335` in the container to the run channel, the memory gate and the model relay (`docs/servers/dispatch.md`, "What a worker sees: a container of its own"). Its security options are exactly `no-new-privileges`, a seccomp profile of the repository (Docker's default plus the namespace calls bubblewrap needs, `src/agents/agent-seccomp.json`) and `apparmor=unconfined`, which the agents guard allows and no other set: Codex builds its own sandbox in there, and runs in codex-acp's `workspace-write` mode so that every approval it asks reaches the supervisor (`docs/servers/dispatch.md`, "What a worker sees: a container of its own").

### A worker can ask back

Two channels, not interchangeable: a **gate** (a named-option choice: `worker-ask --gate`, or an
a tool call omp's permission gate puts to the supervisor, which the supervisor turns into one through `GateBroker.create`) and
`worker-ask`/`answer_run` (the question sits on the run record, not a socket, so a restart of
Vera or the container never loses it; `list_runs` shows it as `waitingOn`, and `chat`
carries it into the conversation). A gate is a file in the gate store
(`~/.local/state/agent-escalation/gates/`, `src/services/escalation/gate-store.mjs`): written once
under a fresh id, answered by one exclusive create of its `.resolved.json`, so two processes
racing to answer it cannot both win and a restart loses nothing. It carries the `runId` of the
dispatch run it blocks (null for the service's own handoff and password requests) and a `kind`
(`gate`, `handoff` or `password`) its creator sets, never read from the question's text. A gate
reaches the phone through the escalation service: `src/services/escalation/server.mjs` lists the
pending gates every few seconds and delivers each one (`gate-routing.mjs`: to the dispatch run
named by its `runId`, or as the service's own). The run keeps the gate on its own record (id,
options, kind), and `waitingOn` says what it waits on. The owner answers in the head, for every tenant (there is no switch and no decision page). A gate the run's task panel can answer is pushed with no link and opens
`/c/<conversation>?task=<run>`, where the panel answers a question, a gate or a screen handoff by their tap, through
the head's own routes, the dispatch server's `/head` surface and the escalation service's `/head/gate` (a URL and a key
the model does not have). Any other gate (no run, or one the panel cannot answer) is a push that opens a question card
in the head (`/c/new?ask=<gateId>`); a choice or a question in words of a run with no conversation (started from the
dispatch service) is one of these, and `worker-ask` of such a run opens a gate even without `--gate`, since no chat
carries a question that sits only on the record, and a password request opens a card where it is typed in one step
(`/c/new?browser=<profile>&ask=<gateId>`); the answer resolves the gate with `gateBroker.resolve()`. The owner answers
once (one claim set for the panel and the cards), the chat voice's model is not on the path, and a link never enters a
run record or a conversation the model reads, which is what keeps a page the model visits from approving
its own action. That holds against the chat voice. It does not hold against a dispatch worker that is not sandboxed, a model
running as the same user, which can read the dispatch bearer and the `0600` gate key and so call `/head`
and `/head/gate` (it could already write a gate's answer file and
answer through `/mcp`): like `request_secret`'s, the claim is about the chat voice and a page, not about
another process of the same uid. Both channels fail closed: an unreachable escalation service, a failing gate broker
call, a poll timeout, or an ambiguous resolution all refuse rather than assume yes. A gate nobody
answers is closed as `expired` after `gates.pendingTtlHours` (48 by default) and an answered one is
deleted after `gates.resolvedTtlDays` (7), both tenant settings; a gate whose run has ended is closed
at once (`docs/servers/dispatch.md`, "Answering a worker from the head").

### A screen handoff is shown inside the head

A handoff (`request_handoff`, a dispatched worker's `worker-handoff`, or the browser panel's "Take control") hands a Chrome profile's
screen to the owner. There is no link to it: nothing is minted, pushed, logged or returned to a model. The browser containers start a
websockify on `127.0.0.1:609<slot>` (`CHROME_PROFILES_HANDOFF_LOOPBACK`) and the handoff record keeps only that port; the escalation
service's loopback `/head/screen/*` (`src/services/escalation/screen-route.mjs`, the head's key and the person's signed identity,
`browser.use`, the handoff and the profile both theirs) is the one client of it, and the head bridges it to the page over a
same-origin WebSocket opened with a 20-second single-use ticket (`apps/librechat/api/server/routes/tenantScreen.js`) into the
browser panel's `ScreenView`. The push a handoff raises carries only an in-app path (`?browser=<profile>&control=1`). A closed handoff
cuts the socket within two seconds. `docs/servers/dispatch.md`, "The screen is shown inside the head".

### Vera learns from its own conversations

`src/services/skills` is one service per tenant (`skills` service, gated by
`features.skills`) that owns a git working copy of skills (the private repo the tenant's `skills.repo` names, pushed after every
change): each person's **library** (`people/<key>/skills/<name>/SKILL.md`, plus their always-on rules) and the team's skills (`team/`).
The head reads those directories read-only as hot-reloaded deployment skills, each library for its person alone (a fork patch,
`docs/head/skills.md`), so writing a file deploys it. After a conversation goes quiet and clears a mechanical bar, a reflection pass reads it
and creates, edits or deletes skills of the voice that had it **in the library of the person whose conversation it was**, with **no approval by
design**: the lint gate, per-person and per-voice scope (a skill names its voices in its own frontmatter), a library cap, a daily change budget and a
commit per change with an undo are what bound it. The person manages it from the `chat` voice, and every tool call acts as the person
the head signed in (`x-vera-identity`, audience `skills`): `list_skills`, `skill_usage`, `get_skill`, `skill_history` and
`reflect_now` read; `write_skill`, `edit_skill` and `delete_skill` change the person's own skills for the voice of the conversation;
`manage_voice_skill` (audience, revert) is the one tool that changes who gets a skill, and it is in `approval.ask`, because `chat` also
reads the web and mail. Widening a skill's audience is the person's call alone and the learner is never given it. At its start the
service moves what was written before the libraries (the learned top level, the head's personal skills, the tenant's two prompt files) into
them, once (`docs/skills.md`, "Each person's library"). `docs/skills.md` has the whole account.

**The product's own skills are a separate thing**: `skills/shared`, `skills/head` and
`skills/worker` in this repo, linted by one gate and neutral (no person, client or path of one
installation: those live in the tenant or in a person's own library). The head
mounts `shared` and `head` read-only at `/skills-product` and lists them in `DEPLOYMENT_SKILLS_DIR`
before the team's `/skills/team`, so a commit to a product skill reaches the next message; a dispatched
worker gets `shared` and `worker` in the form omp reads (`src/agents/worker-skills.mjs`).
A library or team skill can never reuse a product name.

**The team's skills and personal skills.** An administrator writes skills for everyone from the Settings
area's Skills area: they live in `team/<name>/SKILL.md` of the skills repo the skills service owns, are written only through that
service's HTTP API (`src/services/skills/team-http.mjs`, `settings.write`, signed identity), pass the same lint and commit with
an undo, and the head lists `/skills/team` in `DEPLOYMENT_SKILLS_DIR`, so every person and voice gets them.
A role may let its people write **personal skills** on the head's own skills page with `skills.create` (off for members by default); in a
tenant of this product the page writes the person's library through the service's `/v1/library/` routes, and such a skill is
resolved and readable by its author alone and is never shared. `docs/skills.md`, `docs/multi-user.md`.

## Reaching the box's own tools

Every call that names `docker`, `git worktree` or `omp` lives in `src/agents` or `src/browsers`, and a caller reaches it through the
one constructor of its tenant, never by naming the tool itself:

- `workerRunnerFor(tenant)` (`src/agents/tenant-runner.mjs`) holds what dispatch needs: `git worktree` create and remove, the repo's setup command, the repo list,
  Linear issue/status/comment through Linear's API, and `startWorker`, which starts the detached supervisor that speaks omp's RPC protocol to the agent. It is built from the tenant's
  `dispatch:` block and `containerHarness.workerEnv`. What a worker did is the typed event log `src/agents/run-events.mjs` describes, not text; `docs/servers/dispatch.md`,
  "Workers over omp's RPC protocol", has the whole account and the permission policy.
- `browserProfilesFor(tenant)` and `browserLifecycleFor(tenant)` (`src/browsers/for-tenant.mjs`) give the browser broker, the handoff, Settings and the live reader a
  tenant's browser profiles. A tenant with `features.browser` off has none, and each call answers `NotEnabled` (`src/shared/not-enabled.mjs`): a caller MUST check the result's
  `enabled` field.
- The gate store is `src/services/escalation/gate-store.mjs` (create, list, resolve, keyed by dispatch run id or by `kind`), which `src/services/escalation/served.mjs` hands to the
  escalation service; a gate is keyed by the run it blocks, and there is no run, task or worktree bookkeeping beside it.
- A model call (`translate`, `complete`) goes over HTTP with the tenant's key to the provider that carries the model (`src/providers/provider-gateway.mjs`, `provider-client.mjs`):
  `anthropic` (at its `baseURL` when it has one), `openai`, `google` or `openai-compatible`, or a plan through the subscription proxy. No vendor CLI is involved.

A check such as `grep -rn "harness-local" src/services/escalation` shows the import path that reaches the store; read it for what it proves: no CLI shellout and no vendor argv left in the caller.
There is no `harness` field in a tenant file: what an installation runs is `features.dispatch` and `features.browser`, and a tenant file that names `harness` does not load. Do not add a second
way to reach these tools in a caller.

## Installing on a machine with only Docker

The install needs nothing but Docker (`docs/install.md`): `deploy/install/install.sh`
gets the two images (`deploy/install/Dockerfile`, targets `services` and `worker`) and runs `veractl install` (`src/install`) in a
container, which scaffolds the tenant, makes the credentials, builds the head image, creates the first admin and runs `veractl up`. Every
service is a compose service of `deploy/compose/compose.yml` (profile = service name) running `src/install/run-service.mjs`,
whose command and environment come from `service-spec.mjs`; a test fails when `compose.yml` and that table disagree, so a new service is
added in both. The browser broker reaches Docker only through `docker-guard` (`src/install/docker-guard.mjs`): a change to what the
browser broker asks the daemon for is a change to the guard's policy and its fixture. `veractl backup` and `veractl restore` (`src/install/backup`, `docs/install.md`, "Backup and restore") write and restore the whole of such an installation as one encrypted file
whose key is the owner's, never beside it: a new part of an installation's state is a new entry in `src/install/backup/sources.mjs` and a place for it in `restore.mjs`'s `treeTarget`, and a
row in `docs/architecture.md`'s table of what is lost without what. The Settings area's Backup (owner only) runs the same code from `src/services/settings/backups.mjs`.

A coding agent works on a repository through the installation's **one GitHub App**: an administrator makes it from Settings, Connections, Repositories (GitHub's manifest flow, the app public so an organisation can install it) and each person, an administrator included, connects their own GitHub account to it from their own Connections page, Repositories (the administrator's area does not show anyone's own link). The Settings service (`src/services/settings/github.mjs`) is the only holder of the app's private key and client secret and of every person's access and refresh tokens, all sealed by the vault under `<state>/settings/github`, never in the tenant file, an answer, the audit trail, a log, the head, a model or an agent's container. A run on a repository of `dispatch.repos` is reserved only when the app is installed there AND the person's own GitHub says they can push to it (`POST /v1/github/access`; the refusal says what to do); its agent is given a key to its own run channel, never a token that can write: its git is pointed at the channel (`/worker/<id>/git/...`, `src/services/dispatch/git-bridge.mjs`), which forwards a fetch and a push with an installation token narrowed to that one repository (renewed before it expires, so a run longer than an hour keeps pushing) after checking that a push names the run's own branch and nothing else, whatever script, alias or `git -c` made it, and the `gh` wrapper of the worker image asks `GET /worker/<id>/github-token`, which answers with a read-only token; and the pull request is opened by the dispatch service through the run's `open_pull_request` tool with the person's own user token, so the person is its author (`src/services/dispatch/run-github.mjs`, `src/tenant/github-settings.mjs`, `docs/servers/settings.md`, "The GitHub App"). The clone and fetch of the installation's repository folder use a read-only installation token. The earlier token connection (`dispatch.github`, `CONN_GITHUB`) and per-repository keys are gone: a tenant file that names either does not load.

`veractl version`, `update` and `rollback` (`src/install/update`, `docs/install.md`, "Updating, rolling back and the version") put a release (a version and its images by digest, published as `<registry>/vera-release:<version>`) in place with the head answering the whole time: on this profile 3080 is the door (`head-switch`, a Caddy), the head listens on 3081 and an update starts the next one beside it on 3082 (`api-next`), proves it, moves the door, runs `doctor` and only then lets the old head go; a failed check puts everything back (`plan.mjs` is the order and what undoes each step, `run.mjs` the only file that touches the machine). A migration only adds (`migrations.mjs`); a release that changes the embedding model Hindsight is rendered with re-embeds its vectors in the `data` step, with Hindsight stopped and its volume copied aside (`reembed.mjs`, `docs/servers/hindsight.md`, "Embeddings and ranking"), since a migration never stops a service. The Settings area's Updates starts the updater through one container shape its Docker guard accepts (`update/helper.mjs`). Never pull or run an image of a release by a tag.

Every server a compose install's tenant mounts runs from the install itself (`docs/install.md`, "Servers the install hosts"): the
head's image carries `/app/browser-guard` and `/app/mcp` (the database connector), a server entry with `hosted: { kind }` is a container of the
compose project (`gws-accounts`, `openwa`, `telegram-mcp` + `telegram-gate`, in `service-spec.mjs` as `HOSTED_CONTAINERS`, which a test keeps
equal to `compose.yml`), and `veractl doctor` fails, naming the server, one that names a host port or a path outside the install
(`src/tenant/install-reach.mjs`).

## Who reaches what

A tenant's `voices[]` are its agents, and each voice's `servers` list names which of the tenant's
top-level `servers:` it mounts (a voice reaches a server only by naming it), then `deny`/`keep`
narrow which of that server's tools it actually gets. A server appears in the top-level `servers:` once. A tenant of the personal shape has a `chat`
voice that carries the memory, the dispatch tools and the owner's own accounts, and may spawn its
client voices as named subagents, never itself (`allowSelf: false`; WhatsApp is the `openwa` server, `docs/servers/openwa.md`, not a browser tab); each client voice carries its
own accounts, tracker, browser profile and nothing of anyone else's. Isolation
is the mount, not who owns the credential behind it, and the mount holds at execution too (the
fork refuses a call naming a tool the agent does not hold, `docs/head/approvals.md`). The `homebase` and
`acme` fixtures (`packages/core/tenant.*.fixture.yaml`) are the two shapes worked out, and
`docs/tenants.md` is where the schema and the per-shape rules live; the generic server kinds
(`docs/servers/tracker.md`, `browser-profile.md`, `handoff.md` (a flag of a browser mount), `shared-key-readonly.md`,
`per-user-server.md`, `database.md`) say how each kind of mount is built and what it may not do.

**A login wall is a handoff the voice makes itself.** `request_handoff` hands
one Chrome profile's screen to the owner and returns the link; `end_handoff` closes it when they
write that they are done. `chat` gets them from `dispatch` and may name any profile it drives; a
client voice gets them from its own browser mount, which carries `--handoff-tools` and asks the same
process at `/handoff/<profile>`, where the profile is the mount's own (`docs/servers/handoff.md`). The gate behind the phone
notification is pushed by the escalation service like every other gate (see "A worker can ask
back"); a gate it cannot deliver for over a minute (no push subscription, every device refusing)
is what `doctor`'s `escalation-gates` row reports. `docs/servers/dispatch.md` has the
mechanics.
A bot challenge (Cloudflare, reCAPTCHA, hCaptcha, Turnstile, in English or Italian) is the one wall
the voice does not have to recognise: `browser-guard/mcp-shim.mjs` detects it in the result of a
read tool and asks for the handoff itself (`docs/servers/browser.md`).
A password does not need a handoff at all: `request_secret` and `fill_secret` (two tools the shim
adds to the browser's own) have the person type just that field on their phone, outside the chat,
and fill it into the page from the escalation service's memory, so the model is never handed the
value through the tools, the transcript or a log (off by default: a mount enables it with `--secret-tools`
before the `--` in its `args`, and without that the shim is unchanged; `docs/servers/browser.md`, whose "Not
covered" list is the bounded claim: a page's own script and server, a model with script on the origin
before the shim started, the filter's gaps, a same-uid process, and the value being in memory while it
is held). The attacker it is built against is the model itself: it is refused in a browser session
where the model ran `evaluate_script`, an init script, a `javascript:`/`data:` address or a tool the
guard does not know (then `request_handoff`), it blocks script, recorders and named files while a
password is held, clears the field when the hold ends, and withholds any tool result that carries the
value. Its claim key does not protect against another process of the same uid, and dispatch workers
are one wherever they are not sandboxed (a worker is in a container of its own, `docs/servers/dispatch.md`, "What a worker sees": the key file is not in its view).

**Several users (`docs/multi-user.md`).** There is one mode: the product always assumes several people, and a fresh
installation starts with its creator as `access.owner` and administrator (single-user mode no longer exists). The head signs the signed-in person's identity (`x-vera-identity`, an HMAC the host
services verify with `<config home>/identity/<tenant id>.key`, `src/secrets/identity.mjs`) into every call to dispatch, escalation, the live
browser service and the watcher; no service reads a user id from a body, a query, a tool argument or `_meta`. A run, a gate, a
browser question, a push subscription, a watch, a memory bank, a browser profile, a page and an artifact belongs to the user it was made for
(`src/tenant/scope.mjs`: a record with no stamp belongs to `access.owner`, which is the whole migration), and a record that is
not yours is "not found". What a person may do is the role they hold in the tenant file (`src/tenant/capabilities.mjs`:
`settings.read`, `settings.write`, `credentials.write`, `users.manage`, `dispatch.use`, `browser.use`, `skills.create`, `connectors.add_supported`, `connectors.add_custom`, `browsers.add`, `repositories.add`, `secrets.write` (the first three additions held by `settings.write`, `browsers.add` by `browser.use` and `repositories.add` by `dispatch.use`), plus the voices and
connectors a role gets); the role is read from the file by email, never from what the head sends.

**Subscriptions are a pool of accounts given to people (`docs/servers/subscription-proxy.md`).**
`features.subscriptionProxy` runs CLIProxyAPI (pinned by tag and digest) as a compose service on the host's loopback, never a published
port. An administrator connects any number of Claude and ChatGPT accounts under Settings, Models and accounts (one Add flow that ends in "Give it to") and gives each to one or more people
(a person may hold several per service, and may still connect their own); each account carries a prefix of its own (`accountPrefix`, an
HMAC of its credential name under the identity key) and a note naming who it is given to, and the proxy runs with `force-model-prefix`,
so only a request whose model is `<prefix>/<model>` is served, by that account alone. Before every request of a turn the head asks the
Settings service which accounts the verified session user may spend (`GET /v1/accounts/route`, the signed identity, never a client value
or a model's output) and puts one prefix in front of the model, the next account's when one answers with a limit; taking an account away
applies on the next request. A repeated sign-in to an account someone else holds asks before moving it. On a compose install the coding agents spend the same pool: each run is given a relay's address and a token of its own run, and the dispatch service's relay asks the same route as the person (`src/services/dispatch/agent-relay.mjs`). No token ever leaves the proxy,
which also reads each account's windows for that area's account rows and the budget guard.

**The memory rule.** Two archives (`docs/decisions.md`): one bank per person, which every
agent of that person reads and writes (the chat voice, every client voice, every coding agent), and one group bank per
installation, `team-memory` (`memory: group`). Every mount is single-bank: no tool takes a `bank_id`, and the multi-bank
`/mcp/` endpoint is never mounted. Every agent reaches Hindsight only through the memory gate (`src/services/memory-gate/gate.mjs`), which
holds the real key; the head presents `MEMORY_GATE_KEY` and the bank the head filled for the verified user, a dispatched worker
presents a per-run token bound to its person's bank and tags, a person's own coding agents on any machine present a memory key they made on
the memory page (`src/services/memory-gate/memory-keys.mjs`, reached through the head's `/api/memory/remote`, which relays nothing else; a connected machine's key (`vm_`) is checked by the head, which relays as itself with the person's bank and a `machine:<id>` tag, `docs/head/machines.md`, "Machines: pairing and the relay"), and the gate adds the caller's tags to every write in code, never by a
prompt. A write to the group archive goes through the approval card only (the group server's write tools are in `approval.ask`;
saying yes in the chat approves nothing), and a worker never mounts the group. That every agent of a person reads all of that person's
archive, a client voice included, is an accepted, documented risk of the design (`docs/servers/hindsight.md`): do not put per-client walls
back. The head's memory page (`/memory`) reads both archives with `TENANT_MEMORY_URL`,
`TENANT_GROUP_MEMORY_URL` and `TENANT_MEMORY_API_KEY`, which `render-env` writes from `tenant.yaml`, never by an argument from the
browser, and every request it makes to Hindsight is a `GET` (`docs/head/memory.md`, "The memory page"), except removing a memory: an invalidation,
`PATCH /memories/<id>` with `state: invalidated` (`valid` restores it), never a delete, which the gate takes from the head's key only (a run token or a memory key is
403). Its other write is the cleanup of the
person's own archive, which it asks the memory gate for (`TENANT_MEMORY_CLEANUP_URL`, `MEMORY_GATE_KEY`): the gate runs the
cleanup (`src/services/memory-gate/cleanup.mjs`) on the schedule of `memory.cleanup` and on that request, and it invalidates facts, never deletes
them; its merge step asks the memory model which facts state the same thing and stores one new memory for them before invalidating them
(`docs/servers/hindsight.md`, "Cleaning an archive"); its themes step keeps a catalogue of themes per archive beside the cleanup's state, never in Hindsight, which the gate serves read-only to the head at `/themes/<bank>`.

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
link are involved; the push the owner gets only opens the chat (`docs/servers/browser.md`, "Confirming a browser
action in the chat"). The approval is re-checked against the rules matching the
call (a call matched by a rule the yes was not given under is a new question), and a decline is
bound to the action, not its wording: a hash of tool, page and normalised arguments
(`src/services/escalation/call-binding.mjs`) refuses the same action for thirty minutes
and tells the model so, instead of opening a second question. Reads (`take_snapshot`, `list_pages`, console,
network) are not gated: gating Vera's eyes protects nothing. (While a password request is
open or a typed password is held the shim does refuse a few reads, `get_network_request` among
them, and withholds a result that carries the value; `docs/servers/browser.md`.) While a handoff is
open on the profile every mutating call is refused (`HUMAN_HAS_CONTROL`), and after it ends the
first one is refused until `take_snapshot` ran again (`docs/servers/dispatch.md`).
Every browser mount (`browser` and the client mounts) also keeps a picture of the page after each page-changing call, for the
head's browser card: `--page-frames` in each mount's `args`, a JPEG in the container's `/tmp` for 15 minutes and at most 40 (each tab's newest kept longest),
withheld while a handoff is open (fail closed), on a bot challenge, or while a password field holds a value, and, on a mount
with `--secret-tools`, while a password is held or asked for (`browser` has none, so that last guard is inert there). See
`docs/servers/browser.md`, "A picture of each page the agent changed".
With `features.browserPanel` on (off by default; every browser mount has an `owner` and the panel shows each person only their own profiles) the card is replaced by a fixed right panel in the head
that shows every profile of the tenant live: `browser-live` service (`src/services/browser-live/live-server.mjs`) reads each
profile's own debugging port while a panel is open (tabs, navigation history, a picture of the front tab only, never raising a tab and
never starting a profile), withholds a picture where the shim withholds a frame and never photographs a non-web tab or a host on a closed list (password managers, banks, account and QR pairing pages), and the chat keeps one line per profile and the approval
card; the panel's one action is "take control", the same handoff `request_handoff` starts (`docs/servers/browser.md`, "The browser panel").

**The per-tenant write list.** A tenant with no coding agents has no shim to phone
home to, so `tenant.yaml`'s `servers[].writeTools` names each server's mutating tools and the
renderer merges them (deduplicated) into LibreChat's own endpoint-level
`endpoints.agents.toolApproval.ask` plus a card `reason`: the click is the structural card
itself, evaluated outside the model, the same mechanism as the hand-curated `approval.ask`
lists already use on a single-owner box. Same curation rule as the browser paragraph above: a tool the
shim already gates must never appear in `writeTools` too. See `docs/tenants.md`'s `writeTools`
section and `docs/write-approval-gate.md`. A server may instead set `gateUnclassified: true`
with a `readTools` list: every tool not read-listed asks, so a tool nobody
classified is a write; that renders `mode: default` plus an `allow` list rather than bypass.

**The no-open-port rule.** The public door is the installation's proxy (or its `cloudflared` container, which dials out), and nothing else of the project is published beyond loopback: the head's own port is on
`127.0.0.1` behind the `head-switch`, Mongo on `127.0.0.1:27018`. A host firewall stays default-deny incoming and nothing in this project needs an allow rule: a bind on `0.0.0.0` walks straight past the
firewall and is never how a new service here gets reached. Outside access goes through the proxy or a tunnel that dials out.

**The tool budget and the eager ceiling.** Three accountings exist and every wrong number
anywhere in this project's history came from mixing them: `chars / 4` (nothing, 2.2x low),
LibreChat's own panel (nothing, about 3.1x what Anthropic bills, since it multiplies by
`ANTHROPIC_TOOL_TOKEN_MULTIPLIER`), and `contextUsage.breakdown` on a real assistant message
(everything, because it is what decides whether a message may leave). A tool earns a place in
a voice's `eager` list by passing one of three tests: it is the **door** to something asked for
regularly (without it the model says "I cannot do that" instead of going to look), it is called
**several times inside one answer** so a discovery round trip is not paid repeatedly, or a
**live process is waiting on it** (`answer_run`). Everything else is deferred behind
`tool_search`, which does not remove the capability: only a missing door does. Per voice,
measured against `tenant.yaml`'s own `ceiling`:

The per-voice figures (eager tools, budget tokens, ceiling, percentage used) are what `veractl sync
--tenant <id>` prints, not a `contextUsage.breakdown` from a live message; a voice with
`describeIntent` also sends the `intent` parameter, which `sync` does not price, so its real use is a
little higher than printed.

`src/render/sync-agents.mjs` fails and writes nothing when a voice's eager set crosses its
own ceiling, naming the expensive tools; raising a ceiling is a decision of the tenant's operator, not a fix.
One tool is eager without a voice's `eager` list naming it: `list_browser_profiles_mcp_dispatch`, on every voice that mounts `dispatch` and a browser mount
(`src/tenant/auto-eager.mjs`), counted against the ceiling like the rest; `deny.dispatch` opts a voice out.

## How the maintainers track work

The maintainers track work in Linear, workspace and team in `.github/workflow.json` (the `LOR` prefix is the team's). You do not need an account: **a contributor opens a GitHub issue or a pull request**, and a maintainer files the matching card. What the card looks like, for anyone reading `LOR-n` in a commit or a PR:

- It is born with a project, a milestone, a priority, an estimate, exactly one label from the `type` group, the label `repo:vera` and at least one `area:*` label, all in the same create call. The `area:*` and `type` vocabularies, and the commit scopes derived from them, are in `.github/workflow.json`.
- Its body states an observable outcome, not a list of files to touch, and carries no `type(scope):` prefix (commits and PR titles keep Conventional Commits).
- Linear never starts or resumes product work: it is a record, not a trigger. A card moves to `Done` only once the PR is merged and verified.

The procedure for filing a card, writing on it, opening the PR and merging is the workflow kit's skills in `.agents/skills/` (`linear-ticket`, `linear-content`, `pr-creation`; a copy sits in `.claude/skills/` for Claude Code), reading the data in `.github/workflow.json`. `ci`'s `kit` job runs `python3 .github/kit/bin/kit.py check` and, on a pull request, `python3 .github/kit/bin/pr_lint.py --github`; a hook refuses a malformed Linear write before it is sent, in Claude Code and in omp (`.github/kit/README.md`). The kit's files are copies of a shared workflow kit: do not edit them here, change the source and sync. This repository's own steps for a PR are in `docs/agents/pr-creation.md`.

## Design

The brief covers: subject, audience, the job, palette, type,
density, signature, states, constraints, non-goals, written before any pixel ships. Every
decision that follows it is a paragraph in `docs/decisions.md`, under its surface; an artifact or a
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

- **`pnpm run check`**: `node --check` on every `.mjs` under `packages` and `deploy`, the i18n parity check and the skills lint (`src/services/skills/lint-trees.mjs`). Run it before every push.
- **`pnpm test`**: the host unit suite, `node --import ./deploy/test-sandbox/setup.mjs --test` over `packages/**/*.test.mjs` and `deploy/**/*.test.mjs`. While working, run the one file you changed with the same preload (`node --import ./deploy/test-sandbox/setup.mjs --test packages/<pkg>/<file>.test.mjs`); CI runs the whole suite through the same preload. The preload gives each test file its own home, temp dir, XDG and `VERA_*` roots and an environment with no tenant, vault or credential variable of yours, and it refuses a connection to anything but loopback (the process exits non-zero). A test never reads the machine it runs on. A test that needs a binary or an engine the machine may lack takes `skip: needs(...)` or `needsBinary(...)` from `deploy/test-sandbox/prerequisites.mjs`: skipped with the reason on your machine, a failure when `CI` is set. Real binaries an opt-in test drives (`CHROME_BIN`, `CHROME_DEVTOOLS_MCP`, `VERA_REAL_OMP`) are the only variables of yours that get through.
- **The fork** (`apps/librechat`): `npm ci`, `npm run build:packages`, `npx eslint .`, `npm run typecheck` and `npm run test:ci` in each workspace are what CI runs on the fork: the `fork` job on a pull request (ESLint on the changed files, the type-check, jest on the related specs), the whole of it every night (`docs/fork.md`, "Continuous integration").
- **`pnpm run eval:det`**: the deterministic eval tier, with the model and the MCP servers replaced by a double (`docs/evals-model-double.md`).
- **`veractl sync --tenant <id>`** without `--write` prints each voice's tool budget against its ceiling; **`veractl doctor --tenant <id>`** is the only check that a running deployment works (see "How the deployment runs").

Rules for a test:

- It checks behaviour that matters to a consumer, not incidental structure, wiring or a string in the source.
- Fixtures are invented: the two fixtures `homebase` and `acme` (`packages/core/tenant.*.fixture.yaml`) and `examples/tenants/example/` (`example.com` and `example.test` domains). A literal that looks like a key is never committed: build it at run time (`` `gate-head-key-${"g".repeat(36)}` ``).
- A host test never asks for a free port and starts a server on it later: listen on port 0 and read the port the server got (`src/shared/listening-server.fixture.mjs`, `startListeningServer`; `startDeadPort` for a service that is down). A test waits for a process or a state with a bounded wait for the condition, never a fixed sleep.

## Traps

Each of these cost someone time once. They are written as rules; `docs/` has the longer account where one exists.

- **`docker compose restart` does not reload `env_file`.** `docker compose up -d` recreates the container and picks the new variables up; `restart` keeps the old environment (three tracker servers once reported `NO-AUTH` with zero tools after an env change).
- **A healthy `[MCP][...] Initialized` banner is not proof a credential resolved.** A server may validate its bearer at `tools/call`, not at `initialize`/`tools/list`, so a missing or wrong header still produces a full tool list in the startup log. `doctor` always performs the real call and reports pass/fail on that response, never on `initialize`.
- **Nothing in `doctor`'s server checks may hold the event loop.** The servers are asked side by side and each call has 10 s from the moment its request is made. The environment check used to run two `docker compose` calls per header-auth server with `spawnSync`, about half a second for the pair: on a tenant of 40 servers that held the loop for 20 to 27 s, the timers of the requests made first fired before their answers were read, and the closing `doctor` of `install.sh` reported the hosted Google accounts and the first servers after them as `initialize: This operation was aborted` while they answered in milliseconds. The check is asynchronous now and asks the head one server at a time (`checkServers`, `makeEnvVarCheck` in `src/cli/lib/doctor.mjs`); `src/cli/doctor-servers.test.mjs` fails when it blocks again.
- **The gws authorization server's fixed paths shadow same-name client routes.** `site.conf.tmpl`'s `{{#if gws}}` block (emitted whenever a tenant declares an `auth.kind: oauth-user` server) proxies `/register` to the AS, which answers a browser GET with a 405 where LibreChat's signup page used to render. Safe on the tenants that run it (an oauth-user tenant is a google-sso tenant; `ALLOW_REGISTRATION=false` already means that page is never shown), and a trap for anyone who turns the profile on for a tenant with email signup open. The paths are not configurable upstream (v1.28.0).
- **A bad skill file freezes the head's catalog, it does not break it.** The deployment-skill loader throws on a duplicate name or invalid frontmatter, and the hot reload then keeps the previous catalog and only logs a warning until the directory changes again (`docker logs vera-librechat | grep deploymentSkills`). The service writes only files the lint passed; a hand edit in the skills repo is the way to hit this. The layout is exactly `<dir>/<name>/SKILL.md`: a nested group directory is ignored without a word. The head reads a list of directories (`DEPLOYMENT_SKILLS_DIR=a:b:c`): a duplicate name inside one directory still freezes the catalog, but a name an earlier directory already has is skipped with a warning in the later one, so the product's trees (listed first) are never shadowed or frozen by a learned skill.
- **An `veractl up` that stops at `sync` leaves the head on the last synced agents, and a new voice broken.** `render` writes each voice's `agent_id` from `<state>/agents.json` (what the last `sync --write` remembered), so a sync that fails after `up -d` recreated the container does not empty every voice; a voice the sync never created still renders `agent_id: ""` and answers "Model spec mismatch" until a sync succeeds. The usual cause is a voice's eager set crossing its ceiling on schema drift alone (a tool's schema grew), or a connector mounted by no voice (Settings refuses that before saving). Run `veractl sync --tenant <id>` (no `--write`) before `up` when a tool's schema may have moved. Raising a ceiling is not the fix: defer a tool behind `tool_search` instead, and leave the ceiling to the tenant's operator.
- **The `pull_request` CI event sometimes does not fire on a first push to a new branch.** Push an empty commit (`git commit --allow-empty -m "..."`) to retrigger it rather than assuming CI is broken.
- **`node --check a b` checks only the first file.** This repo's own `check` script (`package.json`) runs `find packages deploy -name '*.mjs' ... | xargs -0 -n1 node --check` for exactly that reason: one invocation per file, never a batch.
- **`guard` is copied alone into the head's image (`/app/browser-guard`, `deploy/overlay/build.mjs`).** The shim and the approval hook run there with no package around them, so an import that leaves the directory is `ERR_MODULE_NOT_FOUND` at start and every browser mount dies, while the unit suite stays green: `veractl up` then stops at `sync` with the browser schemas unreadable. `standalone-mount.test.mjs` copies the directory alone and starts the shim from it; keep anything the container runs importing only relative paths.
- **`Page.printToPDF` answers "not implemented" in a headful Chrome, and the browser container's Chrome is headful.** `save_page_pdf_to_workspace` (`guard/workspace-tools.mjs`) therefore tries it and falls back to the page's pictures in a PDF (`guard/image-pdf.mjs`); a fake that always prints would hide that, so `fake-profile.fixture.mjs` has `printable: false`. The shim hands a file's bytes to the workspace service itself and the tool answers with facts only: a change that returns the bytes (or base64) in a result puts the file through the model again (`docs/servers/browser.md`, "Saving a file from a profile into the person's workspace").
- **LibreChat's health endpoint is `/health`, not `/api/health`.** The latter 404s on this build; `doctor` and `up` both poll the real one.
- **The picker crops every avatar to a circle.** Anything outside a 224-of-256 safe radius is cut, which is why the mark generator scales the subject 1.14x to that radius on purpose.
- **A failed client build used to leave `docker build` of the fork green.** The fork's Dockerfile ran `npm run frontend; npm prune ...` (a `;`), so the RUN took the last step's exit code: a `packages/client` parse error shipped the previous local build's assets under a fresh tag (`COPY . .` carries the working tree's gitignored `client/dist`), and a data-schemas tsdown failure (`--isolatedDeclarations`, a missing explicit type) shipped an image with no `client/dist` at all. The Dockerfile is upstream's now, byte for byte, and its `&&` chain fails the image; `deploy/fork/base-image.mjs` checks the built image for a non-empty `client/dist/assets` from outside, and `fork-gate` runs the whole `npm run frontend` when a PR touches `packages/data-schemas` or `packages/data-provider`. Still grep the served chunk for a string you just changed after a base build.
- **Running `src/services/notify/librechat-say.mjs` against a throwaway container still touches live state.** Every path it uses is an env override with a *live* default: `LIBRECHAT_INBOX_URL` (loopback 3080, the real head of the machine) and `LIBRECHAT_PUSH_FILE` (`~/.local/state/librechat-push/subscriptions.json`, the real subscription list). A proof run that only overrides the URL still reads and rewrites the live subscription file, because the sender prunes a subscription the push service reports dead (410/404) on every send. Override both when pointing the client anywhere that is not the live stack.
- **A scripted fake omp does not prove a plan or approval flow: run the real omp once.** omp 19.4.1 mounts `propose` as a command of its shell in plan mode, so the guard hook sees a `bash` call `propose <title>`, not a tool named `propose`; a gate keyed on the tool name never fired and `--plan-yolo` approved the plan itself (found by a real run through the supervisor, `omp-gate-extension.mjs` `proposeInputOf`). Likewise, omp's approval prompt over RPC is a plain-text `select`, not a structured request. When a change is about omp's own behaviour, a throwaway run with a small model (supervisor + `ompLaunch`, a fake gate broker) costs about 20 seconds and a cent.
- **Fork specs in a linked worktree need a node_modules of their own layout.** Symlinking the main checkout's `apps/librechat/node_modules` wholesale makes `@librechat/*` and `librechat-data-provider` resolve to the MAIN checkout's unbuilt packages ("Cannot find module '@librechat/data-schemas'"). Make `node_modules` a real directory of symlinks to main's entries, except `@librechat/*` (relative links to this worktree's `packages/*`) and `librechat-data-provider`, then `npm run build:data-provider`, `build:data-schemas` and `build:client-package` here. `vite build` then still fails at the service worker (ELOOP through the symlink); the bundle compiled by then. Also, an agent's `edit`/`read`/`grep` tools may resolve a RELATIVE path against the main checkout rather than the worktree: use absolute worktree paths.
  - The relative links are written from `apps/librechat/node_modules`: `librechat-data-provider` is `../packages/data-provider` (one level up), while `@librechat/client|data-schemas|api` are `../../packages/*` (from inside `node_modules/@librechat`); a wrong depth shows as "Cannot find module 'librechat-data-provider' from packages/client/dist".
  - Run client specs with `npx jest --coverage=false <files>`: the default coverage pass instruments every file and turns a four-file run into a 100 s timeout. A full multi-suite `npx jest` in `client/` takes over three minutes: start it async and wait once.
  - Also link `client/node_modules` and `api/node_modules` (and any `packages/*/node_modules`) to main's: without `client/node_modules` jest fails on a missing Babel plugin. The main checkout's own `apps/librechat/node_modules` can be stale too (a `tsdown` that is a link into a deleted worktree fails `build:data-provider` with `tsdown: not found`).
  - For a batch of worktrees, run one `npm ci` in a detached worktree at the same commit, build the workspace packages there once, and lay every worktree's `node_modules` out from it, copying its `packages/*/dist`. Never run `npm ci` in a worktree laid out that way: npm writes through a symlinked nested `node_modules` (`client/`, `api/`, `packages/*/`) and empties the shared base's copy, which every other worktree on it resolves through. Run the fork gate's steps in a worktree with an install of its own.
  - Since v0.8.9 the layout also needs `packages/chat` (copy its `dist`, link `packages/chat/node_modules`, and add `@librechat/chat` and `@librechat/channel-gateway` to `node_modules/@librechat` as `../../packages/*`): without them jest says `Could not locate module @librechat/chat`. The base checkout must be on the same upstream as the worktree (a base from before the merge lacks `packages/chat/dist`); lay out from a detached worktree with its own `npm ci` at the current main. A client spec sees a change under `packages/chat/src` only after `npx tsdown` there.
  - In a fork install `@jest/core`, `jest-config` and `jest-runtime` are not hoisted (they sit under `node_modules/jest/node_modules`): a script that needs them resolves `jest/package.json` from the workspace, then `@jest/core` from there, never `require('@jest/core')` directly.
  - `git worktree add ... && cmd &` backgrounds the whole chain, worktree creation included, so the next line races it: create the worktree first, then background only the install.
- **A failed `npm run build` in `apps/librechat/packages/chat` still leaves a usable `dist/*.cjs`, so client specs pass on it while `dist/*.d.ts` is missing.** The build declares types with `--isolatedDeclarations`: an exported component, hook or constant without an explicit type or return type (`forwardRef(...)` assigned to an untyped const, a function returning JSX) fails the `rolldown-plugin-dts` step with `TS9007` or `TS9010`, and `| tail` hides it. Read the whole output once, give every export of the new file an explicit type (`ReactNode`, `ForwardRefExoticComponent<...>`, a `Record<...>`), and rebuild until it prints "Build complete" with no ERROR: a second identical run changes nothing. Client specs resolve `@librechat/chat/components` through `dist`, so rebuild the package after every change to it before running them.
- **A build of a fork package killed half way leaves it without types.** `npm run build:data-provider` is `clean && tsdown && tsc` (the declarations come last, from `tsc`), so a run cut off by a short command timeout or a background deadline leaves `dist/` with JavaScript and no `dist/types`, and `npm run typecheck` in `packages/api` then reports hundreds of unrelated errors such as `has no exported member 'Agents'`. Run a package build in the foreground with a timeout of minutes, and confirm `dist/types` exists before reading a typecheck. A change to `packages/data-provider/src` needs that rebuild before `packages/api` can see it, and the `api/` specs need `npm run build:api` for `@librechat/api` (they load its `dist`).
- **A test that listens takes an ephemeral port, never a fixed one.** The host suite runs its files concurrently, and two suites can run on one machine (a CI run, an agent's own `pnpm test`), so a test listens on port 0 and reads the address (`server.address().port`), or, when a child it starts must be told the port before it binds (a fake `chrome-devtools-mcp`, `chrome --remote-debugging-port`), asks `freePort()` in `packages/browser-guard/free-port.fixture.mjs`; code under test gets the address as an argument or environment variable, never from a production default (the shim's 9391, the 939x debugging range), and a number such as 9391 in a test is only data. A fixed port shows as `EADDRINUSE`, `no reply to tools/call` or `no reply to new_page` in files your change never touched. CI serializes the steps that still bind a fixed host port or own a fixed name (the fork's base image build, the deterministic stack's port, the mock e2e suite's ports, the images workflow's registry login, the Docker-in-Docker proofs) with `flock` on lock files that `.github/workflows/ci.yml` and the other workflows name; a run on the machine of a self-hosted runner takes the same locks the workflows take. A job that waits for a lock counts the wait against its `timeout-minutes`. The host unit suite takes none.
- **Never stop a process by pattern, and run local e2e on ports other than CI's.** `pkill -f` and `killall` match a spec name or a command fragment in other jobs' processes too (a selected spec's name is on every other command line that lists it). Stop only the pids you started. A local e2e run uses ports of its own, not CI's (3394, the 189xx and 190xx set, 19190 and 19191), so that a stray process of one never answers for the other.
- **A fork spec never mocks a module with `{ virtual: true }`, and a hook that boots the server takes `BOOT_TIMEOUT_MS`.** Jest shares one resolver across the spec files of a worker and caches a mock's id per requiring file, so a virtual mock of a module that exists is applied or silently missed depending on which specs shared the worker: the trunk suite failed in a different file on each of five pushes. `deploy/fork/spec-mocks.test.mjs` fails on the option; `docs/fork.md`, "Rules the specs follow", has the rest.
- **A wave of PRs runs on the hosted runners' own capacity.** A PR run is `check`, `fork` and `e2e` (the smoke specs and the ones the PR edited) plus `ci`, each on a VM of its own, so parallel PRs do not wait for one another and need no integration branch to save runner time. The whole fork suites, the image, `boot` and `det` run at night (`docs/fork.md`, "Continuous integration"). Integrate a batch's branches into one branch when the PRs depend on each other (merge, not rebase, so each PR closes as merged). A draft PR runs only the secret scan and the kit checks; marking it ready runs the rest.
- **A secret-shaped literal in a batch branch cannot be fixed on the integration branch.** `secrets` scans the tree and then the PR's commits with `--first-parent`, which reads each merge as one diff: a merged literal still fails the commit scan after a later commit removed it, while the tree scan passes. Amend the branch that introduced it, rebuild the integration branch from `main`, and build fake keys at run time in tests (`` `gate-head-key-${"g".repeat(36)}` ``), which `gitleaks` does not read as a key.
- **LibreChat drops a tool name's prefix when it equals the server's name.** `dispatch_issue` on the `dispatch` server is mounted as `issue_mcp_dispatch`, `dispatch_repo_task` as `repo_task_mcp_dispatch`. A client match on the full name never fires (the launch card did not draw); match the name as it is stored in a message.
- **Signing in as the owner for an end-to-end check needs no password.** Mint a session inside the head with its own `createSession` (a script under `/app/api` that requires `~/db` and `~/models`, removed afterwards) and set `refreshToken` plus `token_provider=librechat` on the head's origin, in the browser tool or over an emulator's devtools socket. One session per browser: a refresh rotates the token, so two browsers sharing one sign each other out, and so does a test script that calls `/api/auth/refresh` itself: read the page's own bearer from the browser tool's recorded requests (`tab.requests()`, `requestHeaders.authorization`) instead. The browser tool's tabs share one cookie jar, so two people are tested one after the other, not in two tabs. Delete each minted session by the `_id` the mint returned (`deleteOne({ _id })`), never by user or by time window: a real user's own devices hold sessions of the same user, and a `deleteMany` over a time window signs them out of every device.
- **A `createStorageAtom` (jotai `atomWithStorage` with `getOnInit`) reads localStorage once, when its module loads.** A spec that seeds storage after the import still sees the default; seed it, then load the module inside `jest.isolateModules` (see `client/src/store/autoScroll.spec.ts`). The default is never written back on read, so a key nobody wrote can change its default for everyone who never chose; only a stored value is a choice.
- **A spec that fakes timers must run the timers due now after a query-cache write, and an atom's `onSet` runs after the children's effects.** React Query tells its observers from a zero-delay timer, so with jest's fake clock `client.setQueryData(...)` renders nothing until `jest.advanceTimersByTime(0)` runs inside the `act` (the activity and browser panel specs do it in `step`). And a Recoil atom effect's `onSet` fires after the effects of the components that set it have run: a flag a component resets in an effect is already reset when `onSet` looks, which is why the head's own opening of the browser panel is announced with a counter (`announceAutoPanelChange`, `store/rightPanel.ts`) and not with a second atom the effect reads.
- **Rendering the head from a worktree: build it, do not run the Vite dev server, and keep one browser per run.** On a loaded machine the dev server serves about 1,500 modules per page and Chrome fails some with `ERR_NETWORK_CHANGED`, so a headless page stays blank or shows "Failed to fetch dynamically imported module". Run `vite build --outDir <scratch>` (the service worker step errors, the bundle is complete) and serve it with a 20-line static server that proxies `/api` to `127.0.0.1:3080`. Every page load calls `/api/auth/refresh`, which rotates the `refreshToken`: a lost response logs the page out, and a second browser reusing the cookie does too. Launch one browser, set the minted cookie once, and re-mint (and delete each extra session by its `_id` afterwards) when a page lands on `/login`.

## Writing here

**Everything written here is in English**: docs, commit messages, config comments, and every
issue, project and milestone. Conversation with a user may happen in another
language; the artifacts do not. The one exception is not an exception to that rule: a voice's
`label` and `description` in `tenant.yaml` render in that tenant's own locale because they are
user-facing strings on a surface read by that tenant's users.
Every identifier stays English regardless: a voice's `id`, every file name, every comment in
this repo. Tools are named after the role, never the person (`tell_owner`, not a tool named
after whoever the owner is): the name is read by every worker in every repo and by any future
clone of this setup.

**No em dashes.** Comma, colon, parentheses.

**The product names no person, box or client.** Product code, fixtures, tests and docs say "the
owner", "the user", "a client tenant", "the box", "Vera"; whatever makes one deployment
different (a name, a domain, a mount, a prompt) comes from the tenant's own directory or from an
install-time setting with a neutral default (`docs/tenants.md`). The only identities in this repo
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
4. **The PR** uses `.github/PULL_REQUEST_TEMPLATE.md` (rendered from `.github/workflow.json`): What this changes, How I verified it, Anything a reviewer should look at twice, Screenshots. It is written in the first person, names the problem first, says the command you ran and what it said, and never deletes the Screenshots heading, which stays the last section (`pr_lint.py` refuses a heading after it: put anything else, such as what a live proof must check, under "Anything a reviewer should look at twice"): for anything a person could see, show a before and after, and if nothing visible changed say so. Its last line is `Linear: LOR-n.` with the card's id (or `Linear: milestone <name> (LOR-n, LOR-m)`); if you have no card, say so in the PR and a maintainer adds the line, since `pr_lint.py` requires it. Run `python3 .github/kit/bin/pr_lint.py` on the title and body before you open it; a red `pr_lint` step is fixed with `gh pr edit` and `gh run rerun <id> --failed`, no push needed. `docs/agents/pr-creation.md` is this repository's part of the procedure.
5. **Trunk is `main`, landed through a PR**, merged with a merge commit (`gh pr merge <n> --merge --delete-branch`, not `--squash`: history here is merge commits) once the `ci` job is green. Do not merge on red or on pending. No review bot is configured.

**CI's `kit` job checks the workflow kit's copy and the PR's text.** `kit.py check` compares the
kit's files, `.claude/skills/` and the PR template with `.github/kit/manifest.json`, and on a pull
request `pr_lint.py --github` checks the title and body against `.github/workflow.json`. Both need
only `python3`. `python3 .github/kit/bin/preflight` is the kit's local, diff-scoped run of
`.github/preflight.json`; this repo has no such file yet, so it has nothing to run.

**CI's secret scan scans for secrets**, the first steps of the `check` job. It runs on every pull request (and on a push
to `main`), with a pinned, checksum-verified `gitleaks` over the working tree and over the
commits the PR adds, configured by `.gitleaks.toml`: the default rule set, plus an allowlist that
names only the invented `example.com` and `example.test` values the fixtures and examples
carry. A finding is never allowlisted to make the job pass: remove the value, and if a real one
was committed, rotate it, since the history keeps it.

**The nightly's `boot` step (in the `image` lane) boots the artifact that ships**. `check` (syntax plus the unit
suite) proves nothing about what a browser receives, and the incident `docs/overlay.md`
records is why the rule exists: `index.html.gz` inside the image still decoded to the upstream
`<title>LibreChat</title>` after the overlay stamp had rewritten the plain file beside it, behind a
green health check. So
`boot` renders the two invented fixtures (`homebase` and `acme`, never a real tenant), stamps the overlay brand layer onto the fork's base
image, boots the stack in a throwaway compose project, and requests `/health`, `/`,
`/login`, `/manifest.webmanifest`, both legal pages and `/api/config`, comparing the served
version against the tag the job just built (`tools/ci-boot.mjs`, whose own header
lists every CI substitution it makes and why). The base image is built by the same job (the `image` lane of `nightly.yml`, about three and a half minutes on a hosted runner, `deploy/fork/base-image.mjs`) and refused by `boot` and `det` when its
revision label names another tree. The fork's own checks run in the `fork` and `e2e` jobs of a pull request on what the change touched, and whole every night: every jest spec and every mock Playwright spec, in shards. A failing night opens an issue that names the test (`docs/fork.md`, "Continuous integration").
A release does not wait for any suite: `release.yml` publishes it on a `v*` tag, and the nightly's `install` lane proves an install from the registry.

**The nightly's `det` step (in the `image` lane) runs the deterministic eval tier**. `det` boots the same base image with the
model and the MCP servers replaced by `@copilotkit/aimock` (pinned exactly) and drives the
scenarios in `tools/evals/scenarios-det/` through the real approval card, a decline, a
subagent resumed after approval and a policy refusal (`pnpm run eval:det`,
`docs/evals-model-double.md`). A voice's `deny` list and its mount list are enforced at
execution by the fork (a call naming a tool the agent does not hold gets `Tool X not found`,
`docs/fork.md`), so a scenario for that is a plain pass, not a known gap.

**The isolated install proof is run by hand, not by CI**. `deploy/install/isolation-proof.sh` starts `docker:dind` with no
bind mount and an egress policy that allows the public internet only, runs `install.sh` in it from zero, then `doctor --compose`, a chat turn, a memory
round trip through the gate, a browser handoff and a repo task, and fails on any refused connection (`CONTRIBUTING.md`, "Proofs of the install path"). The nightly's install lane
covers the install from the registry, so run this one before a change to the install path, to egress or to what an installation reaches. It takes the
Docker-in-Docker lock the workflows use; any other proof of yours takes it too.

**Changing a tenant.** A tenant is its own repository (the operator's tenants repository, cloned
under the tenants root, `docs/tenants.md`), so a change to one is an ordinary commit and push
there, reviewed however that repository is reviewed; this repository carries no pointer to it,
so there is nothing to bump here. A change that needs both (a new tenant field and the tenant
using it) lands the schema change here first, in a PR with the invented fixtures proving it.
