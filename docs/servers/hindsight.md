# Memory: Hindsight and the memory gate

The memory layer keeps what the assistant learns about a person, in Hindsight (`vectorize-io/hindsight`), and puts a gate in front of it so that every agent, a voice or a person's own tool on their machine, reaches only the bank it is entitled to. A fact learned in one conversation is a fact any later one can recall.

## Where it runs

`features.memory` runs two containers of `deploy/compose/compose.yml`, plus two optional ones:

| Compose service | Container | What | Address |
| --- | --- | --- | --- |
| `hindsight` (profile `hindsight`) | `vera-hindsight` | Hindsight itself: the full image (its own Postgres, the ONNX embedding model `EMBEDDINGS`, no cross-encoder), `shm_size: 1g`, `mem_limit: 3g`, data in the volume `vera_hindsight-data` | `172.30.6.10:8888` on the `vera-memory` bridge, published nowhere; no UI (`HINDSIGHT_ENABLE_CP=false`) |
| `memory-gate` (profile `memory-gate`) | `vera-memory-gate` | `src/services/memory-gate/` on the host network | `127.0.0.1:8333`, plus Unix sockets (below) |
| `hindsight-relay` (only when the memory model is on a plan) | `vera-hindsight-relay` | forwards Hindsight's model calls to the gate's relay socket | `172.30.6.12:8334` on the memory bridge |
| `hindsight-loopback` (only with `memory.loopbackPorts`) | `vera-hindsight-loopback` | publishes Hindsight's API and UI on the host's loopback | `127.0.0.1:<api>` and `127.0.0.1:<ui>` |

The image is pinned by tag and digest (`HINDSIGHT_IMAGE` in `src/services/memory-gate/hindsight-compose.mjs`, kept equal to `compose.yml` by a test). Hindsight's settings are `<state>/hindsight.env`, written by `veractl render` (`hindsightEnv`), 0600. It authenticates callers (`ApiKeyTenantExtension`, the `HINDSIGHT_API_KEY` credential the installer makes), starts without verifying the model (a key still to be given in Settings does not keep memory from answering; a retain says why it failed), uses a fixed worker id (a task left `processing` is recovered after a recreate) and gets a 1 GB `shm_size` for the bundled Postgres's parallel queries.

## What it is given, and what it never sees

- Hindsight is given its own key, the memory model's key or relay address, and its volume. It sees no credential of the installation and is reachable only from the gate's side of the bridge.
- The memory gate holds the real Hindsight key and the head's key (`MEMORY_GATE_KEY`); no caller holds the Hindsight key. A caller is bound to one bank by what it presents (below).
- A person's own tool receives a memory key, never the head's key.

## Configuration in `tenant.yaml`

```yaml
features:
  memory: true
credentials:
  HINDSIGHT_API_KEY: hindsight.token
servers:
  - name: memory
    memory: personal            # exactly one personal memory server per tenant
    scope: user
    transport: { kind: streamable-http, url: "http://127.0.0.1:8333/mcp/example-owner/" }
    auth: { kind: header, header: Authorization, ref: HINDSIGHT_API_KEY, scheme: Bearer }
    timeout: 60000
    identity: example-owner     # the owner's bank name
    chatMenu: true
    serverInstructions: true    # sends the server's own usage instructions (tags, what a score means)
  - name: team-memory
    memory: group               # the installation's shared archive
    scope: install
    title: Group memory
    transport: { kind: streamable-http, url: "http://127.0.0.1:8333/mcp/example-team/" }
    auth: { kind: header, header: Authorization, ref: HINDSIGHT_API_KEY, scheme: Bearer }
    identity: example-team
    chatMenu: false
    gateUnclassified: true
    readTools: [recall, reflect, list_memories, get_memory, list_tags]
memory:                         # optional
  loopbackPorts: { api: 8888, ui: 9999 }
  cleanup: { schedule: weekly, at: "04:30", staleExperienceDays: 180 }
```

`veractl scaffold` writes the two servers. The memory model is `models.routing.memoryAgent` on one of the tenant's providers: paid with that provider's key, or, on a `subscription` provider, with an account given to the memory role (`docs/servers/subscription-proxy.md`, "The memory role holds an account"). `bedrock` and `vertex` are refused. The `memory.cleanup` block can be edited by an administrator in Settings (Features, under memory).

## Banks and archives

Two archives, and every agent reaches them through the memory gate (`docs/decisions.md`):

- **One archive per person.** Each person of an installation has one private bank (`bankFor` in `src/tenant/memory-bank.mjs`: the owner's is the memory server's `identity`, anyone else's `<identity>-<user key>`). Every agent that works for the person reads and writes it: the chat voice, every client voice and every tool of theirs that holds a memory key. Clients, projects and roles are told apart by tags (`client:<x>`, `project:<x>`, `role:<x>`), not by separate banks. The tags are metadata for filtering, never a boundary.
- **One group archive per installation** (`<tenant id>-team`), readable by every person and voice. It is the second server, `team-memory` (`memory: group`), so the tools say which archive they read. Its write tools are in the head's `approval.ask`: every write shows an approval card with the text that would be stored and runs only on the person's tap; saying yes in the chat approves nothing.

Every mount is single-bank. The multi-bank `/mcp/` endpoint is not used by anything, because it takes the bank as a tool argument and one person's model could name another's. It also exposes about 39 tools, roughly 11.7k tokens of definitions on every message of a conversation that has it attached, which is why the group tools sit behind `tool_search` and a voice that only needs to think mounts no memory.

The installer makes the owner's bank (`<id>-owner`) and the group's (`<id>-team`) with Memory Defense on (`src/services/memory-gate/banks.mjs`). Another person's bank is made by Hindsight on their first write, and the gate puts the same policy on it before that write is forwarded (a bank's config is per bank; a failure to set it is a 503 and nothing is forwarded).

