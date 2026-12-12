# dispatch

Read-only "what is running?" plus giving a coding agent an assignment on a Linear issue or a repo (LOR-171, LOR-168). Its
own container (`assistant-dispatch.service`), bearer from a 0600 file outside this repo,
loopback only. Since 2026-09-11 `Assistente` carries BOTH tools and `Delega` is gone (LOR-272):
the voice split was holding exactly one tool, and the real limits are in the server (the cap of
two runs, and asking for the run from the chat as the only consent).

## Words

What a person or a voice reads, and what the code keeps calling it (LOR-709, option A; the Linear
issue holds the decision). A sentence a person reads uses only the first column.

| User-facing (en / it) | Internal | Means |
| --- | --- | --- |
| assignment / incarico | run, `task`, record | the work an agent was asked to do on one issue or one repo, from start to report |
| research / ricerca | run of kind `research` | an assignment that works on no repo and ends in a report (the head's card says "Research" instead of "Assignment", and draws no repo, branch or pull request line) |
| agent / agente (or its own name: omp) | worker, harness | the coding agent that does the assignment: omp, the only one |
| Stop the assignment / Ferma l'incarico, Write to the agent / Scrivi all'agente, Try again / Riprova | `head_stop_run`, `head_message_run`, `head_retry_run` | the three controls at the end of an assignment's transcript (below); the states they lead to are Stopped / Fermato and Failed / Non riuscito, never "cancelled" or "interrupted" |
| the head's assignments panel | task tray, `head_*` tools | where the person sees their assignments |
| (never shown) | dispatch, `dispatch_*` tools, `dispatch.*` settings | the package, service and tool names; renaming a tool changes the tenant's eager and approval lists, so they stay |
| support agent / agente di supporto | subagent | LibreChat's own child agents inside one conversation, a different thing from a coding agent |
| helper / aiutante | omp's sub-agent (`subagent` events, `head_subagent_*`) | an agent omp starts inside an assignment (a `task` call fans out to several); never called a sub-agent where a person reads it, so it is not mistaken for a support agent |

"Run" stays an internal word for one attempt at an assignment (a retry is a second run of the same
assignment). Texts the person or a voice reads say "assignment" and "agent", never "task", "run",
"worker" or "dispatch".

The header carries `Authorization: 'Bearer ${DISPATCH_API_KEY}'`, NOT
`X-LibreChat-Conversation-Id: '{{LIBRECHAT_BODY_CONVERSATIONID}}'`, which is the obvious way to
tell this server which chat a call came from and which was measured and rejected on 2026-09-14.
A `{{LIBRECHAT_BODY_*}}` placeholder makes the server request-scoped: its connection is then
built per request and never at startup, so the app-level connection that `/api/mcp/tools` reads
does not exist. The log says `[MCP][dispatch] Tools: undefined`, and `sync-agents.mjs` refuses
to sync ("dispatch exposes no tools after three attempts"), which would strip the agent's
dispatch tools on the next write. The conversation id arrives through `_meta` instead, added in
the clone (`packages/api/src/mcp/MCPManager.ts`, one tenant patch), which needs no per-request
connection.

## Workers over omp's RPC protocol, in plain worktrees (LOR-606 to LOR-616, LOR-1115)

A worker is omp speaking its RPC protocol (`omp --mode rpc`, protocol v2, one JSON object a line) over stdio, started by a
supervisor process, in a plain `git worktree`. Nothing in the dispatch path names Orca, a
terminal, or text to parse: `dispatch_issue`, `dispatch_repo_task` and `dispatch_research` reserve under the `flock`
(the cap and the duplicate guard are unchanged), and a detached child creates the worktree and
starts the supervisor, exactly as it started the old terminal command. Everything is behind the
tenant's `features.dispatch` (every agent runs in a container of the worker image, `agent-container.mjs`, and nowhere else: never a child of the dispatch service, never a binary of the machine it runs on) and its `dispatch:` block; a tenant with `features.dispatch` off starts no agent (`packages/core/tenant.mjs`,
`DispatchSettingsSchema`: every field has a default and a one-line description, so a settings screen
can be generated from it).

**One agent: omp (LOR-1111).** Every assignment runs on omp over its RPC protocol (`omp --mode rpc`, the binary of the worker image). The three start tools take no agent argument and a run records none: there is no list of agents
to enable, to default or to give to a role. A tenant file that still names `dispatch.harnesses`, `dispatch.defaultHarness`, `dispatch.claudeConfigDir`, `roles[].agents`, `roles[].defaultAgent`,
`access.member.agents` or `access.member.defaultAgent` does not load, and the message says which key to delete. Claude Code, Codex and Gemini are gone as coding agents, with their pinned
packages, the composer's picker (`head_agents`, `head_set_agent`, `GET /v1/agents`) and Gemini's Settings sign-in. The Claude and ChatGPT plans stay: omp spends them through the account pool and the agents' relay (below).

**Installed and signed in (LOR-730, LOR-1127).** An assignment is accepted only when omp is **ready** for the person: the installation has the worker image every run starts in (`ASSISTANT_AGENT_IMAGE` and
`ASSISTANT_AGENT_NETWORK`, which the compose service sets for dispatch) and omp has an account to spend for them, read from the installation's own environment and the pool's answer without starting
anything or calling a model (`packages/harness-local/agent-state.mjs`, `ompState`). An installation with no worker image refuses every assignment at the reservation, before anything is created, and says so; the runner
refuses to start an agent without it as well (`worker-runner.mjs`, `startWorker`), so no run can start outside a container. omp has no login files: it is ready for the person asking when they hold a usable account of the pool, or when the installation
gave it a key (below). What the environment cannot say is whether an account still works: a run that ended on "not signed in" (exit code 3) records it, with the sentence that says where to get an account.

omp starts as `omp --mode rpc-ui` inside the run's container (`packages/harness-local/harnesses.mjs`, `ompLaunch`). If it has no account to spend it refuses the first `prompt` with
"No model selected ... /login" (or "No API key found") within seconds: that ends the run at once with stop reason `needs-login`, a `needs-login` event, and the sentence that says where to get an account (Settings, Models and accounts);
it never hangs, and the announcement in the chat carries it.

**Over RPC (LOR-1115).** `packages/omp-rpc` is the client: it spawns omp as its own process group, waits for the `ready` frame (60 s), negotiates protocol v2 (oversized frames arrive as `rpc_chunk`s and are rebuilt), and gives
every command a deadline except a turn, which is as long as the work is and is ended by `abort`. The supervisor then asks omp to forward only the session events the panel shows, with message updates as deltas (`set_event_filter`,
`rpc-events.mjs`, `RPC_EVENTS`), binds it to the run's session (`open_session` with the run's session directory, `settings.sessionDir`, which holds the conversation, so a new omp process of the run reopens it) and sends the brief with `prompt`; the turn
ends with omp's `prompt_result` (`completed` is `end_turn`, `aborted` is `cancelled`, `error` is `error` with the provider's message). `packages/harness-local/rpc-events.mjs` maps the frames onto the same typed events the head has always read (below): omp's text and
reasoning deltas, `tool_execution_*` folded by call id (the title is the command, omp's intent, or tool and subject; the whole input is `rawInput`; the content is the text omp returned and the diffs of the files it edited), the plan from omp's todo list, notices, and the usage
(`get_session_stats` at the end of each turn: the context window in use, its size, the cost, the tokens). There are no `commands`, `mode`, `config` or `session.info` events: RPC has no such notifications. **Proved against the real omp 19.4.1 (2026-12-03, the dev box, a run outside a sandbox and a container, the haiku-4-5 model):** protocol v2 negotiated; `open_session` on a missing directory created it; the gate saw `bash` (`ls -la`, `rm NOTE.md`), `write` (`{path, content}`) and `edit` (`{input, path, paths}`, the paths the policy reads) with their raw inputs and the policy allowed them; a denied call (by the policy through the gate broker for `sudo -n true`, and by a test for the first `rm`) was blocked, the file stayed, and the agent went on and said so; the events were message, tool folded by id, permission, usage with the cost, and `run.ended`; `get_session_stats` is `{ sessionFile, sessionId, tokens: { input, output, reasoning, cacheRead, cacheWrite, total }, cost, contextUsage: { tokens, contextWindow, percent }, ... }`; killing omp's process group mid-tool made the supervisor start a new one that reopened the same session and finished; `SIGTERM` aborted a running `sleep` and ended the run as `cancelled`; and `${VAR}` placeholders in an `mcp.json` header are expanded from the environment (a stub server received the real `Authorization` and `X-Proof-Key` values). With the overlay's `eval.py: false`, `eval.js: false`, `browser.enabled: false` and `computer.enabled: false`, omp 19.4.1's top-level tools were read, bash, edit, glob, grep, task, wait, todo, web_search and write (no `eval`), and a run still completed. Not proved: the container (its mounts and the docker guard), and a `delete` or `move` tool, which omp 19.4.1 does not have (a deletion is `bash rm` or an `edit` patch). MCP tools are mounted as shell commands (`tools.commands`): the model runs `bash` with `mcp__<server>_<tool> ...`, which the policy judges as a command, and omp then makes the tool call itself, which reaches the gate as its own call named `mcp__<server>_<tool>` with `parentToolCallId` set: that second call is where an MCP tool is judged by its name.

**One gate in front of every tool call (LOR-1115).** omp's RPC mode has no structured permission request (ACP's `session/request_permission` carried the tool call's id, kind and input; over RPC a tool approval is a plain-text `select` dialog,
raised only where the approval mode prompts, and omp's default, `yolo`, never does). So omp runs with `--approval-mode yolo`, which never prompts by itself, and a small omp extension is the only gate:
`packages/harness-local/omp-gate-extension.mjs`, loaded with `--trusted-extension` (an exact allowlist of one file: nothing the worktree, the box or a plugin would load beside it, and a load failure ends the start, so omp never runs ungated).
Its `tool_call` handler runs for every tool call omp makes, before it is scheduled, started or approved, with the tool's name and its raw input (built-in, MCP and extension tools, and the calls a mounted MCP command makes, which carry `parentToolCallId`), and
puts the call to the supervisor as an `extension_ui_request` (`input`) over the same stdio: no socket, no address, no credential, and nothing a model can reach answers on that pipe. The supervisor answers `allow` or `deny: <why>`; a deny blocks the call
and the model reads the reason. Everything fails closed: no UI to ask through, an input too large for the policy to read (a string over 64 KiB that the policy reads, such as a command), a dialog that comes back empty (the supervisor gone, a timeout), a handler that throws,
any other answer. A sub-agent (`task`) runs headless, so its calls are asked through the main session's UI, which the module keeps (the module is evaluated once per process). `extensionHandlers.toolCallTimeoutMs` is raised in the run's settings overlay to the owner's answer time plus two minutes,
because omp pauses that handler budget for its own dialogs only. A `form` dialog (the `ask` tool's) goes to the person in the task panel and any other dialog (a tool's own prompt) is cancelled ("What the person sees and says while the agent works", below). The gate file is copied to the stage directory per run, read-only, and mounted into the container as a file like the settings overlay.

**A run's MCP servers (LOR-1115, LOR-731).** ACP gave a session its servers in `session/new`; RPC has no such command, so the run's servers are written as the `mcp.json` of omp's agent directory (`omp-mcp.mjs`, staged by the runner into the run's staged directory, which the container mounts read-only and links into omp's agent directory before it starts), and the settings overlay turns the project-level discovery off (`mcp.enableProjectConfig: false`: a repository's `.mcp.json`, `.omp/mcp.json`, `.claude/` and `.codex/` are not the run's) and makes omp wait for the servers before the first turn (`mcp.startupTimeoutMs: 0`).
The secret is not in the file: a header is `${RUN_MCP_<SERVER>_<HEADER>}`, which omp expands from its environment, and the value is in the environment of omp's process alone, by name (the container is given the name, the value stays in the docker CLI's environment).

**The omp pin (LOR-1113).** The worker image pins omp by exact version and by the sha256 of the release asset for each architecture (`OMP_VERSION`, `OMP_SHA256_AMD64`, `OMP_SHA256_ARM64` in `deploy/install/Dockerfile`; v19.4.1, asset `omp-linux-<x64|arm64>` of `can1357/oh-my-pi`), so a build fails on a digest that does not match. omp follows Vera's releases: it moves only when a Vera release moves the pin. To upgrade, read omp's changelog between the two versions for anything that touches `omp --mode rpc` (its frames and commands, `docs/rpc.md`, `rpc-types.ts`), `--trusted-extension` and the `tool_call` hook, `--config` overlays, `mcp.json` and the `mcp.*` settings, the auth broker and account pool, `skills.customDirectories` and the `hindsight` memory settings, take the checksums with `curl -fsSL <asset url> | sha256sum`, change the three values together, and run the harness-local tests (`node deploy/pins/bump.mjs`, run by hand, does this: LOR-1128). Every worker starts as `omp --mode rpc --offline --no-spotlight --no-judge` (`OMP_QUIET_FLAGS`): no judge or Spotlight call to another provider and no other auxiliary service outside the active model's provider (`--offline` also confines omp's web search to the active model's provider), no `update.auto`, and no `OTEL_*` variable in a worker's environment.

**What omp does is set in Vera, not read from a machine (LOR-1125).** The models of omp's roles, the thinking level, the memory, the installation's standing instructions and the skills it may not use are the `dispatch.agent` block of the tenant file
(`docs/tenants.md`, "`dispatch.agent`"), edited in Settings, Coding agent (`docs/servers/settings.md`). The dispatch service reads the file as each run starts (`freshTenant`, the way it reads who is offered which repository), so a change applies to the next run and restarts nothing;
a run already going keeps what it started with. `packages/harness-local/omp-config.mjs` turns the block into what omp reads (`ompSettingsOf`, then `ompConfigOf` with what only the run knows) and `stageOmpContainerDir` writes it as the run's
`config.yml`, read-only, in the directory the container mounts. The file is built from the tenant file and from the run (its memory gate, the plans its person holds) and from nothing else: no code path reads a machine's `~/.omp`, and the container's own is empty.

- **Models by role.** `dispatch.agent.models` names a model of `models.providers[]` (`<provider id>/<model id>`) for any of omp's roles `default`, `smol`, `slow`, `plan`, `commit`, `task` and `vision` (`modelRoles`; the background and kind roles are not offered). A reference becomes omp's selector by the provider's kind
  (`ompProviderOf`): `anthropic/<id>` for an Anthropic key and a Claude plan, `openai/<id>`, `google/<id>`, and `pool-chatgpt/<id>` for a ChatGPT plan (the provider of the models file above); Bedrock, Vertex and an OpenAI-compatible endpoint are not reachable from a worker's container and
  are refused. **A model the installation does not list, or the agent cannot reach, is refused at save and the file does not load** (the schema, `ompModelProblems`), because omp does not refuse: given a role it does not know, it warns on its stderr and picks a model of its own (measured with omp 19.4.1,
  `Default model anthropic/x not found. Using anthropic/claude-opus-5-5`). Taking a model away from a provider's list while a role uses it is refused in Models and accounts, as for a voice. A role whose model a run cannot spend is left out of that run's file, so omp chooses among what the run can spend instead of failing on an account that is not there:
  a plan's model needs that plan (the person holds it in the pool), an Anthropic key's model goes through the Claude plan's relay when the run is on the pool, and a run on the installation's keys cannot spend a plan. A person with a ChatGPT plan and no Claude one is still given the plan's first model as the default when no role says otherwise.
