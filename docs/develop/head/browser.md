# The browser card and panel

## The browser card: one live card per Chrome profile

The browser shim keeps one picture after each page-changing call of every browser mount and adds one `frame: <id>` line to that call's result (`docs/develop/servers/browser.md`, "A picture of each page the agent changed", which is also the privacy account). One commit (`08f0eae9d`) replaces the per-call card with the live card, answers the question in it and tells the guard before the run resumes; the fixes an independent review asked for (the composer notice, a navigation asked without a site, untitled tabs, idle renders, the resume wiring test, the band's accessible names and focus) are part of it. A second commit (`247989cf4`) draws a call the browser guard held as a failed step that moved the profile nowhere: the shim's refusal is stored as an ordinary completed result, because the MCP `isError` flag does not survive into the head, so the card reads the shim's two refusal openings (`Not run yet: the browser guard holds`, `Refused by the browser guard:`). It also gave a no its own reason for the model ("The person answered no to this action in the chat..."): without one the SDK hands the model the question's text, and the model reported the action as still waiting for a yes. A step that did not simply run (failed, waiting, answered no) says so in words after its site, not by its mark alone. The SDK stores a call it did not run as "Blocked: <reason>"; the card reads that as a step that did not run, and as the person's no when the reason begins with the server's own wording, so a reload still says so. The frame line may end ` page: <n>` (the shim writes the page a call acted on, `docs/develop/servers/browser.md`); a frame without it belongs to the tab of the call that took it, and a message of the older shim keeps its one picture and one list. A step carries the tab it acted on (the call's `pageId`, the tab a `select_page` switches to, the one a `new_page` opens), pictures are kept four per tab and forty in all (the shim's store now keeps forty), and a picture of one tab is never drawn under another's chip while it loads. The route is unchanged. Tests: `browserSessions.test.ts` (per-tab frames and steps, the default tab, the derived tabs) and `BrowserSessionCard.test.tsx` (selection, keyboard, history, Italian, an older shim's message).

- **The route.** `GET /api/browser-frames/:id` (`routes/browserFrames.js`, `services/browserFrames.js`), behind
  `requireJwtAuth`, mounted in `api/server/index.js` and `routes/index.js`. The id is checked against `^[0-9a-f]{32}$` before a
  path is built from it. The one file read is `<BROWSER_FRAME_DIR or /tmp/vera-browser-frames>/<id>.jpg|png`, opened with
  `O_NOFOLLOW` and refused unless: the directory is a real directory this process owns and no one else can open (0700), the
  file is a regular file this process owns with no group or other bits, between 1 byte and 2 MiB, no older than 15 minutes
  (an older one is unlinked on the way out), a JPEG or a PNG **by its first bytes**, and named with the extension its bytes
  have. Everything else, whatever the reason, is the same bare `404 {"code":"FRAME_NOT_FOUND"}`, so the route says nothing about
  which frames exist. The answer is `no-store`, `nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`,
  `Cross-Origin-Resource-Policy: same-origin`, and carries `X-Frame-Expires-At` (the file's modification time plus 15 minutes),
  which is how the card states the real lifetime. Only `GET` is registered, and a spec fails if another verb is.
- **Who can fetch it.** Any signed-in session of the head that has the id. The id is 128 random bits and appears only in the
  result of the call it belongs to, so it is as reachable as that conversation; this head serves one person, and a head with
  several unrelated people would need a frame bound to a conversation, which this does not do.
- **The model.** `ToolResultCards/browserSessions.ts`: `browserSessions(content, {isSubmitting, pendingRequests})` returns one session per
  browser mount in the message, in the order each was first used. A browser mount is an MCP server named `browser` or starting
  with `browser-` (`browser`, `browser-acme`, `browser-studio`; `browserless` is not one), read from the
  call's `mcpServerName` or the `_mcp_<server>` suffix of its tool name. Per session: the **steps** (every call, reads included: the tool, a verb
  id, a status `done|running|failed|waiting|answered-no`, and the host it acted on, which is where a navigation was sent, else the
  tab the call's own result selects or the `pageId` it names, else the page the profile was last known to be on (a navigation to an address that yields no http(s) host names no site, and the site
  the profile is on is then unknown until a result lists the tabs); never a path, a query,
  credentials or a typed value), the **tabs** of the newest `## Pages` list a result of the server holds (last `## Pages` line of the
  result, as the shim reads it; `<n>: <title> (<url>) [selected]`, `<n>: <url>`, `<n>: about:blank`; a title is cut at 80
  characters, and a title that is only the address, the address without its scheme, a full address, or the host followed by a path, query or
  fragment is no title, because Chrome names an untitled page by its address and the chip shows the host), the **frames** (`frame: <32 hex>` as the last line of a call that succeeded, newest first, eight at most), the
  **asks** and `running`. A result is parsed once per call object (a `WeakMap`), so a streamed delta does not re-read old results.
  The state pill is `waiting` while an ask is open, else `working` while a call runs or the message is the one streaming, else
  `finished`. Nothing is stored: the card is recomputed from `message.content` on every render, so it is live with no new SSE event.
- **Anchoring.** `ContentParts` wraps the message in `BrowserSessionsProvider` (`ToolResultCards/BrowserSessions.tsx`), which publishes the
  sessions in a context; a session's anchor is the id of its first call. `ActivityPhaseGroup` (given `browserAnchorIds` for its
  segment), `ToolCallGroup` (the ids of its parts) and a lone `ToolCall` (its own id) render `BrowserSessionCards` for the sessions
  anchored in a call they hold, and **only when they hold a browser call** (`browserCallIds`; a lone `ToolCall` checks its tool name), so a
  message with no browser call never reads the context per streamed delta and the provider keeps one value while a message has no
  browser session, outside their fold and only when no group or phase above has already done it (the
  `ToolResultCardsHoistedContext` the Linear, calendar and Stripe cards use), so a profile has exactly one card per message
  wherever its calls are grouped or phased, the card sits where the profile was first used, and it follows its anchor call when
  that call joins a group. A card is wrapped in `CardErrorBoundary`. A message that is not the latest never reads as streaming.
