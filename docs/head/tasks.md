# Coding agents and tasks in the head

How the head shows the coding agents a person started (omp working on a repository, or researching), lets the person answer what they ask, and keeps the screen usable while they run. The host side (the dispatch service, the run records and their events) is `docs/servers/dispatch.md`; the reasons behind the design are in `docs/decisions.md`.

## Coding agents in their conversation

Each coding agent is drawn in the conversation that started it and nowhere else: a launch card under the start tool's call, one chip per agent over the composer, a "With agents" group at the top of the sidebar, and the transcript in the right panel. There is no global tray or list of every task. A run started outside a chat reaches the person only through its push (`/c/new?task=`). The reasons are in `docs/decisions.md`.

- **`structuredContent` reaches the client.** `packages/api/src/mcp/parsers.ts` keeps a tool result's `structuredContent` (a plain object, at
  most 16 KiB) as artifact `Tools.structured_content`; `callbacks.js` (both paths) turns it into an attachment
  `{ type: 'structured_content', toolCallId, structured_content }`; `BaseClient.js` keeps it on re-send; share links and imports strip it.
  A merge of upstream must keep these five touches.
- **Data.** `hooks/useTenantRunPanel.ts` (`useConversationRunsIndex`, `useRunCountsIndex`, `NO_CONVERSATION`) and `hooks/useTenantRuns.ts`
  (`useConversationRuns`, `useRunCounts`, `useConversationAgentCounts`, answers and `useTenantRunsSync` unchanged). Rows that do not name the
  conversation are dropped client-side.
- **UI**, all in `components/Chat/Agents/`: `AgentChips` (mounted in `ChatForm.tsx`), `AgentLaunchCard` (drawn by `ToolResultCard` for the two start
  tools, fed by `StructuredResultsProvider` in `ContentParts.tsx`), `AgentPanel` (the shell `RightPanelHost` mounts for the `tasks` panel id),
  `agentModel.ts`, `launchModel.ts`, `agentBus.ts`; sidebar marks in `Conversations/Convo.tsx`, `ConvoLink.tsx` and the "Con agenti" group in
  `Conversations.tsx`. Recoil atom `agentPanelRun` holds the open run.
- **Polish.** `AgentMark` draws omp's pi; `AgentLoader` is the one loader of a working agent (three dots in the accent, `motion-safe`
  only) and replaces `LoaderCircle`/`animate-spin`; the keyframe `agent-loader` is in `client/tailwind.config.cjs`. An icon is always `gap-1.5` from
  its text. A working agent is `accent-primary`, never `status-info`; `__tests__/palette.spec.ts` fails on a raw colour, a token the theme lacks or a
  stock spinner in `components/Chat/Agents/`. `research_mcp_dispatch` (`AGENT_START_TOOL`, `TenantRunKind` `research`) draws the same card labelled
  "Research", with no repo, branch or pull request line and a cost-only end strip. The class merge (`cn`) does not know `size-*`, so `AgentMark` and
  `AgentLoader` take their size from the caller and have no default.
- **Known gaps.** A run with no conversation has no chip or sidebar mark; only its push (`/c/new?task=`) reaches it. A conversation with agents
  that is not in the loaded sidebar pages is not in the floating group. The dispatch host no longer posts its start note for a run started
  from a conversation (`dispatch.mjs` `internalMaterialize`): the card is the start there; a run with no conversation still gets it.

## The question band

A task's question is answered in the agent's transcript (`TaskQuestion.tsx`, with `taskModel.ts` for the pure parts). The band shows:

- A worker's question: its options by position, or a free-text reply when it has none (a gate takes no free text).
- A gate: its options, only when `gate.headResolvable`; otherwise it says to answer from the notification.
- A handoff: "Open the screen" plus its options.
- A password request: nothing to press, it is typed on the card its push opens (`Chat/Asks/SecretAsk.tsx`, the head never hands out a link).

A button is the head's green submit when its label is a recognised yes, an outlined `text-destructive` when it is a recognised no and neutral otherwise (the rule is in `taskModel.ts`). A refusal (`TenantRunActionError`) says why in words and leaves the buttons usable. After an answer lands the buttons stay off for 4 seconds, until the 3-second poll has dropped the question, so a second tap cannot send a second answer; opening a screen leaves them on. The band is keyed by its question, so a run's second question starts with an empty reply. `?task=<identifier>` on a conversation URL (what the push for a worker's question opens, `/c/<conversation>?task=<run>`) is read once and dropped from the address with `replace`, the other parameters kept; an identifier that does not match `^[A-Za-z0-9._-]{1,64}$` is ignored. `/api/config` carries `dispatchEnabled` (`TENANT_DISPATCH_ENABLED=true`, rendered from `features.dispatch`, `docs/tenants.md`): without it the run index query is disabled (no poll of `/api/tenant/runs`, no chips), so a tenant with no dispatch never asks. Times are formatted by `Intl` in the head's language.

### Helpers, the agent's plan and its own question

The transcript shows the helpers the agent started above the log (`HelperList.tsx`: kind, what it does, cost, state, result, and `Scrivi` / `Ferma` per helper) and, in the waiting band (`TaskQuestion.tsx`), the agent's plan (`PlanGate`: read it, `Approva il piano` or `Chiedi modifiche` with words) and its own question (`AskGate`: the form drawn natively from `askForm.ts`, with a free-text "Altro" and the form's own limits checked before it is sent). The plan and the form are read from the gate on demand and answered through `POST /api/tenant/runs/:id/gate/:gateId/form|answer`; `person`, `plan.proposed` and `ask` events are rows of the log. `docs/servers/dispatch.md`, "What the person sees and says while the agent works".