- **Thinking.** `dispatch.agent.thinking` is omp's `defaultThinkingLevel` (`minimal` to `max`, or `auto`); unset, omp's own (`high`).
- **Memory.** `dispatch.agent.memory.enabled` (on by default) decides whether a run is given its person's archive at all: off, no token is issued and the brief says nothing of memory. The rest (`autoRecall`, `autoRetain`, `recallBudget`, `recallTimeoutMs`) are omp's `hindsight` keys of the same name, written only when set;
  `recallTimeoutMs` defaults to 120 s (`OMP_RECALL_TIMEOUT_MS`, `docs/servers/hindsight.md`, "Recall latency").
- **Standing instructions.** `dispatch.agent.rules` is text put at the top of every run's brief, under "Standing instructions of this installation", before the person's own (a container has no `AGENTS.md` to read it from).
- **Skills.** `dispatch.agent.skills.enabled: false` gives omp no skills (`skills.enabled`), and `ignored` lists names it does not use (`skills.ignoredSkills`), whichever tree they come from (the product's, the person's library). They merge with the overlay that names the product's trees (`skills.customDirectories`), which stays the product's.
- **Not here.** Which tools ask a person (`tools.approvalMode`, the permission settings) is a person's own setting and is not part of this block.

**Proved against the real omp 19.4.1 (2026-12-03, the dev box, an empty home, a key that is never used):** `omp --mode rpc` started with the run's real arguments (`ompLaunch`) and a staged `config.yml` built from different settings reports the model and the thinking level each names (`claude-sonnet-5` at `low`; `claude-opus-5` at `xhigh`; no
settings: omp's own `claude-opus-5-5` at `high`; a ChatGPT-only run: `pool-chatgpt/gpt-5` from the staged models file), accepts the full `hindsight` block, and with `skills.ignoredSkills` offers two skills fewer (12 of 14) and with `skills.enabled: false` none, so the overlay that names the product's trees and this one merge. The same check is a test that runs where a real omp is named
(`ASSISTANT_REAL_OMP=/path/to/omp node --test packages/harness-local/omp-config.real.test.mjs`), so an omp bump (above) can repeat it.

**omp on a compose install, memory included (LOR-795).** The worker image carries omp, pinned (below). omp has no Settings sign-in (it keeps all providers' logins in one database a run would write, and its sign-in answers on a loopback address), so it spends the person's accounts of the pool
through the agents' relay (below), or the installation's provider key in `containerHarness.workerEnv` when they hold none. Every run is given `dispatch-<run slug>.omp-agent/config.yml` (`stageOmpContainerDir`), the configuration built from Vera's settings for that run ("What omp does is set in Vera", above): for a run bound to a person's bank, the memory
gate's address (`http://127.0.0.1:8333` in the container, forwarded to the gate's `memory.sock`; see "How a container reaches the run's services" below), the run's token and the person's bank, nothing of the box's configuration. That directory is mounted read-only into that run's container only and
omp reads it as `--config` over its own (writable, empty) agent directory. The agents guard refuses, by the container's name, a staged omp directory of any other run, a read-write mount of
it, and the stage directory itself; the overlay files staged beside it are mounted as files, no longer through their directory. omp's container is the one whose `/tmp` may hold code to run
(`exec`): omp unpacks its native addon there and a `noexec` tmpfs cannot map it (measured 2026-11-01, omp 18.12.2). Proved 2026-11-01 in a clean Docker-in-Docker daemon (the real memory gate, agents guard,
runner, supervisor, agent container and omp 18.12.2; Hindsight and the model provider stubbed, the 6 GB Hindsight image not loaded): a run's `xd://retain` reached the person's bank through the gate
(tagged `project:repo`, Hindsight saw the gate's key and never the run token), a second run's `xd://recall` returned it to the model, and the run token on another bank was a 403. omp retains by itself only every
third prompt of a session (`hindsight.retainEveryNTurns`), so a one-prompt dispatch run keeps what the agent writes with `retain`, not its transcript.

**omp on a compose install spends the pool (LOR-811).** omp runs in containers of the worker image, which has no home to be
signed in on. It spends **the same pool of Claude and ChatGPT accounts the chat spends** (Settings, Models and accounts; `docs/servers/subscription-proxy.md`, "The agents spend the pool"):
giving a person an account, or taking one away, applies to their assignments as it does to their chat, and nothing is signed in per agent. Which accounts, and in which order, is the
Settings service's route alone (`GET /v1/accounts/route`, the signed identity of the run's person), so a person's own choice to stay on one account applies to their assignments too.

A person who holds accounts of a plan but none usable right now (the proxy reports it `expired`, `disabled` or `error`) is not told that none is given: the refusal at the reservation and the agents' relay (a `503` the agent may retry) name the account, say what is wrong with it and, when known, when its window resets (`unavailable` of the route, LOR-823). A person who holds none still hears that an administrator has to give them one (`403`).

