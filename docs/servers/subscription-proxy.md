# The subscription proxy

An administrator connects the installation's Claude and ChatGPT (Codex) plan accounts from Settings and gives each to people and to the internal services that run with no person (a person may
also sign in to their own), and a turn on a `subscription` provider spends only the accounts given to the person whose turn it is (a service, the accounts given to it). The engine is CLIProxyAPI (`eceasy/cli-proxy-api`, router-for-me, MIT), a container of the compose
project; no API key. This page is the deploy half: what runs, where, with which files and keys, and how to move the
pinned image. How an account is signed in, given, owned and read is `src/providers/subscription-proxy.mjs` and the Accounts API of the
Settings service. The head asks that service which accounts a turn may use, so a `subscription` provider needs `features.settings`.

The plan accounts of Settings (the "Accounts and keys" table of the Models and accounts area) appear wherever the proxy runs (`subscriptionProxyEnabled` in the head's startup config, from
`TENANT_SUBSCRIPTION_PROXY_URL`) and offers an administrator every plan the proxy speaks, even before a `subscription` provider of it
exists. That is how an installation moves onto a plan without a gap: the administrator connects the account first, then the providers
switch. A person's own Account settings offer only the plans a model of their role spends.

## What runs

| | |
| --- | --- |
| Gate | `features.subscriptionProxy` (a `subscription` provider requires it). Off, no container, no file, no key. |
| Compose service | `subscription-proxy` (container `vera-subscription-proxy`), profile `subscription-proxy`. `features.subscriptionProxy` puts the profile into `COMPOSE_PROFILES` (`src/cli/lib/render.mjs`, `COMPOSE_PROFILE_FEATURES`) on every deploy profile, so `veractl up` and the Settings apply start it like `meilisearch`. |
| Not a `SERVICES` entry | It is not a row of `SERVICE_FEATURE` and not a `service-spec.mjs` entry (it is not a `run-service.mjs` service). |
| Image | `eceasy/cli-proxy-api`, pinned by tag and by the digest of the manifest list (`SUBSCRIPTION_PROXY_IMAGE` in `src/providers/subscription-proxy.mjs` and `image:` in `compose.yml`; a test keeps them equal). `deploy/pins/bump.mjs`, run by hand when a release is prepared, proposes newer releases (`docs/install.md`, "Pins"). |
| Network | `network_mode: host`, no `ports:`. The rendered config makes it bind `127.0.0.1:<port>` itself (`VERA_SUBSCRIPTION_PROXY_PORT`, default 8331). Nothing publishes it and no tunnel or ingress route reaches it: only the head and the host services (Settings, budget guard) call it. |
| Hardening | uid 1000, read-only root, `cap_drop: [ALL]`, `no-new-privileges`, tmpfs `/tmp`, `init`, 512 MB, 256 pids. The only writes are the two mounts below. |
| Healthcheck | None: the image has no shell and no HTTP client. `doctor` is the probe. |

## Configuration in `tenant.yaml`

```yaml
features:
  settings: true
  subscriptionProxy: true
models:
  providers:
    - id: plan-claude
      kind: subscription
      service: claude          # or `codex` for a ChatGPT plan
      label: Claude plan
      models:
        - { id: claude-sonnet-5, label: Claude Sonnet 5 }
  services:
    research: { model: plan-claude/claude-sonnet-5 }   # optional: a service may be given accounts too
```

A `subscription` provider requires `features.subscriptionProxy` and `features.settings`. The port is `VERA_SUBSCRIPTION_PROXY_PORT` (default 8331); the pinned image and the proxy's own keys need no tenant setting.

## Files and keys

| Path | What | Made by |
| --- | --- | --- |
| `<state>/subscription-proxy.yaml` (0600) | the proxy's config (`proxyConfig()`): loopback host and port, both keys, `force-model-prefix: true`, panel and usage statistics off. Mounted read-only at `/CLIProxyAPI/config.yaml`. | `veractl render` |
| `<data>/subscription-proxy` (0700) | the persisted sign-ins (`/auths`, one file per account, holding the upstream tokens). The render user must be uid 1000, like the container: docker would make a missing source root-owned and the container could not write a sign-in. | `veractl render` |
| `<credential root>/subscription-proxy-api.key` (0600) | the client key the head presents, and each service whose model is on a plan. Reaches the head as `SUBSCRIPTION_PROXY_API_KEY` in `secrets.env`, only when a `subscription` provider exists. | `ensureProxyKeys` at render, never rotated |
| `<credential root>/subscription-proxy-management.key` (0600) | the management key: Settings (which reads the real credentials directory), the budget guard and each service whose model is on a plan (its own copy under `<state>/svc/<service>/credentials`, through `SERVICE_CREDENTIALS`) present it to `/v8/management/*`, which also needs a loopback client. The head never has it. | `ensureProxyKeys` at render, never rotated |

