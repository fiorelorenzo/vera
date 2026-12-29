# The message channel and notifications

## What a notification says

A notification leaves when the person has to act, when something they asked for is ready, or when something of theirs broke. It never confirms what they just did. Its title says what it is about, in at most 40 characters; its text is one fact, in at most 90; neither has a greeting, the product speaking about itself, "tap to", a card id, an address or a command.

Every kind is built in one place, `src/services/notify/notifications.mjs`, from facts and in the tenant's language (`chatStrings(locale).notify`), and `notification` there cuts both to their limits. A sender hands `say` those two words as `notification`, and the message written into the chat stays as long as it has to be; with `write: false` nothing is written: the push goes to the same chat under the same tag, routed by presence like any other, and the person's open pages are sent a `notice` on the inbox stream that only toasts it (a scheduled chat that succeeded, whose answer is already there); a push that is handed none (a note another service writes) is cut to the same limits.

Not pushed, because nothing is asked: a handoff closed by an answer, an expired browser check nobody waits on, a fault that is over (the notification of the fault is taken down instead), a connector whose tools changed (marked in Settings), a usage limit below the last threshold, a watch's first failed read, a scheduled run that answered with nothing to read, a card Vera Code filed (a person may ask for the day's titles once a day), a connected machine's progress, and a corrected artifact.

## A chat waiting for an answer

Any question a chat pauses on reaches the person's phone: a tool approval, a subagent's included, and a question the voice asked (LOR-1612). `AgentClient.exposePendingApproval` reports the pause to the escalation service (`api/server/services/chatPauseNotify.js`, `POST /chat-pause/asked`, the head's key and the person's signed identity), which pushes once per pause with the tag `browser-ask-<tool use>` and the conversation's own path (`src/services/escalation/chat-pause-route.mjs`), so a tap opens the card. A pause over a browser call the browser gate already asked about is not pushed again, and a scheduled run's first pause is announced by its own notifier (a pause after an answer is pushed here). The resume route reports the answer (`/chat-pause/answered`) and the push closes on every device. The presence rules below apply: with the app closed the push goes at once. A pause that is stopped or expires leaves its push, which opens the chat.

## A reply that ended

A turn that ends while the person is not looking at Vera is pushed (LOR-1861): the chat's title and the first line of the answer, or, for a turn that stopped on an error, that it stopped. The head reports the end of a turn (`api/server/services/tenantReplyNotify.js`, called by the request and resume controllers, `POST /chat-reply/ended`, the head's key and the person's signed identity) and the escalation service words and sends it (`src/services/escalation/chat-reply-route.mjs`), so it arrives with the app closed. It uses the chat's own tag, `chat-<conversation>` (one notification per chat, the next replaces it, opening the chat closes it), and the presence routing below. The first line is read by the same function as a scheduled run's result (`src/services/routine-notify/result-line.mjs`): the text after the answer's last step. A title is cut at 40 characters and the line at 90 (`src/services/notify/notifications.mjs`).

