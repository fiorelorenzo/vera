# People, roles and identity in the head

### Several users: the tenant routes and clients carry the signed-in user

The head side of the section above (`docs/administer/multi-user.md`, "Who a person is: the signed identity" items 2, 4 and 5). Every file below is TENANT-ONLY;
the identity is signed from `req.user` only (`services/tenantIdentity.js`), never read from a
body, a query or a tool argument.

- **Escalation client** (`services/TenantEscalationClient.js`): every function takes the `user` first (`listAsks(user)`, `answerAsk`, `submitSecret`,
  `requestHandoff`, `machineHandoff`, the `screen*` calls) and sends `identityHeaders(user, {aud:'escalation'})` next to `x-browser-gate-key` on every
  request. With several users an unsignable user (no key or tenant to sign with, no email) throws an error marked `unidentified`; nothing is sent.
- **Routes.** `routes/tenantBrowser.js` adds `aud: 'browser-live'` to the live service's `/live/stream` and `/live/picture/...` and passes the user
  to the handoff start (aud `escalation`); nothing is cached per process. `services/tenantIdentityGuard.js` (`requireIdentity(aud)`)
  answers 401 before the handler when several users are on and the session cannot be signed.
- **Subscription streams end on a signal, for an update's drain.** The streams every open tab holds (`GET /api/tenant/inbox/stream`,
  `/api/tenant/browser/stream`, `/api/tenant/runs/:id/stream` and a subagent's `.../activity`) never end by themselves, so an update waiting for
  "no connection open" on the head it replaces waited its whole cap. Each registers itself in `services/tenantStreams.js` when it opens (and
  leaves when its response closes); on `SIGUSR2` the head ends every one with a normal end of response, logs one line with the count, and
  carries on serving. It writes its pid to `/tmp/librechat-head.pid` once it listens, because the container's PID 1 is not node and the updater
  signals it with `docker exec` (`docs/operate/running.md`, "Updating, rolling back and the version", step 8). The chat answer stream is not registered: an answer being written is
  what the drain is for. The `machinesRemote.js` relays are not either: each is one request of a person's machine passed on, and the one live
  read it makes of the browser service ends by itself. Every client hook that holds one of these reconnects when the server ends it
  (`utils/sseClosed.ts`: `sse.js` reports a normal end only as a change to CLOSED, not as `error` or `abort`), the inbox replaying what it
  missed by `Last-Event-ID`.
- **Chat decision** (`services/browserGateNotify.js`, called from `controllers/agents/resume.js` with `user: req.user`): the report
  carries `aud: 'escalation'` of the answering person; the `userId` body field stays.
- **Closing notifications** (`routes/tenant.js`). With several users `notifications/seen` answers 404 unless the conversation is
  `req.user`'s (`db.getConvo(req.user.id, ...)`) and the request file carries `userId: req.user.id`; `notifications/handled`
  writes the `userId` of the subscription whose endpoint matches (the endpoint is the credential, the body names no user; an
  entry with none writes none). `isKnownEndpoint` became `knownSubscription`, returning the entry.
- **Memory page** (`services/tenantBank.js`, `services/memoryBrowser.js`, `routes/memoryBrowser.js`): `bankFor(access, user)`
  as `src/tenant/memory-bank.mjs` (owner by email or `ownerUserId` keeps the bare identity, anyone else `<identity>-<id>`,
  an id outside `[a-z0-9-]{1,64}` is refused), applied to `{{VERA_USER_BANK}}` in `TENANT_MEMORY_URL` from
  `TENANT_ACCESS`. The source cache is keyed by bank too.
- **Tests.** `services/__tests__/tenantClients.spec.js` (two users, session reuse, retry, fail closed),
  `routes/__tests__/tenantMultiUserRoutes.spec.js` (runs, gates, stream 404, live headers, handoffs, 401),
  `routes/tenantCloseMulti.test.js`, `services/__tests__/tenantBank.spec.js` (cross-checked against the host's
  `memory-bank.mjs`), additions to `browserGateNotify.spec.js` and `memoryBrowser.spec.js`.