| caller | bank |
| --- | --- |
| the installation's owner | the server's `identity` |
| anyone else | `<identity>-<user key>`, the user key being the head's user id, which must be `[a-z0-9-]`, 1 to 64 characters; anything else throws |
| any caller of the group server | its fixed group bank |

The renderers write the literal `{{VERA_USER_BANK}}` (`BANK_PLACEHOLDER`, `bankTemplate(tenant)`) where the personal bank belongs, and the head substitutes `bankFor(...)` of the verified user, never a value from the browser or the model. A multi-bank URL is refused by the render. There is no per-repository bank.

## The memory gate

`src/services/memory-gate/gate.mjs` (the `memory-gate` service, loopback port 8333) sits between every agent and Hindsight. It holds the real Hindsight key and no caller does. A caller is bound to one bank:

- **The head** presents `MEMORY_GATE_KEY` (`src/services/memory-gate/gate-key.mjs`) as a bearer token. The bank is the one in the URL, which the head fills per signed-in person (`{{VERA_USER_BANK}}`), never from the browser or the model. The group server's mount sends its author in `X-Memory-Tags` (`by:{{VERA_USER_KEY}}`, the verified user's key, so an administrator sees who wrote each group memory). The calling voice comes with each tool call as the head's own `_meta` (`vera/agentId`, set from the agent whose tool runs; a tool argument cannot reach it, `docs/head/mcp-calls.md`, "Which voice is calling a memory server"). The gate maps it to a voice (`agents.json`, the voice to agent map the sync writes, mounted into the gate's container) and adds that voice's tags (`client:<slug>` from `voices[].client` in `tenant.yaml`, read again when either file changes) to every write on the one `memory` server every voice mounts. A write by an agent that is no voice of a tenant that has a client voice is refused (403, its reads pass), since it could not be tagged; the agent is removed from the call before it is forwarded. A memory key's calls ignore it.
- **A person's own tools** (omp, Claude Code, Codex, on the machine the assistant runs on or any other)
  present a **memory key**, `mk_` + 64 hex (`src/services/memory-gate/memory-keys.mjs`). A person makes one on the memory page ("Connect coding
  agents"), names it, sees it once with settings ready to paste, and revokes it there; any person whose role shows the memory page can.
  The head asks the gate for it on the person's behalf at `/keys/<bank>` (GET lists, POST `{ name }` makes one and answers the key once,
  DELETE `/keys/<bank>/<id>` revokes one), with its own key and the bank it fills from the session: the gate answers `/keys` to the head's
  key alone, so a memory key cannot list, make or revoke keys. The gate keeps `<sha256(key)>.json` (id, bank, name, prefix, created) and
  `<sha256(key)>.used` (the last use, written at most once a minute) in `MEMORY_KEYS_DIR`, default `~/.local/state/vera/<tenant
  id>/memory-keys` beside the cleanup's state, all 0600; the key itself is written nowhere. At most 20 keys per archive.
  A key is bound to its person's bank, adds no tags and does not expire; an `X-Memory-Tags` header is ignored on it: another bank, the cleanup, the keys and
  every refused call are refused to it, and it is served on the loopback listener only.
  **Where a tool reaches the gate.** From any machine, through the head's own origin: `/api/memory/remote/mcp/<bank>/` and
  `/api/memory/remote/v1/default/banks/<bank>/...` (`docs/head/memory.md`, "Memory keys and the remote memory path"), the same tunnel or proxy
  as the app and no new port. The head forwards only a bearer shaped like a memory key and only those two paths, so its own key and a
  session are never relayed; the gate checks the key. On the machine Vera runs on, `http://127.0.0.1:8333` serves the same paths.
  A connected machine (`docs/head/machines.md`, "Machines: pairing and the relay") reaches the same endpoints with its machine key at `/api/machines/remote/memory/mcp/` and `/api/machines/remote/memory/v1/default/banks/<any>/...`: the head fills the person's bank and tags every write `machine:<id>`, as the head's own gate key, so the machine names no bank.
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


Every write (`retain`, `sync_retain`, `update_memory` with tags, also inside a JSON-RPC batch, and REST retain) gets the caller's tags unioned into its own: a key's own, and for the head those of the voice calling. The model may add tags; it cannot remove the automatic ones, and this is code, not a prompt instruction. The destructive tools and calls (`delete_bank`, `clear_memories`, `update_bank`, deleting or patching a bank, import, webhooks, `/transfer/*`, `/clone`, `/aliases`) are refused before anything is forwarded. Only `/mcp/<bank>/` and `/v1/default/banks/<bank>/...` are served.