- "N actions · M tabs open"; the pill), the question band, one row of tab chips (title, else host, else "Blank tab"; the selected one with `border-border-xheavy`), the picture with "host · temporary copy until 14:47" (the time from the route's `X-Frame-Expires-At`), the last three steps and "Show all N actions". Named tokens only, no raw hex or px, the running mark does not spin under `prefers-reduced-motion`.
- **The picture.** `useBrowserFrame(candidates)` tries the session's frames newest first and takes the first that loads (session
  fetch `request.getResponse`, `arraybuffer`, `image/jpeg` or `image/png` only, not past its expiry): a 404, a network error, a wrong
  type, an expired copy or a picture that does not decode (`onError`) gives way to the frame before it. While a newer picture loads
  the one on screen stays, and its object URL is revoked when it is replaced or the card goes. With none that loads there is no picture
  and no placeholder (a withheld frame is the guard working); the steps and tabs still show. Fetched pictures are kept by id (24)
  so that a card that remounts when its anchor call joins a group does not blank and refetch.
- **Answering in the card.** A pending `tool_approval` action is read from `pendingApprovalActionFamily` (the one `ChatView` and the
  composer already use). The band of a call shows when the action has a request for it: the lead is composed from the tool and the host
  (`com_ui_browser_ask_<tool>`, the host of a navigation's target or of the selected tab, "this site" when unknown), the request's
  `description` (the guard's reason) is shown as written, and the buttons are the tool's own yes (`com_ui_browser_yes_<tool>`, the
  wording of `src/render/chat-strings.mjs` `confirmActions`) and "No, leave it", on `variant="submit"` and an outlined
  `text-text-destructive`. A click records one decision for that `tool_call_id` in the `ApprovalContext` (`setDecision`) and, when
  `isReady(actionId)` (every request of the action decided), calls the same `submitToolApproval` the review panel uses, so the answer
  that completes the batch sends one submit with every decision. An answer can be changed until the batch is sent; while it is
  sending both buttons are disabled; a 409 or an error shows the head's own "expired" or "could not send" line.
- **All-browser or mixed.** `isAllBrowserAction(payload)`: every `action_request` is a call of a browser mount (`browser` or `browser-*`,
  from the tool name) and its `review_configs` entry allows both `approve` and `reject`. When it holds, the bands carry the buttons and
  each mounted card **claims** the calls of its bands in `browserBandIdsFamily` (a layout effect, so the default UI is not drawn for a
  frame), released when the card unmounts. The default UI then stands down for exactly the claimed calls: `ThreadToolApproval`
  (`Part.tsx`) draws nothing for a claimed call, and the composer's `PendingToolApprovalPanel`, its button and the overlay room it
  reserves draw nothing when **every** request of the action is claimed (`isActionOwnedByCards`). When the action also holds another
  tool, or a config withholds the yes or the no, nothing is claimed: the default UI keeps everything and the band shows the question, the
  reason and one line pointing to the panel instead of buttons. A call no mounted card holds (a card that threw, a call inside a
  subagent) keeps the default UI too, so an action is never left with nobody able to answer it. While the card holds the action the
  composer is not empty: `PendingToolApprovalButton` draws one button, "Waiting for your yes in the browser" (`status-warning` tokens), in the
  toolbar slot of the review button; it scrolls the first band it finds (`[data-browser-band=<tool_call_id>]`) to the middle with
  `behavior: 'instant'` (never smooth) and focuses its first usable button, and never moves anything by itself, because the card sits at
  the profile's first call, far above the composer in a long turn. The default UI shows the arguments and
  the band does not (the guard's reason is what it shows), which is deliberate. The question names the site the call goes to: a
  navigation with no http(s) host in its address, a reload, back and forward are asked "May I open a page?", never with the page the profile
  is on. Each band is a `role="group"` named by its own lead (`aria-labelledby`, the buttons `aria-describedby` it); when the answered
  bands go away focus moves to the card's state pill (`tabIndex=-1`) if it was lost or inside the card.
- **Declined shows as declined for the session.** The decline a person gave is kept in `browserAnswersFamily` (memory only) and laid over
  the step once the call settles ("You said no"); the SDK's rejection text is the guard's own reason, so it cannot be told from a failure
  by the result, and after a reload a declined call reads as failed.
- **Resume notify.** `api/server/services/browserGateNotify.js`, called from `controllers/agents/resume.js` right after
  `recordApprovalDecisions` and before the run resumes: for every request of a browser mount that has a decision it posts
  `{toolUseId, decision, conversationId, userId}` to `${BROWSER_GATE_URL ?? http://127.0.0.1:8321/browser-gate}/chat-decision` with the
  shared key `BROWSER_GATE_KEY` in `x-browser-gate-key` (approve for approve; reject, edit and respond are a no). The whole batch is bounded at
  two seconds, a failure is logged at warn level and never blocks the resume, and with no key nothing is sent and an error is logged
  (once per resume): the guard refuses the call, which fails closed. The guard binds the approval to that one call; it is not a standing
  permission for the profile (`docs/develop/servers/browser.md`, "Confirming a browser action in the chat").
- **Strings.** 79 keys in `en` and `it`, identical sets: `com_ui_browser_card_*` (header, pill, tabs, picture, steps control, band), `com_ui_browser_step_*` (a sentence per chrome-devtools-mcp tool the mounts expose, with `Used {{0}}` for any other), `com_ui_browser_ask_*` and `com_ui_browser_yes_*` (the eleven gated tools and a default). Counts use the `_one` and `_other` families. Hosts and page titles are data and are not translated.
- **Tests** (fork): the route's two specs are unchanged. New: `ToolResultCards/__tests__/browserSessions.test.ts` (servers and
  anchors, statuses, hosts and the site carried forward, a verb for every tool, tabs, frames, pending asks, answers, the all-browser
  rule), `BrowserSessionCard.test.tsx` (header and pill, titles, tabs, the picture and every fallback, object URLs, steps and "show all",
  every question and yes in both languages, the neutral lead, the band names, the focus move, the right decision for the right `tool_call_id`, a batch over two profiles, the mixed
  fallback, the claim and its release), `__tests__/ContentParts.browserCard.test.tsx` (one card per profile across groups and
  phases, two profiles two cards, a live append, the anchor moving into a group, and no card request from a part that holds no browser call), `ToolApproval.test.tsx` (`ThreadToolApproval`),
  `approval/__tests__/Review.test.tsx` (the panel and its button stand down, the composer notice and what it does), the
  `browser guard notice` block of `controllers/agents/__tests__/resume.spec.js` (the notice runs after the claim with the claimed action and
  the decisions, holds the ACK and the run's rebuild until it settles, does not block when it fails, and is not called for a refused batch
  or a lost claim), and `services/__tests__/browserGateNotify.spec.js`
  (fetch mocked: only browser calls, the mapping, the URL and key header, the two-second bound, no key, a refusal, an HTTP error, a
  body that is not JSON, malformed input; it never throws).
- **A merge of upstream must keep** the mount lines in `api/server/index.js` and `routes/index.js`, the `BrowserSessionsProvider` in `ContentParts`,
  the `BrowserSessionCards` lines in `ActivityPhaseGroup` and `ToolCallGroup`, and in `AppToolResultCards` (`Providers/hostSlots.tsx`) for a single call (and `browserAnchorIds` in `ContentParts`),
  `ThreadToolApproval` in `Part.tsx`, `usePendingToolApproval` and `PendingBrowserApprovalNotice` in `packages/chat/src/components/approval/Review.tsx`, `browserCallIds` in `ContentParts` and `ToolCallGroup`, and the `notifyBrowserDecisions` call after
  `recordApprovalDecisions` in `resume.js`: a dropped one shows as a card that never draws, a second card, a default review panel
  that still shows beside the card, or a guard that never hears the answer, with nothing failing.
- The first render of the card is the integrator's check.
- A page that said "Just a moment... Verify you are human" (a result the result-text detector does not flag) and a turn with the control service saying a handoff was open each produced no frame line, no file and no card; a frame file deleted under a stored message gave a 404 and no card, with the "Ran 2 actions" row intact.

## The browser panel: every profile, live, beside the chat

Tenant-only files, behind `features.browserPanel` (`docs/develop/servers/browser.md`, "The
browser panel"). The host side is `browser-live` service; this section is the head's.

When `TENANT_BROWSER_PANEL=true` the head replaces the per-profile `BrowserSessionCard` with a fixed right-hand browser panel. It is a 400 px
column beside the artifacts slot on a desktop (the artifacts slot is untouched) and a bottom sheet under 768 px, opened by a "Browser" pill in
the chat header that carries a live dot and the number of open tabs. The panel is fed by one authenticated Server-Sent Events stream that
`api/server/routes/tenantBrowser.js` proxies from the host's live service (`TENANT_BROWSER_LIVE_URL`, with `BROWSER_GATE_KEY` as
`x-browser-gate-key`), so the page never talks to the service and never holds its key. The route also proxies a tab's picture (JPEG only,
`no-store`) and starts "take control" through the escalation service's `/head/handoff/request` (`TenantEscalationClient.requestHandoff`: a refusal of the
handoff service answers 409 with its reason, an unreachable escalation service 502). All three routes are behind `requireJwtAuth` and answer 404
unless the flag is on, read per request. `/api/config` carries `browserPanelEnabled`. The stream is opened only while the panel is open and the page
visible (`pictures=1` with it), so a closed panel or a hidden page connects nothing and the host reads no browser for nobody; the header
button therefore has no live count while the panel is closed. A tab the service withholds or denies (the closed list, `docs/develop/servers/browser.md`)
is drawn as its site under the panel's own words ("Pagina riservata"), with its steps likewise, and a profile whose pictures the tenant
switched off says so. The open state is kept in localStorage like the left nav
(`browserPanelExpanded`, `store/settings.ts`). Chips, labels and order come only from the stream's payload, so a tenant with one or
six profiles needs no change here.

