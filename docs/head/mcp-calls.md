# MCP calls from the head

## What the head renders of an MCP server's `ui://` resource

A tool result of a mounted MCP server may carry an embedded resource whose URI starts with `ui://`. None of the product's own servers return one; it can only come from a third-party server a tenant mounts. `packages/api/src/mcp/parsers.ts` takes every such HTML resource out of the text the model reads (the body is a whole document meant for the sandbox), keeps it with the message as `ui_resources`, and gives the model only its id and the marker `\ui{id}` (`\ui{a,b}` for several). Where the model writes the marker in its answer the head draws the resource in the message (`MCPUIResource.tsx`, `MCPUIResourceCarousel.tsx`, the markdown plugin `plugin.ts`); the tool-call card shows nothing of it.

- **How it is drawn depends on the resource's type and the head's policy** (`mcpSettings.apps` of `librechat.yaml`, read by `resolveMCPAppsPolicy`). A plain `text/html` `ui://` resource (legacy MCP-UI) is drawn by `@mcp-ui/client` in a sandboxed iframe unless the setting is `false` (`legacyHtmlEnabled`). A resource of the MCP Apps type (`text/html;profile=mcp-app`) is drawn as an App view with the App Bridge, whose requests for an action the person approves in a dialog, only when the setting is `true` (`enabled`). The tenant render writes no value for `mcpSettings.apps`, so a head rendered by this product draws the legacy kind and not an App until an installation sets it.
- **What its buttons can do.** A button of a legacy resource is one of three kinds, `intent`, `tool` or `prompt`, and `handleUIAction` (`client/src/utils/index.ts`) turns it into a chat message that asks the model to do it; any other kind is ignored. It is a third party's content: the message asks the model for nothing the model could not do, the model's call meets the gate like any other, and the model may change the arguments of a `tool` button. It is not a card, carries none of the closed set of effects and is never an approval.
- **What it cannot do** that a card of the head can (`docs/write-approval-gate.md`, "Cards a voice presents"): name an effect the head checked (a `call_tool` limited to the voice's own tools, an `open` limited to its paths and `https`), pause the run and have the answer read against a stored record, or be shown in the folded, reloadable form of a card. The two do not share a code path: a `ui://` button posts a message, a card button answers a pause.

## Reinitialize is a retry

`POST /api/mcp/:serverName/reinitialize` clears the connection layer's circuit breaker for that server before it connects (`MCPConnection.clearCooldown(serverName)` in `api/server/routes/mcp.js`, after the 404 for a server that is not configured). The breaker (`packages/api/src/mcp/connection.ts`) is one static map in the process, keyed by server name: failed rounds inside two minutes back it off for 30 s, doubling to five minutes, and it is not told when the server comes back. A server that was not ready when the head started, or while a catalog read asked for it, left the breaker open; the reinitialize that came after the server was healthy was refused by it ("is still unreachable", the re-inspection of the start-up stub failing with it), and every further attempt deepened the backoff, until the head was restarted. `forceNew` already cleared it for a chat turn's connection; the route did not.

The catalog read (`GET /api/mcp/tools`) keeps its own backoff, five minutes after a failed passive discovery (`DEFAULT_RECOVERY_POLICY.discoveryBackoffMs` in `catalog/recovery.ts`), which is why the
agent sync asks for a reinitialize when the list is empty (`src/tenant/head-tools.mjs`) rather than waiting for the list to fill. A merge of upstream must keep the call before `reinitMCPServer`
(it is also before the re-inspection `resolveMCPReinitializeConfig` does inside it). Spec: `api/server/routes/__tests__/mcp.spec.js`, "clears the server circuit breaker before it reconnects".

## Which conversation a call came from

This change patches an upstream file in place
rather than adding a new one: four lines in `packages/api/src/mcp/MCPManager.ts`, right where
`tools/call` is sent. They put the current conversation id in the call's `_meta` as
`librechat/conversationId`, **for loopback servers only**.

This lets a server that acts for a conversation know which one: the escalation service files a screen handoff the model asked for under the conversation it came from, and the skills service reads the id for the conversation a skill change belongs to. Without it both went to "the most recently updated conversation".

**Loopback only is the point, not a shortcut.** A hosted tracker, a notetaker's API or any other remote server has no business being told which conversation is open; the check is on the configured `url`, so a server that is not on this machine never receives the field.

**The obvious config-level way does not work, and its failure is quiet.** LibreChat already resolves `{{LIBRECHAT_BODY_CONVERSATIONID}}` inside a server's `headers` (`ALLOWED_BODY_FIELDS` in `packages/api/src/utils/env.ts`), so one line in `librechat.yaml` looks like the whole job. It works, and it also makes the server **request-scoped**, meaning its connection is built per request and never at startup. The startup log then reads `[MCP][<server>] Tools: undefined`, `/api/mcp/tools` does not list it, and `sync-agents.mjs` aborts with "<server> exposes no tools after three attempts" (its own guard, which exists so a sync cannot silently strip an agent's tools). The tools keep working in the meantime, so nothing looks broken until the next sync. `librechat.yaml` carries that note where the header would have gone.