Hindsight answers some failures (a database error inside `retain`) as an ordinary tool result whose text is JSON `{"status":"error", ...}` without the MCP `isError` flag, so a caller that trusts the flag would take the write as done. For every MCP `tools/call` the gate rewrites such a result, in a JSON body or in each SSE event, to `isError: true` and keeps the message; any other result passes unchanged.

### Every agent of a person reads all of it

Client voices and a person's own tools read the whole personal archive. Both read untrusted text (mail, web pages, other people's code), so a prompt injection can make one of them repeat or send out what it recalls, and a voice for one client can recall another client's fact. This is a deliberate trade for every agent having the full context. What stays a boundary is the group archive (a write needs the card) and the person (one person's agents never reach another's bank, because the gate binds the bank). The same-uid limit applies as everywhere on the box: a process running as the service user can read the real Hindsight key from `hindsight.env`.

## Reading from the head

The head reads the signed-in person's archive and the group archive in a read-only page at `/memory` (`docs/head/memory.md`, "The memory page"). It reads Hindsight directly, not through the gate: the render writes `TENANT_MEMORY_URL` (`<origin>/v1/default/banks/{{VERA_USER_BANK}}`, personal), `TENANT_GROUP_MEMORY_URL` (the fixed group bank) and `TENANT_MEMORY_API_KEY`. The fork's route sends a `GET` to those URLs, with one exception: removing a memory is `PATCH /memories/<id>` with `state: invalidated` (`valid` puts it back), never a delete, and the gate takes it from the head's key only (a run token, a memory key or any id of another bank is 403). The page names no bank in any request, and a `bank_id` in its query is refused.