In the chat each profile becomes one line per message ("Browser · Personale, 4 passi · mostra", `BrowserSessionLine.tsx`) that opens the
panel on that profile and on the front tab with the host of the session's last page (the session data keeps a host, not a path), else any
tab with that host, else the front tab. A gated click's Yes/No stays in the chat as an approval card and is also drawn in the panel on the
profile that asked; both render the same `QuestionBand` (now exported from `BrowserSessionCard.tsx`), so one answer resolves both. The
panel does not claim the default review UI: only the chat line and the old card hide it, because the band-ownership list cannot count two
owners. With the flag off there is no button, no stream and the old card renders unchanged (the existing card specs are untouched).

**The screen inside the panel.** "Take control" no longer opens a link: `api/server/routes/tenantScreen.js` serves the profile's live
screen over the person's own session. `POST /api/tenant/screen/:profile/ticket` (behind `requireJwtAuth` and `requireIdentity('escalation')`, 404
unless the flag is on) asks the escalation service's `/head/screen/status` and, when the caller's own handoff is open on that profile, mints a
ticket (`services/tenantScreenTickets.js`: 32 random bytes in memory, 20 s, single use, bound to the person and the profile, at most 256). The
page then opens `GET /api/tenant/screen/:profile/ws?ticket=…`, a WebSocket (`ws`; the `upgrade` listener is attached in `server/index.js` and
ignores every other path) that requires an `Origin` equal to the request's `Host`, consumes the ticket, dials the service's `/head/screen/<profile>`
with `x-browser-gate-key` and the person's freshly signed identity (`TenantEscalationClient.openScreenSocket`; `BROWSER_GATE_URL` origin) and
bridges binary frames both ways, closing `4001` when the handoff ended and `4002` when the service refused. `POST /api/tenant/screen/:profile/done`
is "Done". The retired `POST /api/tenant/browser/handoff/end` and the `link` of `POST /api/tenant/browser/handoff` are gone (it answers
`{ granted, deadline }`, and `{ granted, deadline, ticket }` for a body with `withTicket: true`: the ticket the ticket route would issue, so a start is one request; it logs how long the grant took).
`POST /api/tenant/screen/:profile/timing` (session auth and a signable identity like the other routes, 204) takes the page's account of a take-control, as integers in milliseconds from the press (`started`, `grantedMs`, `socketMs`,
`connectedMs`, `frameMs`), and writes the one line `[tenant/screen] <profile> live in <frameMs> ms (...) for user <id>`: the number the card's target is read from. The client is `BrowserPanel/ScreenView.tsx` over `@novnc/novnc` (MPL-2.0, a file-level copyleft that its AGPL/MIT
neighbours may be combined with: the licence allows AGPL-3.0 as a Secondary License). The proxy must pass WebSocket upgrades on
`/api/tenant/screen/*/ws` and keep `Host`. Proved by `__tests__/tenantScreen.spec.js` (real `ws` against a fake escalation service).

