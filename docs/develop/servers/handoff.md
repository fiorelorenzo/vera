# A voice's screen handoff

A voice that reaches a login wall, a 2FA code or a CAPTCHA in its own browser profile hands
that profile's screen to the person. The handoff is a tool of the voice's own browser
mount, not a server of its own: add `--handoff-tools` to that mount's shim flags and the
mount offers two tools, about 1,300 budget tokens, both worth making eager on that voice:

- `request_handoff({ reason, page? })`, with no `profile` argument: the profile is the mount's own
  and nothing the model passes names another. It hands that Chrome profile's screen to the person
  and returns `{ granted, deadline }`.
- `end_handoff`, which closes it when the person writes in chat that they are done.

## Shape

```yaml
servers:
  - name: browser-studio
    transport:
      kind: stdio
      command: node
      args:
        - /app/browser-guard/mcp-shim.mjs
        - --handoff-tools      # this mount hands its own profile's screen over
        - "--"
        - node
        # ...
    identity: studio           # the profile the mount drives, and so the one handed over
    owner: sam@example.com
```

The flag sits before the `--`, among the shim's own switches (`--secret-tools`, `--page-frames`),
and is a switch of no other kind: no `tenant.yaml` key beyond the args. The same word after the
`--` is an argument of the browser server. The tenant must have `features.escalation` (the escalation
service serves the handoff), and the mount's profile (its `identity`, else the name rule:
`browser` is `main`, `browser-<x>` is `x`) must be a lowercase name of letters, digits and hyphens
(up to 32). `loadTenant` refuses the rest.

## How the mount asks

The shim does not reimplement the handoff. The escalation service serves `/handoff/<profile>` next to
`/mcp` (the tools a voice mounts whole) and its `/head/...` routes, with the profile fixed by the URL, and the shim is its
client (`guard/handoff-tools.mjs`). `render-librechat.mjs` gives the mount, in its
environment and never in its argv:

| Variable | Value | Why |
| --- | --- | --- |
| `BROWSER_HANDOFF_URL` | the escalation service's origin plus `/handoff/<the mount's profile>` | which profile, fixed by the head |
| `BROWSER_GATE_KEY` | `${BROWSER_GATE_KEY}` | the head's key, which the mount already carries: the bearer the escalation service takes. No credential is added, and no other server is needed |
| `BROWSER_USER_ID`, `BROWSER_USER_EMAIL` | `{{LIBRECHAT_USER_ID}}`, `{{LIBRECHAT_USER_EMAIL}}` | the signed-in user the head starts this process for |

The shim holds no key: the head signs the person's identity for the escalation service (audience `escalation`) into each handoff call's
`_meta` as `vera/handoff-identity`, which the shim takes out and forwards as `x-vera-identity` ([identity.md](../identity.md)).

A server whose environment carries a per-user placeholder is user-scoped in the head (`docs/develop/head/users-and-roles.md`,
"Several users: identity on MCP calls, roles and the hook context"), so a mount with the flag runs one shim per person who
uses it, the one each person's own handoffs are made through. A mount without the flag is unchanged
and stays one shared process.

Everything that decides who may hand over which profile is the escalation service's (`src/services/escalation/handoff-mcp.mjs`, `handoff-tools.mjs`): the
signed identity is checked against the tenant file, `browser.use` is required, the profile must be
one this person may use (`mayUseProfileNamed`), each profile holds at most one open handoff, the push
goes to the person's devices and `HUMAN_HAS_CONTROL` holds the profile while it is open. The shim
sends `request_handoff` only the `reason`, `steps` and `page` it was given, and the conversation the call came
from; a `profile` or a person in the arguments goes nowhere.

## What it cannot do

No other profile (the owner's own, another client's): the mount has
two extra tools and the URL of one profile. The `chat` voice gets `request_handoff`, `end_handoff` and
`list_browser_profiles` from the `escalation` server (`servers[]`: `streamable-http`, `auth: { kind: none }`, URL `http://127.0.0.1:8321/mcp`; the renderer gives it the head's key and the signed identity) for any profile it may use and does not need the flag; with it its
mount would offer the same two names a second time.

**Moved from `dispatch`.** These three tools used to come from a server named `dispatch`, a service that no longer exists. Their keys are the escalation server's only (`<tool>_mcp_escalation`); the old `<tool>_mcp_dispatch` keys are no longer read as an alias (removed 2026-12-19), so a voice's `eager`, `keep` and `deny` name them under `escalation`. A tenant that declares no `escalation` server keeps its `dispatch` entry, and its handoff tools no longer answer.

## The tools