The API it uses: `GET .../memories/list` (`type` is the item's `fact_type`: `world`, `experience`, `observation`; `q` is a case-insensitive substring over the text and the context, a SQL `LIKE` where `%`, `_` and `\` mean more unless escaped with a backslash, which the route does), `GET .../memories/<id>` and `GET .../stats` (`pending_operations`). A `world` fact carries `document_id`, `chunk_id`, `context` and a retained time; an `observation` carries none of those but `source_memory_ids`; no item names a conversation, so the page shows a document or a source count and never a conversation.

## Tools of the same machine that speak to Hindsight directly

On a box whose own tools already point at a Hindsight on `127.0.0.1:8888` (API) and `127.0.0.1:9999` (UI), the install can serve those ports so the agents keep their address and key and talk to the install's Hindsight: one archive, never a second one that drifts. It is opt-in and off by default:

```yaml
memory:
  loopbackPorts: { api: 8888, ui: 9999 }   # host's 127.0.0.1 only; needs features.memory
```

The install then runs `hindsight-loopback`, a small container on the memory bridge (172.30.6.11, the services image, `src/install/tcp-forward.mjs`) that pipes those two ports to Hindsight's own address and turns Hindsight's control plane on (`HINDSIGHT_ENABLE_CP`, which the UI port needs). Docker publishes them as `127.0.0.1:<port>` and nothing else. It is a way for tools of this machine to reach the archive directly, past the gate: the gate's bank rules, tags and Memory Defense do not apply to a caller that holds Hindsight's key, so it is for tools that cannot be pointed at the gate, not a second door for anything new. Choose other ports when another Hindsight is still running on the box (two Hindsights are two archives). A tool that can name its own address and bearer uses a memory key instead, and then neither port is needed.

## A plan as the extraction model

The subscription proxy is the install's own container on the host's loopback, which Hindsight's bridge cannot reach, and a plan's accounts are given to holders, not to a process that names one. Between them is the model relay (`src/services/memory-gate/model-relay.mjs`), run by the memory gate's process (which shares the host's network namespace, so it reaches the proxy's loopback), on a Unix socket, `model-relay.sock` in `<root>/run/sockets/memory/` (made by the installer and `veractl up`, uid 1000, mode 0755, socket 0660). It listens on no address of the host, because a host firewall such as `ufw` drops every packet from a container to the host's own addresses, the bridge's gateway included.

Between Hindsight and the socket is `hindsight-relay` (profile `hindsight-relay`, on only for a memory model on a plan; the services image, uid 1000, a read-only root, no capability; `172.30.6.12` on the memory bridge; the memory socket directory mounted read-only; `node src/install/socket-forward.mjs` with `FORWARD=8334=<memory dir>/model-relay.sock`). It is a neighbour of Hindsight on its bridge, reached by bridge traffic that Docker accepts itself, not a sidecar sharing Hindsight's network namespace and not a wrapper of Hindsight's entrypoint. Hindsight is pointed at `http://172.30.6.12:8334` (`HINDSIGHT_API_LLM_BASE_URL`, an Anthropic client for a Claude plan, an OpenAI one at `/v1` for a ChatGPT plan) with its own key as the model's key, and the relay answers only a `POST` to the plan's own paths (`/v1/messages`; `/v1/chat/completions` and `/v1/responses`) with that key. For each call it lists the accounts that name `service:memory` among their holders (`createServiceSubscription`, using the proxy's management key and the identity key, both given to the gate's container only when the memory model is on a plan), puts the first one's prefix on the model and sends it with the proxy's client key; a 429, 401 or 403 moves to the next. So the account is the memory role's: another person's is never named, Hindsight holds no key of the proxy's, and giving or removing an account changes the next call without restarting Hindsight. With no account given the relay answers 503 with the sentence a service gets, and a retain says why it failed.

## Recall and retain are the model's call, by prompt

Nothing in the stack recalls for the assistant on its own. `renderPrompt` (`src/render/render-prompt.mjs`) is a pure function over files: it runs at sync time and reads no network, so it cannot hold what the archive knows today. The fork's own memory feature is off on purpose (see the `memory:` block in the rendered `librechat.yaml`), and the `/memory` page is read-only for a person. The lever is the tenant's `prompts/memory.md`, which tells the `chat` voice to make one recall on the first message before answering, lists the phrases and situations that always trigger a retain, defines what is worth storing, and makes a failed retain visible instead of answered as if it were saved. A prompt cannot make the recall certain: making it automatic would be a pre-turn step in the agent pipeline, which this product does not have.

## Embeddings and ranking

Hindsight embeds and ranks in its own process (`src/services/memory-gate/hindsight-compose.mjs`, `hindsightEnv`):

- **The embedding model** (`EMBEDDINGS`): the ONNX backend and the int8 build of `intfloat/multilingual-e5-small` (118 MB, 384 dimensions, 100 languages, MIT), by id and file (`HINDSIGHT_API_EMBEDDINGS_PROVIDER=onnx`, `..._ONNX_MODEL_ID`, `..._ONNX_FILE`) with the width declared (`..._ONNX_DIMENSIONS=384`: a model of another width is refused at start). The image's own `local` provider, English-only `bge-small-en-v1.5` and a torch stack, measured 1.5 GB after a start against 1.0 GB for this, and reads Italian worse. Memory stays local: no vendor receives the text. The model is downloaded from huggingface.co on the first start and kept in the data volume (`HF_HOME=/home/hindsight/.pg0/huggingface`), so a recreated container does not download it again and a backup carries it; a machine with no route to huggingface.co cannot make a first start. Hindsight cannot pin a revision of that repository: the files were read from `614241f6`.
- **The reranker** (`RERANKER_PROVIDER`): `rrf`, the order the vector, keyword, graph and recency searches fuse into, with no cross-encoder. The image's `local` cross-encoder (`hs-rerank-1`, 251 MB) scored up to 300 candidates on the CPU and was nearly all of a recall's time: 12 to 15 s on a quiet box, 79 s on a busy one (measured 2026-11-17), 16 to 29 s on the live installation on 2026-12-17; the same recall on `rrf` answers in well under a second. What it was worth in precision is what `tools/memory-recall-compare.mjs` measures (below). `flashrank` (a 34 MB cross-encoder, +64 MB measured) is the step between the two if `rrf` recalls worse on the owner's queries: one constant.

**The vectors belong to the model.** A server on one model over vectors of another does not fail, it answers with the wrong memories: both models are 384 wide. Three things keep that from happening (`src/install/update/reembed.mjs`):

- **A stamp.** `<state>/update/hindsight-embedding.json` names the model the vectors in the volume belong to. Every render goes through it (`settleStamp`) before it writes `hindsight.env`: the first render of an installation writes the model it names; one from before the stamp existed writes what its earlier `hindsight.env` named (`local:default`, the image's own), first, so a render that fails halfway leaves it. A render that would configure another model than the stamp names is refused, with the sentence that says what to do, whether it is `veractl render`, `up`, the installer or a switch in Settings. Only the update's own render may (`VERA_ALLOW_EMBEDDING_MOVE`), and the stamp is written where the release is committed (the end of the update, and also when it ends waiting for an agent), never by a render. **A render refused for this reason is answered by `veractl update`**: an update of the release that runs now to itself is allowed exactly when the stamp names another model than it renders, and it repeats the update (pull, files, render, services) with the re-embed; it replaces the snapshot a rollback returns to by the release itself, which a re-embedded release refuses anyway. Settings' Updates accepts it when the release is named.
- **The update.** A release that changes `EMBEDDINGS` re-embeds in its `data` step with Hindsight stopped (`docs/install.md`, "How an update keeps the head answering", step 3): the render (the new settings are in `hindsight.env`, no container has read them), Hindsight stops, a check that the disk has twice the volume and a gigabyte free, its volume is copied to `vera_hindsight-data.pre-update`, `hindsight-admin reembed --all-schemas` runs in a container of the same image on the volume with the new settings, held to a batch of 8 texts for the model and two batches at once in 3 GB (`REEMBED_*` in `reembed.mjs`: Hindsight's own 32 and four peaked at 3.3 GB and the first re-embed of the live archive was killed by the kernel; the bounded run in 3 GB measured 1.34 GB of anonymous memory, a `memory.peak` of 2.4 GB with the page cache, and 12 minutes on 70,778 synthetic memories of the archive's lengths and 34 mental models of up to 400,000 characters) (a nullable `embedding_next` column filled in batches from the text the write paths embed, vector indexes built on it, a short lock, the swap; every step resumable), the services start, and when the new Hindsight is healthy `hindsight-admin reembed --finish` removes upstream's write guard (a server not on the new model can write nothing before then). The update's journal (`data-copies.json`) records the phase of the copy (`copied`, `reembedded`, `finished`): an update killed anywhere in it keeps its finished copy, never copies the half-rewritten volume over it, and skips what was done. A failure puts the copy back before the previous release's Hindsight starts on it; the stamp is then still the old model's. A rollback across it is refused, since the older release would ask the database with the old model: by the flag `reembedded` in `release.json` (kept through a `pending` agent step) and by the model each record names (`embedding`; a record from before the model was written down ran the image's own), so a record that lost the flag still refuses.
- **Backups.** A backup takes Hindsight's memory with `pg_dump` (custom format, every schema) run inside its container while it answers, so Hindsight is never stopped for it; the connection is read from pg0's own `instances/hindsight/instance.json` in the container. A Hindsight that is not running has its volume copied as files instead. The entry (the dump, or the volume) says which model made its vectors (the stamp; none means the image's own), and a restore onto a release that configures another one is refused before anything is stopped. The entry also names the Hindsight image that made the schema, and a restore onto a release that runs another image is refused before anything is stopped (a newer Hindsight would migrate an empty database to another schema than the dump's). A restore empties Hindsight's volume, starts Hindsight so that it makes and migrates its own database, drops every extension and schema of that database once it is healthy, loads the dump with `pg_restore` into it (a dump that does not load fails the restore) and stops Hindsight again; the embedding model is downloaded again by that first start (it is not in the dump). A backup taken before this release is restored under the release it was taken under, and then updated: the update re-embeds it. A backup, from `veractl backup` or Settings, is also refused while an update runs (the update stops Hindsight and rewrites its volume, and a backup read meanwhile would hold half of it), and an update is refused while a backup runs (the backup keeps `<state>/backup-running.json` fresh with a heartbeat; each looks for the other after taking its own, so two that start together refuse each other).

**During the window**, which is the whole `data` step (the stop, the copy, the re-embed and Hindsight's start; about 15 to 20 minutes for the live archive: the re-embed of 70,778 memories measured 10 to 12 minutes, the copy and the start the rest), Hindsight answers nothing. The head and every other service keep answering; a memory call fails with an error. A retain made in that time reaches the gate, which cannot forward it, and fails: the gate keeps no queue and Vera retries nothing (a retain carries a whole document and an old one retried would overwrite a newer copy, "Cleaning an archive"), so what a voice or an agent tried to remember then is not remembered unless its client sends it again. `self-monitor` does not know an update is running: it pushes one notification once the memory checks have failed two minutes in a row, and another when they pass again. Pick a quiet hour.

**Comparing recall before and after.** `tools/memory-recall-compare.mjs` asks Hindsight's recall route (and nothing else) for a fixed list of queries and keeps the top results with their ids; a memory keeps its id through a re-embed, so two runs compare by id.

```
export HINDSIGHT_API_KEY=$(docker exec vera-hindsight printenv HINDSIGHT_API_TENANT_API_KEY)   # or --key-file; never printed or written
node tools/memory-recall-compare.mjs run --bank <bank> --queries queries.json --limit 10 --label before --out before.json
# ... the update ...
node tools/memory-recall-compare.mjs run --bank <bank> --queries queries.json --limit 10 --label after --out after.json
node tools/memory-recall-compare.mjs diff before.json after.json
```

`queries.json` is the fixed list (`tools/memory-recall-queries.example.json` is the shape): strings, or `{ "id", "query", "expect": [...] }`, where `expect` lists substrings a good top-k holds, which is what turns "the answers moved" into "the answers got better or worse". Write 20 to 30 of the owner's real queries, Italian and English, once, and keep the file out of the repository. The report says per query how many of the top results the two runs share, whether the first is the same, how many `expect` strings each found, and the time of each; then the means. A high overlap and equal `expect` scores say the change left recall where it was. The run files hold memory text: delete them when done.

## Recall latency

A recall used to be slow compared with a retain because of the cross-encoder; with `rrf` it is one search and a fusion. The wait still has a bound:

- **The tool's wait.** omp gives up on a recall at `hindsight.recallTimeoutMs`, 30 s by default; a person's own omp config can raise it, so a slow recall succeeds instead of being reported as a failure.

A retain from omp is queued by it, sent in the background a few seconds later or when the turn ends, and taken by Hindsight as an asynchronous job.

## Cleaning an archive

The memory gate's process runs a cleanup (`src/services/memory-gate/cleanup.mjs`, `cleanup-runner.mjs`, `cleanup-schedule.mjs`), because it is the one process that already holds the real key. One pass over a bank:

- **Facts are invalidated, never deleted.** A world or experience fact that repeats another with the same tags (case, accents and punctuation aside, but not `+`, `#` or `-`, so `-5` is not `5`; the copy seen last stays), one with fewer than 6 letters and digits, and an experience last seen (the later of its event date and its last mention) longer ago than `memory.cleanup.staleExperienceDays` (180 by default, 0 keeps them all) get `PATCH /memories/<id>` with `state: invalidated` and a reason that starts `cleanup:`. Hindsight moves the row to its archive table, out of recall, and re-derives the observations it fed; `state: valid` puts it back. A world fact is never archived for its age: a preference stays true. At most 200 facts a run; the rest is the report's `remaining` and goes in the next one, so the re-consolidation never floods the memory model.
- **Mental models.** One still at the placeholder a day after it was last refreshed is refreshed; a week after it was made it is removed. One whose tags no memory of the bank carries and that nobody refreshed for 30 days is removed: a tool that works in that project again makes it anew. A model whose content is missing is left alone.
- **Operations.** Nothing is retried. A retain carries a whole document under its id and Hindsight replaces the document on every retain, so retrying an old failed one would put back an older copy of a document that was sent again since. The record of a `retain` or `batch_retain` that did not complete is kept, whatever its age, since it holds the only copy of its text. Any other record finished, failed or cancelled more than 30 days ago is deleted (1,000 a run at most).
- **Consolidation.** When the bank's stats count failed consolidation, `POST /consolidation/recover` resets it for the next consolidation.
- **Merging, with the memory model** (`src/services/memory-gate/consolidate.mjs`). Hindsight's own consolidation acts on new facts only, so facts that already repeat each other stay. Candidates are found mechanically: within one scope (the same set of tags), two facts are linked when they share an entity few facts of the scope name and a quarter of their wording, two such entities whatever the language, or half their wording; links join into groups of at most 8, strongest first (a worker thread does this, so the gate keeps answering). The memory model (`models.routing.memoryAgent`, `memory-model.mjs`) reads one group at a time and answers by a forced tool call which facts state the same thing and the one memory that replaces them, keeping every detail; facts in different languages may be merged. An answer is checked before anything changes: ids of the group only, each in one merge, two or more, a text of up to 2,000 characters, and every number of the sources still in the text, else the merge is dropped. A merge is stored first, as a synchronous retain with the bank's `consolidated` strategy (`retain_extraction_mode: verbatim`, added to the bank's `retain_strategies`) under the document `consolidated-<hash of the sources' ids>`, read back, and only once that document holds a memory are its sources invalidated with the reason `cleanup: merged into <document>`. Hindsight answers a retain whose extraction found nothing with success and an empty document: such a document is deleted, its sources stay and the run reports the merge as not done. A retain given up on is cancelled by Hindsight and stores nothing, so the next run tries again (a merge's retain waits up to 10 minutes, every other call of the step 120 s, because Hindsight runs every model call through two slots, `HINDSIGHT_API_LLM_MAX_CONCURRENT`). Undo: `PATCH /memories/<id>` each source back to `state: valid`, then `DELETE /documents/<document>`. Experiences at least 14 days old that open like an account of a session ("the agent ...") are put to the same model in batches of 40; it gives each a verdict, the thing a future session could use from it (a decision, a rule, a lesson, a cause and its fix, a configuration, how a system behaves, a fact about a person or project), and only a memory it gives an empty verdict is invalidated. A run reads at most 100 groups and 400 such experiences, about 30 model calls. With no memory model the gate can call (one on an API key the compose install does not give the gate) the step is skipped and the gate says why once.
- **Contradictions, with the memory model** (`src/services/memory-gate/conflicts.mjs`, decided 2026-12-19). Two memories of one subject saved under different tags never met in the merge step, and a merged memory used to keep both states of a changed fact, so a voice that read both picked one alone. The step looks across every tag of an archive (each person's and the group's, as the cleanup visits every bank). Mechanical: each memory is paired with its up to 4 strongest older neighbours by the rare entities and the wording they share (a worker thread does this), and pairs are judged newest first, at most 30 model calls of 8 pairs a run, so a large archive is covered over several runs; a pair the model judged, contradicting or not, is never asked again. The groups the merge step reports as contradicting each other (its prompt now tells the model to list them in `conflicts` and never merge them; a merge that names one is dropped) are judged first. The memory model sorts each pair into **stale state, superseded, detail mismatch, real conflict, different context or intent recorded as a decision**, and says whether the topic changes how voices act (a rule, a preference, a decision, what to ask), is money or dates, or is something else. Each contradicting pair is one **conflict record** (the key is a hash of the two memory ids, so a pair never has two). **Only a stale state or a superseded memory that the model says the newer one plainly replaces, with a date on both that puts it later, is settled by the run**: the older memory gets `PATCH /memories/<id>` with `state: invalidated` and a reason that starts `cleanup:` (100 a run at most, never deleted), and `undoSettled` sends `state: valid` through the same PATCH the memory page uses and reopens the record as a question the run never settles again. Every other class stays open. A memory the person confirmed (an answer, or `confirmMemory`) is never invalidated or merged by any step, and a newer memory that contradicts it opens a conflict and never wins by recency. A record whose memory is gone is closed as settled by the next run.
- **Themes, with the memory model** (`src/services/memory-gate/themes.mjs`). The memory map shows an archive as islands, so things of one subject should sit under one island and not under two synonyms. The step keeps, per archive, a catalogue of themes: each has an **id that never changes** (`th-` and ten hex digits), a canonical name and its aliases; entities and memories are assigned to themes. It reads the memories the pass listed and writes nothing to Hindsight. Mechanical: an entity is keyed by its name without case, accents, punctuation, a leading article and a trailing legal suffix; a name matches a theme's name or alias with its spaces left out; an unseen entity joins an existing theme by that match, or when at least 60% of the memories naming it also name entities of one theme and the next theme has at most half as many; a memory goes to the theme most of its entities vote for, a rare entity weighing more than a common one. Decided by the model: what no existing theme took is grouped by how often entities occur together (at most 40 entities a group, a group of fewer than 3 memories waits for a later run), and the model reads 8 groups at a time with the 6 closest existing themes and, by a forced tool call, says each belongs to one of them, names a new theme, or is no subject at all (those entities are remembered and never asked about again). Pairs of themes that look alike are shown in sets of at most 6, and the model says which are the same subject and the one name each such set should have: the **oldest theme keeps its id**, the others' ids become redirects (`merged`) and their names become aliases; a pair judged distinct is not asked again until one of the two has half more memories. Two themes whose names are the same once normalised are merged without asking. A rename is a new name with the old one kept as an alias, the id unchanged. A memory no theme takes is counted as unthemed and the map shows those as one group. The step runs after the merge step, with the same model, and is skipped with it. **Cost:** at most 30 placement questions (240 groups a run) and 30 merge questions, so at most 60 model calls a run on top of the merge step's; over an archive the catalogue already covers a run asks none, so only the first runs on a large archive are expensive, and the report's `themesPending` says how many groups wait. Subjects that share no word, no entity and no memory are not found to be one by the mechanical rules. The report carries the run's counts (`themes`, `themesCreated`, `themesMerged`, `themesRenamed`, `themeEntities`, `themeMemories`, `memoriesUnthemed`, `themesPending`, `themeModelCalls`).

Every step but the last three is mechanical and costs no tokens beyond what Hindsight does itself. Each step runs even when an earlier one failed, and the report says which failed (`outcome: partial`). A bank Hindsight does not have (a person who never retained anything) is a run with nothing to do.

**When.** The tenant's `memory.cleanup` block: `schedule` `daily`, `weekly` (the default) or `off`; `at`, `HH:MM` in `locale.timezone` (else UTC), 04:30 by default; `staleExperienceDays`. A tenant that never names the block is cleaned weekly at 04:30. The gate reads the tenant file again before every look at the schedule (every five minutes) and every run, so a change applies without a restart. A fresh start waits for the next slot, and so does a schedule turned back on; a weekly run is due a week after the last scheduled one. A scheduled run cleans every bank Hindsight lists, one after the other; when Hindsight does not answer the listing, the next look tries again.

**By hand.** The memory page shows the last run of the signed-in person's own archive and a button that starts one (`TENANT_MEMORY_CLEANUP_URL`, the gate's `/cleanup/{{VERA_USER_BANK}}`, with `MEMORY_GATE_KEY`). The gate answers that path to the head's key only, on its loopback listener: `GET` is the status (`running`, the schedule and its next run, the last report), `POST` starts a run (202; 409 while one runs, or for ten minutes after the last, since every run lists the whole archive). A memory key is refused (403): a person's own tool does not tidy an archive. The group archive is cleaned by the schedule only.

**The catalogue of themes** lives under `themes/` of the cleanup's directory: `<bank>.json` (the themes with their counts and dates, the redirects of merged ids, the entity assignments, the ignored entities and the judged pairs) and `<bank>.members.json` (the theme of each entity spelling and of each memory id). The gate serves it to the head's key on its loopback listener, read only: `GET /themes/<bank>` answers the themes (`id`, `name`, `aliases`, `entities`, `memories`, `firstSeen`, `lastSeen`, `top` entities), `merged` and `unthemed`; `GET /themes/<bank>/members` answers `entities` and `memories` maps to a theme id. Any other method is 405, a run token or a memory key is 403, and an archive without a catalogue answers an empty list.

**Seeing what the conflict step would do first.** `node src/services/memory-gate/conflicts-dry-run.mjs --bank <id> [--calls N] [--json]` lists the bank (reads only), asks the memory model about up to N batches of 8 pairs (30 by default) and prints, per contradicting pair, its class, whether a run would settle it (and which memory it would invalidate) or leave it open, both texts cut to 160 characters with their dates and tags, then a count by class and by would-settle. It writes no record and no judged file, and its Hindsight client refuses anything but `GET`. It reads the gate's own configuration, so inside the container: `docker exec -w /opt/vera vera-memory-gate node src/services/memory-gate/conflicts-dry-run.mjs --bank <id> --calls 5`. The first run on an archive with no record file settles at most 20 (`firstRunSettleLimit`), so what it did can be read before the normal 100 a run applies.

**The conflict records** live under `conflicts/` of the cleanup's directory, never in Hindsight: `<bank>.json` (`records`, keyed by pair, each `{ id, a, b, class, reason, priority, state, source, eligible, proposedRewrite?, createdAt, updatedAt, settled?, answer?, undoneAt?, deferredAt? }` with `a` the older memory and `b` the newer, each `{ id, text, type, date, tags }`; `state` is `open`, `settled` or `answered`; `priority` 0 is what changes how voices act, 1 money and dates, 2 the rest; and `confirmed` and `confirmedDocuments`, what the person confirmed) and `<bank>.judged.json` (the keys of every pair judged). The functions the surfaces call take the store (`createConflictStore`) and the bank: `listOpenConflicts` (ordered by priority, the ones put off last), `listSettledConflicts` (what the cleanup did, for an undo per item), `answerConflict` (`keep_a`, `keep_b`, `both` with the proposed rewrite applied only with `applyRewrite: true`, `own` with the person's text, `later`; the answer confirms what stays, invalidates the memory that lost and stores a rewrite or own text as a new memory the cleanup never touches), `undoSettled`, `confirmMemory`, and `isInOpenConflict(store, bank, memoryIds)`, which says which recall results belong to an open conflict.

**State.** `MEMORY_CLEANUP_DIR`, by default `~/.local/state/vera/<tenant id>/memory-cleanup/state.json` of the gate's user (on the compose install the services' home): each bank's last report and when the last scheduled run started. Losing it costs one run that may come early. Losing the catalogue costs the model calls of the first runs again, and the themes it makes then get new ids.

## Observations that merge, and recall that does not repeat

Hindsight builds observations from facts with its model. With its defaults, most observations rest on a single fact, so a recall returns most memories twice. `hindsightEnv` therefore writes two settings, and the gate adds a third:

- `HINDSIGHT_API_OBSERVATIONS_MISSION` (`OBSERVATIONS_MISSION`): one observation per subject, update instead of creating a sibling also across languages, keep every detail, and no observation from narration of a past session. A bank's own `observations_mission` still wins.
- `HINDSIGHT_API_CONSOLIDATION_DEDUP_THRESHOLD` 0.95 (`CONSOLIDATION_DEDUP_THRESHOLD`, Hindsight's default is 0.97): how similar a new observation must be to one of its scope before the model is asked whether they are the same. It was 0.9 for the image's former `bge-small` embedder, where observations that repeat each other scored 0.85 to 0.96. The e5 model scores every pair higher: on a sample of 5,000 of the owner's observations (nearest neighbour within the same tags, 2026-12-17) the share that reaches 0.9 was 1.0% with `bge-small` and 31% with e5, and e5 reaches 1.0% at 0.947. So 0.95 puts about one new observation in a hundred to the model, as 0.9 did, and the merge pass of the cleanup is what reaches the ones that repeat each other below it.
- The gate adds `prefer_observations: true` to every recall (MCP and REST) that does not set it, so a raw fact an observation already covers is left out of the answer.

These settings act on what Hindsight consolidates from now on; the merge step above is what reaches the observations already there, through the facts they rest on.

## Upgrading the image

A bump is a new tag and the digest of its multi-arch index (`docker buildx imagetools inspect ghcr.io/vectorize-io/hindsight:<tag>`; the full image, never `-slim`, never `latest`) in `HINDSIGHT_IMAGE`, in `services.hindsight.image` and in `DOCKER_GUARD_IMAGES` of `compose.yml`. Before it, run `veractl backup`: the migration runs on start and starting the old image again does not undo it. An update that moves the image copies the `hindsight-data` volume aside first and puts it back if that update is undone; a later `veractl rollback` across it is refused (it names the release it cannot go back past), and going back is the backup restored. Check each bump against:

- **The environment.** Every `HINDSIGHT_API_*` name `hindsightEnv` renders must still exist in `hindsight_api/config.py` of the new image (`docker run --rm --entrypoint sh <image> -c 'cat /app/api/hindsight_api/config.py'`).
- **What the image carries.** The image has no `curl`: the container's healthcheck and the `path Hindsight -> its model relay` doctor row use the image's own python (`python3 -m hindsight_api.http_probe`). The start script gives the API and Postgres up to 60 s to stop cleanly, so the service sets `stop_grace_period: 75s`.
- **The REST and MCP surface** the gate, the head's memory page and the cleanup call: every route and tool they use must still answer with the fields they read. New routes that bring a bank in or send it out, copy it or re-point its name are among the gate's refused ones (`refusedRest`). The read tools of the page tools are listed in `HINDSIGHT_READ_TOOLS` (`src/tenant/tenant.mjs`).
- **The model calls.** After the upgrade make one reflect and one retain through the real model path and read `docker logs vera-hindsight`; that is the only way to see how extraction behaves against the real proxy or key.
- **The data.** Restore a `pg_dump -Fc` of the live database into a throwaway container of the old image on a volume of its own, start the new image on that volume with a memory model that cannot be reached (a dead address and a placeholder key, so no plan or key is spent), compare counts, and call the gate and the head's routes against both before removing the throwaway container and volume.

## Checking it

`veractl doctor` shows `service vera-hindsight`, `service vera-memory-gate` (and `vera-hindsight-relay` when a plan is the memory model) running and healthy, the `server memory` row (a real tool call through the gate), and, for a plan, `path Hindsight -> its model relay`, a POST made from Hindsight's container to the relay's address.

## Limits

A person may hold at most 20 memory keys per archive. The cleanup handles at most 200 invalidations, 100 merge groups, 400 session accounts and 1,000 operation records a run. Hindsight's container may hold 3 GB.