- **Upstream-owned files touched:** `api/server/controllers/agents/resume.js` (one line: `user: req.user`).

## Several users: identity on MCP calls, roles and the hook context

The host half is `docs/administer/multi-user.md`; this is what the head does, and which upstream files it touches.

- **The person is `req.user`, never an argument.** `api/server/services/tenantIdentity.js` signs (`x-vera-identity`, 60 s,
  the head's private key, in the account's tenant, [identity.md](../identity.md)), `api/server/services/tenantAccess.js` reads `TENANT_ACCESS` (once per value), takes the members of each role as they are now from `tenantSettings.js` ([tenant settings](../tenant-settings.md)), and resolves a
  role by the rule of `src/tenant/capabilities.mjs` (`accessOf`: the owner and the admin role are everything, a member of a
  declared role holds its `grants`/`voices`/`connectors`, everyone else holds `member`; an empty list is every voice or
  connector). Its spec spawns node and compares every person, capability, voice and connector with `capabilities.mjs` and
  `scope.mjs` over the export `access-export.mjs` renders. With no readable `TENANT_ACCESS` nobody holds
  anything (fail closed). `canReachConnector` is `scope.mjs`'s `canReachServer`: a server in `serverOwners` is that email's
  alone, an administrator included.
- **Why the transport patch is where it is.** The rendered mounts carry `x-vera-identity: "{{VERA_IDENTITY:<aud>}}"`
  and the memory mount's URL carries `{{VERA_USER_BANK}}`. Upstream already resolves per-user placeholders in a server's
  headers and URL on a *user* connection and refreshes the headers before each tool call (`setRequestHeaders`), so the two
  placeholders ride that mechanism instead of a second one: `utils/tenantPlaceholders.ts` (new) holds the pattern and one
  process-wide resolver that `api/server/services/tenantMcp.js` registers at startup, which also fills `{{VERA_USER_KEY}}` with the verified user's key (`userKeyOf`, lowercase 24-hex, the author tag of a group memory) (the HMAC and the bank name stay in
  `api/`, `packages/api` cannot import them); `processMCPEnv` calls it on the admin-authored template, before custom
  variables and profile fields, so neither can name or smuggle one, and never for a database-sourced or plugin server;
  `hasRuntimeContextPlaceholder` counts the pattern, so a server that carries it is user-scoped (never one shared
  connection that would sign for nobody). A connection outlives a 60 s token, and upstream's header refresh runs inside
  `callTool` only, after `getConnection`'s liveness `ping`, so a `ping` or a `tools/list` sent a minute after the last call
  would carry an expired value and the host's `401` would look like an authentication failure. So `MCPConnection` takes an optional
  `tenantHeaders` provider (built by `MCPConnectionFactory` from the raw config and the connection's user, only the id and
  email kept) and `getRequestHeaders()` merges it over the runtime headers on **every** request. Reconnecting per call was
  rejected: it costs a full initialize per tool call and loses the host session. Without a key or a usable session the identity
  placeholder is empty (the host refuses an unidentified call on a multi-user installation); a bank that cannot be named
  (no id, an id outside `[a-z0-9-]{1,64}` after lowercasing) leaves the placeholder in the URL, which the existing "Runtime
  URL still contains unresolved MCP placeholders" check refuses, so nothing lands in a bank called `{{VERA_USER_BANK}}`.
  `bankOf` follows `memory-bank.mjs` `bankFor` (spec cross-check): the owner, by email or `ownerUserId`, keeps the bare identity.