**Tests.** `api/server/routes/__tests__/tenantBrowser.spec.js` (36 tests, a fake upstream) and `config.spec.js`; in the client
`BrowserPanel/__tests__`, `useBrowserLive.spec.tsx`, `BrowserSessionLine.test.tsx` and `Presentation.browserPanel.test.tsx`, beside the
existing card, `ContentParts` and `Presentation` specs.

## Calls of one step to a browser run in order

The agents SDK hands a whole tool batch to the host's `on_tool_execute` handler, and `createToolExecuteHandler`
(`packages/api/src/agents/handlers.ts`) ran it with `Promise.all`, so every call of one model step ran at once. For a
browser that is wrong: four click/type calls in one step all landed in the same field, a `navigate_page` and a
`take_snapshot` returned the tree from before the reload, a `new_page` and a `take_snapshot` of the new page found no page.

The pieces: `sequential` in `BaseOptionsSchema` (`packages/data-provider/src/mcp.ts`, also in `omitServerManagedFields`);
`createToolInstance` (`api/server/services/MCP.js`) marks `toolInstance.mcpSequential`; `mapOrderedByKey`
(`packages/api/src/agents/toolOrder.ts`) runs calls that share a key one after another, each waiting for the previous
one to settle, and the rest at once; the handler keys a call by `mcpRawServerName` when its tool is sequential; the
renderer (`src/render/render-librechat.mjs`) sets `sequential: true` on every browser mount.

A merge of upstream must keep: the `mapOrderedByKey` call replacing `Promise.all(toolCalls.map(...))` with its key
function, the `mcpSequential` marker, and the schema field with its `omitServerManagedFields` entry.