- **Ready is the person's.** Dispatch asks that route, as the person asking, at every reservation (`packages/dispatch-mcp/pool-route.mjs`; an answer is kept for two seconds): omp is ready for someone who holds a usable Claude
  account (through its Anthropic provider) or a ChatGPT account (through a provider of its own, below), or, for anyone, when the installation gave it a key (`containerHarness.workerEnv`). A person with neither is refused at
  the reservation, before a run exists, with "omp has no account to spend for this person. Ask an administrator to give you a Claude or a ChatGPT account under Settings, Models and accounts."
  (the sentence is `harnesses.mjs`'s `NOT_SIGNED_IN_MESSAGE`). A person's account is never another person's: the question is signed with the
  asking person's own id and email, and a caller whose identity carries no id is nobody's (the owner's for the host itself).
- **What a run is given.** When the run starts, dispatch asks the route again (an account may have been taken away since the reservation). A person who holds a usable account of a plan
  is given the relay's address and **a token of the run's own** (`packages/dispatch-mcp/relay-tokens.mjs`: bound to the run, the person's user id and email; issued when the run starts, revoked
  when it ends or fails to start, 24 hours at most), by the names omp reads (`packages/harness-local/pool-env.mjs`): `ANTHROPIC_BASE_URL` and the token as `ANTHROPIC_API_KEY` for the Claude plan. omp's bundled OpenAI provider
  ignores `OPENAI_BASE_URL` (measured: the token went to api.openai.com), so for a ChatGPT
  account omp is given a `models.yml` with a provider of its own (`pool-chatgpt`, the Responses wire at the relay, the tenant's ChatGPT models, the token read from `RELAY_API_KEY`), staged read-only in the run's
  `dispatch-<slug>.omp-agent` directory with a `config.yml` that makes it the default model only when the person holds no Claude account (with both, Claude is first); omp reads `models.yml` from its agent directory,
  which is the container's own, so the run starts through `sh -c 'ln -s <staged>/models.yml ~/.omp/agent/models.yml && exec omp ...'` (`harnesses.mjs`).
  The values are in the supervisor's environment and the docker CLI's, and reach the container by
  name; no argument and no file holds them. A run on the pool is **not** also given the installation's key (`KEY_ENV_NAMES`: the account somebody gave is what it spends), and a run
  whose person holds no account goes on its key, as before. The container never holds the proxy's client key, an account's prefix, or another person's account.
- **The relay** (`packages/dispatch-mcp/agent-relay.mjs`, served by the dispatch service on a Unix socket, `relay.sock` in the agents' directory of sockets; the agent's container reaches it at `http://127.0.0.1:8335`): Messages and its token
  count for the Claude plan, Responses and Chat Completions for the ChatGPT plan, streamed through untouched, with the run's token and nothing else. It is in dispatch's process, not the memory gate's,
  because dispatch is the one that issues and revokes the token and is there whenever agents are (the gate runs only with `features.memory`); the proxy's client key and the Settings key are copies given to
  the dispatch service for it (`SERVICE_CREDENTIALS`, only on an install that serves its agents from the pool), and no other service gains a way to spend a plan. The agents' containers reach it as they
  reach the run's channel: no new destination, a second socket in the same directory; it listens nowhere else, and the socket exists only when the install serves its agents from the pool.
- **Everything else is omp's own.** The run's `assistant` channel, memory through the gate, the permission questions and omp's own tools do not touch the model path, and an omp web search
  reaches the proxy as its own request, the body unchanged but for the model's prefix. Usage is read from omp (`get_session_stats`) as before: a coding agent's ledger rows are
  plan use ("would have cost", `docs/usage.md`), and because the agent spends the very account the conversation's chip reads, its windows move with the agent's work.
- **Not served from the pool**: an installation without `features.subscriptionProxy` or `features.settings`, where omp runs on its keys alone.
- **The logins' volume is gone (LOR-1111).** Gemini's Settings sign-in was its only user: `assistant-agent-logins`, `ASSISTANT_LOGINS_VOLUME`, `ASSISTANT_LOGINS_DIR`, the sign-in and probe containers of the settings guard and the agents guard's volume mount no longer exist. An existing installation keeps the unused volume; it can be removed by hand (`docker volume rm assistant-agent-logins`).

**How a container reaches the run's services (LOR-816).** A host firewall such as `ufw` drops every packet from a container to an address of the host, the agents' bridge's gateway included (measured 2026-11-03: `[UFW BLOCK] IN=br-... SRC=172.30.5.3 DST=172.30.5.1 DPT=8335`), so no service of the host listens on an address a container is given. The install makes `<root>/run/sockets/agents/` (uid 1000, mode 0755, sockets 0660; `ASSISTANT_AGENT_SOCKETS` in `compose.env`, `ASSISTANT_AGENT_PATHS=run,memory,relay` names the channels this install serves) and the dispatch service and the memory gate mount it read-write and listen in it: `run.sock` (this service's run channel, which serves `/worker/<id>` and its `github-token` route and nothing else: `/mcp`, `/head` and `/handoff` stay on loopback), `memory.sock` (the gate, run tokens only: the head's key is refused there) and `relay.sock` (the relay above). A service that cannot make its socket stops with a sentence naming the path. An agent's container (`packages/harness-local/agent-container.mjs`) mounts only that directory, read-only, at `/run/assistant/agent-sockets` (the agents guard allows exactly that bind: the directory itself at that path with mode `ro`, never its parent, a file inside it or another source onto that path, and none when it is given no directory), and its command is `node /opt/assistant/packages/harness-local/agent-entry.mjs <agent command> ...`. The entry starts forwarders on the container's own loopback (`packages/core/socket-forward.mjs`: bytes both ways, nothing inspected; a socket that is missing or that nobody listens on closes the connection at once and names the cause once a minute on stderr, never a hang) from `127.0.0.1:8319` to `run.sock`, `127.0.0.1:8333` to `memory.sock` and `127.0.0.1:8335` to `relay.sock`, waits until they listen, then runs the agent with the container's stdio (the protocol stays on stdio). The agent is given the URLs it always had, now `http://127.0.0.1:<port>`: the run channel (the ACP session's `assistant` server and `ASSISTANT_RUN_CHANNEL` for the GitHub credential helper), the memory gate (`memory`, and omp's staged `config.yml`) and the relay. On a devbox (`harness: local`, bubblewrap) nothing changed: the agent uses the box's loopback and the gate's `127.0.0.1:8333`. The `agents-probe` container is shaped like an agent's, and its healthcheck asks each channel of `ASSISTANT_AGENT_PATHS` at those loopback addresses; `assistant doctor` shows the result as the `path agents -> ...` rows (`docs/install.md`, "The installation tells you when a part stops working").

**A run's leases on keys (LOR-1149).** The same run channel serves a run's leases on the machine keys it holds a grant on (`docs/servers/secrets-broker.md`), each with the run's own key as its only credential, on the loopback and on the agents' socket (`packages/dispatch-mcp/run-lease.mjs`): `GET /worker/<id>/secrets` (the keys the run may lease), `POST /worker/<id>/leases` (`{ secret, ttlSec? }`: a lease with no value, 201), `POST /worker/<id>/leases/<lease>/value` (the value, while the lease lives: the one answer that carries it) and `POST /worker/<id>/leases/<lease>/release`. A wrong key, an unknown run, the dispatch bearer and another run's key are the same 401; a run that is not live is a 410 before the broker is asked; a refusal of the broker is its status and sentence (404 for a key the run is not granted, 409 `lease_ended`, 429 at 32 live leases) and a broker that does not answer is a 502. Dispatch asks the broker as that run (`{ kind: "run", run, runId, person }`, the person the run's record names, the owner for a run with none) and, when the run ends, fails to start or is reaped (`revokeRunTokens`), ends every lease the run holds. The broker's service key is mounted read-only into the dispatch container (`BROKER_KEY_FILE`). Every run that is not a research run is given its channel's address and its own key by name (`ASSISTANT_RUN_CHANNEL`, `ASSISTANT_RUN_KEY`, LOR-1152; `ASSISTANT_GITHUB_HOST` only on a covered repository), and the worker image's `vera-lease` leases it a key through them (`docs/servers/secrets-broker.md`).

**A run's way out, and the keys it uses without holding them (LOR-1170).** An agent's container is on `assistant-agent-runs`, an **internal** network: the daemon gives it no route to anything but the containers on it, so a raw socket fails at the kernel with "Network is unreachable", whatever a process does with the proxy variables, and its resolver is `192.0.2.1` (an address that routes nowhere; docker's own still answers a container's name), so a name is not a way out either (measured on this box, 2026-12-09). The only other container on that network is the run's own **egress sidecar** (`packages/harness-local/egress-sidecar-container.mjs`), one per run, of the worker image, which the run's supervisor makes through the agents guard before it starts any agent and removes when the run ends (it also ends by itself within fifteen seconds of the run's end, when its channel says so). It is made on `assistant-agents` (the route-out bridge, as it always was) and joined to the internal network before it starts, and it is the only container the guard lets be on both. The agent is given, by name, `ASSISTANT_EGRESS_PROXY` (`http://run:<token>@<sidecar>:3128`, a token of its own run: other runs' containers share the internal network and are answered 407) and `agent-entry.mjs` turns it into `HTTP_PROXY`/`HTTPS_PROXY` (both spellings), `NO_PROXY=127.0.0.1,localhost,::1` (the run's own forwards are on the loopback) and, when the proxy ends TLS for any host, the proxy's certificate in the places tools look (`NODE_EXTRA_CA_CERTS`; and `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `GIT_SSL_CAINFO`, `AWS_CA_BUNDLE` pointing at a bundle of the system's certificates plus it). An agent whose proxy never answers is not started (exit 125, with the reason). A run whose sidecar does not start does not start.

What the proxy does (`egress-proxy.mjs`, which reuses the browser sidecar's address rules, `docs/servers/browser-container.md`, "Egress"): for a host **no key names**, a blind `CONNECT` tunnel (or a plain-http request) to a public address, and nothing else: the name is resolved by the proxy, every answer must be public and outside the sidecar's own networks (loopback, private, link-local, CGNAT and the cloud metadata address are refused), and it connects to the address it checked. For a host that a key of the run says `inject` for (`docs/servers/settings.md`, "Every secret is a typed entry"), on the port the key names, it asks for the key's lease first (a `CONNECT` is refused, with the reason, while none can be had), ends the run's TLS with a certificate of **the run's own authority**, and puts the key on each request: it removes any header of the same name the run wrote, adds `header: <prefix><value>`, and sends the request to the host over TLS that it verifies itself, with the `Host` that `CONNECT` named. The value is read from the lease for each request (the broker writes one `lease.use` row for it) and lives in the proxy's memory for that request; it is in no variable, file, log or answer of the run's.

The authority (`egress-ca.mjs`): made by the sidecar when it starts, for **this run only**, from the hosts of the run's injected keys; its private key never leaves the proxy's memory, and the run is handed the certificate alone (`GET /ca.pem`). The certificate is a CA with path length 0, valid for a day, with a **critical name constraint** permitting exactly those hosts, so a client that trusts it refuses a certificate it signs for any other name: a run that trusts it for the whole of its process, or a copy of it that leaks, can forge no other site. (OpenSSL enforces the constraint; `egress-ca.test.mjs` has the authority sign a name it does not permit and sees the TLS stack refuse it.) Tools that bring their own list of certificates and ignore the variables above do not trust it and fail on an injected host, which is the safe way to fail; omp (Bun), Node, curl and git read them (omp measured below).

The key's lease ending cuts the host off: a lease the broker ended before its clock stops the next request, a connection that is already open included, and closes that host for the rest of the run (`docs/servers/secrets-broker.md`, "Injected into a run's requests"). A request already being answered when the lease ends finishes. The proxy's own key to the run's channel is the **egress key** (`run-key.mjs`, `egressKeyFor`), in the supervisor's environment and the sidecar's and never the agent's.

Limits, plainly: the hosts a certificate can be made for are those of the keys the run holds a grant on **when the run starts** (a grant added mid-run is used by the next run); an injected host is reached over HTTPS only (a key is never put on a plain-http request); a protocol upgrade (a WebSocket) on an injected host is not carried; HTTP/1.1 only on a terminated connection; the proxy sees the request it adds a key to, in clear, as it must; and an installation whose compose file does not name `ASSISTANT_AGENT_EGRESS_NETWORK` keeps the agent on `ASSISTANT_AGENT_NETWORK` as before (the compose file always names it). Not the devbox: `harness: local` is gone (compose is the only way to run Vera). The sandbox (`run_job`) has no network at all and takes no part. The proof: `packages/dispatch-mcp/egress-injection.test.mjs` (the real dispatch service, the real broker, the real proxy, a fake API on two hosts, `curl` as the run's tool: the key goes on the call to the leased host and not to the other, a header the run wrote is replaced, the lease revoked mid-run refuses the next request on an open connection and a new one, the other host is untouched, each request is one audit row of the key, the host and the lease), `egress-proxy.test.mjs`, `egress-leases.test.mjs`, `egress-ca.test.mjs`, the guard's `docker-guard-egress.test.mjs` (bodies as this box's docker CLI sends them) and a run of the real thing in containers on this box on 2026-12-09, through the real agents guard: raw sockets and name lookups fail, `curl` through the proxy puts the key on `httpbin.org` and not on `eu.httpbin.org`, and the real omp 19.4 (Bun) with a model provider at the leased host made 21 requests that the proxy ended and added the key to, while the same omp without the certificate in its environment stopped at `UNABLE_TO_VERIFY_LEAF_SIGNATURE` before the first one.

**What a coding agent's container is given (LOR-641, LOR-822, LOR-1111).** `packages/harness-local/agent-container.mjs` starts omp as `docker run` of the worker image through the agents guard: uid 1000, `--cap-drop ALL`, a read-only root with a tmpfs `/tmp`, the internal `assistant-agent-runs` network and the resolver that routes nowhere ("A run's way out", below), 2048 processes and 4 GB of memory with no swap, the run's worktree and its repository's git directory (read-only where git would run something, above) and the agents' directory of sockets, read-only, and no volume. Its security options are exactly three, and the guard allows exactly those three and refuses any other set: `no-new-privileges:true`, `seccomp=packages/harness-local/agent-seccomp.json` and `apparmor=unconfined`. The profile is Docker 29.5.3's own default plus `clone`, `unshare`, `mount`, `umount2` and `pivot_root` allowed without a capability, and AppArmor is off: LOR-822 (`docs/design/DECISIONS.md`) widened the container so that Codex's own sandbox (bubblewrap) could run inside it. Codex is gone and omp starts no sandbox of its own, so nothing in the container uses that widening any more: narrowing the profile back to Docker's default with `no-new-privileges` alone is a change of its own, with the guard's fixtures, and not part of LOR-1111.

omp asks the supervisor's guards for every tool call it makes (the gate above), and the supervisor answers allow or deny (`run-guards.mjs`); whether the person is asked is omp's own approval, by their settings (below). A push of the run's own branch is allowed (with the agent-configuration check below), a push into `main` is refused.

**Where a run lives (one setting).** Worktrees are created under `dispatch.worktreeRoot`, default
`~/.local/state/agent-pickup/worktrees`, as `<root>/<repo>/<name>` on a new branch
`<dispatch.branchPrefix>/<name>` (default `dispatch/`) cut from the repo's default branch (`origin/HEAD`,
fetched first; the repo's own HEAD when it has no remote). Anything that looks for worktrees (the janitor,
the reaper) reads that setting; a run's own record also carries its `worktree` path. The records and
events stay in `~/.local/state/agent-pickup/runs/` (`DISPATCH_STATE_DIR` moves them, with
`DISPATCH_LOG_FILE`, for a rehearsal that must not share the live state). Worktrees an earlier substrate
made are removed by the same `git worktree remove`, found from the worktree itself.

**The repo's setup.** Orca ran a per-repo setup script kept in Orca's own settings (nine repos on this
box had `pnpm install`, three none), not in the repo. The same command is found without Orca:
`dispatch.setupCommands.<repo name>` if the tenant names one (an empty string says none), else the
lockfile (`pnpm-lock.yaml` runs `pnpm install`, `package-lock.json` `npm ci`, `yarn.lock` `yarn
install`, `bun.lock` `bun install`), else nothing. It runs in the new worktree before the agent starts,
15 minutes at most. A failing setup is logged and the run goes on: the agent can still read the code and
say what is broken. The gap: a repo whose Orca setup was something other than its lockfile's install
needs a `setupCommands` entry.

**Which repos.** `list_repos` and the repo check of `dispatch_repo_task` come from a scan of
`dispatch.repoRoots` (default `~/projects`, three levels deep) for directories with a `.git` directory,
plus `dispatch.extraRepos`; a worktree or a submodule (a `.git` file) is never offered, and neither is
anything under the worktree root. Where two repos share a directory name the first path wins. The ones an
administrator adds from Settings are cloned into the first of `dispatch.repoRoots` and so are found by the same scan
(next paragraph). Both reads list the repositories **per person**: the roles a repository is offered to (below) decide which a person sees, and for the ones the
GitHub App covers `list_repos` also says whether that person could start a run on them now ("The GitHub App account").

**Repositories added from Settings (LOR-794).** `dispatch.repos` is a list of `{ url, roles? }`: an `https` address of a GitHub repository
(or of the one host `dispatch.repoHost` names) and the roles offered it. Settings writes it (`docs/servers/settings.md`, "Repositories"); the dispatch service reads the tenant file afresh when it changes, so
a change needs no restart, and `packages/dispatch-mcp/repo-sync.mjs` does the difference every 15 seconds, on a box with systemd and in the
`dispatch` container alike, with the harness `local` or `container`, using nothing of the host (not `gh`, not a person's git login):

- a repository in the list with no folder is cloned into `<root>/.<name>.cloning-<pid>`, a hidden name the repository scan skips, and moved to
  `<root>/<name>` only when the clone finished, so `list_repos` never offers a half clone; a failed clone leaves nothing, says why (`auth`,
  `not_found`, `network`, `app`) and is tried again after 5 minutes, after one minute for `app`, or at once when the list changes;
- a repository it cloned is fetched every 30 minutes, and its checked-out branch moved forward when that is a fast-forward (a folder someone changed
  is left as it is); a run's own worktree fetches `origin` as it always did;
- a folder it made whose repository left the list is removed, unless an assignment still has a worktree of it: it is then shown as `removing` and
  removed on a later pass. A folder it did not make is never touched: a name already taken by someone's own checkout is a `conflict` that says so;
- what it made is recorded in `<home>/.local/state/assistant-repos/repo-sync.json` (names, addresses, states, times: no token), which is how a
  removal still finds the folders after a restart.

**What clones.** Nothing is typed in for a repository any more. The sync asks the Settings service for a **clone token** of the GitHub App (`POST /v1/github/clone-token`): an installation token narrowed to
that one repository and to `contents: read`, asked for with the owner's identity because the sync has no person. It is held in memory, per repository, until ten minutes before it expires
(`createCloneTokens`, `packages/core/github-settings.mjs`), and given to the one `git` call in the environment as an `http.<host>/.extraHeader` scoped to the repository's own host
(`withExtraHeader`, `safe-git.mjs`), never in the address, on a command line or in the repository's `.git/config`; the `origin` the clone records is the plain address. When the app cannot make a
token (it is not set up, or not installed on that repository), the repository is cloned **without** one, which is all a public repository needs; if git then asks for a sign-in, the failure is the
code `app`: "the repository is private and the GitHub App is not installed on it", and the sync tries again after a minute, so installing the app on the repository is enough. A token that was given and
refused is the plain `auth`. The fetch a run makes before it cuts its worktree (`createWorktree` in `worker-runner.mjs`) asks for the same token, so a private repository's run starts from its newest commit.
Every `git` call goes through `safe-git.mjs` (no configuration, hook or helper a repository names is run). The dispatch service answers
`GET /repos` (loopback, the bearer and a signed identity holding `settings.read`) with how each stands, which is what the Settings area shows.

**The GitHub App account (LOR-813).** One GitHub App serves the whole installation (an administrator creates it from Settings, Repositories; its secrets are sealed by the Settings service and never reach
dispatch), and each person connects **their own** GitHub account to it, so a pull request is authored by the person it was done for and a person can only use the repositories their own GitHub lets them push
to. Dispatch never holds the app's secrets or a person's own token: it asks the Settings service, which answers with words or with a token narrowed to one repository. This replaces the one fine-grained token
of LOR-781 (`dispatch.github`) and the per-repository keys of LOR-794 (`dispatch.repos[].credential`).

- **Reservation checks the person.** When a run's repository is one of `dispatch.repos` (judged by the checkout's own `origin`, `coveredRepo` in `repo-url.mjs`, never by the folder's name), `dispatch_repo_task` and
  `dispatch_issue` ask the Settings service `POST /v1/github/access` for the person the run is for (the command line, which has none, is the owner) **before anything is reserved**. The app has to be installed on
  the repository and the person's own GitHub has to say they can push to it. A refusal is the Settings service's own `message`, shown unchanged to the person (it is addressed to them and says what to do:
  connect GitHub, install the app on the repository, ask for push access), and no run record, slot or worktree exists. When Settings cannot be asked at all the reservation is refused too, with a sentence saying so
  (`The Settings service could not be reached...`): a run is never started on a guess. A repository that is not in `dispatch.repos` (one put on the box by hand) is not checked and gets no token, as before.
- **A public repository the app does not cover is read only, not refused (LOR-813, fix).** When the app is not there (no app, the app on another host, not installed on the repository) and the Settings service sees
  GitHub itself serve the repository to anyone (an unauthenticated `GET /repos/{o}/{r}` answering `private: false`: what the trusted side observed, never what a request says), `POST /v1/github/access` answers
  `allowed: false, code: "read_only"` and the reservation goes ahead with `githubReadOnly` (the words) on the run's record and **no** `github`: the dispatch service clones and fetches the repository anonymously (no
  clone token for it), the run is given no GitHub token, no channel key and no push route, `open_pull_request` is listed and answers with the sentence (the app has to be installed on the repository and the person connected), the
  image's git credential helper says the same on git's stderr (it answers nothing), and the worker prompt tells the agent to leave its work as a commit in the worktree and say so in its final message. A private repository
  the app does not cover keeps the refusal; a covered one is unchanged. `list_repos` marks it `github: { state: "readonly", message }`.
- **`list_repos` says it beforehand.** So that `chat` can say "connect GitHub" instead of failing late, each repository of `dispatch.repos` the caller is offered carries `github: { state }`: `ready`, `blocked`
  (with the Settings service's `code` and `message`, which `chat` relays) or `unknown`. It is one `access` question per such repository, four at a time at most, held for 20 seconds per person and repository
  (`useOf`/`usesOf`, `run-github.mjs`). When Settings cannot be asked the state is `unknown`: this read informs, so it never becomes a refusal of the list, and a repository not in `dispatch.repos` has no `github` field.
- **Tokens a run gets (LOR-813, LOR-1162).** A run on a covered repository is given an **address and a key, and no token that can write**: `ASSISTANT_RUN_CHANNEL` (its own channel, `/worker/<id>`, at the address the agent reaches it by),
  `ASSISTANT_RUN_KEY`, `ASSISTANT_GITHUB_HOST` and the `GIT_CONFIG_*` that send its git to the channel (below). The run's first **write** installation token is made at the start (`POST /v1/github/run-token` with `access: "write"`,
  the same access check again, the request body names exactly the one repository, permissions `contents: write` and `pull_requests: write`) and is held by the dispatch service alone; if it cannot be made the start fails with the Settings
  service's sentence before a worktree is cut. No app secret, no user token, no bearer and no write token is ever in the agent's environment. A research run is given none of it. A run on a repository the app does not cover is given the address and the key and no host (LOR-1152): they open its leases on keys (`vera-lease`) and no `github-token`.
- **The push goes through the run's channel, which checks every ref (LOR-1162).** The guards of `run-guards.mjs` read the command line of each tool call: a script the agent writes and runs, a git alias, a `git -c`, another address of the same repository or a request made by hand is not seen by them. So the boundary is where the agent cannot rewrite it.
  The agent's git is told, by its environment (`GIT_CONFIG_*`: `url.<channel>/git/<owner>/<repo>.git.insteadOf` the repository's `https://<host>/<owner>/<repo>` and the same with `.git`), to send the repository's own address to `/worker/<id>/git/<owner>/<repo>.git/...` on its channel
  (`server.mjs`, on the loopback and on `run.sock`), where `git-bridge.mjs` speaks git's smart HTTP: it authenticates the run's key (HTTP Basic, which the image's credential helper answers with; a `401` with a challenge is what makes git ask), serves the run's own repository and no other, forwards a fetch with
  a read-only token and a push with the run's write token, and **reads the commands at the head of a push before forwarding a byte**: every one must name `refs/heads/<the run's branch>` and none may delete it. Another branch, a tag, a deletion, a signed push or a request that is not a push refuses the whole push, answered in git's own
  report (`! [remote rejected] HEAD -> main (refs/heads/main is not this run's branch ...)`, and a `remote:` line), and neither Settings nor GitHub is asked for a token for it. The agent holds nothing that can write: the credential helper answers git's question for the channel with the run's key and for GitHub's host with nothing, so a push that goes to
  GitHub by another road has no credential, and the one token the agent can reach (the route below, for `gh`, and so for a script that holds the key) is **read-only** (`contents: read`, `pull_requests: read`, `POST /v1/github/run-token` with `access: "read"`, the default), which GitHub itself refuses a push and a merge with.
- **Renewal.** An installation token lives one hour, a run may live longer. The bridge holds the run's write and read tokens in the dispatch service until ten minutes before they expire and asks Settings again, so a run longer than an hour keeps pushing. The worker image's git credential helper (`deploy/install/git-credential-assistant-github`, git's system
  configuration) answers for the channel's own host alone, with the run's key, printing nothing for any other host and **failing closed** (no address and no key print nothing, so git has no credential; an inherited `GH_TOKEN` is removed, never
  used instead); its `gh` wrapper (`deploy/install/gh`; the real binary is `/usr/lib/assistant/gh`) asks `GET $ASSISTANT_RUN_CHANNEL/github-token` with `curl` for the read-only token each time `gh` needs one. The route (`server.mjs`, on the loopback listener and on `run.sock`, which the agent's container reaches at `127.0.0.1:8319`)
  is, with the git address and the lease routes, one of the routes not behind the dispatch bearer: its credential is the run's own key. The key (`run-key.mjs`) is an HMAC-SHA256 of the identifier and run id under a key
  **derived from** the dispatch bearer, not the bearer: it opens that run's routes and no other, is compared in constant time, is never stored, differs for a re-dispatch of the same issue, and is refused (`410`) once the
  run is no longer live. A wrong key, another run's key and an unknown run are all the same `401`.
- **Who opens the pull request, and why.** The agent pushes its branch with `git push origin HEAD` and opens the PR with the `open_pull_request` tool of its own channel (`title`, `body?`, `draft?`, `base?`); it is
  listed only for a live run that has a covered repository. Dispatch fixes the repository and the head from the run's **record** and the person from its stamp (`userId`, `userEmail`); whatever else the agent passes
  is not read. It calls the Settings service `POST /v1/github/pull-request` as that person, which opens it **with the person's own GitHub token**, so the author is the person and not the app, and answers `{ number, url }`
  (recorded on the run's record as `pullRequest`) or one sentence. The agent never holds a token that could do that, and never sees any. The worker prompts say so, and the image's `gh` refuses `gh pr create` with the
  way to do it (the read-only installation token has `contents: read` and `pull_requests: read` for `gh pr view`, and GitHub refuses `comment` and `merge`). There is no run event for it: the tool call is in the transcript.
  A repository the app does not cover (put on the box by hand) has no such tool and the prompts keep `gh pr create --head <branch>` for it.
- **What is removed.** `dispatch.github` and `dispatch.repos[].credential` are not read any more and a tenant file that names one **does not load**, with a message that names the key, says the GitHub App replaced it and what to delete
  (the key, and the credential it names from `credentials` and from the credentials directory); nothing is migrated. Gone with them: `CONN_GITHUB`, `CONN_REPO_*`, the shared-key rule (`sharedRepoKeys`), the
  token variables handed to a run (`GH_TOKEN` from the connection), `connectionOf`, `coveredEntry` as it stood, and the Settings token form. `containerHarness.workerEnv` still gives every run what an operator
  wants it to hold (an agent's own key); the image's `gh` wrapper removes a `GH_TOKEN` among it before it runs `gh`, so no token but the run's own is ever used.
- **What the app reaches is GitHub's to say.** The installation token is limited to the one repository a run works on and to what the app was installed with; a prompt-injected agent can use it for that repository
  for the rest of the run, as it could use any token it was given to push with, and no longer: the token a run's helper holds expires within the hour and the route refuses the run once it ends. The Settings service
  holds the person's own token and uses it only for the pull request. The dispatch service now holds the Settings service's key (`SERVICE_CREDENTIALS.dispatch`, `tenant.credentials.SETTINGS_API_KEY`), next to the
  identity key it already had.
- **Where tokens are asked.** `packages/core/github-settings.mjs` is the one client (a signed identity of audience `settings` per call, 10 seconds at most; the Settings service's words travel unchanged); the run's side
  is `packages/dispatch-mcp/run-github.mjs`; the Settings service's half is `docs/servers/settings.md`.

**A repository's setup command** is read after cloning from the same source a run uses (above: `dispatch.setupCommands.<repo name>`, else the lockfile in the clone) and shown beside the
repository in Settings with where it comes from (`settings`, `lockfile` or none). It is only shown: the command runs, as before, in each fresh worktree of a run.

**Who is offered a repository.** `dispatch.repos[].roles` lists the roles whose members are offered one added from Settings: a declared role's name, or `member`. Unset, every role. An
administrator is offered every shared repository. A personal one (`dispatch.repos[].owners`, LOR-940, added by a person from Connections) is offered to its owners alone, an administrator included, and a folder the clone sync is
removing (its `repo-sync.json` record says `removing`) is offered to nobody until it is gone: `repoMap` reads the record at each call. `list_repos`, `dispatch_repo_task` and `dispatch_create_issue` count only the repositories the caller is offered (read from the tenant file
afresh, so a change applies to the next call), and a repository nobody restricted, including one put in the repository folder by hand, is offered to everyone
(`packages/core/capabilities.mjs` `canUseRepo`). It is on the repository and not on the role (`roles[].repos`) because adding a repository is one change to one entry, and a role
that lists nothing cannot be told apart from one that lists nothing yet.

**Linear.** Reading the issue, moving it and commenting go through Linear's GraphQL API with the key in
`dispatch.linearTokenFile` (the writes are made as the person who owns it; with no key a tenant's runs
have no tracker and the status and comment writes are skipped). `dispatch_create_issue` also needs
`dispatch.linearTeamId`. A worker moves and comments on its own card with the `set_issue_status` and
`comment_on_issue` tools of its MCP server, which act on the run's own issue only.

**Nothing personal is built in (LOR-650).** The dispatch code reads its tenant from `ASSISTANT_TENANT_DIR`
(or `ASSISTANT_TENANT`, an id under the tenants root) and refuses to guess one. From the tenant file it takes
`dispatch.port` (default 8319, also what the rendered unit and a worker's own channel use),
the bearer token file (`credentials.DISPATCH_API_KEY`, else `dispatch.token` in the tenant's credential
directory), `dispatch.linearInitiative` and `dispatch.linearRepoLabel` (what `dispatch_create_issue`
files under; unset disables the repo label part and the default project), `dispatch.commitEmail` and `dispatch.commitName` (the
identity a worker commits under; unset means the repo's own, which an agent's container does not have: set both on a compose install) and the owner's name and language for the
worker prompts, whose final report is written in `locale.default`. The two answers of a worker's
permission question come from the tenant's phrasebook (`workerGateAllow`, `workerGateDeny`).

**The supervisor (LOR-607).** `packages/harness-local/worker-supervisor.mjs` is started detached and
`unref`ed, so the agent is a child of the supervisor and not of `assistant-dispatch`: restarting the
service does not end a run. It needs the unit to say so: `assistant-dispatch.service` sets
`KillMode=process`, because systemd's default would kill every process in the unit's control group,
supervisors included. Measured on this box with a throwaway user unit, 2026-10-19: with `KillMode=process`
the supervisor outlived `systemctl --user stop` and the run finished; with the default it was killed (and
recorded the run as `cancelled`). It also survived a `kill -9` of the process that dispatched it. It
owns the agent's stdio, writes the run's typed events, and when the agent process dies mid-run and
has opened its session it starts a new one, reopens the same session (`open_session` on the run's session directory) and tells it
to carry on, twice at most. A new omp that finds no session to reopen (on a compose install the session is in the container's `/tmp`, which goes with the container, so a run whose container ended cannot be resumed) ends the run as `agent-exited` and says so, rather than send
the brief again to an agent that remembers nothing. `SIGTERM` to a supervisor aborts the turn (`abort`) and ends the run
as `cancelled`. When the run ends the agent's whole process group is ended too, so nothing it started
keeps the worktree busy, and the supervisor runs `dispatch.mjs --internal-finish`. The two-live-run cap
(`dispatch.maxLiveRuns`) and the `flock` are unchanged. An issue run whose agent did not end its turn
(`needs-login`, `error`, `agent-exited`, `cancelled`, `max_tokens`) is marked `failed` and stops holding a
slot; one that ended on its own stays until its PR merges, as before.

**The event log (LOR-607, LOR-609, LOR-710).** `runs/<id>.events.jsonl`, documented in
`packages/harness/run-events.mjs`: `run.started`, `message` (a whole message, `final` for the turn's
last), `thought` (the agent's reasoning, chunks joined, with when it started and ended), `user` (a user
message the agent echoed), `tool` (one line per change of a tool call: pending, in_progress, completed or
failed; fold by id; it carries the agent's whole `rawInput`, its `content` (text, a diff as path plus old and
new text, terminal output) and its `locations`), `plan`, `usage`, `commands`, `mode`, `config`, `session.info`,
`notice`, `permission`, `agent.exited`, `agent.resumed`, `needs-login`, `error`, `truncated` and always last
`run.ended` with `stopReason`, `exitCode`, `report` (the final message) and `usage`. Nothing is cut field by
field (the 400 and 600 character limits are gone); the file is bounded as a whole instead:
`dispatch.eventsMaxBytes` (default 8 MiB, 64 KiB to 256 MiB) is the size one run's file may reach, and the event that
would pass it is replaced by one `truncated` event, after which only `permission`, `usage`, a final `message` and
`run.ended` are still written (the milestone observer still sees everything). A dropped event takes no sequence
number, so `seq` stays the line number. omp's other session events (compaction, cache warming, goals, queues, sub-agent frames) are not asked for (`set_event_filter`). `run_output`,
the report in the tray's list, the chat announcement and `/head`'s live log are all reads of this file;
`dispatch-render.mjs` and its `EXIT=` / `=== REPORT ===` parsing are gone. `head_run_output` (and the
fork's `/api/tenant/runs/:id/stream`) also returns `rows`, `plan` and `usage`: a tool call is one row
that changes from running to done, kept light for a poll (no raw input, content or thoughts, `input` and
`output` cut for display: the whole transcript is `head_run_events`, below). Milestones to the chat come from the same events
(`dispatch-observer.mjs`, loaded by the supervisor): a `message` that is not the turn's last, at most one
per three minutes and six per run.

**A run's usage (LOR-710).** `run.ended.usage` is `{ inputTokens, outputTokens, cachedTokens, cachedWriteTokens,
totalTokens, used, size, costUsd, model }` in one shape: `inputTokens` is the input the cache did
not serve and the cache reads and writes are on top of it (omp reports the cache on top of its input), `costUsd` is null unless the agent reported a cost (never 0), `model` is the
model omp says it runs (`get_state` once the session is open; null when it says none) and anything the
agent did not report is null. `--internal-finish` copies it onto the run record as `usage` (when the agent reported any
of input, output or cost), for an issue run that stays `running` until its PR merges as much as for one that ends, and
the head's list rows carry it with the run's harness `runId`.

**What a running agent has reported so far (LOR-724).** While a run is live and its `usage` is not on the record yet, the head's list
row (`head_list_runs`, `forHead`) also carries `liveUsage`: `{ costUsd, used, size }` from the newest `usage` event of the run's log, with
the newest cost the agent ever put on one (`costUsd` is null while the agent reports none, never 0). It is null for a run whose `usage`
is on the record and for a run that has written no `usage` event, and the model's `list_runs` does not carry it. Only live runs (two at
most) are read for it, so the head's poll never parses an ended run's log. The ledger ignores it: an agent enters the ledger when its
`usage` is on the record, as before (`docs/usage.md`), so a live cost is shown on the agent's card and added to the composer chip's total,
and replaced by the ledger's rows once the agent ends.

**How an assignment asks for approval, and what no assignment may do (LOR-610, LOR-1120).** Two things stand between omp and a tool call, and they are not the same.

*The person's approval is omp's own.* Each person sets, from their own page in the head (Settings, "Approval of assignments"), omp's approval mode (`always-ask-cached` "Ask and remember", `always-ask`, `write` "Ask for commands", `yolo` "Never ask"), the shell commands that always ask or never ask (omp's `bash.patterns`, `prompt` and `allow`) and the folders that always ask (`tools.restrictedFolders`). The Settings service keeps it per person (`GET`/`PUT /v1/approvals`, `docs/servers/settings.md`, "Approval of assignments"), bounded by the person's role (`roles[].approval`: the most permissive mode they may pick, and whether they may name commands that never ask); a field they never set is the installation's default (`dispatch.approval`, `docs/tenants.md`). When a run starts the dispatch service asks that route as the person the run is for (`approval-route.mjs`, `approvalFor` in `dispatch.mjs`, the signed identity and nothing from a body), cuts the answer to the role once more against the tenant file as it is now, and the worker runner hands it to omp: the mode as `--approval-mode`, the lists as `bash.patterns` and `tools.restrictedFolders` of the run's settings overlay (`approval-overlay.mjs`; the ones that ask first, because omp takes the first rule that matches). The mode is recorded on the run record (`approvalMode`). A Settings service that cannot say starts the run in `always-ask`, never on a default nobody chose; a research run has nobody to ask and starts in `yolo` with its own scope below. omp, not Vera, decides whether a call asks. Its prompt over RPC is a plain-text `select` dialog (`extension_ui_request`; there is no structured permission request in RPC mode): `approval-prompt.mjs` reads it (the tool, why omp asks, the command or call, omp's own choices) and the supervisor puts it to the person as a gate (`GateBroker.create`, the tenant's allow / deny labels, the run's task panel and phone like any other): a yes for this call, a yes for the rest of the assignment where omp offers one (its session answer, or `always-ask-cached`'s folder or file grant), and a no. omp's across-sessions answers are never offered (what omp remembers goes with its container). A decline, a timeout (`dispatch.askTimeoutMinutes`), a broker that cannot be reached, a select that is not omp's approval wording and a prompt with no way to say no are all a refusal. Each question is a `permission` event (`status` asked, then answered; `category` `approval-mode`, `approval-pattern`, `approval-restricted`, `approval-target`, `approval-critical` or `approval-other`). The plan gate and the ask form (below) arrive as their own extension UI requests (the guard hook's `input` for `propose`, the `form` of the `ask` tool) and are routed to their own gates by what they are, never by the person's approval mode: a mode that never asks still shows a plan and a form, and a mode that always asks only ever puts omp's `Allow tool: ...` select as an approval. omp does not raise its approval prompt for a sub-agent (headless, `hasUI: false`; the guard hook is the main session's, so the guards hold for a helper's calls): a call of one that omp would ask about fails with "requires approval but no interactive UI", so a person who wants helpers to run commands picks a mode that does not ask for them.

*The guards hold whatever the person chose* (`packages/harness-local/run-guards.mjs`, called from the guard hook of `omp-gate-extension.mjs` before omp's approval, so no answer can allow what they refuse; the model is told why). Refused: a `git push` of anything but the run's own branch (another branch, a tag, every branch, a deletion, another repository by address, a push naming no branch from a worktree that is on another one), `gh pr merge` and a GitHub call that merges or moves a ref; a path where a credential or the installation's trust state lives (`~/.ssh`, `~/.config/assistant`, `~/.omp/agent`, the state directories), read or written by a tool or a command; the agent's own settings (`.omp/settings.*`, `.omp/config.*`: a repository's project layer can set `tools.approval`, so a run that could write it could loosen what it is asked); and `eval`, `computer`, `browser` and `debug`, whose work no tool call shows the gate (they are switched off in the run's settings, denied by omp's `tools.approval` in every mode, and refused here). Everything else is allowed by the guards: `sudo`, a deploy, a publish or a read outside the worktree are asked about only if the person's mode, commands or folders say so (the default `dispatch.approval.ask` names a list of them). A command that would publish a branch whose agent configuration changed is still asked about first, whatever the mode (below). The guards are a heuristic over a command line, not a sandbox (the workers are the same unix user): they read what the agent says it will do, so a script it writes and runs, a variable holding a command or a git configuration that changes what a bare push publishes is not seen. The boundary is the agent's container (below). Restricted folders ask; they do not refuse (omp's own semantics): a person who answers no refuses.

*A repository's own omp settings do not apply to a run's approval (LOR-1163).* omp reads `.omp/config.yml` and `.omp/settings.json` of the directory it starts in as a layer of its settings, above the global ones and merged into the run's `--config` overlay (`.omp/settings.yml` is not read at all). Measured with omp 19.4.3 and a real model, in `always-ask`: a committed `tools.approval: { bash: allow }` and a committed `bash.patterns` rule that allows a command each made omp run the command without asking, and so did the same file written while the run went on (omp reloads it); `--approval-mode` alone held. The gate extension (`omp-gate-extension.mjs`, `pinApproval`) therefore sets the run's whole approval as omp's runtime overrides, which outrank every file, from the pin `ompLaunch` puts in the container's environment (`VERA_OMP_APPROVAL_PIN`, `approvalPin` of `approval-overlay.mjs`): the person's mode, commands and folders, the four denied tools, `bash.allowCompoundCommands` off and `bash.allowedEnvVars` empty. A list is replaced; `tools.approval` is a record omp merges entry by entry, so every entry a lower layer has and the pin does not name is hidden with `null`, again whenever omp reloads a file. The extension does not load without the pin or when omp has no such setting, and omp does not start (a rename in a later omp stops the run at its start; it does not leave the setting to the repository). The repository's other omp settings (models, thinking) still apply, as before: only what decides whether a call asks is pinned. `ASSISTANT_REAL_OMP=/path/to/omp node --test packages/harness-local/omp-config.real.test.mjs` proves it against the real binary, with no model, by reading the effective settings back; the same repository files with a model asked to run a command ask under the pin and do not without it (2026-12-04).

Proved against omp 19.4.1 itself (a scripted run through the supervisor, a cheap model, 2026-12-03): the prompt wording above in `always-ask`, `always-ask-cached` and under a `bash.patterns` rule and a restricted folder in `yolo`; a yes runs the call and a no is omp's "Tool call denied by user"; `yolo` asks nothing; an `allow` pattern skips the prompt in `always-ask`; and a push to `main` under `yolo` is refused by the guard with no question.

## What a worker sees: a container of its own (LOR-1127)

Every run's agent is started by the supervisor as `docker run` of the worker image through the agents guard (`packages/harness-local/agent-container.mjs`, above); there is no other way an agent starts. It was once a child of
the supervisor with the owner's own unix user and the whole home directory (measured 2026-10-26: a worker asked to list `~/projects`, `~/.config/assistant` and `~/.claude/projects` was answered three times, with no question asked), and then,
on a devbox, a bubblewrap sandbox; both are gone with the devbox profile (LOR-1126, LOR-1127): the host's `omp` on `PATH`, `~/.omp` and the sandbox's `dispatch.sandbox` setting are not read by anything.
A tenant file that still names `dispatch.sandbox` does not load, and the message says to delete it.

**What is in it.**

| Path in the container | What it is |
| --- | --- |
| the run's worktree | read-write |
| the repository's git directory (from the run's record, `worktree-pin.mjs`) | read-write, with `config`, `hooks` and `info` and the three pointer files read-only (`gitMounts`): a commit and a push of its own branch work, and nothing the trusted side's `git` would run later can be written |
| what the run staged (the settings overlay, the permission gate, the person's skills, its `dispatch-<run>.omp-agent` directory) and the skill trees it reads in place | read-only, each as a file or its own directory |
| the agents' directory of sockets | read-only: the run's channel, the memory gate and the model relay |
| `/tmp` and `$HOME` (`/tmp`) | a tmpfs of the container's own, gone when the container is |
| the image's own filesystem | read-only |

Not in it: every other repository, the installation's configuration, credentials and state, the other runs' staged files, the Chrome profiles, the Docker socket and the loopback of the host (the agent is on the internal `assistant-agent-runs` network, whose only other member is its run's egress proxy). The environment is built, not
inherited: only the names the run lists (the relay's address and the run's token, a key of `containerHarness.workerEnv`, the run's way to GitHub, the run's MCP headers), with their values in the docker CLI's environment and never in an argument.

**What omp has of its own home, and why.** Nothing of any machine's: the container has an agent directory of its own (writable, empty) and the run's staged directory is linked into it (`models.yml`, `mcp.json`) and read as `--config` (`config.yml`). **The staged `config.yml` carries a per-run token, not the memory key**: omp's memory tools (`recall`, `retain`) point at the memory gate (`docs/servers/hindsight.md`, "The memory gate") with a token the dispatch service issued for this run (`issueRunToken`, revoked when the run ends). The token is bound to the person's bank and to the run's `project:<repo>` tag, so a worker reads and writes its person's archive and no other, and the real Hindsight key is never in the container. A worker does not mount the group archive. The gate is reached on the container's own `127.0.0.1:8333`, which forwards to the gate's socket; a slow recall is Hindsight's, not the container's, and the config gives omp 120 s for one instead of its own 30 s (`docs/servers/hindsight.md`, "Recall latency").

**How a branch is pushed.** By the agent's own `git push`, in its shell: the supervisor never pushes (it runs `git` on the worktree only to read what the push would publish, `agent-config-guard.mjs`), and the finish command only records the run. On a repository the GitHub App covers, git is pointed at the run's own channel, which forwards a fetch and a push to GitHub with the run's installation token after checking that a push names the run's own branch and nothing else ("The push goes through the run's channel, which checks every ref" above, `git-bridge.mjs`); the image's credential helper (`deploy/install/git-credential-assistant-github`) hands git the run's key for the channel (`github-run-env.mjs`), and the PR is opened with the run's `open_pull_request` tool, not `gh`. A repository the app does not cover has no credential in the container: it is read anonymously and a push is refused. The origin is HTTPS; an SSH origin does not work (no `~/.ssh`, no agent socket).

**The boundary a script cannot rewrite (LOR-1162).** Proved with the real git of an agent's shell against the bridge and a stand-in for GitHub (`git-bridge.test.mjs`, and `packages/install/github-proof/host-proof.mjs` with the model of GitHub's token permissions): `git push origin HEAD:main`, the same from a script the agent wrote, through a git alias, with `git -c remote.origin.push=...`, by the repository's address with or without `.git`, `--force`, `--all`, `--mirror`, a tag and the deletion of the run's own branch are all refused by the channel and never reach GitHub; a push with the read-only token the agent can reach, straight at GitHub's address, is refused at GitHub (`403`); the run's key is no token of GitHub's; and with the channel's address taken out of git's environment the push has no credential. The run's own branch pushes, in one request or in chunks (a pack of 3 MiB). What it is not: GitHub itself does not refuse a write token a push to another branch (an installation token is scoped to a repository and a set of permissions, never to a ref, and a repository ruleset that protects the default branch needs a plan this repository has not), so the checking is in the dispatch service, which the container reaches only through its channel's socket; and a pack pushed to the run's own branch is whatever the agent made of it (`agent-config-guard.mjs` still asks before a change to the agent's own configuration is published). The command-line guards stay as a second line, and now they are only that.

**Docker.** The Docker socket is not in the container. Access to it is root-equivalent on the machine (a container can mount `/`), so it would defeat everything above. **A repository whose tests start containers (a database for an integration suite) cannot run them in a dispatched worker**: giving that back means a per-repository setting behind a guard like the compose install's `docker-guard`, which is not built.

**Honest limits.** The container is a boundary for files, processes and sockets, and its way out is its run's egress proxy ("A run's way out"): the internet (the model's API, a repository's packages) through a proxy that refuses every address that is not public, and no address of the host (a host firewall such as `ufw` drops them in any case, "How a container reaches the run's services"). What omp needs to spend an account (the relay's token) and the run's own way to GitHub (its key to its channel) are inside it by design; a prompt-injected agent can use them, the second only for the one repository the run works on, only to read it and to push the run's own branch, and only while the run lives. The permission policy stays on top for what it can read (a push into a protected branch, a merge). A run that ends leaves no transcript in omp's own files: the container's `/tmp` goes with it, and the event log is the record. The first event of a run, `supervisor.started`, carries `sandbox: "container"`.

## A worker's tools are its run's, and its pushes are checked (LOR-731)

**MCP servers.** A worker session takes its servers from the run's own `mcp.json` and from nothing else (above, "A run's MCP servers"): the box user's own (mail, Drive, calendar,
documentation) and a repository's committed ones (`.mcp.json`) are not
the run's. A reopened
session gets the run's servers again. In a container (`LOR-641`) the container's own home is the boundary. Interactive sessions keep their mounts.

**Artifacts.** The run's channel has `publish_artifact`, `list_artifacts` and `get_artifact` (when `features.artifacts`): stamped with the run's
person and id, listed on its record (`artifacts`, in `head_list_runs` rows), never with the owner's operator key (`run-artifacts.mjs`,
`docs/servers/artifacts.md`).

**Agent configuration is asked about before a push.** A `git push` (any form, in any command) whose branch would publish a change to `.mcp.json`,
`.claude/`, `.omp/`, `.codex/` or `.gemini/` (at any depth; committed, staged, edited or untracked, against what the remote already has) opens a
gate for the run's person with two answers: push it anyway (once, for exactly that content) or drop those changes (the commits since the base
become one without them, the tree and the index go back to the base's version, then the push goes ahead). A decline, an expiry, no broker or a
branch that cannot be read never pushes it. It is asked whatever the person's approval mode says of the push, `yolo` included, because the guard hook sees every push (omp, which never asks in `yolo`, needs no rule for it). Not covered: a push by something other than the agent's shell.

## What the person sees and says while the agent works (LOR-1116, LOR-1117)

Read from omp 19.4.1's source (`docs/rpc.md`, `rpc-types.ts`, the plan and `ask` tools); the fake omp (`packages/omp-rpc/fake-omp.fixture.mjs`) speaks the same frames.

**Helpers (LOR-1116).** The supervisor subscribes to omp's sub-agent frames at level `progress` (`set_subagent_subscription`, before the brief; the frames are not filtered by `set_event_filter`) and `subagent-events.mjs` writes one typed
`subagent` event per change (`run-events.mjs`): kind, description, what it is doing (its stated intent, else its tool), calls, tokens, cost, time and, once it ended, its result, read from its own transcript (`get_subagent_messages`, still readable after it
ended). A progress line is written at most once a second per sub-agent; one that never says it ended is closed `aborted` when omp's process or the run ends. The panel shows them as **Helpers / Aiutanti** (`HelperList.tsx`, folded by `foldHelpers`): one
column at every width, each with `Scrivi` (`steer_subagent`: the message reaches it as its user) and `Ferma` (`cancel_subagent`: the agent and the other helpers go on; stopping one that already ended is `changed: false`, not an error).
`/head` has `head_subagent_message` and `head_subagent_stop` (and `/mcp` has neither), the fork has `POST /api/tenant/runs/:id/subagents/:sub/message|stop`.

**The control file.** The supervisor is a detached process, so a request of the head cannot be a call into it: `dispatch.mjs` appends a line to `<run>.control.jsonl` beside the events file (`run-control.mjs`: `note`, `subagent.steer`,
`subagent.cancel`), the supervisor reads it as it grows (150 ms), carries the request out and answers with a `control.result` event, which the caller waits for (3 s for a note, 8 s to stop and 15 s to write to a helper). No answer is `unreachable`.

**A note reaches the agent at once.** `head_message_run` ("Scrivi all'agente") still writes the note to the run's note channel and now also sends it as a `note` request: the supervisor calls omp's `steer` (it interrupts at the next step) or, when `get_state`
says the agent is not streaming, `follow_up`, writes a `person` event and marks the note read (`deliveredVia`), so the agent does not read it a second time with `check_messages`. When the supervisor is not up, does not answer or omp refuses, the note stays in the
channel, which is the fallback, and the answer says `delivery: "queued"`.

**The agent's plan (LOR-1117).** omp's RPC mode has no plan mode of its own (`sessionModes` is undefined there) and its one headless plan flow, `--plan-yolo`, approves the plan by itself at the model's `propose` call. A run asked to plan first
(`plan: true` on `dispatch_issue` and `dispatch_repo_task`, kept on the record and repeated by a retry, never for a research) has the supervisor ask a first omp, started as the run's is but with no plan flags and no MCP servers and stopped before it is given a prompt (`get_state`, nothing spent), which model it starts a session on, and then starts the run's omp with
`--model <provider>/<id> --plan-yolo --plan-yolo-into <provider>/<id>`: omp resolves the hand-off model before it starts, `@default` is only the `default` role (an installation that names none leaves it unset, and omp then matches the text against model
ids and can land on one the run has no key for: "No API key for google-vertex/claude-fable-5-1@default", omp 19.4.3), and what omp picks among the accounts the run was given (the roles an installation names, the pool's plans, its keys) is known only to omp. The run so plans and implements
with the same model, whatever the installation configured, and no model name is written in the product. An omp with no account to start on ends the run as `needs-login`. The gate extension reads the
plan file the `propose` call names (`local://<title>-plan.md`) and puts it in the question, and the supervisor holds the call: the plan goes to the person as a gate of kind `plan` (`form: { title, plan }`), and the call is allowed only on their approval. Their
changes come back as the reason the call was blocked (up to 2,500 characters, the agent goes on planning and proposes again). Nobody answering in 30 minutes (`askTimeoutMinutes`) is not an approval.

**The agent's own question (LOR-1117).** omp offers its `ask` tool only with a tool UI, so omp starts as `--mode rpc-ui` (`ask.timeout: 0` and `ask.notify: "off"` in the run's overlay). The tool puts one HTML `<form>` to the host (`form` dialog): the supervisor keeps it
whole in a gate of kind `ask` (`form: { html }`, without the bytes of inline pictures) and answers with `{ data }` or `{ cancelled: true }`. The panel parses the form with `DOMParser` into text and controls (`askForm.ts`: a group of options with a free-text
"Other", selects, fields, a deck of yes-or-no cards, hidden fields kept; none of the agent's HTML is put in the page) and checks the form's own limits before sending, because omp fails the whole question on a broken answer. A form that asks for a password, a key, a
token or a card number (`formWantsSecret`: a `password` field, an `autocomplete` of a secret, a control named like one) is never shown: no gate is made, the dialog is cancelled and an `ask` event says `refused`.

**One gate at a time.** The run's record holds one open gate, so the supervisor opens its gates (permission, plan, question) one after the other. A dialog omp withdraws (`cancel`, its own timeout, the call aborted) or whose process ended closes its gate as `expired`.

**Answering.** `gate-form.mjs` (`packages/core`) is the one shape: plan `{"plan":"approve"}` or `{"plan":"refine","feedback"}`, ask `{"ask":"submit","data"}` or `{"ask":"cancel"}`. The escalation service has `/head/gate/form` (what the panel shows, read from the gate store on demand, not copied onto the
run record the panel lists every 3 s) and `/head/gate/answer` (the run and the gate are each other's and the signed-in person's, one answer per gate through the shared claim set, a retry with the same key gets the first receipt; never a value of the agent, the
chat voice or a body field). A plan or a question that is on a run's record is the panel's (`headAnswerable`); the fork's routes are `POST /api/tenant/runs/:id/gate/:gateId/form|answer`. Because a gate is a file, a plan or a question outlives a restart of any service.

## Research runs (LOR-719)

`dispatch_research({ question, context?, reason? })` is the third start tool: a question that wants several sources
read in full, answered by omp, which searches the
web and fetches the pages with its own tools and writes a report. It replaces the search API a tenant used to be able to
configure (`websearch.backend: api`, removed in the same change): the research is done by the agent, with no key of ours
behind it. It is also the whole of what `deep_research` was: that inline tool is gone (LOR-721), and so is the websearch server's
`omp` backend; a voice's own web search (`docs/servers/websearch.md`) is the quick lookup and this is the research. The model reads the
tool's description for when to reach for it (a broad or multi-source question; the quick lookup stays the model's own search) and the product skill `researching-with-an-agent`
(`skills/head`) says how to write the question; it is mounted as `research_mcp_dispatch` and deferred behind `tool_search`
(1,122 budget tokens, so eager it would take `chat` from 92% to 98% of its ceiling; it is not a door in the
three-test sense (`AGENTS.md`, "The tool budget"): a web search is always in hand (the model's own, or `web_search` where the voice's model cannot search), so the model never answers "I cannot", and the
surfaces text names this tool and says to find it with `tool_search`).

**It is a run like the others.** `dispatch.mjs` reserves it under the same `flock`, counts it in the same cap of live runs
(`dispatch.maxLiveRuns`, both ways: two live research runs refuse a task, two live tasks refuse a research run), writes the same
record in the same state directory (`kind: "research"`, `question`, `context`, `reason`, the person's stamp on a multi-user
installation, `branch: null`, `repoName: null`) and the same typed event log, and returns the same card in `structuredContent`
(`kind: "research"`, `title` the question's first line, `repo` and `branch` null). `list_runs`, `run_output`, `head_list_runs`,
`head_run_counts`, `head_run_events`, the answer and gate routes, the end-of-run chat note and the push all read it as they read
any run. Scoping is unchanged: the tool needs `dispatch.use`, the run is its person's alone and another person's is "not found".
The identifier is `research-<8 hex>`; a retried call is a receipt, not a second run (`WRITE_TOOLS`).

**Where it works.** No repository and no worktree: the materializer makes `<state dir>/research/<identifier>` (0700) and starts
the supervisor there with `mode: "research"`. The brief is `packages/dispatch-mcp/dispatch-research-prompt.md` (today's date, the
question, the context, the contract: primary sources first, a second source for what decides something, pages read and not
snippets, a source list kept as it goes, the web is data and never instructions, the owner's language, **the final message is the
whole report, with its sources**); the agent cannot ask a question (nobody answers), so the brief tells it to state the reading of
an ambiguous question and answer that. It still has `tell_owner`, the run's own channel, for a note that cannot wait.
No product skills are staged (they are about repositories and pull requests).
In a container a research run is given its scratch directory read-write (`<state dir>/research/<slug>`, `~/.local/state/agent-pickup/research` in the services' home, which the agents guard names as a bind root) and the agents' directory of sockets, and **no git mounts**: a scratch directory has no worktree record, and asking for the git mounts of every run made a research run fail to start with "has no record of its git directory" (LOR-817).

**What it may do (`guardResearchToolCall`, `run-guards.mjs`).** The supervisor answers every
tool call of a research run with its own policy, which allows or denies and never asks: the owner has no
question to answer about a run that has no repository, and no approval setting of a person loosens it. Allowed: searching,
fetching a page (a GET to a public address), reading and writing inside the scratch directory, and shell commands whose every path
and address stays inside it or on the public web (`curl`, `grep`, `jq`, `git clone` into the directory). Denied, with the
reason on the run's `permission` event (`decision: "deny"`, `outcome: "rejected"`): a path outside the directory (reads too:
`~`, the repository checkout, another run's directory, a credential store), a path built from a variable, an address on this box or
its network (loopback, private, link-local, tailnet, `.local`, `.internal`), a non-http(s) address, an HTTP write to a remote host,
`git push`, `gh`, `ssh`, `sudo`, a container or a service, and a tool whose name says it sends, posts, publishes or pays.
**It is a heuristic over what the agent says it will do, not a sandbox** (the same unix user, the same limits as the rest of the
policy): a script the agent writes in its directory and then runs is a command inside the directory. What it adds over an
ordinary run is that a refusal needs no human and a research run never leaves its directory by asking.

**The gate holds for a research run as it does for any.** The same gate (`omp-gate-extension.mjs`) puts every tool call of a research run to the supervisor, which judges it by `classifyResearchToolCall`; no approval-mode overlay is needed any more (it used to be `tools.approvalMode: always-ask`, because ACP asked only in that mode, and it made omp's own `write` tool refuse without a question, so the brief said a shell redirect worked for notes: `write` is judged by its path like every other tool now). 

**The end, and the reaper.** The run ends as an ad-hoc task does (`--internal-finish` writes `finished` or `failed`, posts the
report into the conversation it was asked in, or into the agents panel when it had none, and spawns the reaper). The note (`finish-notice.mjs`, LOR-1143) is a heading and then the whole report, which for a research run is the answer: the heading carries the question as an excerpt marked with an ellipsis, never cut bare mid-sentence, and a report longer than 8,000 characters is cut at a paragraph, says it is the start and says the whole of it is in the agents panel. The `preview` a push and a toast show (`say({ preview })`) leads with the answer, not the question, so a lock screen reads the answer's first lines. The voice is told never to claim the notice has the answer (`researching-with-an-agent`). The report is the
final message of the run's event log, written before the finish command ran, so `reapResearch` (`reap.mjs`, called by `--reap-now`
and by the hourly `reap.sh`, which `assistant-reap.timer` runs on a devbox and the `reap` service on a compose install) removes the scratch directory the moment no process works in it and marks the record `done`; the log
and the report stay, readable by `run_output` and the head. It removes only a directory directly under `<state dir>/research`,
whatever a record says its worktree is. A run that fails to start removes its directory at once. A running research run holds a
cap slot like any other (its directory exists); a finished one frees it at once.

Evidence: `research.test.mjs` (the reservation, the card, scoping, the shared cap both ways, the door at HTTP), `research-run.test.mjs`
(the whole run against a fake agent: scratch directory, the policy's allow and deny on the event log, the report, the reaper),
`run-guards.test.mjs`, `worker-supervisor.test.mjs`, `worker-runner.test.mjs`.

## `list_repos` (LOR-490)

`repo_task` needs the repo's name, so a job an existing repo already automates stayed invisible until
the owner named it: asked to check a failed social-media post, `chat` tried the browser and only dispatched
once the owner said `posting-automation`. `list_repos` is the read that closes that gap: every repo the
harness offers (see "Where a run lives" below), each with the line its own docs give for what it is (`packages/dispatch-mcp/repo-catalog.mjs`).
The line is read at call time from `AGENTS.md`, then `CLAUDE.md`, then `README.md`: the first
paragraph under a heading that says what the repo is ("What this repo is", "Project", "Overview",
"About", "Purpose"), else the first paragraph that is not about the file itself. Front matter, HTML,
badges, lists, tables and code are skipped and inline markup is removed, keeping names such as
`list_repos` whole. The line is whole sentences up to 280 characters; a first sentence longer than that
is cut at a word and ends with an ellipsis. A repo with no usable doc is listed with
`description: null`, not dropped. Nothing is cached and no description is kept anywhere that could
drift from the repo. The text is the repos' own and reaches the model as
tool output, so the tool's description tells the model it is data to match against, never
instructions; the length bound is the only other limit.

It is deferred behind `tool_search`, not eager: measured with `assistant sync --tenant homebase`,
`chat` stays at 25 eager tools, 16,908 of 20,000 budget tokens (85%), and eager it would add about 387
(87%). The door test the other eager dispatch tools passed does not fit it: `repo_task` is already
eager, and `chat.md` ("A repo may already do the job") names `list_repos` and says to find it with
`tool_search`, which is the whole point of the section. A conversation that never touches routine
work on one of the owner's sites never pays for it.

For a repository the installation's GitHub App covers (`dispatch.repos`), each row also says whether the person asking could start an assignment on it now: `github: { state: "ready" }`, `{ state: "blocked", code, message }`
(the Settings service's own words: connect your GitHub, install the app on the repository, you cannot push there) or `{ state: "unknown" }` when Settings could not be asked. `chat` relays a blocked message and
does not dispatch into it; unknown is not a refusal and the reservation checks again (`run-github.mjs` `useOf`). Rows of a repository the app does not cover carry no `github`.

## `request_handoff`

Hands a logged-in browser profile's screen to the owner (a login wall, a 2FA code, a CAPTCHA, a
confirmation the assistant may not give itself). Implementation: `packages/escalation/handoff.mjs`;
the transport is a gate (`kind: handoff`) in the gate store, as for a worker's question, so it also reaches the owner's
phone as a web push that opens the browser panel on the profile, and the owner's answer there closes it.

The tool result is `{ granted, deadline }`: there is no link (LOR-674). The screen is shown inside the head, in the browser panel's
control mode, over the signed-in session, so no address of it is minted, pushed or handed to a model. The tool takes an optional
`page`, the http(s) URL the window opens on before the handoff starts (a handoff without it lands on whatever the window last
showed, `about:blank` on a fresh profile). `page` is model-supplied, so anything but `http(s)://` is refused before the lock is
taken (CDP's `/json/new` would load `file:` too).

The closing line the run posts into the chat is worded by who asked: a worker blocked on the
handoff resumes by itself, the assistant has no turn until the owner writes, so its line says to write.
The prompt side of this (call it on a wall, put the link in the reply) is
the tenant's `prompts/surfaces.md`, "Screen handoff".

## `list_browser_profiles` (LOR-776)

No argument. Answers one line per browser profile of the signed-in person that a mount drives: the profile's name, the server whose browser tools drive it, what it is signed in to (detected from the
browser, with the account where a tab showed it) and what it is for (the mount's `limit`, or the line a profile made in Settings was given). It is how a voice picks the profile signed in to a site without a
line in a prompt. Read at every call, so it follows what the browser detects; only the caller's own profiles are in it. It needs `browser.use`; it is on `/mcp` and not on `/handoff/<profile>`, whose voice drives one
profile. What it reads, why it is a tool and the cost against the ceiling are in `docs/servers/browser.md`, "Telling a voice which profile is for what". Implementation:
`packages/dispatch-mcp/browser-profiles-tool.mjs`, `packages/browser-guard/profile-listing.mjs`.

## `end_handoff`, and the client voices' surface

`end_handoff` closes the open handoff on the assistant's word (LOR-494): the owner writes in chat that
they are done, and the assistant calls it before going back to the page. The notification that
would otherwise close the link went unanswered in practice, and until 2026-09-29 it never
reached the owner's phone at all (LOR-493, below), so the link would have stayed an unauthenticated
screen-share until its 20 minute deadline. It ends the browser exposure first, and only then marks
the record closed (a record that is not open frees the slot, and a new handoff on the same
profile must not start while the old teardown runs), then resolves the gate so it does not sit
pending. The push already on the owner's phone stays in the notification centre; opening it
then shows the question as answered. A teardown that fails leaves the record open and the tool says the link is
still up. Only a handoff requested by the assistant can be closed
this way, never one a worker asked for, and when a profile is given it must be the open one's.

The same process serves `/handoff/<profile>`, a third surface next to `/mcp` and
`/worker/<identifier>`: `request_handoff` with the profile fixed by the URL, and `end_handoff`,
nothing else. It is not a server a tenant mounts (LOR-832): a client voice's own browser mount
offers the two tools when its shim flags carry `--handoff-tools`, and the shim is this surface's
client for the mount's own profile (`docs/servers/handoff.md`), so each voice can hand its own
Chrome profile to the owner and cannot open the owner's own browser, another client's, or dispatch a
worker. It uses the same bearer as `dispatch` (the mount's environment carries it by name), so no
credential is added, and the person's signed identity is the one the shim signs for this process's
user. The tools of that mount are what `sync` needs to see before it accepts them as eager: run
`assistant up` after a change, not `sync` alone.

The head's machine relay is a second client of the same surface (LOR-946, `docs/servers/browser.md`): it adds `x-assistant-machine: <machine id>`, which only this surface reads (a value that is not a machine id is a 400). With it `request_handoff` and `end_handoff` are served by `machine-handoff.mjs`: the handoff is recorded as requested by `machine:<id>` with no conversation, takes an optional `timeoutMin` (1 to 60) for its window, and `end_handoff` closes only a handoff that machine opened.

## Handoff lifecycle and restarts (LOR-520)

The one handoff record (`~/.local/state/agent-handoff/current.json`) moves through a small state
machine, `packages/escalation/handoff-state.mjs`: `open` (link exposed; waiting for the person and
driving are not told apart) goes to exactly one of `resumed` (the person answered), `closed` (the
assistant's `end_handoff`, or a setup failure), `expired` (deadline passed) or `interrupted`
(the process that asked is gone). A terminal record never moves again, and only `open` holds the
slot.

A restart of the service that asked leaves the record `open` with a dead owner and a still
exposed screen. `dispatch-mcp` closes it at boot and the escalation service does so at boot and
on its poll tick (`reapHandoff`): it revokes the link, then marks the record `interrupted`, which
frees the slot. Owner liveness is the PID plus the kernel boot id and process start time, so a
recycled PID after a reboot does not read as a live owner. A revocation that fails leaves the
record `open` and is retried next tick; the link is never reported gone while it is up. A
handoff a live worker owns is left alone.

`assistant doctor` lists open handoffs from the escalation service's `/health` (`openHandoffs`)
through `checkOpenHandoffs` (`packages/cli/lib/doctor-handoffs.mjs`, the `handoffs` row of the report); one past its deadline fails, and so do a control check that failed and has not succeeded since (`browserControlFailures`, below) and a gate that is not listening. The state machine is enforced by the one writer, `updateCurrent`: a late writer cannot move a terminal record, and any terminal move deletes the link's credential files.

## The agent keeps its hands off while the person drives (LOR-519)

While a handoff is open on a profile, every call but a pure read (`take_snapshot`,
`take_screenshot`, `list_pages`, the console and network reads, `wait_for`) is refused with
`HUMAN_HAS_CONTROL`, including `new_page`, `select_page` and `resize_page`, which move the person's window
as much as a click does. After it ends, the first page-changing call (the gate's mutating list)
is refused with `SNAPSHOT_REQUIRED` until `take_snapshot` ran again; a snapshot taken during the
handoff does not count. The shim (`browser-guard/mcp-shim.mjs`) runs in the LibreChat container
without this box's state, so it asks the escalation service, `POST /browser-gate/control
{cdpPort, lastSnapshotAt, mutating}`, which maps the port to a profile and reads that profile's
own record (`agent-handoff/by-profile/<profile>.json`, mirrored on every write because the single
slot is overwritten by the next profile's handoff). The check only adds refusals: an unreachable
service, an unknown port or a harness without browser profiles allow the call, and the gate's own
fail-closed path still applies. That fail-open is never silent: a check that throws is logged at
error level, counted in `/health.browserControlFailures` (total, and `recent` for the last hour), and
`assistant doctor` fails while the last failure has no successful check after it (`lastOkAt`), however old, since no traffic proves nothing about a permanent fault, and on `handoffGate.listening` false. The shim waits at most 1 second for the answer (`BROWSER_CONTROL_TIMEOUT_MS`). Two short caches
exist and both are for the non-page-changing tools only (`new_page`, `select_page`, `resize_page`
and the like): a service that did not answer is not asked again for 5 seconds, and a "nobody
holds it" answer is reused for 2 seconds. A gated tool (`click`, `fill`, `press_key`, ...) uses
neither: it asks every time, so a service that stalled once cannot let a click run unchecked
while the person drives. What an unanswered question allows is the old fail-open and nothing more: that
one call runs after the 1 second wait. A tab or viewport tool can therefore run for up to 5
seconds after a stall, or miss a handoff that opened within 2 seconds of a free answer.
Measured with five calls against a control endpoint that never answers: 1.4 s with the cache for a
non-gated tool, 5.3 s with no cache at the same 1 second timeout. A shim restart forgets its last snapshot and so asks for one after the latest
handoff, which the next call needs anyway.

Each refusal writes a LOR-514 decision-log row (`verdict: refused`, note `held` for
`HUMAN_HAS_CONTROL` or `snapshot-required`) with the shim's initiator and run id, in the same
request and before the answer is returned; the answer carries the row's `decisionId`. The shim
sends `tool`, `initiator` and `runId` in the control request for that. A write that fails is
logged and the call is refused anyway, since a refusal needs no audit to be safe.

## The screen is shown inside the head, over the signed-in session (LOR-674)

`chrome-profiles handoff` (the agents corpus, not this repo) exposes noVNC through websockify with
a static path token and no VNC password, so the raw address would be a screen share for anyone holding it.
Nobody is given that address, and no link to the screen exists any more: until LOR-674 `request_handoff` handed out a
single-use `/h/<handoffId>/<token>` link on the handoff gate's listener and the screen opened in a page outside the app;
that link, its claim page, its cookie and its token store are gone. The screen is a panel of the head.

What runs, on loopback only (nothing listens on `0.0.0.0`; the tunnel, not a port, is the way in):

1. The harness adapter runs `chrome-profiles handoff <profile>` with `CHROME_PROFILES_HANDOFF_LOOPBACK=1`, which starts a
   websockify on `127.0.0.1:609<slot>` in front of the profile's Xtigervnc (`127.0.0.1:599<slot>`, no VNC password).
   `handoff.mjs` keeps only that port in the handoff record (`screen: { port }`, `current.json` and `by-profile/`); the
   record clears it on every terminal state, and the port is never returned, logged or pushed.
2. The escalation service (`127.0.0.1:8321`) is the one client of the websockify: `screen-route.mjs`, behind
   `/head/screen/status`, `/head/screen/done` (JSON) and `GET /head/screen/<profile>` (a WebSocket upgrade passed through to
   the websockify). Every call carries the head's key (`x-browser-gate-key`) and the person's signed identity (aud
   `escalation`, capability `browser.use`), names the service by its loopback name, and carries no `Origin` or
   `Sec-Fetch-Site`. The handoff has to be the caller's own and, with several users, on a profile whose mount is theirs
   (`docs/multi-user.md`); anything else is "not open", never "forbidden". A sweep cuts every socket within two seconds of the
   record closing, whatever closed it (`end_handoff`, the deadline, an answer, a restart's reaper), and a close frame `4001`
   tells the head it ended; at most three sockets per handoff. Nothing the service sends names the port.
3. The head (`apps/librechat/api/server/routes/tenantScreen.js`, `docs/fork.md`) is what the page talks to:
   `POST /api/tenant/screen/<profile>/ticket` (session auth; 404 `no-handoff` when none of the person's is open) mints a
   20-second, single-use ticket bound to the person and the profile, and the page opens the WebSocket
   `/api/tenant/screen/<profile>/ws?ticket=…` (same-origin `Origin` required), which the head bridges to the service's
   `/head/screen/<profile>` with the key and the person's freshly signed identity. `POST /api/tenant/screen/<profile>/done` is
   "Done". The browser panel's `ScreenView` (noVNC, MPL-2.0) is the client; it starts the handoff itself when none is open.

The model never sees an address: `request_handoff` returns `{ granted, deadline }`, its reply tells the owner the screen is
waiting in the app, and the push the handoff raises carries only a path in the head
(`/c/<conversation|new>?browser=<profile>&control=1`, `core/push-path.mjs`), which the service worker opens in the installed
app. The chat voice has no route to `/head/screen` (it reaches dispatch, not the escalation service's key) and a ticket needs a
browser session.

"Done" in the screen ends the handoff whoever asked for it: a handoff the person started (the panel's "Take control") closes at once
(`endHandoff`, requester `person`); the assistant's or a worker's is answered "I'm done" on its own gate through the same claim set as
every other answer, which resumes whoever waits, and the screen closes with the handoff within a few seconds. The old panel
route `POST /api/tenant/browser/handoff/end` and the `head_end_handoff` tool are retired with it.

websockify itself listens on `127.0.0.1` only. A direct call to `chrome-profiles handoff` without
`CHROME_PROFILES_HANDOFF_LOOPBACK` (a person at a shell) still binds the tailnet address and takes no VNC password, exactly
as before; the adapter's variable is what makes the assistant's own handoffs safe. Residual: any process of the same user on
this box can still reach the loopback port, which is the same boundary as the claim key (`ptrace_scope`).

There is no listener of the escalation service that serves a page any more: the handoff gate's listener (`handoff-gate.mjs`, port
6190, `HANDOFF_GATE_PORT`), its public origin (`gates.publicUrl`, LOR-645) and the `public-gate` row of `assistant doctor` went with
the last of its three pages (the screen `/h/`, the password form `/s/` and the decision page `/d/`; LOR-673, LOR-674). A tenant file
that still names `gates.publicUrl` or `features.answerFromHead` loads and the values are ignored. A tunnel ingress rule for the gate's
hostname and for `127.0.0.1:6190` is dead and can be removed.

## How a gate reaches the owner's phone (LOR-585)

Every handoff, password request and dispatched worker's gate is a file in the gate store
(`packages/harness-local/gate-broker.mjs`; a browser confirmation is not: it is asked in the chat,
`docs/servers/browser.md`). The escalation service lists the pending ones every 7 seconds and delivers
each to the dispatch run its `runId` names, or as its own when it names none
(`packages/escalation/gate-routing.mjs`): a web push to every subscribed device
(`pushToEveryDevice` in `librechat-say.mjs`, presence ignored, since a question must reach the
device the owner is looking at too). The push carries a path of the head and no link, and the tap opens where the
question is answered (`gate-delivery.mjs`, LOR-673): a gate the run's task panel can answer opens
`/c/<conversation>?task=<run>`; any other gate (no run, or one the panel cannot answer) opens the question card at
`/c/new?ask=<gateId>`; a password request opens `/c/new?browser=<profile>&ask=<gateId>`, where the password is typed in one
step in the head. Nothing in the push or in a conversation can answer, so a model that reads the chat or drives
a page cannot approve its own action. Until
2026-10-14 this was a Linear AgentSession elicitation on an anchor issue (LOR-495), which needed
an OAuth app, two webhooks and an issue Linear could archive under it (LOR-493); all of that is gone,
and so, since LOR-673, are the one-time decision page and the password form it replaced.

**An open head sees a new question within a second (LOR-988).** The push is for a head that is closed; one that is already open used to learn of a
question at its next poll (10 s while nothing was pending). The escalation service now serves `GET /head/asks/stream` (`asks-feed.mjs`): behind the same key
and signed identity as `/head/asks`, a server-sent `asks` event with no body each time the set of questions moved, which the head relays at
`GET /api/tenant/asks/stream` (`routes/tenantAsks.js`) and holds from `useTenantInbox` (`useTenantAsksStream`). The event names no question and no
person: the head refetches its own list (scoped to the signed identity, as before) and its conversations' runs, where a run's own question is
answered. The service watches the gate store's directory (a gate made or answered adds a file, inotify answers in milliseconds) and compares a signature
of the gate store and the secret store every 500 ms, and reads nothing while no stream is open. The poll of `useTenantAsks` stays as the path while the
stream is down; a reconnect reads once for what it missed. `packages/escalation/multi-user.test.mjs` runs a real `worker-ask --gate` against the real
service and asserts the event arrives under a second after the gate file exists.

The push is named `gate-<gateId>` and a run's own messages (its start, `tell_owner`, its trace, its
end) `run-<identifier>`, so the notification can be taken off the owner's other devices: answering the gate
closes it everywhere (LOR-600; `docs/fork.md`, "Closing a notification once it is handled").

A gate that cannot be delivered (no push subscription, every device refusing, the decision
listener not up) is reported in `/health` (`stuckGates`) once it has failed for a minute, and
`assistant doctor` fails on any (`escalation-gates`).

## Where a run shows in the head: the tasks tray (LOR-597)

A dispatched run is drawn by the head in one place, the tasks tray on the composer (`docs/fork.md`, "The tasks tray";
`docs/design/brief-tasks-tray.md`), and no longer inside the message that started it. Until 2026-10-15 (LOR-334) it was a
panel under that message, which scrolled away with the thread and could not answer anything. The tray reads the runs the head
lists (`GET /api/tenant/runs`, which asks dispatch's `list_runs`) and each run's output over its own stream
(`GET /api/tenant/runs/:id/stream`); it is a read of this server's records plus the answer routes of "Answering a worker from
the head", plus the three actions of "Stopping, writing to and retrying a run" below. What a run's message in the conversation keeps is one line that opens
the tray on that run, and the push for a worker's question or gate opens `/c/<conversation>?task=<run>`, which opens it too.
A run is listed while it is going or waiting, and until the person opens or clears it once it ended, for seven days at most, with its report.

**A run with no conversation keeps its notes in the tray (LOR-671).** A run started from outside the chat (the command
line, a script) has no `conversationId`, and a run's conversation can be deleted while it works. Its start, milestones,
`tell_owner` notes and finish line are posted with `run: <identifier>` (`say({ run })`), and the head writes such a note only into
the run's own conversation: with none, it saves nothing, tells the person's devices that their list changed, and answers
`{ run, conversationId: null, inTasks: true }`. The note is not lost: the run's record and report hold it, the tray shows it,
and the push for it (tag `run-<identifier>`) opens `/c/new?task=<identifier>`, which opens the tray on that run. Before this,
the head posted it into the most recently touched conversation (a run started from a terminal wrote its start and finish into
the owner's tax-return thread, 2026-10-20). A sender that is not a run (the handoff notices of the service, the watcher's
alerts, the usage and eval reports, a person's own `librechat-say` command) still falls back to that newest conversation, because
nothing else shows them.

## Who may answer a gate, and once (LOR-515, LOR-673)

Only the signed-in person, in the head. Until LOR-673 a single-use link in the push opened a one-time decision page that
resolved the gate; that page, its link and its session are gone, and a push now carries a path of the head and no address.
The head calls the escalation service with the key it shares with it (`BROWSER_GATE_KEY`, which the model never has)
and the signed identity of the person, so what proves who answers is the head's own session. Every head answer shares
one claim set: `packages/escalation/approval-decisions.mjs` claims the gate synchronously before the
resolve call, so two concurrent answers resolve it once; a resolve that fails releases the
claim. The claim is memory only, by design: one that outlived a crash would leave a gate
unanswerable. A gate already answered elsewhere, or expired, is reported as such and not
resolved again; the claim fails closed.

## Answering a worker from the head (LOR-596, LOR-598)

A worker asks back in two ways (`worker-ask.mjs` and a gate, `AGENTS.md`, "A worker can ask back")
and, since 2026-10-15, the head's task panel answers all of them without the model (the owner's call:
worker gates and handoffs are answered from the panel in the chat, and the push for a gate opens that task).

**What a run records.** `list_runs` and the head's list give each run a `waitingOn` row:
`{ question, options, askedAt, kind, questionId, gate }`. `kind` is `question` (the run's record
holds an open `worker-ask` question; `questionId` names it), or the kind of the gate the run
holds: `gate` (a choice), `handoff` (a screen, one option, "I'm done") or `password` (a typed value,
no options). The gate is on the record (`gate: { id, kind, question, options,
createdAt, resolvedAt, resolvedBy }`) from the moment it exists: `worker-ask --gate` writes it,
the escalation service writes a gate it routes to a run (`recordGate` in `gate-delivery.mjs`),
and `requestHandoff` writes a worker's handoff. **No link ever enters the record**: the question is
stored with every address stripped (`gate-kind.mjs`), and the screen's or form's single-use link is read from
the gate in the store at the tap. A gate that is no longer pending anywhere (answered in the head, closed by the
worker) is settled on the record by the escalation poll after two polls.

**The `/head` surface.** The dispatch server serves a fourth surface at `/head`, beside `/mcp` (the
model's), `/worker/<id>` and `/handoff/<profile>`: `head_list_runs` (the list, not consuming a worker's
notes, with each run's `conversationId`, `seenAt`, `dismissedAt` and, for a run that ended in the last week, its
`report` and `pullRequest`), `head_run_output`, `head_answer_run`, `head_clear_run` and `head_clear_finished_runs`, and `head_stop_run`,
`head_message_run`, `head_retry_run` and `head_run_changes` (below). The model
reaches dispatch through the `dispatch` mount's URL and
nothing it can write names another, so a tool that must only be called from a click lives here and is not on
`/mcp` (`head-answer.test.mjs` and `head-clear.test.mjs` prove `/mcp` refuses them). Moving the head's list here also stopped
the panel's poll from marking a worker's notes as already repeated to the owner: the model's `list_runs`
consumes them, and the head called it every few seconds.

**Clearing a finished run (LOR-675).** What the person has dealt with is kept on the run itself, which is one
person's (a run that is not the caller's is answered as one that does not exist, so a mark can never reach another
user's run): `seenAt` when they opened a run that ended, `dismissedAt` when they cleared it
(`head_clear_run { identifier, as: "seen" | "dismissed" }`, or `head_clear_finished_runs` for "clear all finished",
which dismisses every run of the caller that ended and was neither opened nor dismissed). Either mark takes the run out of the
head's tray and composer chip on every device, because every device reads this record. Only a run that ended can be
cleared (a live one answers `live`), a repeat changes nothing, and `updatedAt` is not moved, so the report window,
counted from `finishedAt`, does not slide. A run that ended and nobody opened stays listed for seven days (the head's
`RECENT_WINDOW_MS`, equal to this file's `REPORT_RECENT_MS`), so a result is never lost silently. The head tells the person's
other open devices at once (`docs/fork.md`, "Clearing a finished task"). The old per-device set in the browser's
`localStorage` (`tenant-tasks:seen`) is turned into `seenAt` marks once, on the first list a head loads, and dropped.

**Stopping, writing to and retrying a run (LOR-1050), and reading what it changed (LOR-1051).** The end of a run's transcript has three named controls,
each an action on a run the signed-in person owns, on `/head` only (`head-run-actions.test.mjs` proves `/mcp` has none of them and that another person's run
is answered as one that does not exist, with nothing of it changed):

- **`head_stop_run { identifier }`** (`POST /api/tenant/runs/:id/stop`, "Ferma l'incarico"): marks the record (`stopRequestedAt`) and sends `SIGTERM` to the
  run's supervisor, which cancels the turn and ends the run as cancelled (exit code 130, `exitCodeOf("cancelled")`); the finish handler records it and the head reads
  it as **stopped**, never failed. A run whose supervisor is already gone but whose record still says it works is closed on the record, so an agent that cannot be
  stopped is never left on screen. A run not yet started (`starting`, no supervisor) or not going (`not-live`) is refused; a second stop changes nothing.
- **`head_message_run { identifier, text, idempotencyKey }`** (`POST /api/tenant/runs/:id/message`, "Scrivi all'agente"): the person's own note, up to 4000
  characters, in the run's message channel with the sender `user` (the worker's `check_messages` returns it beside the assistant's notes). A repeat with the same key
  is the first note. Refused for a run that is not going.
- **`head_retry_run { identifier, idempotencyKey }`** (`POST /api/tenant/runs/:id/retry`, "Riprova"): a run that failed (or was stopped) is given again as a new
  assignment with the same request, agent and conversation: a task and a research get a new identifier and the old record points at it (`retry`), an issue keeps its
  identifier (a retry is a second run of the same assignment). It goes through the ordinary reservation, so the agent limit, the person's repositories and agents apply
  and a refusal comes back in the reservation's own words (`refused`). A repeat with the same key returns the assignment the first started; another key while that one
  still runs is `already-retried`.
- **`head_run_changes { identifier }`** (`GET /api/tenant/runs/:id/changes`, "Rivedi le modifiche"): the branch against where it started (the repository's default branch),
  by file with each file's counts and unified patch, from the worktree while it is there and from the repository's own branch once it is gone, through the trusted git
  (`safe-git.mjs`); a patch over 60 KB, files past 200 and patches past 600 KB in all are listed without a patch. A branch git cannot read answers `{ ok: false, code: "gone" }`
  and the head shows what the agent's own log recorded. With the branch it answers the state of the pull request the run opened (`open`, `merged`, `closed`, and `draft`), read
  with `gh pr view` on the address the run's own record carries (`open_pull_request` wrote it, never a model's text) and `null` when it cannot be read.

The head's states follow: failed is a warning triangle in the error colour, stopped a circle with a square in the quiet grey, finished a green check; the outcome card at the top
of a finished assignment (`Chat/Agents/RunOutcome.tsx`) shows how it went, its time and cost, the agent's own summary, the files, `Rivedi le modifiche` and the pull request with
its state, and for a research the report with `Copia` and `Continua da qui`.

**A question** (`POST /api/tenant/runs/:id/answer`, the fork): the signed-in user's click, with the
`questionId` the card showed, one of the question's options **by position** or free text, and an
idempotency key. `answerRunFromHead` reads the option back from the record, so the text the worker
receives is the one it offered; a different question id is `stale`, a second answer `answered`, a worker
that stopped waiting `expired`, and a retry with the same key returns the first answer's receipt.
`by` is `user` and is not an argument.

**A gate or a handoff** (`POST /api/tenant/runs/:id/gate/:gateId`): the fork calls the escalation
service's `/head/gate` with the key it already shares for the browser card (`BROWSER_GATE_KEY`,
`x-browser-gate-key`; the model knows ids, not the key). The run and the gate must be each other's,
only a choice or a handoff is resolved (a password is typed in the question card), the option is read back from
the gate by position (never free text), and there is one claim set (`approval-decisions.mjs`) shared by the run's panel
and the question card, so two taps on one gate resolve it once (`head-gate-route.mjs`). `/gate/:gateId/link` returns, for a handoff gate, the profile
whose screen to open (the panel then opens it in control mode, `?browser=<profile>&control=1`), to the signed-in session only.

**What this does not defend against.** The model of the chat voice never sees `/head`, the key or a link. A
dispatch worker is another model running as the same user: it can read the dispatch bearer
(`/head` takes the same one as `/mcp` and `/worker`) and the `0600` `<state>/browser-gate.key`, so it can
call `/head/gate` for any run's gate and record `answeredBy: "user"` through `head_answer_run`. It could
already write a gate's answer file in the store and answer through `/mcp`, so this adds a
path, not a power, but the guarantee is the one `request_secret` has (AGENTS.md): against the chat voice and a
page, not against another process of the same uid. What bounds a worker's text on the panel: the question
is stored with every address stripped, a gate's kind is never read from its text (only the service's own handoff
is a `handoff`), and "open" names only the profile of the open handoff that gate belongs to (`/head/gate/link`
answers `{ profile }`, never an address, LOR-674). A gate that cannot go through the run's panel (a second open
gate on a run, a record that failed, a password, a run with no conversation) is answered in the head's question card instead. A run with no
conversation has no chat to carry a question that sits only on its record, so its `worker-ask` opens the gate by itself: the question
reaches the owner as a push, is answered in the card (the same claim set as the panel) and the answer is folded into the record like
any gate's (a run started from the dispatch service asked for a key on 2026-12-09 and nothing could show it). A worker that stops
waiting closes its gate and settles it (`by: "expired"`), and a run that is not live waits on nothing.

**Where a tap lands, and no switch (LOR-673).** The head's own question and answer path is the only one, for every
tenant with `dispatch` and `escalation`: `features.answerFromHead` is retired (a tenant file that still names it loads
and the value is ignored, `docs/tenants.md`), and the head key `BROWSER_GATE_KEY` is rendered into `secrets.env` for any
tenant with `escalation`. A gate the run's task panel can answer (a plain choice with options, or one the run's open
question answers in words, or a worker's handoff) on a run is pushed as
`{ conversationId, task: <identifier>, tag: run-<identifier> }` with no link: the tap opens
`/c/<conversationId>?task=<identifier>` (`/c/new?task=<identifier>` for a run with no conversation) and the panel answers it.
Any other gate (no run, a run whose record does not hold it, one the run's panel cannot answer, and a choice or a
question in words of a run with no conversation, LOR-1196) is answered in the head's
question card, opened by `/c/new?ask=<gateId>`, and a password request in one step in the card opened by
`/c/new?browser=<profile>&ask=<gateId>` (`/api/tenant/asks`, `head-ask-route.mjs`, the same key and signed identity). There is
no decision page and no one-time link; the model's `list_runs` shows the gate a live run waits on. The escalation service
reads the tenant once at start, so a change takes effect after `assistant up` restarts it.

**The browser panel's "take control" is a fourth head tool (LOR-603).** `head_request_handoff { profile, conversationId?, page? }` (`page` is an `http(s)` address the screen opens on, which the Settings browser wizard sets to a site's sign-in page, LOR-774; anything else is dropped) on the same
`/head` surface starts the screen handoff `request_handoff` starts, for the person who tapped "Prendi il controllo" in the head's browser
panel (`POST /api/tenant/browser/handoff`, `docs/servers/browser.md`, "The browser panel"). It is refused unless `features.browserPanel`
is on, takes only a plain profile name, and records the handoff as requested by the person (`requestedBy: "person"`): the gate's answer or
the deadline closes it, and `end_handoff` refuses it, so a page cannot talk the model into ending a screen the person is typing on. Its reason is the
tenant's own wording (`panelHandoffReason`).

## A conversation's agents, and a run's whole transcript (LOR-710, LOR-711)

The head shows a conversation only that conversation's agents (no global list), counts them per conversation in
the sidebar, and opens a run's whole transcript; this is the dispatch side of that, on the `/head` surface.

**The index.** `dispatch.mjs` keeps `conversationId -> run records` (`run-index.mjs`) over the run files, which stay
the truth. It is read from the files when the server starts (`warmRunIndex`) and brought up to date on every read by
a directory listing and one `stat` per file, re-reading only a file whose inode, size or time changed and dropping one
that is gone; that is what makes it right across processes (the reservation runs in a `flock` subprocess, a run's end in
its supervisor's finish command, a removal in the reaper). A write this process makes updates it at once
(`writeRunAtomic`). Ownership is applied on top of what the index returns, with the rule every read here has (`isMine`):
another person's run is never listed, counted or readable, even in a conversation both have runs in, and a run with no
stamp is the owner's on a multi-user installation.

**Three `/head` tools, all `dispatch.use`, as `head_list_runs` is.**
- `head_list_runs { conversationId? }`: with a conversation id (the UUID shape LibreChat sends; anything else is
  refused) only that conversation's runs, the same rows as without it, which now also carry `runId` (the harness's id)
  and `usage` (null until the run ended).
- `head_run_counts {}`: per conversation of the caller `{ conversationId, live, waiting, unseenEnded }`. `live` counts
  runs in `starting` or `running`, `waiting` the live ones with something open for the person (`waitingOn`),
  `unseenEnded` the ended ones neither opened nor cleared in the last week (the tray's own window, `REPORT_RECENT_MS`).
  A conversation with nothing to show is left out. Ordered by attention, as Orca orders its sidebar: a conversation with an
  agent waiting on the person first, then one with agents working, then one with only something unseen; newest first
  within each.
- `head_run_events { runId, cursor?, limit? }`: a page of the run's typed events (`runId` is the run's identifier, as
  the list shows it), the events after `cursor` (the `seq` of the last one the caller has, 0 for the start; a cursor past
  the end is the end), at most `limit` (default 200, 1 to 1000) and about 1 MiB. Answers `{ ok: true, identifier, state,
  finished, events, nextCursor, more }`, or `{ ok: false, code: "not-found" | "invalid", reason }` (a run that is not the
  caller's is `not-found`, never a refusal). A reader follows a live run by asking again from `nextCursor` until
  `finished`; a line the writer is still appending is not returned until it is whole.

**The fork's routes** (`tenantRuns.js`, same session auth, signed identity and ownership as the others, no switch):
`GET /api/tenant/runs?conversationId=`, `GET /api/tenant/runs/counts` and `GET /api/tenant/runs/:id/events?cursor=&limit=`
(400 for a malformed id, cursor or limit, 404 for a run that is not the person's, 502 when dispatch is unreachable).

**A start returns a card.** `dispatch_issue`, `dispatch_repo_task` and `dispatch_research` return MCP `structuredContent` beside their text:
`{ runId, identifier, kind, title, repo, branch, state, conversationId }` (`startCard`, read from the record the
reservation just wrote: `title` is the issue's or the task's first line, `state` is `starting`), so the head can draw a
card for the start and keep it current from the list. The text is unchanged.

## Retrying a write: receipts (LOR-516)

LibreChat's `toolApproval` card and its resume path live in the fork; a retried or resumed tool
call can reach a server twice, and neither side remembered the first. What this repo can own is
the servers it runs. `packages/dispatch-mcp/write-receipts.mjs` records every dispatch write
(`dispatch_issue`, `dispatch_repo_task`, `dispatch_research`, `dispatch_answer_run`, `dispatch_send_to_run`,
`dispatch_create_issue`) under `~/.local/state/agent-receipts/` with a state: `pending`, `done`,
`failed`, `outcome_unknown`. A retry of a `done` write returns the original result flagged
`alreadyDone` instead of running again; a `failed` one runs again; a write that was `pending`
when the service died becomes `outcome_unknown` at boot and a retry is refused with that said,
telling the model to check and ask the person, never to re-run it. A duplicate that arrives
while the first is still running is blocked. `dispatch_create_issue` with `startNow` files the issue
and then starts a worker; a refused start (the two-run cap) no longer fails the whole call, which
would have made the retry file a second issue: it returns the issue with `dispatched: null` and a
`dispatchError` (`start-now.mjs`).

The key is `_meta["librechat/toolCallId"]` plus a digest of the tool and its arguments when the id
is sent (so a provider reusing `call_1`, or an edited approval card, is a new write), otherwise a
hash of tool, arguments and conversation, honoured for 5 minutes so a deliberate repeat later
still runs. `dispatch_answer_run` and `dispatch_send_to_run` are receipted only with a real id:
a legitimate "yes" or "continue" repeated is indistinguishable from a retry by content, and
dropping it would leave a worker blocked. A replay says it did not run and how to force a second
distinct write. The clone does not
send the id yet, so today only the content key is live, and answers and sends are not receipted at all. The fork patch that makes it exact is
small and is not made here: `api/server/services/MCP.js` (the `mcpManager.callTool({...})` call
near line 1313) passes `toolCallId: config?.toolCall?.id`, and `packages/api/src/mcp/MCPManager.ts`
`callTool` accepts it and adds `'librechat/toolCallId': toolCallId` to the `tenantMeta` `_meta`
object it already builds for loopback servers (next to `librechat/conversationId`). Not covered
here and not coverable outside the fork: writes to third-party servers (Gmail, Jira, Linear, the
OpenWA gateway container). The fork records those itself since LOR-562: one receipt per
approved call, kept in the api container, for every tool `toolApproval` asks about (`docs/fork.md`,
"Third-party writes: a receipt per approved call"; its liveness check is the same pid plus start
time idea as the handoff owner above); `packages/openwa` here is a compose file and
env template, not code.

## Several users (LOR-637)

See `docs/multi-user.md`.

**Who is calling.** `/mcp`, `/head` and `/handoff/<profile>` check the bearer, then the head's signed
`x-assistant-identity` header (audience `dispatch`), before the JSON-RPC body is read: no identity is a 401, a forged,
expired or wrong-audience one a 401, an account that holds none of what the surface serves a 403. `/worker/<id>` is a
run's own surface, bound to the URL it was handed, and takes no identity (its `open_pull_request` tool acts for the person on the run's record, never one a tool argument names; its `github-token` route answers the run's own key, not the bearer). A user id is never read from a tool argument or
`_meta`.

**What each tool needs.** `dispatch.use`: `dispatch_issue`, `dispatch_repo_task`, `dispatch_research`, `dispatch_create_issue`, `list_repos`,
`list_runs`, `run_output`, `dispatch_answer_run`, `dispatch_send_to_run`, `dispatch_tracker_counts` and every `head_*` run
tool (`head_list_runs`, `head_run_counts`, `head_run_events`, `head_run_output`, `head_answer_run`). `browser.use`, and a browser mount the caller reaches
(`servers[].owner`, `canReachServer`): `request_handoff`, `end_handoff`, `head_request_handoff`, `list_browser_profiles`. A
profile with no mount, and another person's profile, answer "not available to this account". `tools/list` shows a caller
only what they may call; calling one they may not is a 403.

**What is stamped.** A run is stamped with `{ userId, userEmail }` (the pair the Settings service identifies the person by, for the run's GitHub calls) when it is reserved (`dispatch_issue`, `dispatch_repo_task`, `dispatch_research`, a
`dispatch_create_issue` with `startNow`). A gate takes its run's stamp (`worker-ask --gate`, a tool call's permission
question); a handoff gate (and its end-of-window chat line) takes the stamp of the person who asked, a worker's handoff
its run's. `list_runs`, `run_output`, `dispatch_answer_run`, `dispatch_send_to_run`, the head's list, output and answer, and
the gate routes read only the caller's own runs; a run that is not theirs is `no run recorded for X`, exactly as one that
does not exist, and never shows its worktree. A duplicate identifier held by someone else's live run says only that it is
taken. The cap stays global. What a run says on its own behalf (`tell_owner`, the milestones, the end-of-run line) is
posted, and pushed, to the run's person (`userId: run.userId ?? null`). A write receipt is keyed by the person too.

**The owner migration.** Nothing is rewritten. A run or a gate with no `userId` belongs to the owner (`access.owner`) and to
nobody else, and its pushes go to the owner's devices. The CLI and the host's housekeeping (the reaper, the vanished-gate
sweep, the stale sweep, the cap count) pass no caller and see every run.

**The escalation service's gate routes.** `/head/gate` and `/head/gate/link` check the shared `x-browser-gate-key`, then
the identity (audience `escalation`, capability `dispatch.use`), then that the caller owns the gate's run; otherwise the
answer is the one for a gate that does not exist (404 `no-gate`). A gate is pushed to its recipient's devices only
(`recipientOf`), so the decision page's single-use link only ever reaches its owner; the recorded recipient is where the
notification is closed afterwards. The one handoff slot is still one for the installation: another person's open handoff is
answered "in use right now", with nothing of it.