- **Voices.** The picker is `modelSpecs` (a voice is a spec whose `name` is the voice id and `preset.agent_id` its agent).
  `api/server/services/tenantVoices.js`: `/api/config` lists only the voices the role allows, and `tenantVoiceGate`, in the agents
  chat chain right after the agent access checks, answers 403 (`tenant_voice_forbidden`, it/en by the person's language, `docs/develop/head/language.md`) to a
  request naming a forbidden voice by `spec`, `agent_id` or `addedConvo.agent_id` (a scheduled run posts the agent with no
  spec). Not a voice: a voice's subagent, an agent of the old builder. Not covered: the API-key routes `/v1` and `/v1/responses`.
  An agent a person made for themselves is a voice of theirs alone (`own-<record id>`), which no role list, picker switch,
  administrator or program key opens to anybody else ([who reaches one](new-chat.md#agents-of-a-persons-own)).
  **The voice picker switch.** A role's `voicePicker` (off by default, `canPickVoice` in `tenantAccess.js`) is answered by
  `/api/config` as `voicePicker`; with it off, `filterModelSpecs` marks the person's start voice (`startVoice`: the `softDefault` spec the
  role holds, else the first it holds) `default: true`, which `getDefaultModelSpec` returns ahead of the last conversation's spec, and the
  client hides the header picker (`ModelSelector.tsx`), the `@` mention of a voice (`useMentions.ts`) and a `?spec=` link
  (`ChatRoute.tsx`). The gate is `createVoiceGate(getConvo)` (async; `tenantVoiceGate` is it over the head's `getConvo`): with the picker
  off it answers 403 `tenant_voice_picker_off` to a request that starts a new conversation (no `conversationId`, or `new`) on a voice
  other than the start voice, and lets a request through whose voices are all the stored conversation's own (read only when a non-start
  voice is named; a failing lookup refuses). It refuses and does not move the request to the default voice. **A routine the head's
  scheduler fires is let through**: the fire is a loopback POST carrying the signed trigger identity (`req._isAgentTrigger`, a JWT scope
  verified in `routes/agents/index.js`) and a schedule occurrence (`req._isScheduledFire`, set only from that), which no body or header can
  set, so a routine already on another voice keeps running; an interactive chat is judged as above. Where a routine is saved,
  `tenantScheduleVoiceGate` (`createScheduleVoiceGate`, on `POST /api/schedules` and `PATCH /api/schedules/:id`) refuses a voice other
  than the start voice for a person with the picker off (a routine that already has the voice, an edit that names no agent and an agent that is
  no voice pass), and the schedule form (`ScheduleFormPanel.tsx`) offers only the start voice. A favourite that points to another voice is not
  drawn (`Nav/Favorites/voiceFavorites.ts`, `PinnedSection.tsx`); the stored favourites and their order are untouched (the order is merged,
  never pruned, while one is hidden), so turning the picker on restores them. Specs: `tenantVoices.spec.js`, `tenantVoices.scheduled.spec.js`,
  `tenantAccess.spec.js` (cross-check), `config.spec.js`, `ModelSelector.voicePicker.spec.tsx`, `PinnedSection.spec.tsx`,
  `voiceFavorites.test.ts`.
- **Connectors.** `/api/mcp/tools` and `/api/mcp/servers` list only reachable servers (`reachableServers`); the tool
  definitions loader drops the keys of an unreachable server before the model is shown them (`keepReachableMcpTools`, so it
  never even connects); and execution gets `Tool X not found` for them through the existing hold check
  (`keepHeldMcpTools` takes `canReachServer`, always reads the server lists and refuses every MCP name when that read fails).
  A role with an explicit `connectors` list therefore also loses a server it does not name that is not a tenant server (a
  user-added one), by design. An agent whose every MCP tool is unreachable gets the existing "none are available" error.
- **Settings.** `/api/config` carries `settingsAccess: { read, write, credentials, users }`, each from `can()`
  (`TStartupConfig.settingsAccess`); The Settings routes are not here.
- **The hook context** (`ToolApprovalHookContext.userEmail`, filled from `req.user.email` in `client.js` and `run.ts`) is what
  `guard/chat-approval-hook.mjs` signs the escalation call with.
- **Upstream files touched, each line marked `TENANT-ONLY`:** `packages/api/src/utils/env.ts` (one call and an import),
  `utils/index.ts` (export), `mcp/utils.ts` (pattern in `hasRuntimeContextPlaceholder`), `mcp/connection.ts` (`tenantHeaders`
  param, field, `getRequestHeaders`), `mcp/MCPConnectionFactory.ts` (field, constructor, three constructions),
  `agents/hitl/hooks.ts`, `agents/run.ts` and `api/server/controllers/agents/client.js` (`userEmail`),
  `api/server/index.js` (one registration line), `routes/agents/chat.js` (the gate and `ownAgentGate`), `routes/config.js` (`modelSpecs`,
  `settingsAccess`, `voicePicker`, `withOwnAgents`), `middleware/config/app.js` (`withOwnAgents`), `routes/agents/v1.js`, `channels.js`
  and `management.js` (`ownAgentReadOnly`), `routes/accessPermissions.js` (`ownAgentPermissions`), `routes/projects.js`
  (`ownProjectVoice`), `controllers/FavoritesController.js` (`ownFavorites`), `routes/files/files.js` and
  `packages/api/src/files/agents/auth.ts` (no files on an own agent), `packages/data-schemas/src/models/agent.ts` (`applyOwnAgentDoor`), `controllers/mcp.js` (two `reachableServers`), `services/ToolService.js` and `services/mcpToolHold.js`
  (connector filter and hold), `services/Endpoints/agents/initialize.js` (one `addReachNote` call: with several users the run's
  instructions say which services this person reaches, `services/tenantReach.js`; one `resolveTurnModel` call and one `addModelNote`
  call: the model a conversation or a project picked, checked at execution against what the Settings service says that person was granted (`GET /v1/accounts/choices`, asked once per turn by `services/tenantChoices.js`, no cache, an unreachable service grants nothing; a reference `p/m#account` needs that exact account, an old `p/m` any account holding the model; the picked account goes to `subscriptionFetch` as `req.user.subscriptionAccount` for the turn), `services/tenantModel.js`; the override sets `model_parameters.web_search` from the target provider's kind, so a model that searches the web itself keeps doing so across providers; one `delegatedAgent` wrapper around the two reads of a subagent's record, `services/tenantDelegatedModel.js`: a delegated voice, found through its `modelSpecs` entry, runs on what the Settings service answers for the person (their own choice first, `docs/develop/servers/settings.md`); with no service or no answer, on its entry of `TENANT_DELEGATED_MODELS` (the voice's own model, or the faster one where the file names none), on a plan only where the service's route has an account for it, the picked one included, else the voice's own; `controllers/agents/client.js` asks the same for a title, `titleModelFor`, and `services/tenantJobModel.js` for the cards, the quick prompts and the summaries),
  `routes/convos.js` (`PUT /:conversationId/model-override`, 403 `model_not_allowed` for a model the person was not granted), `routes/projects.js` (the model check handed to the handlers, which await it),
  `controllers/agents/client.js` (`modelOverride` in the saved options; the title and the activity labels read `withoutModelOverride`),
  `packages/data-provider/src/config.ts` (`settingsAccess` type, `modelChoices`, the service's groups for the person; `allowedModels` and `tenantAccess.modelsOf` are gone).
- **A merge of upstream must keep** `processMCPEnv` resolving before `customUserVars` and for non-database sources only, the
  `tenantHeaders` merge in `getRequestHeaders`, the order of `tenantVoiceGate` ahead of `buildEndpointOption`, and
  `keepHeldMcpTools`'s `canReachServer`. Specs: `services/__tests__/tenant{Access,Mcp,Voices,Connectors,Reach}.spec.js`,
  `utils/tenantPlaceholders.spec.ts`, `mcp/__tests__/tenantIdentity.integration.test.ts` (a real connection against an
  in-process MCP server), `MCPConnectionFactory.tenant.test.ts`, and the cases added to `config.spec.js`, `MCPManager.test.ts`,
  `client.test.js`, `hooks.spec.ts`, `chat.contentFilter.spec.js`.
