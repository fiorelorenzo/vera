# Architecture: the layers, the couplings, and what lives outside the repo

This document draws what `AGENTS.md` describes in prose: which layer talks to which, which of
those calls name `docker` or `omp` literally, and
where the state a `git clone` will never give you back actually sits. Read `AGENTS.md`'s "Reaching the box's own tools"
first; this file is the audit that rule is grounded in.

## The layers

```mermaid
graph TD
    subgraph head["Head"]
        LibreChat["LibreChat, one container per tenant<br/>deploy/compose/compose.yml"]
    end
    subgraph voices["Voices"]
        V["tenant.yaml voices[]<br/>chat / acme / studio / outpost"]
    end
    subgraph servers["MCP servers, per tenant"]
        Memory["hindsight"]
        DispatchSrv["dispatch-mcp"]
        BrowserSrv["browser / browser-studio"]
        Other["gws-*, linear-*, jira-acme,<br/>slack-acme, meetings, staffhub-acme"]
    end
    subgraph worker["Coding agents"]
        DispatchMod["packages/dispatch-mcp/dispatch.mjs"]
        WorkerRunnerAdapter["packages/harness-local/tenant-runner.mjs<br/>worker-runner.mjs + worker-supervisor.mjs, run-guards.mjs"]
    end
    subgraph gate["Gates"]
        EscServer["packages/escalation/server.mjs"]
        Handoff["packages/escalation/handoff.mjs"]
        GateBrokerAdapter["packages/harness-local/gate-broker.mjs<br/>create() / list() / resolve()"]
        GateStore[("~/.local/state/agent-escalation/gates/<br/>one file per gate, one per answer")]
    end
    subgraph browsers["Browsers"]
        Broker["packages/browser-guard/profile-broker.mjs"]
        BrowserProfilesAdapter["packages/harness-container/for-tenant.mjs + index.mjs<br/>list() / up() / handoff() / handoffEnd()<br/>create() / importCookies()"]
    end
    BudgetGuard["packages/harness-local/budget-guard.mjs"]
    subgraph vendor["Tools outside this repo"]
        Model["the model's provider, at its baseURL when it has one"]
        OmpChrome["docker: one browser container per profile"]
        OmpAgents["omp --mode rpc (the one coding agent)"]
    end
    Push[["Assistant web push<br/>(dispatch-mcp/librechat-say.mjs pushToEveryDevice)"]]

    LibreChat -->|"the provider the tenant declares (ANTHROPIC_REVERSE_PROXY when it has a baseURL)"| Model
    LibreChat --> V
    V --> Memory
    V --> DispatchSrv
    V --> BrowserSrv
    V --> Other
    DispatchSrv -->|spawns, sibling file| DispatchMod
    DispatchMod -->|"workerRunnerFor(tenant)"| WorkerRunnerAdapter
    DispatchMod -->|"modelGatewayFor(tenant): translate / complete over HTTP"| Model
    WorkerRunnerAdapter -->|"git worktree; a detached supervisor speaks omp's RPC protocol to the agent"| OmpAgents
    BrowserSrv -->|every tools/call, before it reaches Chrome| Broker
    Broker -->|"browserLifecycleFor(tenant): list() / up()"| BrowserProfilesAdapter
    BrowserProfilesAdapter -->|"docker run / list / handoff / handoffEnd, the only file allowed to name it"| OmpChrome
    EscServer -->|"served().gateBroker"| GateBrokerAdapter
    GateBrokerAdapter -->|"atomic file writes, no other process needed"| GateStore
    EscServer -->|"a single-use decision link per pending gate"| Push
    Handoff -->|"served().browserProfiles.handoff/.handoffEnd"| BrowserProfilesAdapter
    SettingsSvc["packages/settings/browsers.mjs"] -->|"browserProfilesFor(tenant).list/.create/.importCookies"| BrowserProfilesAdapter
    Handoff -->|"served().gateBroker"| GateBrokerAdapter
    BudgetGuard -->|"the subscription proxy's readings"| Model
```

Every call this product makes into `omp` or the browser containers routes through a `packages/harness-local` or
`packages/harness-container` module, which are the only places allowed to name them. A tenant with `features.browser` off has no browser profiles and each call answers
`NotEnabled`. The gate store has no orchestrator behind it: it is a directory of files the escalation service owns. What `AGENTS.md`'s rule protects is the absence of a second path: a
new call into the box's own tooling belongs in those packages, never in the caller.

## The couplings, read from the code, not assumed from a package name