`<credential root>` is `<clients dir>/<tenant id>`. Rotating a key: delete the file and render; the
config and every holder follow on the next `veractl apply`.

The head gets `TENANT_SUBSCRIPTION_PROXY_URL=http://127.0.0.1:<port>` in `librechat.env`. Both plans are `endpoints.custom[]`
entries named by the provider's id and keyed by the client key (`${SUBSCRIPTION_PROXY_API_KEY}`): a ChatGPT plan at `<url>/v1`, a Claude plan at `<url>`
with `provider: anthropic`, so the head speaks Anthropic Messages to it (the Anthropic client appends `/v1/messages` itself, and the proxy takes the
key as `x-api-key` there). A Claude plan therefore sets no `ANTHROPIC_*` variable, and an Anthropic key or Vertex, which render
LibreChat's built-in `anthropic` endpoint, can sit beside it (`docs/design/DECISIONS.md`).

## Web search through the proxy

A voice on a plan searches the web with its model's own tool, with no MCP call (`docs/servers/websearch.md`): a Claude plan sends Anthropic's `web_search_20250305` server tool to `/v1/messages`, a ChatGPT plan switches the turn to `/v1/responses` with `{ "type": "web_search" }`. Both are answered through this proxy. When you move the pinned image, include one native search of each kind in the proof.

## Titles, cloaking and the date

The proxy cloaks a Claude plan's requests as Claude Code: it adds its own `You are Claude Code` system prompt to every `/v1/messages` call, whatever the caller sent. LibreChat's default title method (`completion`) sends the instruction and the conversation as one user message with no system prompt of ours, so the cloaked prompt wins and the model sometimes answers the conversation instead of titling it (an intermittent failure, which is why titles look fine most of the time).

A Claude plan's custom endpoint therefore renders `titleMethod: structured` (`buildEndpoints`, `src/render/render-librechat.mjs`): the agents library binds a `{ language, title }` tool with `tool_choice: { type: "tool", name: "extract" }` and reads the title from the tool call's arguments, so prose cannot be the answer. The proxy keeps the tool and the forced `tool_choice` and returns the tool call under the same name. It is the endpoint's setting, not a tenant knob, and it covers the title model and a title written with the conversation's own model alike. A ChatGPT plan and every direct key keep `completion`.

A bad title is then bounded: `sanitizeTitle` (in `apps/librechat/packages/api/src/utils/sanitizeTitle.ts`) strips `<think>` blocks, collapses whitespace and cuts at 200 characters, and an empty one becomes `Untitled Conversation`. A model call that throws saves no title and the conversation keeps `New Chat`. To check, start a chat with a question about Claude Code itself and read the sidebar title, or read the plan's `titleMethod` under `endpoints.custom[]` in `<state>/librechat.yaml`.