`request_handoff({ reason, steps?, page? })` hands a logged-in browser profile's screen to the person (a login wall, a 2FA code, a CAPTCHA, a confirmation Vera may not give itself). It is served by `src/services/escalation/handoff.mjs`; the transport is a gate (`kind: handoff`) in the gate store, so it also reaches the person's phone as a web push that opens the browser panel on the profile, and their answer there closes it. The result is `{ granted, deadline }`: there is no link. The screen is shown inside the head, in the browser panel's control mode, over the signed-in session ("The screen is shown inside the head", below). `page` is the http(s) URL the window opens on before the handoff starts (a handoff without it lands on whatever the window last showed, `about:blank` on a fresh profile); it is model-supplied, so anything but `http(s)://` is refused before the lock is taken. The closing line posted into the chat says to write when the voice asked, since the voice has no turn until the person writes. The prompt side of this (call it on a wall) is the tenant's `prompts/surfaces.md`, "Screen handoff".

The `reason` says what site and what is needed in at most 90 characters: it is the notification. What the person is to do goes in `steps`, at most ten lines of 200 characters, which the panel shows under the screen with the reason until they press "I'm done". A longer reason is refused with the limit, for a voice, a browser mount and a connected machine alike.

`end_handoff` closes an open handoff on the voice's word: the person writes in chat that they are done, and the voice calls it before going back to the page. It ends the browser exposure first, and only then marks the record closed (a record that is not open frees the profile, and a new handoff on the same profile must not start while the old teardown runs), then resolves the gate so it does not sit pending. A teardown that fails leaves the record open and the tool says the screen is still up. Only a handoff Vera requested can be closed this way. `profile` is optional: with none, it is the one the same conversation asked for, and when that still matches several, nothing is closed and the answer lists their profiles. A client voice and a machine close only their own profile's.

`list_browser_profiles` takes no argument and answers one line per browser profile of the signed-in person that a mount drives: the profile's name, the server whose browser tools drive it, what it is signed in to (detected from the browser, with the account where a tab showed it) and what it is for (the mount's `limit`, or the line a profile made in Settings was given). It is how a voice picks the profile signed in to a site without a line in a prompt. It is read at every call and needs `browser.use`; it is on `/mcp` and not on `/handoff/<profile>`, whose voice drives one profile (`src/services/escalation/browser-profiles-tool.mjs`; `docs/develop/servers/browser.md`, "Telling a voice which profile is for what").

The escalation service serves `/handoff/<profile>` next to `/mcp`: `request_handoff` with the profile fixed by the URL, and `end_handoff`, nothing else. It is not a server a tenant mounts: a client voice's own browser mount offers the two tools when its shim flags carry `--handoff-tools`, so each voice can hand its own Chrome profile to the person and cannot open another. The door is the head's key (`BROWSER_GATE_KEY`, which the mount already carries) and the identity is signed for audience `escalation`. The tools of that mount are what `sync` needs to see before it accepts them as eager: run `veractl up` after a change, not `sync` alone.

The head's machine relay is a second client of the same surface (`docs/develop/head/machines.md`): it adds `x-vera-machine: <machine id>`, which only this surface reads (a value that is not a machine id is a 400). With it `request_handoff` and `end_handoff` are served by `machine-handoff.mjs`: the handoff is recorded as requested by `machine:<id>` with no conversation, takes an optional `timeoutMin` (1 to 60) for its window, and `end_handoff` closes only a handoff that machine opened.

## Handoff lifecycle and restarts