### Stop, write to and retry an agent, and review what it changed

The agent panel's transcript (`components/Chat/Agents/RunTranscript.tsx`) ends with a row of named controls, each shown only when it applies (`RunControls.tsx`): `Ferma l'incarico`
(a red outline, one tap, no dialog) and `Scrivi all'agente` (opens a one-line field, Enter sends) while the agent works or waits, `Riprova` when it failed. They call
`POST /api/tenant/runs/:id/stop`, `/message` and `/retry` (`api/server/routes/tenantRuns.js`), which act as the signed-in session on its own run through dispatch's `/head`
surface (`docs/servers/dispatch.md`, "A conversation's agents, and a run's whole transcript"); the model has no route to them. A retry opens the new assignment in the panel. An assignment that ended
opens with an outcome card (`RunOutcome.tsx`) above the log: how it went as colour, icon and words, its time and cost, the agent's own summary and its files, `Rivedi le modifiche`
(`RunChanges.tsx`: the whole branch's diff by file, from `GET /api/tenant/runs/:id/changes`, or the agent's own recorded edits when git can no longer read the branch) and its pull request
with its state and `Apri la PR`; a research shows its report rendered with `Copia` and `Continua da qui`, which writes the report into the composer and sends nothing.
LibreChat's own tray in the header is named `Strumenti in background` and stays apart from the agent pills.

### Clearing a finished task, live on every device

"Seen" and "cleared" are the run's own record, per person, so a task opened on the desktop is read on the phone too: dispatch keeps
`seenAt` and `dismissedAt` on it (`docs/servers/dispatch.md`, "A conversation's agents, and a run's whole transcript"), and the head only relays.

- **Routes** (`api/server/routes/tenantRuns.js`, behind the session and the signed identity, not behind
  `answerFromHead`): `POST /api/tenant/runs/:id/seen` (opened), `POST /api/tenant/runs/:id/dismiss` (cleared) and `POST
  /api/tenant/runs/dismiss-finished` ("clear all finished"). They call dispatch's `head_clear_run` and `head_clear_finished_runs` as the
  signed-in user (`TenantDispatchClient.js`), so another person's run is a 404; a run still going is a 409.
- **Live.** A call that changed something publishes `runs` on the in-process bus (`api/server/services/tenantEvents.js`, shared
  with the inbox) and `GET /api/tenant/inbox/stream` writes it as an SSE event named `runs` to that user's streams only. The
  event carries no run data: `useTenantInbox` invalidates the run list and the client refetches its own, which dispatch scopes to
  the signed identity. Nothing polls for it; a missed event is repaired by the refetch the stream's `open` does and by the
  list's own interval (3 s with a run going, 10 s otherwise).
- **The hook.** `useTenantRuns(held?)` returns `recent` without ended runs that are opened or cleared, keeps an ended run
  nobody opened for seven days (20 at most), and adds `markRunSeen(id)`, `dismissRun(id)` and `dismissFinished()`. Each
  updates the cached list first, so the interface reacts to the tap, and refetches on a failure. `held` is the run on screen: it stays
  in `recent` with `seen: true` so its detail does not vanish the moment it is marked. `TenantRun.seen` is true only for it,
  and the agent chips count `recent` runs that are not `seen` (`summarizeTasks`).
- **A run's note and the conversation.** `POST /api/tenant/inbox` takes the `run` a note comes from. A run's note
  is only written into the run's own conversation: with none (or a deleted one) nothing is saved, the person's devices are told
  their list changed, and the answer is `{ run, conversationId: null, inTasks: true }`; its push opens `/c/new?task=<run>`.
  A post with no `run` falls back to the most recently touched conversation. `api/server/routes/__tests__/tenantRunsSync.spec.js`.

### The keyboard never covers the composer