| Component | Depends on | Names a tool of the box, or neutral | The line that creates the coupling |
| --- | --- | --- | --- |
| `packages/harness-local/budget-guard.mjs` | the subscription proxy's readings (`packages/core/subscription-proxy.mjs`) and the spend ledger | **neutral**: policy (compare against the thresholds, log, tell the administrators; never touches `docker`, LOR-440) over what the readers return | `readSpend`, `createProxyClient(...)` |
| `packages/harness-local/worker-runner.mjs`, built by `tenant-runner.mjs` | `git worktree`, the repo's setup command, a scan of the tenant's repo roots, Linear's API with the owner's key, and a detached `worker-supervisor.mjs` that speaks omp's RPC protocol (`packages/omp-rpc`) to omp in a container of the worker image | **names `docker`, `git` and `omp`** | `startWorker({ identifier, worktreePath, prompt, mcpServers, eventsFile, finish, observer })` returns the supervisor's pid; typed events go to `runs/<id>.events.jsonl` (`packages/harness/run-events.mjs`) |
| `packages/dispatch-mcp/dispatch.mjs` | `workerRunnerFor(tenant)` for the worktree, the worker, the repo list and the issue reads and writes; `modelGatewayFor(tenant).translate` for the finished-run announcement; `createLinear` from `harness-local/linear-api.mjs` for `dispatch_create_issue`'s own GraphQL | **neutral** (it names no vendor CLI) | `runner().createWorktree({...})`, `runner().startWorker({...})`, `runner().listRepos()` |
| `packages/dispatch-mcp/dispatch-observer.mjs` | `modelGatewayFor(tenant).translate` for each milestone line posted mid-run | **neutral** | `translate({ text: body, targetLocale: tenant().locale.default })` |
| `packages/dispatch-mcp/server.mjs` | delegates to `dispatch.mjs`; calls `escalation/handoff.mjs` for `request_handoff`; asks `@assistant/core/identity-service.mjs` who is calling and `scope.mjs` whose a run is (`docs/multi-user.md`) | **neutral** | `const DISPATCH_MODULE = join(dirname(fileURLToPath(import.meta.url)), "dispatch.mjs")` |
| `packages/escalation/server.mjs` | `served().gateBroker` for `list`/`resolve`/`prune`; `dispatch-mcp/dispatch.mjs`'s `listRuns`/`chatTargetOf` and `librechat-say.mjs`'s `pushToEveryDevice` by path (which run a gate belongs to, and the push itself) | **neutral** | `gateBroker.list({ status: "pending" })`, `gateBroker.resolve({ gateId, resolution })` |
| `packages/memory/gate.mjs` | Hindsight's HTTP and MCP endpoints, `run-tokens.mjs` (per-run tokens under the runs directory), `gate-key.mjs` (`MEMORY_GATE_KEY`); `dispatch-mcp` issues and revokes a run's token | **neutral** (the coding agents' memory tools, and the head's, are pointed at it) | `forward(req, { bank, tags })`: the gate holds the real Hindsight key, binds each caller to one bank, unions the caller's tags into every write and refuses the destructive tools; no caller holds the key |
| `packages/escalation/browser-gate.mjs`, `browser-gate-route.mjs` | nothing: the classifier and the decision are plain code, and a browser confirmation is asked in the chat, not through a gate | not applicable | not applicable |
| `packages/escalation/handoff.mjs` | `served().browserProfiles.handoff`/`.handoffEnd` and `.gateBroker` | **neutral** | `browserProfiles.handoff({ profile, reason })`, checked for `.enabled === false` before the gate is created; `gateBroker.create({ runId, kind: "handoff", question, options })` (plus `userId` on a multi-user installation: the gate is its opener's) |
| `packages/settings/browsers.mjs` | `browserProfilesFor(tenant).list`/`.create`/`.importCookies` | **neutral** | the profiles a tenant owns (its browser mounts' debugging ports plus the ones this service made), `create({ name, purpose })`, `importCookies({ name, cookies })` with cookies already validated by `cookies.mjs`; each result checked for `.enabled === false`, and a `profile_busy` error is a 409 |
| `packages/browser-guard/profile-broker.mjs` | `browserLifecycleFor(tenant)`'s `list()`/`.up()` | **neutral**: it takes a profiles object by constructor injection | `createBroker({ browserProfiles, stop, isPinned })` |
| `packages/harness-container/index.mjs` (+ `docker.mjs`, `token.mjs`, `for-tenant.mjs`) | `docker` CLI (run/start/stop/rm, named volumes and their labels, an `--internal` network and an egress sidecar per voice), one browser container per voice from `deploy/browser-container/Dockerfile`, and the container's own front over loopback HTTP (`/health`, `/screen`, `/websockify`) with the profile's bearer; a profile made from Settings is a labelled profile volume | **names `docker`** | `docker run -d --cap-drop ALL --security-opt no-new-privileges:true --read-only --network <name>--net ...` for the browser, `-p 127.0.0.1:<port>:8931` on the egress sidecar; bearer = HMAC-SHA256(master, `assistant-browser:<tenant>:<voice>`) |
| `packages/browser-guard/mcp-http-client.mjs` | the container's `POST /mcp` over loopback HTTP, the broker's `/ensure` on a refused connection | **neutral**: a stdio-to-HTTP child the guard shim spawns in place of `chrome-devtools-mcp` for a container voice | `fetch(\`${BASE}/mcp\`, { headers: { authorization: \`Bearer ${TOKEN}\` } })` |
| `packages/harness-local/gate-broker.mjs` | nothing outside this repo: a directory of files under `~/.local/state/agent-escalation/gates/` (`ESCALATION_GATES_DIR` overrides it) | **neutral** (a store this product owns) | a gate is written once under a fresh id; its answer is `<id>.resolved.json`, created exclusively, so two processes answering one gate cannot both land and no lock exists to leave behind; `prune()` (housekeeping, called by the escalation service) is beside it |
| `packages/core/sync-agents.mjs` | `tenant.yaml` plus LibreChat's own HTTP API | **neutral** | reads the tenant file, writes `librechat.yaml`'s `modelSpecs` block over HTTP |
| `packages/cli` (`render`/`up`/`doctor`) | `docker compose`, the proxy's and the tunnel's own HTTP endpoints | **neutral** | `doctor` and `render` name `omp` only for the coding agent; nothing there requires it |
| the rendered `librechat.yaml` (the LibreChat container) | the provider the tenant declares; an `anthropic` provider's `baseURL` is rendered as `ANTHROPIC_REVERSE_PROXY` | **neutral** | `packages/core/render-env.mjs` writes the address from the provider, not from the box |

## State that lives outside the repo, and what a fresh box loses without it

| Path | Holds | Lost on a fresh box unless restored |
| --- | --- | --- |
| `~/.local/state/assistant/<id>/` | everything `render` writes: `librechat.yaml`, `librechat.env`, `secrets.env` (0600), `compose.env`, `agents.json` (voice to LibreChat agent id map), `caddy/`, `svc/`, `<tenantDir>/build/avatars` | regenerated by the next `render`, except `agents.json`'s id map, which is what stops `sync-agents.mjs` from creating duplicate agents on a name collision |
| `<tenants root>/<id>/` (`ASSISTANT_TENANTS_ROOT`, default `~/.config/assistant/tenants`) | every tenant's own directory: `tenant.yaml`, `prompts/`, `legal/`, brand assets, `docs/` (`docs/tenants.md`, "The tenants root") | a separate private repository the operator keeps, never part of this one: clone it back under the tenants root |
| `<clients dir>/<tenant>/` (`ASSISTANT_CLIENTS_DIR`, default `~/.config/assistant/credentials`; a ref's explicit `path:` may point at another directory) | every credential value a `tenant.yaml` ref resolves to: `CREDS_KEY`, `CREDS_IV`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, one token file per `tenant.inbox.senders` entry (`DISPATCH_INBOX_TOKEN` today; LOR-405, the matching userId lives in `tenant.yaml` itself, not a file), `TENANT_PUSH_PUBLIC_KEY`, `HINDSIGHT_API_KEY`, the tracker PATs, a Slack app pair, a staff-hub token | **irrecoverable from this repo**: nothing in git can regenerate a real credential, so this directory is the one thing a box migration has to carry across by hand, never by clone. `docs/tenants.md`'s "What a fresh box must carry by hand, per profile" table is the per-`deploy.profile` breakdown (LOR-413/414): an `ec2-nginx` tenant's own root is typically a KMS-encrypted EBS volume, not this default path at all |
| `<root>/admin/.local/state/assistant/<id>/data` (`ASSISTANT_DATA`) | LibreChat's own Mongo/Meilisearch volumes: every conversation, every uploaded file, every stored MCP OAuth token | irrecoverable: a fresh `up` starts a new, empty LibreChat, not a restored one |
| `~/.local/state/librechat-push` | recorded Web Push subscriptions (`tenant-push`), bind-mounted into the container | lost, silently: the fix is each browser re-subscribing on its next visit, not a restore |
| `~/.local/state/agent-pickup/`, `~/.local/state/agent-handoff/`, `~/.local/state/agent-escalation/`, `~/.local/state/browser-guard/` | dispatch's run records and reservation lock, the one-open-handoff ration, the escalation service's delivered-gate record (`state.json`) and decision links (`decisions/`, tokens kept as hashes), the browser gate's pending/approved maps | ephemeral by design: losing any of them at worst re-asks a question already answered or re-runs a reservation check, never loses a merged PR or a credential |

### On a compose installation, and what `assistant backup` carries (LOR-778)

A compose installation (`docs/install.md`) keeps its state under one root and in the engine's volumes. `assistant backup` writes every row below as one encrypted file, and `assistant restore` puts it
back on a fresh installation of the same tenant id; the third column is what is lost for good when a part is missing from the copy, or the machine is lost with no copy.

| Part (under the root, `admin/` is the administrator's home, `home/` the services') | Holds | Lost without it |
| --- | --- | --- |
| the head's database (`admin/.local/state/assistant/<id>/data/mongo`, dumped as one archive) | conversations, messages, accounts and their password hashes, agents, stored connector tokens, preferences | irrecoverable: a new, empty head with no one able to sign in |
| `admin/.config/assistant/credentials/<id>/` (and the files a `path:` ref names under the credentials directory) | every credential: the head's `CREDS_KEY`/`CREDS_IV` and JWT secrets, the database password, every service's bearer, model and connector keys, the browser master secret, the first admin's login | irrecoverable: nothing can regenerate a real credential. Without `CREDS_KEY` and `CREDS_IV` every stored connector token in the database is unreadable |
| `admin/.config/assistant/vault.key` and `vault-keys/` | the key every credential typed into the Settings area is sealed with, and the keys a rekey retired (an envelope names the key it was sealed with) | irrecoverable: those credentials are envelopes nothing opens, and each has to be typed again; without `vault-keys/` after a rekey, whatever a backup holds under a retired key |
| `admin/.config/assistant/identity/<id>.key`, `audit/<id>.key` | the key the head signs a person's identity with (every service verifies it), and the key of the audit trail's chain | a new identity key signs everyone out of every service until they sign in again; a new audit key makes the existing trail fail its check |
| the Hindsight volume (`librechat_hindsight-data`) | every archive of the installation's memory, its database included | irrecoverable: the memory starts empty (the keys alone do not carry it) |
| the browser profile volumes (`assistant-browser-<id>--<profile>--profile`, and `--workspace`) | Chrome's cookies and logins of every voice's browser and every profile made in Settings; a made profile is the volume and its three labels (that it was made, its port, its purpose) | the logins are lost (each needs a cookie export again); a made profile ceases to exist |
| `admin/.config/assistant/tenants/<id>/` and its git history | the tenant file, prompts, legal pages, brand, and the history the Settings area's undo walks | the tenant has to be rebuilt by hand; with the history gone, no undo |
| `admin/.local/state/assistant/<id>/settings/`, `agents.json`, `browser-gate.key`, `broker.key` | the audit trail and the jobs of the Settings area, the record of made profiles, the sealed index of every secret (`secret-index.sealed`), the GitHub App's records, the voice-to-agent map, the browser gate's key | the audit trail starts over; the index is made again at the next start of Settings (it holds no value); a lost `agents.json` makes the next sync create duplicate agents |
| `admin/.local/state/assistant/<id>/artifacts`, the skills working copy, `push/` and `admin/.config/assistant/librechat-vapid.json` | saved artifacts, the learned skills, the phones' push subscriptions and the push key pair | artifacts and learned skills are lost (the skills repository on the remote holds the skills, not the working copy's unpushed state); push subscriptions are lost silently, and a new push key pair makes every phone subscribe again |
| the head's files (`.../data/uploads`, `images`, `gws`, `subscription-proxy`) and the `librechat-data` volume | uploaded files, the Google Workspace tokens of `gws`, the subscription proxy's accounts | uploads are lost; the Google and subscription accounts have to be signed in again |
| `home/.local/state/` (`broker/`, the secrets broker's ledger of leases and its audit chain, `agent-escalation`, the watches, the pages, `routine-notify`) | the gate store, a watch's last seen value, saved pages, scheduled-chat notices, the leases in force and the broker's own audit chain | ephemeral by design for the gate store; watches and pages are lost; a broker's lost ledger ends every lease (callers ask again), its lost audit chain starts over |
| `proxy-data` (the proxy's certificates and ACME account) | the ingress's certificates | re-issued on start; a fresh account counts against the certificate authority's limits |
| `admin/.local/state/assistant/<id>/update/` (`release.json`, `previous/`, `status.json`, `update.log`) and `head-switch/` | the release the installation runs (its version and image digests), what a rollback restores, the last update's progress, and the head the door forwards to | not in a backup (a restored installation has no history of updates): the installation runs what `install.env` names and says no version until the next update; the door's file is rendered again |
| `admin/.config/assistant/credentials/<id>/registry-login` | the pull token for the registry releases come from | an update cannot pull until it is given again (`ASSISTANT_REGISTRY_USER`/`ASSISTANT_REGISTRY_TOKEN` to `install.sh update`) |

Not in a copy, because each can be made again from the product: the images, the search index, caches, a coding agent's worktrees and the repositories under `home/projects`.
A box that ran the old devbox layout moves in once: `assistant backup --from-devbox` reads the rows of a devbox (and the Chrome profiles of `~/.local/share/chrome-profiles`) from where that layout kept them.
