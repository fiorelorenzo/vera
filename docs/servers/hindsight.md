# hindsight

The memory layer. On a devbox Hindsight runs in its own container (`~/infra/hindsight/`) and is the same
store every coding agent on this box writes to, which is the whole point: a fact learned in a
worker's run is a fact the assistant can recall. On the compose profile it is a service of the installation itself (below),
and nothing of the host is involved.

## Hindsight as a service of the installation (LOR-763)

`deploy.profile: compose` with `features.memory` runs two containers of `deploy/compose/compose.yml` that a devbox does not have: `hindsight` and, in front
of it, the `memory-gate` the devbox runs as a unit. What differs from `~/infra/hindsight` is only where things are:

| | devbox | compose install |
| --- | --- | --- |
| image | `ghcr.io/vectorize-io/hindsight@sha256:84ab...` (0.9.2, the full image: its own Postgres, local embedders), pinned in the devbox's own `packages/memory/docker-compose.yml`, which stays there | `ghcr.io/vectorize-io/hindsight:1.2.1@sha256:d2bc...` (the full image of 1.2.1: its own Postgres, local embedders and the `hs-rerank-1` reranker; `HINDSIGHT_IMAGE` in `packages/memory/hindsight-compose.mjs`, kept equal to `compose.yml` by a test) |
| database | the image's own Postgres in the volume `hindsight_hindsight-data` | the same, in the volume `librechat_hindsight-data` |
| address | `127.0.0.1:8888` published, and the UI on `9999` | none published; `172.30.6.10:8888` on the `assistant-memory` bridge, reachable from the host's network namespace (the gate, the head's memory page) and nowhere else; no UI (`HINDSIGHT_ENABLE_CP=false`) |
| configuration | `hindsight.env` by hand | `<state>/hindsight.env`, written by `assistant render` (`hindsightEnv`), 0600 |
| extraction model | `omp auth-gateway` on the box | the tenant's memory model (`models.routing.memoryAgent`) on one of its providers, paid with that provider's key, or, on a plan (`subscription`) provider, with an account given to the memory role through the relay below; `bedrock` and `vertex` are refused |
| gate upstream | `MEMORY_GATE_HINDSIGHT_URL`, default `127.0.0.1:8888` | the same variable when set, else `172.30.6.10:8888` (`hindsightUrlFor`, which the head's memory page uses too) |
| banks | made when first written; the memory gate turns Memory Defense on for each bank the first time it sees it (`packages/memory/defense.mjs`), and `apply-memory-defense.sh` does the same by hand | the owner's (`<id>-owner`) and the group's (`<id>-team`) made by the installer with Memory Defense on (`packages/memory/banks.mjs`); another person's by Hindsight on their first write, and the memory gate puts the same policy on it before that write is forwarded (a bank's config is per bank; a failure to set it is a 503, nothing is forwarded) |

**A plan as the extraction model (LOR-792, LOR-816).** The subscription proxy is the install's own container on the host's loopback, which Hindsight's bridge cannot reach, and a plan's
accounts are given to holders, not to a process that names one. Between them is the model relay (`packages/memory/model-relay.mjs`), run by the memory gate's process (which shares
the host's network namespace, so it reaches the proxy's loopback), on a Unix socket, `model-relay.sock` in `<root>/run/sockets/memory/` (made by the installer and `assistant up`, uid 1000, mode 0755, socket 0660). It listens on no address of the host: a host firewall such as `ufw` drops every packet from a container to the host's own addresses, the bridge's gateway included, which is what the earlier listener on `172.30.6.1:8334` met (measured 2026-11-03: 169 timed-out model calls in 24 hours). Between Hindsight and the socket is `hindsight-relay`
(compose profile `hindsight-relay`, on only for a memory model on a plan; the services image, uid 1000, a read-only root, no capability; `assistant-hindsight-relay` at `172.30.6.12` on the memory bridge; the memory socket directory mounted read-only; `node packages/install/socket-forward.mjs` with `FORWARD=8334=<memory dir>/model-relay.sock`, the same forwarder code an agent's container runs): a neighbour of Hindsight on its bridge, reached by bridge traffic, which Docker accepts itself (container to container on one bridge; `hindsight-loopback` already relies on the same). It is a neighbour, not a sidecar sharing Hindsight's network namespace (`network_mode: service:hindsight`) and not a wrapper of Hindsight's entrypoint: Hindsight's container, a third party's image, is never touched, no entrypoint or internals of it are depended on, and recreating or restarting it cannot leave the path dead (a container that shares another's namespace keeps the dead namespace when the engine, not compose, restarts the other). It depends on one thing, Docker's default of allowing traffic between containers of one bridge (not `icc: false`). The relay's container is healthchecked (`socket-health.mjs`), and `assistant doctor` has a row, `path Hindsight -> its model relay`, which runs `curl` to `172.30.6.12:8334` inside Hindsight's own container. Hindsight is
pointed at `http://172.30.6.12:8334` (`HINDSIGHT_API_LLM_BASE_URL`, an Anthropic client for a Claude plan, an OpenAI one at `/v1` for a ChatGPT plan) with its own key as the model's key, and the relay
answers only a `POST` to the plan's own paths (`/v1/messages`; `/v1/chat/completions` and `/v1/responses`) with that key. For each call it lists the accounts that name
`service:memory` among their holders (`createServiceSubscription`, the proxy's management key and the identity key, both given to the gate's container only when the memory model is on a plan),
puts the first one's prefix on the model (`force-model-prefix`, `accountPrefix`) and sends it with the proxy's client key; a 429, 401 or 403 moves to the next. So the account is the memory role's:
another person's is never named, Hindsight holds no key of the proxy's, and giving or removing an account changes the next call without restarting Hindsight. With no account given the relay answers
503 with the sentence a service gets, and a retain says why it failed.