**The date the model is told.** The same cloaking adds a `# currentDate` block, "Today's date is <date>.", to the first Claude request of a session (`claudeCodeCurrentDateReminder` in CLIProxyAPI's `claude_executor_cloaking.go`). The date is taken in the container's `TZ` unless the account's metadata or the config's `claude-header-defaults.timezone` names a zone, and the image defaults to `Asia/Shanghai`, which puts the date a day ahead for Western Europe in the evening. The compose service therefore sets `TZ` from `VERA_TIMEZONE`, which `veractl render` writes into `compose.env` from the tenant's `locale.timezone` (`UTC` when it names none). To check, read the time on the proxy's own log lines (`docker logs vera-subscription-proxy --since 2m`), which Go writes in the zone the reminder uses; do not trust `docker exec ... date`, because the image's `Etc/UTC` zone file holds Shanghai's rules while Go reads `TZ=UTC` as UTC without opening it. A named zone such as `Europe/Rome` is read from its own, intact file.

## Whose account serves a turn

An administrator connects any number of Claude and ChatGPT accounts and gives each to one or more people; a person may hold several
accounts per service and may still connect their own. A turn is routed only across the accounts given to the person whose turn it is,
and taking one away stops its use on the next request. How, and why this way (`docs/design/DECISIONS.md`):

- **What CLIProxyAPI offers** (v8.0.40, source read): a credential file has one optional `prefix`; with `force-model-prefix` a request for
  `<prefix>/<model>` is served only by credentials carrying that prefix, and an unprefixed model only by unprefixed ones; credentials
  that share a prefix are balanced round-robin (the routing strategy of the rendered config); a model name carries one prefix, so one
  request can name one prefix, never a set. There is no per-credential access list, and a credential copy kept per person would diverge
  (refresh tokens rotate: two files for one account invalidate each other).
- **The mechanism.** One prefix per account (`accountPrefix`: an HMAC of the credential's name under the identity key) and a note on the
  credential naming who it is given to (`src/services/settings/accounts.mjs`). The head asks the Settings service, before every request of a
  turn, for the accounts the verified session user may spend (`GET /v1/accounts/route`, the signed identity of the session, nothing a
  client or a model sends names the person), takes the first one's prefix and, when that account answers with a limit (429) or a
  signed-out error, sends the same request with the next one's. The service orders them by room left (a window used up goes last, else
  the fullest window ascending), so a person given two accounts is served by either and the one with room is the first choice. A person
  may turn that switch off per plan (Settings, Models and accounts): `route` then answers exactly one account, the one they chose
  (else the earliest-added usable one they hold), even when it is at its limit, so the turn fails with that account's own limit message
  instead of moving to another; it answers `[]` when that account is not usable or no longer theirs. Every caller tries only what `route`
  returns, so the head and the coding agents' relay honour it without a rule of their own.
- **Isolation.** A person's turn only ever carries the prefix of an account given to them, since the head takes prefixes from that answer
  and from nowhere else; the proxy would serve any account to a request that named its prefix, but no person can learn a prefix (the head's
  `route` is not forwarded to a browser) or compute one (the identity key is the head's and the host services').
- **Accounts.** `docs/servers/settings.md`, "Accounts", has the sign-in, the move question and the routes.
- **A repeated sign-in** to an account someone else holds no longer takes it over: the service puts the credential's prefix and note back
  and asks the signer whether to move it (or, for an administrator, share it); only the confirmation changes it.

## A service holds an account

Four services run with no person at the keyboard (`docs/tenants.md`, "`models`"). When one of `translation`, `skills` or `research` has its model on a
`subscription` provider, it spends the accounts **given to that service**, the way a person spends theirs: `service:<id>` sits in the account's holders (`g` in the
note) next to the emails, set from the same Manage panel (`PUT /v1/accounts/:id/access`, `docs/servers/settings.md`; a service always takes every model, `{"w","m"}` is for people and roles). A title is made inside a person's own turn, so
`titles` is never a holder: that person's accounts pay.

- **The prefix.** The account keeps its own prefix (`accountPrefix`), stamped when it was given: the pool never made a prefix per holder, only one per account, so a
  service does not get a prefix of its own. The service computes the prefix of each account that names it from the account's credential name and the
  installation's identity key (the host services hold that key, as for every identified call), and never learns another's.
- **The call** (`src/providers/provider-client.mjs`, `service-subscription.mjs`). A Claude plan: `POST <proxy>/v1/messages` with the client key as `x-api-key` and the model
  `<prefix>/<model id>`. A ChatGPT plan: `POST <proxy>/v1/chat/completions` with the client key as a Bearer token, or `/v1/responses` for a web search. The first account answers; a
  limit (429) or a signed-out account (401, 403) makes the service try the next one it was given, and anything else stops. An error text never carries the key or a prefix.
- **Which files.** The service reads the proxy's credential list with the management key and presents the client key: a service whose model is on a plan is given copies of
  both key files (`SERVICE_CREDENTIALS`, `src/install/service-spec.mjs`), as the budget guard is given the management key. A service on an API key is given that provider's key
  and neither.
- **No account given** is a refusal with the reason, never a fallback to another account or provider: translation posts the original text, the learner skips and reads the same
  conversations once an account is given, research answers a tool error, and Settings shows the service in "Una cosa richiede la tua attenzione" and on its row.