**Cost of the in-place patch**: an upstream bump can conflict here, unlike a new file under
`tenant/`. It is four lines around an unchanged `connection!.client.request(...)` call, marked
`TENANT-ONLY`, so a patch for upstream can be checked for leftovers.

## Which voice is calling a memory server

A person's archive is mounted **once**: one `memory: personal` server, mounted by the chat voice and by every client voice. What tells the
memory gate to tag a client voice's writes `client:<slug>` is not a second mount but the agent whose tool is running, which the head puts in the call itself.
Placeholders could not do it: LibreChat's header placeholders (`{{LIBRECHAT_USER_*}}`, `{{LIBRECHAT_BODY_*}}`, `ALLOWED_BODY_FIELDS` in `packages/api/src/utils/env.ts`)
are resolved per **connection**, and one connection serves a person's every voice (the connection is per user and server, not per agent); the request body names the
agent of the chat, not the agent a subagent's tool belongs to. So the patch is the same one as the conversation id above, extended by one field:

- `api/app/clients/tools/util/handleTools.js` passes the loaded tool's own `agent.id` into the MCP load context (`agentId`); it is the id of the agent the tool was **loaded for**, which for a
  subagent or a handoff is that agent's, not the chat's. `api/server/services/MCP.js` (`createMCPTools`, `createMCPTool`, `createToolInstance`) carries it to `mcpManager.callTool({ agentId })`.
- `packages/api/src/mcp/MCPManager.ts` puts it in the `tools/call` `params._meta` as `vera/agentId`, next to `librechat/conversationId`, **for loopback servers only** (the gate is loopback; a remote
  server is never told which agent runs). It is set from the tool's own context and never from `toolArguments`, so nothing the model writes can reach it (the model's arguments are `params.arguments`; `_meta` is the head's).
  Marked `TENANT-ONLY`.