Hindsight authenticates (`ApiKeyTenantExtension`, the `HINDSIGHT_API_KEY` credential the installer makes), starts without verifying the model (a key still to be given
in Settings does not keep memory from answering; a retain says why it failed) and holds the devbox's two lessons: a fixed worker id, so a task left `processing`
is recovered after a recreate, and a `shm_size` of 1 GB, which the bundled Postgres needs for a parallel query. The upgrade is a new tag and digest in both places, never `latest`,
checked as "Upgrading" below says.

### Upgrading (LOR-888: 0.9.2 to 1.2.1)

A bump is a new tag and the digest of its multi-arch index (`docker buildx imagetools inspect ghcr.io/vectorize-io/hindsight:<tag>`; the full image, never `-slim`) in `HINDSIGHT_IMAGE`, in
`services.hindsight.image` and in `DOCKER_GUARD_IMAGES` of `compose.yml`. Before it, `assistant backup`: the migration runs on start and starting the old image again does not undo it. An update that moves the image copies the `hindsight-data` volume aside first and
puts it back if that update is undone; a later `assistant rollback` across it is refused (it names the release it cannot go back past), and going back is the backup restored. What each bump is checked against, and what 1.2.1 asked for:

- **The environment.** Every `HINDSIGHT_API_*` name `hindsightEnv` renders is looked up in `hindsight_api/config.py` of both images (`docker run --rm --entrypoint sh <image> -c 'cat /app/api/hindsight_api/config.py'`).
  1.2.1 dropped five names nobody here sets (`LLM_STRUCTURED_OUTPUT_FORCED_TOOL`, `LLM_SUPPORTS_MAX_ITEMS`, `MENTAL_MODEL_REFRESH_CONCURRENCY`, `REFLECT_PROMPT_CACHE_ENABLED`, `WEBHOOK_DELIVERY_POLL_INTERVAL_SECONDS`);
  `HINDSIGHT_API_RERANKER_MAX_CANDIDATES` is still there with its default of 300 (and per-budget `_LOW`, `_MID`, `_HIGH`), and `HINDSIGHT_ENABLE_CP` is read by the image's start script as before.
- **What the image no longer carries.** No `curl` (0.10 on): the container's healthcheck and the doctor's `path Hindsight -> its model relay` row use the image's own python (`python3 -m hindsight_api.http_probe`,
  a POST made with `urllib`; python is in both images). The start script gives the API and Postgres up to 60 s to stop cleanly, so the service sets `stop_grace_period: 75s` (an idle stop took about 7 s).
- **The reranker.** 1.2.0 made `hindsight-ai/hs-rerank-1` (a small ModernBERT, 251 MB) the local default in place of `cross-encoder/ms-marco-MiniLM-L-6-v2`. Its weights are in the image, so there is no download on first start. Both
  images fetch the small metadata files of their models from huggingface.co when the container is created and fail to load them with no network at all, unless `HF_HUB_OFFLINE=1` is set (tried with the models' own loader on
  each image; it is not set here). Measured on the owner's copy, reranking 100 candidates took about the same time as the old model (the box at a load of 10 to 20: 6.5 s against 6.2 s on one round, 6.6 s against 8.0 s on
  the other), so the setting of 100 stays; the same recall returned 56 results on both, 48 of them the same.
- **REST.** No route was removed or renamed (the knowledge routes stay as aliases until 2.x); every answer the gate, the head's memory page and the cleanup read gained fields and lost none, except the list of mental
  models, which is metadata only unless `detail=content` is asked for (the cleanup asks). The bank, alias and mental-model identifiers follow one rule in 1.2.1; the names an install makes (`<identity>`, `<tenant>-team`,
  `<identity>-<user key>`: lowercase letters, digits and hyphens) were created, read and written on the copy. New routes that bring a bank in or send it out (`/transfer/import`, `/transfer/export`), copy it (`/clone`) or
  re-point its name (`/aliases`) are among the gate's refused ones (`refusedRest`).
- **MCP.** `retain`, `sync_retain`, `recall`, `reflect`, `update_memory` and `invalidate_memory` are unchanged and `delete_bank`, `clear_memories` and `update_bank` still exist. The seven knowledge tools are now page tools:
  `create_page`, `create_page_folder`, `delete_page_node`, `get_page`, `get_page_tree`, `search_pages` and `update_page_node`; `HINDSIGHT_READ_TOOLS` (`packages/core/tenant.mjs`) lists the three that read.
- **The model calls.** A retain's request to the memory model is the same shape as 0.9.2's (`POST /v1/messages` with `model`, `max_tokens`, `system` blocks and `messages`; the schema now sits in a second cached `system` block),
  so the relay and the proxy see what they saw. A reflect asks for structured output (`output_config.format`) where 0.9.2 used tools; Hindsight falls back to a schema in the prompt for good when the endpoint answers
  with a 400 that names `output_config`. Only a real call through the proxy shows what it does: after the upgrade, one reflect and one retain, read in `docker logs assistant-hindsight`.
- **The data.** The migration runs on start. 18 revisions took the database from `d1e2f3a4b5c6` to `05867433a58c` in under 2 seconds (41,741 memories) and only add (`attachments`, `bank_aliases`, a few columns); the
  API answered `/health` 47 s after the container started. `schema-0.9.2.sql` is the schema `merge-banks.sql` (the one-time LOR-638 merge) is written against; its guard compares the exact column lists, so it refuses a database at
  1.2.1 (`memory_units` gained `attachment_ids`): the merge has run, and a second use needs the guard and the schema file regenerated for the new version.