A browser tab on Android does not resize the layout viewport for the keyboard whatever `interactive-widget=resizes-content` says, so the composer's attach and send buttons can sit under the keyboard. `client/src/hooks/useKeyboardInset.ts`, mounted in `routes/Root.tsx`, follows `window.visualViewport` instead, which is true in every mode: while a text field is focused and the visible part is more than 120 px shorter than the page was before, it sets `--app-height` (the root's height, instead of `100dvh`), `--app-top` (how far the visible part is panned) and `--keyboard-safe-bottom: 0px` on `<html>`, and removes them when the keyboard goes. `.pwa-bottom-inset` (`mobile.css`) reads `--keyboard-safe-bottom` before `env(safe-area-inset-bottom)`, so the gesture bar's inset, which sits under the keyboard, is not counted twice. A desktop, or a phone with no keyboard up, runs on `100dvh` as before. The viewport meta is unchanged: in a browser that does honour `resizes-content` the two agree. ## The right panel slot: browser and tasks in one frame

## The right panel slot: browser and agents in one frame

One slot at the right of the chat holds at most one panel, the browser's or an agent's. The browser panel and the agent panel are two bodies in one
shell. The reasons are in `docs/decisions.md`.

- **`client/src/components/RightPanel/`.** `RightPanelShell.tsx` (the frame: header with title and close, a column that opens by width
  on the left sidebar's easing and duration from `UnifiedSidebar/constants`, a drawer where the chat would drop under 560px, a bottom
  sheet under 768px with a grab handle that drags down to close; the 4px drag handle on the left edge is the sidebar's, mirrored, a
  `separator` with `aria-valuenow`, arrows move 20px (80 with Shift), Home and End go to the ends, a double click resets),
  `RightPanelHost.tsx` (the one reader of `rightPanel`, the deep links and the window events; it keeps the frame mounted while it
  plays its exit, `usePresence.ts`), `RightPanelContext.tsx` (how the open panel sits, and each panel's width, kept per panel in
  `localStorage` as `rightPanel:width:<panel>`), `rightPanelModel.ts` (pure: widths, bounds, the deep-link parser),
  `rightPanelBus.ts` (`openRightPanel`, `openBrowserControl(profile)`), `PanelSkeleton.tsx`, `useExitingItems.ts` (a row that left the
  list stays for its collapse) and `useDeepLinkRedirect.ts`.
- **One panel at a time** is one Recoil atom, `store.rightPanel` (`'browser' | 'tasks' | null`, `store/rightPanel.ts`); opening one
  closes the other by construction. The browser column is remembered open on a desktop wide enough for it (the `browserPanelExpanded`
  key the browser panel always used, which `store.browserPanelOpen` held and is gone), and not remembered into a window that cannot
  hold it; the agent panel is never remembered.
- **Every way in is at the right.** The header's toggle (`BrowserPanelToggle.tsx`, the last child of the header's right group: a
  globe icon on every layout, the label on a desktop, a live dot and the tab count while the panel is open, a tooltip,
  `aria-expanded` and `aria-controls`) and the composer's agent chips (`Chat/Agents/AgentChips.tsx`).
- **Deep links** (read once by the host, then dropped from the address with `replace`): `?browser=<profile>` opens the browser panel on
  a profile by its mount name or its host name, `&control=1` also on its screen view, `&ask=<gate>` on that question; `?ask=<gate>`
  alone is a question that belongs to no profile and opens the tasks panel; `?task=<run>` opens the tasks panel on that run. On a
  route with no chat beside it (a page, the settings) `useDeepLinkRedirect` carries the link to `/c/new`, in `routes/Root.tsx`.
- **The agent panel** is `Chat/Agents/AgentPanel.tsx` (the `tasks` panel id): it picks the run among this conversation's agents and mounts its transcript, with sections and states described under "Coding agents in their conversation".
- **A merge of upstream must keep** the `RightPanelProvider` and `RightPanelHost` lines in `Presentation.tsx`, the toggle in
  `Header.tsx`, the `useDeepLinkRedirect` line in `Root.tsx` and the `rightPanel` entry in `store/index.ts`.