Not told this way: a turn paused on a question (its own push, above), a turn the person stopped, a scheduled run (the routine notifier's), a turn that handed the chat's screen to the person and ends with it still theirs (the handoff's push, unless the turn broke), and a child conversation of an agent event. A turn cut off by a head restart and settled by recovery is not reported either.

A temporary chat puts neither its words nor a title made from them in a notification: the head sends neither, and the push says "Temporary chat" and that the reply is ready, or that it was interrupted.

Presence is per device and not per chat, and a device counts as looking only while its page is focused and was touched in the last minute. A desktop where an answer is being read without a touch for a minute therefore counts as away, and every device is pushed at once. The head also tells the open pages (`reply` on the inbox stream): the page showing that chat, visible, focused and touched in the last minute, reports it seen (an untouched one waits for the next touch), which keeps a held-back phone push from being sent and closes one already delivered, so a phone can buzz for an answer that was being read and lose the notification at the next touch. A device that takes pushes gets no second notification from the page (`useReplyAlerts`).

A head with no key to the escalation service reports nothing. A device with a push subscription then gets no notification for a reply at all: the server sends none, and the page leaves it to the server.

## A connected service whose sign-in ended

The first time a connected service refuses because the person's sign-in to it has ended, they get one notification, the service's name and "It needs a new sign-in", which opens their connections (LOR-1862). No other follows until it has worked again, which takes it down. What was told is kept by the escalation service (`connection-route.mjs`, `sign-ins.json`), so a restart tells nobody twice.

Two things say a sign-in ended (`api/server/services/tenantSignInNotify.js`): the head's own OAuth storage, when the provider refuses the refresh or an expired token has nothing to be renewed with (`MCPTokenStorage.onAuthorizationChange`), and a Google account's server, whose refusal opens its answer. A server or a network that does not answer is neither. A service signed in with a key of the installation is not told this way: the installation's own check covers it.

## The out-of-band message channel

The channel is four files plus one line in each of five upstream ones:

- `api/server/routes/tenant.js`, `POST /api/tenant/inbox` writes a message into a conversation as Vera. The bearer token is checked in constant time against a `tokens -> userId` map (`TENANT_INBOX_TOKENS`, rendered from `tenant.inbox.senders`: the fork's own `docs/self-host/tenants.md` names the mechanism), one row per sender rather than the single fixed token/user pair this route used to carry, so a deployment with several senders (a client tenant) tells them apart. `GET /api/tenant/inbox/stream` is the SSE fan-out to every open tab, and `/api/tenant/push/{key,subscribe}` records a browser's Web Push subscription. The routes `/api/tenant/notifications/{seen,handled}`, which leave a close request for the host. `POST /api/tenant/resume` is also served, with the same sender token: it starts a conversation's next turn when the person hands a browser back (a `continue` delivery of the agent trigger service, `api/server/services/tenantResume.js`), and the stream's `resume` event tells the open tabs to listen for the run (`docs/develop/servers/browser.md`, "Confirming a browser action in the chat"); `MessageRender` (`packages/chat/src/components/messages/MessageRender.tsx`) draws that turn's input as a system line through the host's `renderBrowserReturned` (`Providers/hostSlots.tsx`, `Content/BrowserReturned.tsx`). `api/server/services/tenantInboxTurn.js`).** The route picks the thread's leaf as the new message's parent, and during a turn the leaf is the person's own message, because the answer is saved when the turn ends: a service's note posted from inside the turn that started it (the first one was a coding task's "task started", since removed) was saved 8 and 15 seconds before Vera's answer with the same parent, so the answer showed "2 / 2" and the announcement hid behind "1 / 2". Now the route looks up the conversation's generation job (its stream id is the conversation id): a job of the same user that is `running` or `requires_action` whose response message is not stored yet holds the post. The sender is answered at once with `202 { messageId, conversationId, deferred: true }`, the id the message will have (the turn can be waiting on the very call that posted, so the route never waits in the request), and the message is written once the answer is saved, plus one second for the open tab, whose own final handler rewrites its copy of the thread from the stream's last event. Posts of one conversation also run one after the other, so two held together follow one another instead of becoming siblings. A turn that never saves its answer releases the post after 30 minutes, under the leaf it finds; a job lookup that fails holds nothing. The held post is memory: an api restart in between loses the line (the push the sender sent for it already reached the phone). Tests: `routes/__tests__/tenantInboxTurn.spec.js`, `services/__tests__/tenantInboxTurn.spec.js`.
- `client/src/hooks/useTenantInbox.ts`, renders it live, toasts it (from the sender's
  plain-text `preview`, never raw markdown) when it lands in another thread, registers the push
  subscription, and posts the page's presence (`POST /api/tenant/presence`, focused and touched
  in the last minute) so the sender knows which device the person is looking at. It also reports the
  conversation on screen (`POST /api/tenant/notifications/seen`) so its notifications close
  on every device.
- `client/sw/tenant-push.js`, the service worker half: the one system notification the chat
  raises, always shown under the sender's `tag`, and focuses or opens the right conversation on
  click. A push carrying a `url` (a gate's one-time
  decision link from the escalation service) opens that link in a window of its own
  instead and stays on screen until handled. A `{ type: "close" }` push closes what it names; a
  click reports its tag to `POST /api/tenant/notifications/handled` (below).
- `client/src/hooks/useNotificationOpen.ts`, the page's half of a tap while the app is open: the worker asks
  the page to open the push's path and the page answers, on the route it is on through the router, on another by loading
  the address (details under "The question cards" below).
- Registered in `api/server/routes/index.js`, mounted in `api/server/index.js`, called in
  `client/src/routes/Root.tsx`, emitted and excluded from the precache in
  `client/vite.config.ts`. Each line carries a `TENANT-ONLY` comment, so a patch for upstream can be checked for leftovers.

### Notifications: who is told, and when

A device that takes pushes gets no system notification from the page. The host sender
(`src/services/notify/push-routing.mjs`) reads `presence.json`, written by the api container
next to `subscriptions.json`, and decides per message:

| state at send time | what happens |
|---|---|
| a device is active (focused, touched within 75s) and it is the phone | nothing is pushed anywhere; the page shows it |
| a desktop is active | nothing now; the phone is pushed after 2 minutes (`PUSH_MOBILE_DELAY_MS`) only if nobody is active by then |
| nobody is active | every subscribed device is pushed at once |

A presence record ages out on its own, so a killed tab cannot keep the phone silent, and with
no presence data at all every device is pushed (the behaviour before this existed). The delayed
wave runs in a detached copy of `librechat-say.mjs --escalate`, so a short-lived CLI caller can
exit. Pushes go out with `Urgency: high`: with `normal`, an Android phone in Doze holds the push
until its next maintenance window. Every push ends in `showNotification` because iOS revokes a
subscription after a few silent pushes. The push payload and the toast carry `plainPreview`
(`src/render/chat-strings.mjs`) of the message, so markdown never reaches either. Each
`say` logs one `[push]` line with the plan and the counts.

**The VAPID private key never enters the container.** The api process runs third-party MCP
servers and a browser, so it only records subscriptions into `/app/tenant-push`
(bind-mounted from `~/.local/state/librechat-push`); the host's `librechat-say.mjs`
(`src/services/notify/librechat-say.mjs`; it speaks
this route's own protocol, not a corpus-shared concern) reads that file and signs and sends
through `src/services/notify/web-push.mjs`, with the key pair in
`librechat-vapid.json` in Vera's config home (`~/.config/vera`, 0600). A `410`/`404` from the push service drops
the subscription from the file, which is what keeps it from becoming a list of failures.

`web-push.mjs` implements RFC 8291 and RFC 8292 on `node:crypto` rather than pulling the
`web-push` package, because it is one call from one caller and Node has every primitive. Its output is checked by decrypting a send exactly as a browser does (shared
secret, `WebPush: info` context, `aes128gcm` header block, `0x02` record delimiter) and by
checking the ES256 VAPID signature against the public half.

**What the person has to do once, per browser**: open the chat and allow notifications. The hook arms
that prompt on their first click after a message arrives, so it appears with a reason rather than
on load, and subscribes as soon as the permission is granted.

**Why not `POST /api/agents/v1/events`**, which is upstream's own asynchronous entry point: that
endpoint exists to make the agent *do* work, and it spends a model call writing its own words.
Here the words already exist (a service's note, a watch's alert) and have to arrive verbatim, at
no cost. It is a write plus a fan-out, not a generation.

**Why the client had to change at all.** Upstream tells a tab about work it did not start only through `/api/agents/chat/active`, and that poll switches itself off while nothing is listed (`getActiveJobsRefetchInterval` returns `false` once the grace window passes). So there is no server-only way to make an open tab notice this.

### Closing a notification once it is handled, on every device

Slack's other rule: a notification handled on one device is gone from the rest. It needed three
things the channel did not have, all in the commit that carries the push.

**Every push has a name.** `tag` is set by every sender and is the only handle the host keeps on a
notification once it has left (`src/shared/push-tags.mjs`, thrown on by `pushToSubscribers` and
`pushToEveryDevice` when it is missing):

| Push | `tag` | Sent by |
|---|---|---|
| a chat message (`say`, routines, a handoff nobody answered) | `chat-<conversationId>`: one per conversation, the newest replaces the older | `librechat-say.mjs` |
| a reply that ended | `chat-<conversationId>` | `chat-reply-route.mjs` |
| a connected service whose sign-in ended | `connection-<server>` | `connection-route.mjs` |
| a note that names no conversation (a watch, a handoff with no chat, a schedule switched off) | `note-<id>`: one each | `librechat-say.mjs` |
| a gate's decision link | `gate-<gateId>` | `gate-delivery.mjs` (it returns the tag; `server.mjs` keeps it in `postedGates`) |
| a browser action waiting for the person's yes in the chat | `browser-ask-<toolUseId>` | `browser-gate-route.mjs` |

The payload also carries `at`, the sender's clock, which the worker sets as the notification's
`timestamp`. The worker shows a push under its tag, so a newer push replaces an older one on the
device, and its fallback (a sender that sent none) is `chat-<conversationId>`, the host's name for it.

**Three things close one.** A `{ type: "close", tags, conversationId?, at }` push goes to **every**
subscription, never routed by presence (the device the person is looking at may have shown it too, and a close
is invisible), except the device that reported a click, which closed its own notification first:

1. *A notification is clicked.* The worker closes it, then `POST /api/tenant/notifications/handled`
   with `{ endpoint, tag, conversationId }`. A worker has no JWT, so the subscription's own endpoint
   is the credential: the route compares it in constant time with every stored subscription, answers
   `403` for one it does not hold, and rate-limits (20 a minute per device, 200 for all known ones, and
   30 a minute for guesses, on a bucket of their own so a flood cannot take a real click's place). A
   gate's tag is accepted and ignored: its link has to stay on the other devices until the question is
   answered. A click on anything with a conversation also counts as that conversation seen.
2. *The conversation is on screen.* `useTenantInbox.ts` posts `POST /api/tenant/notifications/seen`
   (JWT) with the open conversation when the tab is visible and focused and was touched in the last minute
   (an untouched page reports at its next touch): when the page comes back into
   view, when the route changes to a conversation, and, forced, when a message lands in the open one.
   Debounced 1.5 s; a repeat for the same conversation inside 15 s is not sent. The close names the
   conversation's chat tag, and the worker also closes the conversation's browser
   questions (their `data.conversationId`), but never a gate's link.
3. *A question is answered.* A gate on the decision page (or in the head):
   `src/services/escalation/server.mjs` closes `gate-<id>` when `decideGate` resolves and again from the
   poll for every pushed gate that is no longer pending (`gate-close.mjs`, once per gate, `closedAt` in
   the state). A browser question: `chatDecision` in `browser-gate-route.mjs` closes
   `browser-ask-<toolUseId>` the moment the card's answer is recorded.

**The VAPID key still never enters the container.** The two routes only write a request file into
`close-requests/` beside `subscriptions.json` (same temp-and-rename as the other files). Only
`*.json` counts towards the limit of 100 waiting; past it both routes answer `503` and log, since the
host has stopped draining and a `204` would say the close was queued. The escalation service drains
it every 2 seconds, one drain at a time (`drainClosures`). Nothing in the directory is trusted: the api
process runs third-party MCP servers and can write there. A file is read only if `lstat` says it is a
regular file of at most 4 KB (a FIFO would stall the service's event loop, a symlink or a huge file
would read something that is not a request); anything else, and every file that is neither a `.json`
request nor a `.tmp` younger than a minute, is removed unread. Each request is deleted before it is
acted on, one older than 10 minutes is dropped, at most 20 are taken per pass, and a file can only name
chat tags and a conversation: `gate-*` and `browser-ask-*` tags are stripped, because those are closed
in-process by the escalation service when the question is answered, never on a container's word. It
sends the close with `closeNotifications`. Only the escalation service drains: a tenant that runs the
head without it has the tags and the replacement, not the cross-device close. `/seen` does not check
the conversation against the signed-in user (one account owns every subscription here); a deployment
with several users has to add that.

**Why a close is not sent every time, and not to every device.** Two records beside the others, both
host-written. `sent-tags/<tag>.json` is one file per tag pushed and not yet closed, with the endpoints
that took the push (`{ at, conversationId, endpoints }`, seven days, 500 at most). A close is sent only
when something it names is there, only to the devices that took that tag (a phone the push was held
back from, or that refused it, is not sent one), and then clears the entry, so looking at the desktop
chat ten times sends one close, not ten. A second push under a tag, the delayed wave included, adds
its devices and never replaces a newer entry's time. It is one file per tag because the writers (the
escalation service, routine-notify, watch-mcp, the detached delayed waves) share
no lock, and one shared file lost a writer's entry. No close is sent to a device the record does not
name, a gate's included: a lost entry leaves a stale notification, which its tap answers, and never wakes a phone for nothing. `closed-tags.json` holds the close times the
delayed second wave reads (capped at 500, never dated after the host's clock): `escalate` skips a
held-back phone push when its tag or conversation was closed after the job was scheduled; a missed
write only lets a wave go out. A close newer than a notification never takes it down: the worker
leaves any whose `timestamp` is later than the close's `at`, so a close that arrives late spares the
message that came after it. The host's own `at` is on both sides, so clock skew between devices does
not matter.

**What Chrome does with a push that shows nothing, and the cost.** After the push event, Chromium counts the notifications of the site that are visible (`push_messaging_notification_manager.cc`). If there is none, and none of the site's tabs is visible, it spends silent-push budget (a fully engaged site earns about six silent pushes a day, two each) and, with none left, draws its own "this site has been updated in the background" notification, which is closed again by the next real one. A placeholder that is shown and closed inside the push does not help: it is the visible count after the event that is read, and the source says hiding a notification is deliberately not counted. So the close shows nothing, and **the residual risk is that a close taking down the last notification on a phone whose chat is not open can leave that generic notice**. The ledger above is what keeps that to a close that had something to close; the reporting device is spared; a device that shows another notification, or has the chat open and visible, is never affected. WebKit is the opposite rule (it revokes a subscription after pushes that show nothing), so on it the worker shows a silent placeholder and closes it at once (`isWebKit`; no device was in the loop to see it).

**Not covered.** A device that is offline when the close is sent keeps its notification (the push
service holds a close for the TTL, 10 minutes, and no longer). A notification pushed before this
shipped has no ledger entry and is not closed by a conversation or a tag. A device whose worker
has not updated yet (`sw-tenant-push.js` is served `no-store`, so a phone gets it on its next load
of the app) ignores a close and reports no click.

### Several users: whose devices a push reaches

Describes the host side (the head's half is the next section). With several users (`docs/administer/multi-user.md`) the push
state stays the same three flat files (`subscriptions.json`, `presence.json`, `close-requests/`), and every reader here
narrows them to one recipient: `pushToSubscribers`, `pushToEveryDevice`, the delayed second wave (`escalate`) and
`closeNotifications` in `src/services/notify/librechat-say.mjs` take a `userId` and keep only the subscription entries
and presence entries stamped with it. An entry with no `userId` is nobody's (those an earlier release left are given to
the owner as the escalation service starts), and a push that names nobody reaches nobody: it is logged by its tag. A push is never a broadcast: a push for one user reaches no
other user's device, however the presence of the other user looks, and the delayed wave, the sent-tags ledger and a
close stay inside the recipient too. `say` posts through the recipient's own `inbox.senders` entry (its token file
resolved like the render does) and refuses, naming the user, when the recipient has none; it never falls back to another
user's token. A close request file may carry `userId` (a short id of letters, digits and `._:@-`); one that names it only
reaches that user's devices and only claims that user's ledger entries, and one without it is limited to the devices the
ledger says took the push.