How it was proved: a `pg_dump -Fc` of the live database (read-only, `docker exec assistant-hindsight`), restored into a throwaway container of the old image on a volume of its own, then the new image started on that volume with a
memory model that cannot be reached (a dead address and a placeholder key, so no plan or key was spent), the counts taken in the old and the new, and the gate's and the head's calls made against both (list, stats, tags, operations,
mental models, config, a recall, an invalidate and its revert, a bank and its Memory Defense, an MCP session), then every throwaway container and volume removed. On the 2026-11-18 copy the counts were the same before and after
(`lorenzo`: 5,063 `experience`, 18,280 `observation`, 18,398 `world`; 664 documents, 3,648 chunks, 12,780 entities, 1,459,164 links, 12 mental models, 1,423 operations). The one thing that could not be proved without a plan's
spend is the extraction against the real proxy; a stand-in that answers in the Anthropic shape stored a retained fact and a recall returned it. A fresh volume with `HINDSIGHT_ENABLE_CP=true` (what `memory.loopbackPorts` turns on)
was healthy in 42 s with the control plane answering on 9999 (1.7 GB in use of the 3 GB the service may hold).

Two archives, and every agent reaches them through the memory gate (LOR-638, `docs/design/design-memory-per-person.md`):

- **One archive per person.** Each person of an installation has one private bank (`bankFor` in `packages/core/memory-bank.mjs`: the
  owner's is the memory server's `identity`, anyone else's `<identity>-<user key>`). Every agent that works for the person reads and
  writes it: the chat voice, every client voice, and every coding agent, dispatched or started by hand. Clients, projects and roles are
  told apart by tags (`client:<x>`, `project:<x>`, `role:<x>`), not by separate banks.
- **One group archive per installation** (`<tenant id>-team`), readable by every person and voice. It is a second server, `team-memory`
  (`memory: group`), so the tools say which archive they read. Its write tools are in the head's `approval.ask`: every write shows
  LibreChat's approval card with the text that would be stored and runs only on the person's tap; saying yes in the chat approves
  nothing. A dispatched worker never mounts it.

Every mount is single-bank. The multi-bank `/mcp/` endpoint is not used by anything, because it takes the bank as a tool argument and the
model of one person could name another's.

Cost, measured 2026-09-10: the multi-bank endpoint exposes 39 tools, about 11.7k tokens of definitions, paid on
every message of a conversation that has the server attached. That is why the group tools sit behind `tool_search` and a voice
that only needs to think mounts no memory (LOR-190).

The server ships its own usage instructions, which are more accurate than anything restated
here: the tag conventions and what a recall's scores mean. That is what
`serverInstructions: true` sends.

### For tools of the same machine that already speak to Hindsight directly (LOR-768)

On a box that served its own coding agents from a devbox's Hindsight, those agents keep their memory server's address (`127.0.0.1:8888` for the API, `127.0.0.1:9999` for the UI) and the
same API key (`hindsight-api-key.secret`) after the move, and talk to the install's Hindsight: one archive, never a second one that drifts. This is opt-in and off by default:

```yaml
memory:
  loopbackPorts: { api: 8888, ui: 9999 }   # compose profile with memory on; the host's 127.0.0.1 only
```

The install then runs `hindsight-loopback`, a small container on the memory bridge (172.30.6.11, the services image, `packages/install/tcp-forward.mjs`) that pipes those two ports to
Hindsight's own address (the setting also turns Hindsight's control plane on, `HINDSIGHT_ENABLE_CP`, which an install otherwise leaves off: the UI is what the second port serves), and docker publishes them as `127.0.0.1:<port>` and nothing else; they are never on `0.0.0.0`, so no other machine reaches them. It is a way for tools of
this machine to reach the archive directly, past the gate: the gate's bank rules, tags and Memory Defense do not apply to a caller that holds Hindsight's key, which is why this is for
tools that cannot be pointed at the gate and not a second door for anything new. Choose other ports when the devbox's Hindsight is still running (it must be stopped first: two
Hindsights on one box are two archives). A tool that can name its own address and bearer uses a memory key instead (below), and then the box needs neither port.

## The memory gate

`packages/memory/gate.mjs` (`assistant-memory-gate.service`, loopback port 8333) sits between every agent and Hindsight. It holds
the real Hindsight key and no caller does. A caller is bound to one bank:

- **The head** presents `MEMORY_GATE_KEY` (`packages/memory/gate-key.mjs`) as a bearer token. The bank is the one in the URL, which the
  head fills per signed-in person (`{{ASSISTANT_USER_BANK}}`), never from the browser or the model. The group server's mount sends its author in
  `X-Memory-Tags` (`by:{{ASSISTANT_USER_KEY}}`, the verified user's key, so an administrator sees who wrote each group memory). The voice that is
  calling comes with each tool call as the head's own `_meta` (`assistant/agentId`, set from the agent whose tool runs: a tool argument cannot reach it, `docs/fork.md`,
  "Which voice is calling a memory server"); the gate maps it to a voice (`agents.json`, the voice -> agent map the sync writes, mounted into the gate's container on the compose
  install) and adds that voice's tags (`client:<slug>` from `voices[].client` in `tenant.yaml`, read again when either file changes) to every write, on the one
  `memory` server every voice mounts. A write by an agent that is no voice of a tenant that has a client voice is refused (403, its reads pass), since it could not be tagged; the
  agent is removed from the call before it is forwarded. A worker's and a memory key's calls ignore it.