- **Tests.** `RightPanel/__tests__/` (the model: bounds, persisted width, deep-link parsing; the shell: open and close, one panel at
  a time, the handle by keyboard and pointer, the sheet's drag, Escape), `BrowserPanel/__tests__/` and
  `Chat/Agents/__tests__/`.

## Answering a run from the head, and a live run list

Tenant-only files; no upstream file is touched beyond the one inbox hook below.

- **The list is reactive.** `useTenantRunAnchorId` subscribes to the messages cache (`useSyncExternalStore`, the snapshot is the earliest run-bearing message id, a primitive). `useTenantRunsIndex` polls every 3 s while any run is going or waiting and every 10 s otherwise, and is invalidated by every inbox event and by a finished `dispatch` tool call in any conversation (`useTenantRunsSync`, mounted in `useTenantInbox`).
- **`client/src/hooks/useTenantRuns.ts`** is the data layer and draws nothing: `useTenantRuns()` (live, waiting
  and recent runs with status, `waitingOn` `{ question, options, kind, questionId, gate }`, report, conversation id and
  times) and `useTenantRunActions()` (`answer`, `resolveGate`, `openGateLink`, each rejecting with a
  `TenantRunActionError` whose `code` the client maps to a locale key; an idempotency key is kept per tap until it
  succeeds).
- **Routes (`api/server/routes/tenantRuns.js`).** `POST /api/tenant/runs/:id/answer` (an option by position or free
  text, `questionId`, idempotency key), `POST .../gate/:gateId` (an option by position) and `POST .../gate/:gateId/link`,
  all behind `requireJwtAuth`; none is behind a switch. `GET /api/tenant/runs` marks
  `waitingOn.gate.headResolvable`. Three reads of a conversation's agents and a run's
  transcript: `GET /api/tenant/runs?conversationId=`, `GET /api/tenant/runs/counts` and
  `GET /api/tenant/runs/:id/events?cursor=&limit=`, through `head_list_runs`, `head_run_counts` and `head_run_events`
  (`docs/servers/dispatch.md`, "A conversation's agents"); specs in `tenantRuns.spec.js` and `tenantMultiUserRoutes.spec.js`.
  The transcript view of one agent is `client/src/components/Chat/Agents/RunTranscript.tsx` (`{ runId, run }`): it pages `/events`
  forward, follows the run's SSE stream for the live tail, and folds the rows by the rules in `transcriptModel.ts` (`docs/decisions.md`).
- **Two clients.** `TenantDispatchClient.js` now speaks to dispatch's `/head` surface (`DISPATCH_HEAD_URL`, default
  `http://127.0.0.1:8319/head`; it replaces the unset `DISPATCH_MCP_URL`) with `head_list_runs`, `head_run_output` and
  `head_answer_run`, which the model's `/mcp` does not list. `TenantEscalationClient.js` calls the escalation service's
  `/head/gate` and `/head/gate/link` with `BROWSER_GATE_KEY` (`x-browser-gate-key`), at the origin of `BROWSER_GATE_URL`.
- **Authorization is the signed-in session.** Each client call is signed for the person (`docs/head/users-and-roles.md`), and a run that is not the caller's is not found.
- Tests: `api/server/routes/__tests__/tenantRuns.spec.js` (auth, validation, idempotency, status mapping) and
  `client/src/hooks/__tests__/useTenantRuns.spec.tsx` (the anchor heals when the cache fills late, grouping, the sync, the
  actions). `docs/servers/dispatch.md`, "Answering a worker from the head", has the whole account.

## The question cards: a push opens the app, a password in one step

- **Routes (`api/server/routes/tenantAsks.js`, `TenantEscalationClient.js`).** `GET /api/tenant/asks` lists the signed-in
  person's open questions; `POST /api/tenant/asks/:gateId/secret` (`{ value }`), `.../cancel` and `.../answer`
  (`{ optionIndex | text, idempotencyKey }`) answer one. All behind `requireJwtAuth` (a bearer token a page on another site
  cannot send) and `requireIdentity('escalation')`, and each calls the escalation service's `/head/asks`, `/head/ask/*` with
  `BROWSER_GATE_KEY` and the signed identity. No handler logs a body: a password rides in the body of the `secret` route
  and `tenantAsks.spec.js` pins that it is in no log line and no response. `/api/config` carries `escalationEnabled`
  (`TENANT_ESCALATION_ENABLED`, `features.escalation`); without it the client never polls.
- **Client (`components/Chat/Asks`, `hooks/useTenantAsks.ts`).** `AskStack` draws the cards of one surface (`scope`: a
  profile, `'unscoped'`, `'passwords'`, `'all'`), `SecretAsk` the password card (the value lives in the input's DOM node,
  never in state), `GateAsk` a gate's. The chat's browser card shows the password cards while its browser works; the
  browser and tasks panels mount `AskStack` too (`?browser=<profile>&ask=<gate>`, `?ask=<gate>`).
- **The service worker (`sw/tenant-push.js`)** opens or focuses a window of its own scope on the push's `path` and refuses any other target (`tenantPushWorker.spec.ts`). With the app already open the tap does not trust one step of getting there: it raises the window without letting that gate the rest, asks the page to open the path itself (`LC_OPEN_PATH`, answered `LC_OPEN_PATH_ACK`; `hooks/useNotificationOpen.ts`, mounted in `Root.tsx`: the router when the page is already on that chat, so `RightPanelHost` reads `?browser=&control=1` with no reload, a load of the address otherwise), navigates a page that did not answer within two seconds, and opens the address in a window when the navigation is refused or does not finish in three.