There is one handoff record per profile (`~/.local/state/agent-handoff/by-profile/<profile>.json`), and at most one of them is open for a profile, because a profile has one display, one deadline and one control state; any number of profiles can be handed over at once. A record moves through a small state machine, `src/services/escalation/handoff-state.mjs`: `open` (the screen exposed; waiting for the person and driving are not told apart) goes to exactly one of `resumed` (the person answered), `closed` (Vera's `end_handoff`, or a setup failure), `expired` (deadline passed) or `interrupted` (the process that asked is gone). A terminal record never moves again, and only `open` holds the profile. The state machine is enforced by the one writer, `updateRecord`. The profile is taken by a child under `flock` (`handoff-lock.mjs`, which imports nothing but Node and the state machine, so it starts in tens of milliseconds): the check and the write are atomic across every process on the box that can ask, and the service waits for the child without holding its event loop (the screen sockets and the live stream keep running). What needs the tenant, the wording of a refusal and whether an open handoff was opened for this very person, is decided by `handoff.mjs` from the record the child returns, outside the lock, since nothing is written in that case.

The escalation service closes what nothing supports any more, at boot and on its poll tick (`reapHandoffs`): a record past its deadline; one whose asker is gone (PID, kernel boot id and process start time, so a recycled PID does not read as alive; a record written in another PID namespace is left to its deadline); one whose browser stopped or whose screen is shut; and one whose question was answered, or is gone, with nobody left to act on it. The last two wait ten seconds, so a slow health probe does not end a screen somebody is typing in, and a browser that stopped posts a line saying so in the conversation that asked. It shuts the screen first and then marks the record; a shut that fails leaves it `open` and is retried next tick, so the screen is never reported gone while it is up. A `current.json` left by an earlier release is never read and is removed once its deadline passed.

## The agent keeps its hands off while the person drives

While a handoff is open on a profile, every call but a pure read (`take_snapshot`, `take_screenshot`, `list_pages`, the console and network reads, `wait_for`) is refused with `HUMAN_HAS_CONTROL`, including `new_page`, `select_page` and `resize_page`, which move the person's window as much as a click does. After it ends, the first page-changing call (the gate's mutating list) is refused with `SNAPSHOT_REQUIRED` until `take_snapshot` ran again; a snapshot taken during the handoff does not count. The shim (`guard/mcp-shim.mjs`) runs in the LibreChat container without this box's state, so it asks the escalation service, `POST /browser-gate/control { cdpPort, lastSnapshotAt, mutating }`, which maps the port to a profile and reads that profile's own record (`agent-handoff/by-profile/<profile>.json`, mirrored on every write because the single slot is overwritten by the next profile's handoff). The check only adds refusals: an unreachable service or an unknown port allows the call, and the gate's own fail-closed path still applies. That fail-open is never silent: a check that throws is logged at error level, counted in `/health.browserControlFailures` (total, and `recent` for the last hour), and `veractl doctor` fails while the last failure has no successful check after it (`lastOkAt`), and on `handoffGate.listening` false. The shim waits at most 1 second for the answer (`BROWSER_CONTROL_TIMEOUT_MS`). Two short caches exist and both are for the non-page-changing tools only: a service that did not answer is not asked again for 5 seconds, and a "nobody holds it" answer is reused for 2 seconds. A gated tool (`click`, `fill`, `press_key`, ...) uses neither: it asks every time, so a service that stalled once cannot let a click run unchecked while the person drives. A shim restart forgets its last snapshot and so asks for one after the latest handoff, which the next call needs anyway.

Each refusal writes a decision-log row (`verdict: refused`, note `held` for `HUMAN_HAS_CONTROL` or `snapshot-required`) with the shim's initiator, in the same request and before the answer is returned; the answer carries the row's `decisionId`. A write that fails is logged and the call is refused anyway, since a refusal needs no audit to be safe.

## The screen is shown inside the head

Nobody is given the screen's address, and no link to it exists: `request_handoff` returns no link and the screen opens in no page outside the app. The screen is a panel of the head.

- The container's own front serves the screen only while a handoff holds it open (`docs/develop/servers/browser-container.md`, "The screen a person takes over"); the handoff record keeps only its loopback port, clears it on every terminal state, and the port is never returned, logged or pushed.
- The escalation service (`127.0.0.1:8321`) is the one client of it: `screen-route.mjs`, behind `/head/screen/status`, `/head/screen/done` (JSON) and `GET /head/screen/<profile>` (a WebSocket upgrade passed through to the screen). Every call carries the head's key (`x-browser-gate-key`) and the person's signed identity (aud `escalation`, capability `browser.use`), names the service by its loopback name, and carries no `Origin` or `Sec-Fetch-Site`. The handoff has to be the caller's own and, with several users, on a profile whose mount is theirs (`docs/administer/multi-user.md`); anything else is "not open", never "forbidden". A sweep cuts every socket within two seconds of the record closing, whatever closed it (`end_handoff`, the deadline, an answer, a restart's reaper), and a close frame `4001` tells the head it ended; at most three sockets per handoff. Nothing the service sends names the port.
- The head (`apps/librechat/api/server/routes/tenantScreen.js`, `docs/develop/fork.md`) is what the page talks to: `POST /api/tenant/screen/<profile>/ticket` (session auth; 404 `no-handoff` when none of the person's is open) mints a 20-second, single-use ticket bound to the person and the profile, and the page opens the WebSocket `/api/tenant/screen/<profile>/ws?ticket=...` (same-origin `Origin` required), which the head bridges to the service's `/head/screen/<profile>` with the key and the person's freshly signed identity. `POST /api/tenant/screen/<profile>/done` is "Done". The browser panel's `ScreenView` (noVNC, MPL-2.0) is the client; it starts the handoff itself when none is open. `POST /api/tenant/browser/handoff` with `withTicket: true` answers a grant with that ticket (`{ granted, deadline, ticket }`), so a start costs the page one request and not a start and a ticket; a ticket asked for first is only what the page does when the panel's stream already says the handoff is held. `POST /api/tenant/screen/<profile>/timing` takes the page's own account of a take-control (the time from the press to the ticket, the open socket, the finished handshake and the first drawn frame) and writes it to the head's log as one line (`live in N ms`).

The push a handoff raises carries only a path in the head (`/c/<conversation|new>?browser=<profile>&control=1`, `src/shared/push-path.mjs`), which the service worker opens in the installed app. The chat voice has no route to `/head/screen` (it has no key of the escalation service's) and a ticket needs a browser session. "Done" in the screen, or "End the handoff" in the panel without opening it, ends the handoff whoever asked for it: a handoff the person started (the panel's "Take control") closes at once (`endHandoff`, requester `person`); Vera's is answered "I'm done" on its own gate through the same claim set as every other answer, which resumes whoever waits, and the screen closes with the handoff within a few seconds. Residual: any process of the same user on this box can still reach the loopback port, which is the same boundary as the claim key (`ptrace_scope`). No listener of the escalation service serves a page: every question is answered inside the head.

## How a gate reaches the person's phone

Every handoff and password request is a file in the gate store (`src/services/escalation/gate-store.mjs`; a browser confirmation is not: it is asked in the chat, `docs/develop/servers/browser.md`). The escalation service lists the pending ones every 7 seconds and delivers each with a web push to every subscribed device (`pushToEveryDevice` in `src/services/notify/librechat-say.mjs`, presence ignored, since a question must reach the device the person is looking at too). The push carries a path of the head and no link, and the tap opens where the question is answered (`gate-delivery.mjs`): the question card at `/c/new?ask=<gateId>`, or, for a password request, `/c/new?browser=<profile>&ask=<gateId>`, where the password is typed in one step in the head. Nothing in the push or in a conversation can answer, so a model that reads the chat or drives a page cannot approve its own action.

**An open head sees a new question within a second.** The push is for a head that is closed; one that is already open would learn of a question only at its next poll (10 s while nothing was pending), so the escalation service serves `GET /head/asks/stream` (`asks-feed.mjs`): behind the same key and signed identity as `/head/asks`, a server-sent `asks` event with no body each time the set of questions moved, which the head relays at `GET /api/tenant/asks/stream` (`routes/tenantAsks.js`). The event names no question and no person: the head refetches its own list, scoped to the signed identity. The service watches the gate store's directory (a gate made or answered adds a file, inotify answers in milliseconds) and compares a signature of the gate store and the secret store every 500 ms, and reads nothing while no stream is open. The poll of `useTenantAsks` stays as the path while the stream is down; a reconnect reads once for what it missed.

The push is named `gate-<gateId>`, so the notification can be taken off the person's other devices: answering the gate closes it on the devices that took it (`docs/develop/head/notifications.md`, "Closing a notification once it is handled"). A gate that cannot be delivered (no push subscription, every device refusing, the decision listener not up) is reported in `/health` (`stuckGates`) once it has failed for a minute, and `veractl doctor` fails on any (`escalation-gates`).

## Who may answer a gate, and once

Only the signed-in person, in the head. A push carries a path of the head and no address. The head calls the escalation service with the key it shares with it (`BROWSER_GATE_KEY`, which the model never has) and the signed identity of the person, so what proves who answers is the head's own session. Every head answer shares one claim set: `src/services/escalation/approval-decisions.mjs` claims the gate synchronously before the resolve call, so two concurrent answers resolve it once; a resolve that fails releases the claim. The claim is memory only, by design: one that outlived a crash would leave a gate unanswerable. A gate already answered elsewhere, or expired, is reported as such and not resolved again; the claim fails closed.

## Where the rest is

The voice's own instructions for when to ask belong in the tenant's `prompts/surfaces.md`, in its browser section. The browser mount the handoff acts on is `docs/develop/servers/browser-profile.md`.

## Checking it

`veractl doctor` shows the `handoffs` row (`src/cli/lib/doctor-handoffs.mjs`): the open handoffs from the escalation service's `/health`; one past its deadline fails, and so does a failed gate-control check or a gate that is not listening. `loadTenant` refuses a mount with the flag when the tenant has `features.escalation` off or the mount's profile name is not a lowercase name of letters, digits and hyphens (up to 32).