- **Web search** by a service goes the same way as by a voice: Anthropic's `web_search_20250305` server tool to `/v1/messages` for a Claude plan, `{ "type": "web_search" }` to
  `/v1/responses` for a ChatGPT plan ("Web search through the proxy" above); that is why `research` may sit on a plan.

## The memory role holds an account

On the compose install Hindsight runs on a bridge of its own and extracts what a retain keeps with the tenant's memory model (`models.routing.memoryAgent`). When that model is on a
`subscription` provider, the memory role is a holder like the four services above: `service:memory` sits in an account's holders (Settings, "Manage", "Memory: Hindsight inside the installation"; `ACCOUNT_SERVICE_IDS`),
and the accounts that name it are the only ones that pay for a retain's extraction.

- **Why a relay.** The proxy binds the host's loopback, which Hindsight cannot reach, and its config has one `host`, so it cannot also bind the bridge without leaving loopback only. `src/services/memory-gate/model-relay.mjs`, run by the memory gate's container (host network), listens on a Unix socket, `model-relay.sock` in `<root>/run/sockets/memory/`, and calls the proxy on the loopback like any service. It listens on no address of the host, since a host firewall such as `ufw` drops a container's packets to those; Hindsight reaches the socket through `hindsight-relay`, a neighbour on its bridge at `172.30.6.12:8334` that forwards to it (`docs/servers/hindsight.md`, "A plan as the extraction model").
- **The call.** Hindsight sends its own key and the bare model id; the relay refuses any other key, any path but the plan's, and anything of `/v8/management/*`. It asks the proxy for the
  credential list with the management key, keeps the signed-in accounts of the plan whose holders name `service:memory`, computes each prefix (`accountPrefix`) and posts the request with
  `model: <prefix>/<model id>` and the client key (`x-api-key` for `/v1/messages`, a bearer otherwise). A 429, 401 or 403 tries the next account the role was given; anything else stops.
  Hindsight never holds the client key or a prefix.
- **Which files.** The memory gate's container is given copies of both key files (`SERVICE_CREDENTIALS`, only when the memory model is on a plan) and the identity key, like a service on a plan.
- **No account given** is a 503 whose message is the service sentence (`no Claude account is given to the "memory" service: give it one in Settings, Models and accounts, or choose a model on an API key`),
  never a fallback to another account or provider; a retain says why it failed and the next one tries again.
- **Not here.** `bedrock` and `vertex` stay refused by the render (`docs/install.md`, "Memory: Hindsight inside the installation").

## The agents spend the pool

On the compose install a coding agent (Claude Code, Codex, omp) runs in a container on the agents' bridge, where the host's loopback is not, and it spends the accounts of the person whose run it is: the
same pool, the same route and the same order as the chat, so an account given to a person, taken from them, or put first by their own choice applies to their agents' next request. Gemini keeps its Settings
sign-in. How a run is wired is `docs/servers/dispatch.md` ("omp on a compose install spends the pool"); the relay in the middle is this section.

```
agent --(the run's token, the model `claude-opus-5-5`)--> relay --(the proxy's client key, `<prefix>/claude-opus-5-5`)--> proxy
```

- **Where.** `src/services/dispatch/agent-relay.mjs`, in the dispatch service's process, on a Unix socket, `relay.sock` in the agents' directory of sockets (`<root>/run/sockets/agents/`); the agent's container mounts that directory read-only and a forwarder it starts reaches the socket at `http://127.0.0.1:8335` inside the container (`docs/servers/dispatch.md`, "How a container reaches the run's services"). It starts with the
  dispatch service when the install serves its agents from the pool (`servesAgentsFromPool`: `features.dispatch`, `features.subscriptionProxy`, `features.settings`; `relay` is then one of `VERA_AGENT_PATHS`) and stops with a sentence naming the path when it cannot make its socket.
  The dispatch service is given copies of the proxy's client key and the Settings key for it, and never the management key (`SERVICE_CREDENTIALS`).
- **Paths.** The plans' own: `POST /v1/messages` and `/v1/messages/count_tokens` for Claude, `/v1/responses` and `/v1/chat/completions` for ChatGPT; the path decides the plan. Nothing of the proxy's management
  API, no model list, no other verb: a 404.