- **A dispatched worker** presents a per-run token (`run-tokens.mjs`: `issueRunToken`, `revokeRunTokens`) bound to its person's bank and
  to its tags (`project:<repo>`). Any other bank in the URL is refused and an `X-Memory-Tags` header is ignored. The Hindsight key
  never enters a worker's container.
  **Where a worker reaches the gate is the install's to say** (LOR-787, LOR-816). On a devbox a worker runs beside the gate and the run's memory address is
  `127.0.0.1:8333`. On the compose install a worker is a container on the agents' internal network (`assistant-agent-runs`; its run's egress proxy is on the `assistant-agents` bridge, `172.30.5.0/24`) with no route to the host's
  loopback, and no address of the host answers it (a host firewall drops them), so the gate listens on a Unix socket, `memory.sock` in the agents' directory of sockets (`<root>/run/sockets/agents/`, `ASSISTANT_AGENT_SOCKETS`), next to dispatch's `run.sock`.
  The worker's container mounts that directory read-only and starts a forwarder on its own loopback from `127.0.0.1:8333` to `memory.sock` (`packages/harness-local/agent-entry.mjs`; `docs/servers/dispatch.md`, "How a container reaches the run's services"),
  so the run's token URL and, for omp, its staged connection name `http://127.0.0.1:8333`, as on a devbox (`gateOrigin` in `packages/dispatch-mcp/run-memory.mjs`). That socket serves run tokens only: the head's key is refused on it as an
  unknown token, so what reads every person's archive is never presented on a path an agent is on. The gate makes the socket when it starts, and stops with a sentence naming the path when it cannot; the head's
  listener on the host's loopback is unchanged.
- **A person's own coding agents** (LOR-900: omp, Claude Code, Codex, on the machine Vera runs on or any other, outside any dispatch run)
  present a **memory key**, `mk_` + 64 hex (`packages/memory/memory-keys.mjs`). A person makes one on the memory page ("Connect coding
  agents"), names it, sees it once with settings ready to paste, and revokes it there; any person whose role shows the memory page can.
  The head asks the gate for it on the person's behalf at `/keys/<bank>` (GET lists, POST `{ name }` makes one and answers the key once,
  DELETE `/keys/<bank>/<id>` revokes one), with its own key and the bank it fills from the session: the gate answers `/keys` to the head's
  key alone, so a memory key cannot list, make or revoke keys. The gate keeps `<sha256(key)>.json` (id, bank, name, prefix, created) and
  `<sha256(key)>.used` (the last use, written at most once a minute) in `MEMORY_KEYS_DIR`, default `~/.local/state/assistant/<tenant
  id>/memory-keys` beside the cleanup's state, all 0600; the key itself is written nowhere. At most 20 keys per archive.
  A key is bound to its person's bank and adds no tags, like a run token that does not expire: another bank, the cleanup, the keys and
  every refused call are refused to it as to a worker, and it is served on the loopback listener only, never on the agents' socket.
  **Where a tool reaches the gate.** From any machine, through the head's own origin: `/api/memory/remote/mcp/<bank>/` and
  `/api/memory/remote/v1/default/banks/<bank>/...` (`docs/fork.md`, "Memory keys and the remote memory path"), the same tunnel or proxy
  as the app and no new port. The head forwards only a bearer shaped like a memory key and only those two paths, so its own key and a
  session are never relayed; the gate checks the key. On the machine Vera runs on, `http://127.0.0.1:8333` serves the same paths.
  A connected machine (LOR-922, `docs/fork.md`, "Machines: pairing and the relay") reaches the same endpoints with its machine key at `/api/machines/remote/memory/mcp/` and `/api/machines/remote/memory/v1/default/banks/<any>/...`: the head fills the person's bank and tags every write `machine:<id>`, as the head's own gate key, so the machine names no bank.
  What the memory page hands out, with `BASE` the head's origin plus `/api/memory/remote`:

  ```yaml
  # omp, ~/.omp/agent/config.yml: its own Hindsight backend (automatic recall and retain, mental models), through the gate
  memory:
    backend: hindsight
  hindsight:
    apiUrl: BASE
    apiToken: <the key>
    bankId: <the person's bank>
    scoping: per-project-tagged
  ```

  Claude Code (`claude mcp add --scope user --transport http memory BASE/mcp/<bank>/ --header "Authorization: Bearer <key>"`)
  and Codex (`[mcp_servers.memory]` with `url = "BASE/mcp/<bank>/"` and `http_headers = { Authorization = "Bearer <key>" }`) mount
  the gate's MCP endpoint. omp's backend calls (retain, recall, reflect, documents, mental models, creating the bank) are all ones the gate
  serves; it refuses a config write, so omp's own `retainMission` does not reach the bank and the gate's Memory Defense stays as it is.

Every write (`retain`, `sync_retain`, `update_memory` with tags, also inside a JSON-RPC batch, and REST retain) gets the caller's tags unioned into its own: a worker's
or a key's own, and for the head those of the voice calling (`voices[].client`). The
model may add tags; it cannot remove the automatic ones, and this is code, not a prompt instruction. The destructive tools and calls
(`delete_bank`, `clear_memories`, `update_bank`, deleting or patching a bank, import, webhooks) are refused before anything is forwarded.
Only `/mcp/<bank>/` and `/v1/default/banks/<bank>/...` are served.