- The gate (`src/services/memory-gate/gate.mjs`, `voice-tags.mjs`) reads it only from a call made with the head's key, removes it before forwarding, maps the agent to a voice with the voice -> agent
  map the agent sync writes (`<state>/agents.json`; the compose install mounts that file into the gate's container, `VERA_AGENTS_FILE`) and the voice to its tags with the tenant file
  (`voices[].client`). Both files are read again when they change. An agent the map does not know, in a tenant that has a client voice, may read but not write: a refusal, never a guess.

The mapping lives with the gate on purpose: the head's `TENANT_VOICE_AGENTS` env is written at render time and goes stale for a voice the sync creates after it, which for a skill is
a delay and for a client's tag would be a write stored untagged. Not covered: the Agents API routes `/v1` and `/v1/responses` (`packages/api/src/agents/openai/service.ts`) call MCP
tools without an `agentId`, so a write through them carries no voice's tags (an API-key caller is not a voice of the picker). Spec: `src/services/memory-gate/gate.test.mjs`,
`voice-tags.test.mjs`.

## A browser mount saves into the voice's workspace

The browser guard's file tools (`save_url_to_workspace`, `save_page_pdf_to_workspace`, `docs/servers/browser.md`) must act as the person and as the voice of the agent whose tool runs, and the shim is a stdio server: it has no header to carry a
signed identity, and its process belongs to a person but to no voice (one connection serves a person's every voice, as for the memory gate above). So the head signs the call's identity for the `workspace` audience and puts it in the call's
`params._meta` as `vera/identity`, only for a stdio server that is the browser guard's shim started with `--workspace-tools` among its own flags (`startsWorkspaceTools` in `packages/api/src/utils/tenantPlaceholders.ts`: the arguments between the shim's path and the `--`).

- The value is the one the `workspace` server's own header gets (`{{VERA_IDENTITY:workspace}}`, the same resolver, `TENANT_VOICE_AGENTS` for the voice), but signed for 300 seconds (`WORKSPACE_IDENTITY_TTL_SEC`, the longest an identity may live) instead of the minute: the shim starts a call by waking the profile and fetching the file, which can take minutes on a cold one, and uploads at the end; the value never leaves the shim's memory and the service still wants its own bearer. It is made inside `withTenantCall`, so it is for the agent of this call, and set from the tool's own context, never from `toolArguments`.
- No other stdio server is handed a signed identity. The shim removes the key from the call before it forwards anything, so chrome-devtools-mcp never sees it, and the shim itself signs nothing for this (no key that signs the workspace audience reaches it).
- An agent that is no voice, a session with no usable id and email, or a head without the key gives no value; the shim refuses the call, and the workspace service refuses a value with no voice.

Marked `TENANT-ONLY` in `MCPManager.ts`. Spec: `MCPManager.test.ts`, "callTool - the workspace identity in _meta".

## Tools behind `tool_search`

A tool the voice's `eager` list leaves out is deferred: its schema stays out of the model's tool list until a `tool_search` finds it, and the SDK binds it from the next step. The record of the conversation behind LOR-1386 (2026-12-16, a client voice run as a subagent of `chat`) shows two ways that goes wrong, and the head had no net for either. In one turn the voice said it had no tool to run a script, while the `workspace` server it mounts has `run`: nothing it reads names a tool behind `tool_search` (its skill said "the workspace `run`" and its prompt `workspace_run`, neither is a tool name), so it looked in its tool list, found nothing and never searched. In the other its calls to `run` and `create_drive_file` carry the marks of a model that had not been shown their schemas (`command` where `run` takes `code`, a workspace file reference written as a JSON string, which the head now reads as the reference it spells, `docs/servers/workspace.md`), and it read the server's refusal as "the tool does not take a workspace file". The head runs any tool the agent mounts by name, so a name read in a search result or in a skill runs with whatever arguments the model guessed.

- **The names are in the instructions** (`packages/api/src/agents/deferredToolRoster.ts`, applied in `buildAgentInput`): one line per server, the tools it holds behind `tool_search` without the `_mcp_<server>` suffix, in a fixed order, so the text is the same on every request and the prompt cache holds. The primary agent and a subagent are built by the same function and get the same block; an agent with no deferred tool gets none. It costs about ten tokens a tool (a voice with 300 deferred tools, a little over 3,000) and is not part of a voice's `ceiling`, which prices the eager schemas.
- **A call to a tool the SDK has not bound loads it** (`packages/api/src/agents/discoveryRestore.ts`, the same wrapper as the restore of a search's discoveries). That covers a name read in a search result or a skill, and one read in the history of a subagent resumed after an approval (the child's discoveries are not carried over). The wrapper compares each call with the caller projection the SDK sends with every batch (`callerCapabilityProjection.directToolNames`, the tools its own state holds as callable): a deferred tool outside it is loaded in that agent's registry, so the next step carries its schema, and when the call failed its error ends with a sentence saying the tool was not loaded and now is. The call itself still runs: refusing it would lose a call the person approved. A batch the SDK sent without the projection is left alone.
- **A skill loads the tools it names** (LOR-1413, the same wrapper). A voice's skills run every job through tools such as `run_mcp_workspace` and `write_mcp_workspace`, and a voice that follows one calls them at its first step, before any `tool_search` showed their arguments (the first call passed `secrets` as a string and was refused). So when a `skill` call loads a body, each tool the agent holds behind `tool_search` that the body names by its full key is loaded in that agent's registry before the step resolves, as if a search had returned it: the next step carries its schema. A key counts only as a whole word (delimited by anything but a letter, digit, `_` or `-`), only when the agent holds it as deferred and reachable directly, and at most 12 per skill load, in the order the body names them (`MAX_SKILL_LOADED_TOOLS`); a name the agent does not hold, an eager tool and a failed skill load nothing. It holds for the primary agent and for a subagent. A subagent paused on an approval is resolved again for the same execution (its id is stable) with a registry of deferred tools, so the head remembers what a skill loaded for each execution (in memory, the last 256, lost when the head restarts, after which the blind-call net above still loads the tool on its first call), and for a top-level agent what a skill loaded is added to the names `getRunDiscoveredTools` stores with the pause and a resume replays. Only the skill's own body counts, not a file it later reads.

Specs: `deferredToolRoster.spec.ts`, `discoveryRestore.spec.ts`, and `__tests__/subagent-deferred-tools.test.ts`, which runs the real `createRun` and SDK graph with a lazily resolved child ("tells the child, in its instructions, every tool that waits behind tool_search", "loads a tool the child called by name before any search showed its schema", "binds the tool a skill the child loaded names, before its first call, and again after a resolution for the same execution", and the same for a primary agent).