- **Who.** Each request carries the run's token (a bearer, or `x-api-key`, which is how an API key is sent). The token is a file `<state>/agent-relay-runs/<sha256>.json` holding the run, the person's user id and
  email and an expiry (`relay-tokens.mjs`); dispatch writes it when the run starts and removes it when the run ends. An unknown, expired or revoked token is a 401 before anything is asked. The relay then asks
  the Settings service for the accounts of that person on the path's plan (`GET /v1/accounts/route`, the signed identity built from the token's record with the installation's identity key, audience `settings`,
  30 seconds): the identity header, query and body the agent sends are never read, so a token of person A cannot route as person B.
- **How.** The first account's prefix goes in front of the model and the request is sent to the proxy with the proxy's client key (`x-api-key` for Messages, a bearer otherwise); a 401, 403 or 429 tries the next
  account in the order the route gave, anything else is the answer, and with none left the agent gets the last account's own answer, so it says what the plan said. The body is the agent's own apart from the
  model (a web search tool, thinking, its tool list reach the proxy as sent; a compressed body is decoded first), the agent's headers go on except its token, an identity header and the framing, and the answer
  comes back byte for byte, streams included. The agent going away ends the proxy's request.
- **No account (any more)** is a 403 `permission_error` that says so and where to get one ("No Claude account is given to you (any more), so this agent has nothing to spend. Ask an administrator to give you one under
  Settings, Models and accounts."); a Settings service that does not answer is a 503 the agent retries. Nothing falls back to another account, another plan or a key.
- **What an agent sends**, as observed with the pinned agents against a stand-in proxy: Claude Code (claude-agent-acp 0.93.0) sends `Authorization: Bearer <token>` to `<base>/v1/messages?beta=true`,
  thinking blocks and `WebSearch`'s own request (with Anthropic's server-side search tool) included, and a small first request with no tools; Codex (codex-acp 2.2.2, codex 0.160.1) sends the Responses wire with the
  token as a bearer (models from `gpt-5.6` on put their tools in an `additional_tools` input item, which the relay passes as it is); omp (18.12.2 and 18.16.0) sends Messages with both `x-api-key` and a bearer for a Claude account; for a ChatGPT account its bundled OpenAI provider ignores `OPENAI_BASE_URL` (it sent the token to api.openai.com), so omp is given a custom `pool-chatgpt` provider (`models.yml`) that sends Responses to the relay.
- **Not here.** An install without the proxy or Settings, and Hindsight's extraction (the memory role's own relay, above).

## Moving an installation onto the pool

The head asks the Settings service for every turn, so the order is: the Settings service first (`veractl apply` restarts it), then the head image (`node deploy/overlay/build.mjs`, `veractl up`). A head in front of an older Settings service is refused with the account text, because the older service has no `route` read. The head reads `TENANT_SETTINGS_URL` and `TENANT_SETTINGS_API_KEY`, which `features.settings` already renders. No tenant file change, credential change or sign-in is needed. An administrator opens Settings, Models and accounts, "Manage" on an account (its "who uses it" list: each person or role with all models or a chosen subset); the list of holders is the whole truth.

## Upgrading the pinned image

1. Read the release notes of the new CLIProxyAPI tag, and check `/v8/management/*`, `config-version`, `force-model-prefix` and the
   `credentials` and `oauth` routes `subscription-proxy.mjs` calls still exist.
2. Get the manifest-list digest: `docker buildx imagetools inspect eceasy/cli-proxy-api:<tag>`.
3. Change the string in `compose.yml` and `SUBSCRIPTION_PROXY_IMAGE` together (the test fails otherwise), and the version in `proxyConfig` if the config layout moved.
4. Prove it from a render into a throwaway state and data directory on a spare port (not the live ones): the container starts read-only,
   `GET /v8/management/credentials` with the management key answers `{"files":[]}`, `GET /v8/management/oauth/auth-url?provider=claude`
   returns a `https://claude.ai/oauth/authorize?` URL, and nothing answers on any non-loopback address.
5. `veractl apply`. Sign-ins persist in `<data>/subscription-proxy`; an account the new version cannot read shows `expired` in Settings and is signed in again.

## Checking it

With the feature on, `veractl doctor` prints one `subscription-proxy` row: the compose service is running (and healthy where an image says so), the management
API answers on loopback to the management key and `accounts()` reads (zero accounts is a pass), and the proxy port does not answer on
the box's first non-loopback address. Offline, it is skipped. The proxy has no healthcheck of its own (the image has no shell and no HTTP client), so this row is the probe.