Hindsight answers some failures (a database error inside `retain`) as an ordinary tool result whose text is JSON `{"status":"error", ...}`
without the MCP `isError` flag, so a caller that trusts the flag takes the write as done (the head's write receipts did, and refused the
retry as a duplicate, LOR-562). For every MCP `tools/call` the gate rewrites such a result, in a JSON body or in each SSE event, to
`isError: true` and keeps the message; any other result passes unchanged.

## Accepted risk: every agent of a person reads all of it

Client voices and coding agents read the whole personal archive. Both read untrusted text (mail, web pages, other people's code), so a
prompt injection can make one of them repeat or send out what it recalls, and a voice for one client can recall another client's fact.
The owner accepted this on 2026-10-27 in exchange for every agent having the full context, and since every voice talks only to the
owner it is the same exposure. Do not put the per-client walls back without asking: the tags are metadata for filtering, never a
boundary. What stays a boundary is the group archive (a write needs the card) and the person (one person's agents never reach another's
bank, because the gate binds the bank). The same-uid limit applies as everywhere on this box: a process running as the owner's user can
read the real Hindsight key from `hindsight.env`.

## A third reader: the head's memory page (LOR-575)## A third reader: the head's memory page (LOR-575)

The head reads the signed-in person's archive and the group archive in a read-only page at `/memory` (`docs/fork.md`,
"The memory page"). It reads Hindsight directly, not through the gate: `render-env` writes `TENANT_MEMORY_URL`
(`<origin>/v1/default/banks/{{ASSISTANT_USER_BANK}}`, personal), `TENANT_GROUP_MEMORY_URL` (the fixed group bank) and
`TENANT_MEMORY_API_KEY` (the value of the server's own header credential, under a fixed name), and the fork's route sends a `GET`
to those URLs, with one exception: removing a memory (LOR-1077) is `PATCH /memories/<id>` with `state: invalidated` (`valid` puts it back), never a delete, and the gate takes
it from the head's key only: a run token or a memory key, and any id of another bank, is 403. The page names no bank in any request, and a `bank_id` in its query is refused. What is new about
the page is that its route reads with the key, and writes only that invalidation.

What the real API gives it, read from the owner's bank on 2026-10-07 (33 items, nothing written):
`GET .../memories/list` (`type` is the item's `fact_type`: `world`, `experience`, `observation`; `q` is a
case-insensitive substring over the text and the context, a SQL `LIKE` where `%`, `_` and `\` mean more
unless escaped with a backslash, which the route does), `GET .../memories/<id>` and `GET .../stats`
(`pending_operations`). A `world` fact carries `document_id`, `chunk_id`, `context` and a retained time;
an `observation` carries none of those but `source_memory_ids`; `metadata` is `{}` and no item names a
conversation, so the page shows a document or a source count and never a conversation.

## Recall and retain are the model's call, by prompt (LOR-589)

Nothing in the stack recalls for the assistant. `renderPrompt` (`packages/core/render-prompt.mjs`) is a pure
function over files: it runs at sync time and reads no network, and its test pins the renderer's
bytes over a fixture, so it cannot hold what the archive knows today and a `memory.md` edit changes the
prompt without touching the test. The fork's own memory feature is off on purpose (see the
`memory:` block in the rendered `librechat.yaml`), and the `/memory` page above is read-only for a
person, not an injection into a turn. So the only lever in this repo is the tenant's
`prompts/memory.md`, which tells the `chat` voice to make one recall on the first message
before answering, lists the phrases and situations that always trigger a retain, defines what is
worth storing, and makes a failed retain visible instead of answered with `Salvato`.

Measured before the change, 30 days to 2026-10-14: 16 of 166 conversations did a recall, 3 did a
retain, and the `homebase` bank held 33 memories with its last write on 2026-09-30.

What a prompt cannot do is make the recall certain. Making it automatic is a patch to the fork,
not a change here: a pre-turn step in the agent pipeline that calls `POST
/v1/default/banks/<the person's bank>/memories/recall` with the first user message, using the same
`TENANT_MEMORY_URL` and `TENANT_MEMORY_API_KEY` the memory page already gets from `render-env`, and
prepends the top results (and the `lesson`-tagged ones) to that turn's instructions. It would cost
one more fork patch against the ceiling in `docs/fork.md`, plus a timeout and an empty-recall path
(recall has taken 30 seconds on a loaded bank). It is not built; measure the prompt change first.

## Several users (LOR-638)

`servers[].memory: personal` on a server gives every person a bank of their own; `memory: group` marks the installation's
shared one (a voice's tags are not on the server: a voice that works for a client has `voices[].client`, `docs/tenants.md`). The rule is `bankFor(tenant, caller)` in `packages/core/memory-bank.mjs`:

| caller | bank |
| --- | --- |
| the installation's owner | the server's `identity` |
| anyone else | `<identity>-<user key>`, the user key being the head's user id, which must be `[a-z0-9-]`, 1 to 64 characters; anything else throws |
| any caller of the group server | its fixed `groupBank` |

The renderers write the literal `{{ASSISTANT_USER_BANK}}` (`BANK_PLACEHOLDER`, and `bankTemplate(tenant)`) where the personal bank belongs
and the head substitutes `bankFor(...)` of the verified user, never a value from the browser or the model. A personal server's URL is
the gate's, one bank (`http://127.0.0.1:8333/mcp/<identity>/`, rendered `.../mcp/{{ASSISTANT_USER_BANK}}/`); a multi-bank URL is
refused by the render.

A dispatched worker's bank is its person's own archive, through a run token (`docs/servers/dispatch.md`); there is no per-repository
bank. The migration of the old banks into one archive is `packages/memory/merge-banks.mjs`, copy-only; the old banks stay, unmounted,
until the owner confirms.

## Recall latency, and a worker's omp (LOR-748)

On 2026-10-27 an omp worker in the sandbox called `recall` and got "recall request timed out after 30s", and later reported that it had saved what it learned. The sandbox was not
the cause, and the two calls did not behave differently: the worker reached its memory both times (Hindsight's log shows the recall started and the retain written, in the per-repository
bank `omp-brainstorm`: run tokens did not exist yet and the sandbox was given a copy of the box's own configuration). A recall is slow on this box, a retain is not.

- **Reachable.** In the agent's container the gate is the container's own `127.0.0.1:8333`, forwarded to the gate's socket (`docs/servers/dispatch.md`, "How a container reaches the run's services"), and the run's staged `config.yml` names the gate and
  the run's token (`stageOmpContainerDir`, `agent-stage.mjs`, from `ompConfigOf`, `omp-config.mjs`). Measured on 2026-10-29, when the agent was a bubblewrap sandbox of the box (the sandbox and its test, `run-memory.sandbox.test.mjs`, are gone with the devbox profile), with the same functions
  dispatch calls (a throwaway run token, revoked afterwards): through the gate the `PUT` of the bank and the `mental-models` reads answered in 30 to 600 ms, a retain in under 150 ms, and a recall in 14 to 34 s; the same recall from outside through the
  gate took 14 to 20 s, and straight to Hindsight 14.5 s. What a run's token reaches (its person's bank, with the repository's tag added to a write, and nothing else) is held by `packages/dispatch-mcp/run-memory.test.mjs`.
- **Slow.** Hindsight's log splits a recall into the query's embedding (0.1 s) and a local cross-encoder scoring up to 300 candidates (`Reranking [cross-encoder]: 300 candidates scored in
  14s`). That scoring is CPU work on the box that the agents of a wave share, and is the whole cost: over 72 h to 2026-10-29 it took 1.9 s at the 10th percentile, 11 s at the median, 43 s at
  the 90th and 110 s at most. `budget: low` and a small `max_tokens` do not shrink it (the same 300 candidates are scored). The first-turn automatic recall of omp asks too, with the first
  800 characters of the assignment's brief, so a worker has two recalls in flight at the start of a run.
- **What omp does.** It gives up at `hindsight.recallTimeoutMs`, 30 s by default. Reproduced in the sandbox against a gate that held its answer for 45 s: "recall request timed out after 30s", the
  explicit call and the automatic one both. A run's staged configuration now sets `recallTimeoutMs` to 120 s (`OMP_RECALL_TIMEOUT_MS`, `omp-config.mjs`, above the longest recall measured; the default of `dispatch.agent.memory.recallTimeoutMs`, which Settings may change), and the same
  45 s recall returned its answer. That makes a slow recall succeed; it does not make it fast.
- **What makes it fast** is Hindsight's own cap on the candidates scored, `HINDSIGHT_API_RERANKER_MAX_CANDIDATES`, which `hindsightEnv` writes as 100 since LOR-872 (2026-11-17,
  `RERANKER_MAX_CANDIDATES` in `packages/memory/hindsight-compose.mjs`). Measured on the live install the same day: 300 candidates took 12 to 15 s on a quiet box and 79 s through the gate at
  load 28, past the 60 s the chat gives a memory call; 100 took 3 to 7 s. A devbox's own Hindsight (`~/infra/hindsight`) sets it by hand in its `hindsight.env`.
- **Retain** is queued by omp (`1 memory queued.` is the tool's whole answer, which is what the run's events show), sent in the background a few seconds later or when the turn ends, and
  Hindsight takes it as an asynchronous job. A retain made in the last turn of a run reached the bank before the supervisor ended the agent, with the gate's `project:<repository>` tag on its
  document. There is no bank of a repository since LOR-638: the repository is that tag, and a recall reads the person's whole archive.

## Cleaning an archive (LOR-873)

Nothing else tidies an archive. On 2026-11-17 the owner's bank had 8 mental models still at «Generating content...» three weeks after the merge of LOR-638 made them, two left by a
probe project, 218 failed operations and over a thousand finished ones kept forever. The memory gate's process now runs a cleanup (`packages/memory/cleanup.mjs`, `cleanup-runner.mjs`,
`cleanup-schedule.mjs`), because it is the one process that already holds the real key on both profiles. One pass over a bank:

- **Facts are invalidated, never deleted.** A world or experience fact that repeats another with the same tags (case, accents and punctuation aside, but not `+`, `#` or `-`, so
  `-5` is not `5`; the copy seen last stays), one with fewer than 6 letters and digits, and an experience last seen (the later of its event date and its last mention) longer ago
  than `memory.cleanup.staleExperienceDays` (180 by default, 0 keeps them all) get `PATCH /memories/<id>` with `state: invalidated` and a reason that starts `cleanup:`. Hindsight
  moves the row to its archive table, out of recall, and re-derives the observations it fed; `state: valid` puts it back. A world fact is never archived for its age: a preference
  stays true. A row Hindsight lists twice (its pages are not ordered by id) is one fact. At most 200 facts a run; the rest is the report's `remaining` and goes in the next one, so
  the re-consolidation never floods the memory model.
- **Mental models.** One still at the placeholder a day after it was last refreshed is refreshed; a week after it was made it is removed. One whose tags no memory of the bank carries
  and that nobody refreshed for 30 days is removed: a coding agent that works in that project again makes it anew (omp makes `project-conventions-<project>` and
  `project-decisions-<project>`). The listing asks for the content (`detail=content`), and a model whose content is missing is left alone.
- **Operations.** Nothing is retried. A retain carries a whole document under its id and Hindsight replaces the document on every retain, so retrying an old failed one puts
  back an older copy of a document that was sent again since: the first run on a live archive did that to four omp sessions, cutting each back to its copy of two weeks before
  (LOR-881). The record of a `retain` or `batch_retain` that did not complete is kept, whatever its age, since it holds the only copy of its text. Any other record finished,
  failed or cancelled more than 30 days ago is deleted (1,000 a run at most).
- **Consolidation.** When the bank's stats count failed consolidation, `POST /consolidation/recover` resets it for the next consolidation.
- **Merging, with the memory model (LOR-889, `packages/memory/consolidate.mjs`).** Hindsight's own consolidation acts on new facts only, so the facts that already repeat each
  other stay. Candidates are found mechanically: within one scope (the same set of tags), two facts are linked when they share an entity few facts of the scope name and a
  quarter of their wording, two such entities whatever the language, or half their wording; links join into groups of at most 8, strongest first (a worker thread does this, so the
  gate keeps answering). The memory model chosen in Settings (`models.routing.memoryAgent`, `memory-model.mjs`: its provider's key, or on a plan the accounts of the memory
  role) reads one group at a time and answers by a forced tool call which facts state the same thing and the one memory that replaces them, keeping every detail; facts in different
  languages may be merged (the owner's call, 2026-11-18). An answer is checked before anything changes: ids of the group only, each in one merge, two or more, a text of up to 2,000
  characters, and every number of the sources still in the text, else the merge is dropped. A merge is stored first, as a synchronous retain with the bank's `consolidated`
  strategy (`retain_extraction_mode: verbatim`, which the step adds to the bank's `retain_strategies`, keeping the others) under the document `consolidated-<hash of the sources'
  ids>`, read back, and only once that document holds a memory are its sources invalidated with the reason `cleanup: merged into <document>`. Hindsight answers a retain whose
  extraction found nothing with success and an empty document (5 of 259 merges on this archive, 2026-11-18 and 19): such a document is deleted, its sources stay and the run
  reports the merge as not done. The verbatim strategy still makes one call to Hindsight's model (for the fact's type, entities and dates), and Hindsight runs every model call
  through two slots (`HINDSIGHT_API_LLM_MAX_CONCURRENT`) that its own consolidation of observations, started by the merges themselves, holds for 95 to 130 s per call: a merge's
  retain therefore waits up to 10 minutes (every other call of the step 120 s; on 2026-11-19 a retain was cut at 120 s). A retain given up on is cancelled by Hindsight and stores
  nothing, so its sources stay and the next run tries again. Undo: `PATCH /memories/<id>` each source back to `state: valid`, then
  `DELETE /documents/<document>` (Hindsight's API, which the gate also forwards). Then experiences at least 14 days old that open like an account of a session ("the assistant ...",
  "l'assistente ...", "the agent ...") are put to the same model in batches of 40; it gives each one a verdict, the thing a future session could use from it (a decision, a rule, a
  lesson, a cause and its fix, a configuration, how a system behaves, a fact about a person or project), and only a memory it gives an empty verdict is invalidated. A run reads at
  most 100 groups and 400 such experiences, about 30 model calls. With no memory model the gate can call (one on an API key the compose
  install does not give the gate) the step is skipped and the gate says why once.

- **Themes, with the memory model (LOR-1075, `packages/memory/themes.mjs`).** The memory map (LOR-1065) shows an archive as islands, and the owner asked that things of one
  subject sit under one island and not under two synonyms. The step keeps, per archive, a catalogue of themes: each has an **id that never changes** (`th-` and ten hex digits,
  made once), a canonical name and its aliases; entities and memories are assigned to themes. It reads the memories the pass listed (world, experience, and observations, which
  it lists itself), minus the facts this run invalidated, and writes nothing to Hindsight. What is mechanical: an entity is keyed by its name without case, accents,
  punctuation, a leading article and a trailing legal suffix (`Seaview S.r.l.` is `Seaview`, `Node.js` is `NodeJS`); a name matches a theme's name or alias with its spaces left
  out (`Pitch Box` is `Pitchbox`); an entity the catalogue has not seen joins an existing theme by that match, or when at least 60% of the memories naming it also name entities of
  one theme and the next theme has at most half as many (up to three passes, so chains attach); a memory goes to the theme most of its entities vote for, a rare entity weighing more
  than a common one, and an observation with no entity takes those of the memories it came from. What the model decides: what no existing theme took is grouped by how often
  entities occur together (strongest link first, at most 40 entities a group, a group of fewer than 3 memories waits for a later run), and the model reads 8 groups at a time
  with the 6 existing themes closest to each (shared words, shared memories) and, by a forced tool call, says each group belongs to one of them, or names a new theme, or is no subject
  at all (the owner's own name, a generic word; those entities are remembered and never asked about again). A new theme named as an existing one is named joins it. Then pairs
  of themes that look alike (a name inside the other's, words in common, many memories naming entities of both) are shown in sets of at most 6, and the model says which are the
  same subject and the one name each such set should have: the **oldest theme keeps its id**, the others' ids become redirects (`merged`, so a client holding one still finds the
  theme) and their names become aliases; a pair it judged distinct is not asked again until one of the two has a half more memories. Two themes whose names are the same once
  normalised are merged without asking. A **rename** is a new name with the old one kept as an alias, the id unchanged. A memory no theme takes is counted as unthemed (the
  report's `memoriesUnthemed`, the catalogue's `unthemed`) and the map shows those as one grey group, Senza tema. The step runs after the merge step, with the same model, and is
  skipped with it when the gate cannot call the model. **Cost:** at most 30 placement questions (240 groups a run) and 30 merge questions, so at most 60 model calls a run,
  on top of the merge step's; a run over an archive the catalogue already covers asks none (every entity assigned, every close pair judged), so only the first runs on an old archive
  are expensive, the biggest groups first, and the report's `themesPending` says how many groups wait. The first run on the owner's archive (12,780 entities, 56,800 memories on
  2026-12-01) will most likely use all 60 calls and leave `themesPending` above zero for a few weekly runs [INFERENCE: the number of groups with 3 or more memories there was not
  measured, since the step was proved on a test archive and never run against the live one]. On a synthetic archive of 55,000 memories and 500 subjects a run took 10 to 20
  seconds of CPU in the gate's process, in pieces between the model's answers. Subjects that share no word, no entity and no memory (a project and its codename that never appear
  together) are not found to be one: only the model's placement of a new group, or a name the owner gives, joins them. The report's counts carry the run's record (`themes`,
  `themesCreated`, `themesMerged`, `themesRenamed`, `themeEntities`, `themeMemories`, `memoriesUnthemed`, `themesPending`, `themeModelCalls`).

Every rule but the last two is mechanical and costs no tokens beyond what Hindsight does itself (the consolidation after an invalidation). Each step runs even when an earlier one failed,
and the report says which failed (`outcome: partial`). A bank Hindsight does not have (a person who never retained anything) is a run with nothing to do. A dry run of the merge step
on the owner's archive (2026-11-18, 23,461 facts) found 2,900 groups; the first 20 gave 22 merges of 56 facts, and 7 proposed merges were dropped for a number they lost.

**When.** The tenant's `memory.cleanup` block, editable by an administrator in Settings (Features, under memory): `schedule` `daily`, `weekly` (the default) or `off`; `at`, `HH:MM` in
`locale.timezone` (else UTC), 04:30 by default; `staleExperienceDays`. A tenant that never names the block is cleaned weekly at 04:30. The gate reads the tenant file again before every
look at the schedule (every five minutes) and every run, so a change applies without a restart. A fresh start waits for the next slot, and so does a schedule turned back on; a weekly
run is due a week after the last scheduled one. A scheduled run cleans every bank Hindsight lists, one after the other; when Hindsight does not answer the listing, the next look tries again.

**By hand.** The memory page shows the last run of the signed-in person's own archive and a button that starts one (`TENANT_MEMORY_CLEANUP_URL`, the gate's `/cleanup/{{ASSISTANT_USER_BANK}}`,
with `MEMORY_GATE_KEY`). The gate answers that path to the head's key only, on its loopback listener: `GET` is the status (`running`, the schedule and its next run, the last report),
`POST` starts a run (202; 409 while one runs, or for ten minutes after the last, since every run lists the whole archive). A run token is refused (403): a coding agent does not tidy an
archive. The group archive is cleaned by the schedule only.

**The catalogue of themes** lives under `themes/` of the cleanup's directory: `<bank>.json` (the themes with their counts and dates, the redirects of merged ids, the entity assignments,
the ignored entities and the judged pairs the next run needs) and `<bank>.members.json` (the theme of each entity spelling as Hindsight lists it, and of each memory id). The memory gate
serves it to the head's key on its loopback listener, **read only**: `GET /themes/<bank>` answers the themes (`id`, `name`, `aliases`, `entities`, `memories`, `firstSeen`, `lastSeen`,
`top` entities), `merged` and `unthemed`; `GET /themes/<bank>/members` answers `entities` and `memories` maps to a theme id (a memory with no theme is absent). Any other method is 405, a run
token or a memory key is 403 (a coding agent does not read the map), and an archive without a catalogue answers an empty list. The head fills the bank from the signed-in person, as it does
for `/cleanup/<bank>`.

**State.** `MEMORY_CLEANUP_DIR`, by default `~/.local/state/assistant/<tenant id>/memory-cleanup/state.json` of the gate's user (on the compose install the services' home): each bank's last
report and when the last scheduled run started. Losing it costs one run that may come early. Losing the catalogue costs the model calls of the first runs again, and the themes it makes then get new ids.

## Observations that merge, and recall that does not repeat (LOR-887)

Hindsight builds observations from facts with its model. With its defaults, 84% of the owner's 18,192 observations rested on a single fact (2026-11-18): an observation per fact, so a
recall returned most memories twice. `hindsightEnv` now writes two settings, and the gate a third:

- `HINDSIGHT_API_OBSERVATIONS_MISSION` (`OBSERVATIONS_MISSION`): one observation per subject, update instead of creating a sibling also across languages, keep every detail, and no
  observation from narration of a past session. A bank's own `observations_mission` still wins.
- `HINDSIGHT_API_CONSOLIDATION_DEDUP_THRESHOLD` 0.9 (`CONSOLIDATION_DEDUP_THRESHOLD`, Hindsight's default 0.97): how similar a new observation must be to one of its scope before
  the model is asked whether they are the same. The ones that repeat each other measured 0.85 to 0.96 with Hindsight's local embedder.
- The gate adds `prefer_observations: true` to every recall (MCP and REST) that does not set it, so a raw fact an observation already covers is left out of the answer.

Both settings act on what Hindsight consolidates from now on; the merge step above is what reaches the observations already there, through the facts they rest on.

