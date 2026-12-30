# Browser

The browser gives a voice real, signed-in Chrome profiles to work in: each profile runs as a Chrome in a container of its own (`docs/develop/servers/browser-container.md`), with a DevTools address on loopback, and `chrome-devtools-mcp` attaches to one over `--browserUrl` and turns it into tools. A profile carries a person's own sessions (Google, GitHub, a client's tracker), so the assistant browses as that person rather than as a fresh anonymous tab. This page covers the mount (the tools and the shim in front of them), the confirmation gate, the password and handoff paths, the pictures, and the browser panel in the head. Further profiles are `docs/develop/servers/browser-profile.md`; the screen handoff a client voice uses is `docs/develop/servers/handoff.md`.

## Where it runs

| | |
| --- | --- |
| Feature | `features.browser`, with a `containerBrowser` block naming the profiles and which voice owns which |
| Chrome | one container per profile (`docs/develop/servers/browser-container.md`), a CDP URL on loopback (`127.0.0.1:9391` for the first) |
| MCP server | `chrome-devtools-mcp` over stdio, started inside the head's container, fronted by `guard/mcp-shim.mjs` (copied into the head's image as `/app/browser-guard` by the overlay build) and `/app/browser-guard/mcp-http-client.mjs`, which reaches the browser container's HTTP face |
| Services | `browser-broker` (`src/services/browser-broker/`, port 8322: starts and lists profiles, through `docker-guard`), `escalation` (`src/services/escalation/`, port 8321: the gate, handoffs, secrets, screen route), `browser-live` (`src/services/browser-live/`: the panel's live reader), all on `127.0.0.1` |
| State | `~/.local/state/agent-escalation/` (gates, decision log), the profile's own volume |

## What it is given, and what it never sees

The mount reaches one profile and the escalation service. The model never sees an address of a screen, a password it asked for, a cookie, or a credential of the installation. Every mutating call is cleared with the escalation service before it reaches Chrome, except a script, which the shim reads and lets only read. What a call acts on, never which tabs happen to be open, decides whether it asks.

## Configuration in `tenant.yaml`

A browser mount is a stdio server whose command is the shim, with the profile's DevTools address after the `--`. The first mount is the `chat` voice's own profile; a client voice reaches its own profile through a sibling mount (`docs/develop/servers/browser-profile.md`).

```yaml
features:
  browser: true
  escalation: true
servers:
  - name: browser
    transport:
      kind: stdio
      command: node
      args:
        - /app/browser-guard/mcp-shim.mjs
        - --secret-tools            # optional: fill_secret ("A password the person types outside the chat")
        - --page-frames             # optional: a picture of each page the agent changed
        - "--"
        - node
        - /app/data/mcp/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js
        - --browserUrl
        - http://127.0.0.1:9391
        - --no-usage-statistics
    auth: { kind: none }
    chatMenu: false
    timeout: 120000
    identity: main
```

The renderer sets `sequential: true` on every browser mount, so the head runs the calls of one model step to that mount one at a time: a click, a type and a snapshot written in one step would otherwise act on the wrong page state. `--categoryExtensions` and `--categoryPwa` stay off because both need a pipe connection, which `browserUrl` does not give.

## The tool set and the shim

The mount offers the full `chrome-devtools-mcp` tool set: clicking, typing, filling forms, uploading, the console, the network and `evaluate_script`. Half the real tasks (a React toggle that ignores an in-page click, a form behind a modal, reading why a request failed) are impossible without it. So the containment is not "the tool cannot do it": it is the confirmation gate on an irreversible or money-moving action, and the fact that profiles are off by default and started on demand by the browser broker, which waits when the box is short on memory and stops a profile nobody has used for a while. The gate asks only when a call moves money, deletes, sends in the person's name, rotates a key or goes live, and it reads what the call acts on, never which tabs happen to be open ("What the gate asks about", below). Everything else, reading a billing or invoice page included, runs without a question.

The server speaks stdio only, so it runs inside the head's container and reaches Chrome over host networking. The installation has no Chrome of the box's to attach to: its browser mounts front the browser container's own HTTP face through `mcp-http-client.mjs`, and nothing is installed into the data volume. `guard/mcp-shim.mjs` sits in front of it as a stdio proxy, so every call that could be asked about (`click`, `fill_form`, `upload_file`, `navigate_page`, ...) is cleared with the escalation service before it reaches Chrome, a script is read by the shim and only reads, and a refusal comes back as a tool error the model has to report instead of a click it already made. Reads pass straight through. Without the shim the gate would depend on the model choosing to ask, which is not a gate.

### Confirming a browser action in the chat

A gated call of a browser mount (`browser`, `browser-<profile>`; the tools in the shim's `MUTATING` set) is asked in
the chat, inside the live browser card of that profile, through LibreChat's own tool-approval pause. Nothing is
created as a gate, no decision page exists for it, and the push the person gets only opens the chat.

Both routes need the shared key described under "Accepted residual risk" below.

1. **The hook asks before the call runs.** `guard/chat-approval-hook.mjs` is a `PreToolUse` hook the
   head loads from `endpoints.agents.toolApproval.hooks` (rendered by `render-librechat.mjs` whenever the tenant has a
   browser mount, with `matcher: _mcp_browser`, a plain substring because the SDK compiles a matcher with its own
   length and nested-quantifier checks and a rejected one matches nothing; and `options: { gateUrl, servers }`, the
   service's `/browser-gate` base and each mount's CDP port read from its own `--browserUrl`). It abstains (`{}`) for
   every read and for every other server; for a gated tool it posts `POST /browser-gate/preflight` (5 s) and maps
   `allow` to `{}`, `ask` to `{ decision: "ask", reason, allowedDecisions: ["approve", "reject"] }` and `deny` to
   `{ decision: "deny", reason }`. With an `ask` it tells the head what the guard read of the call (`noteAsk`): the verdict's `class`, which decides whether a second model re-reads the call ([write-approval-gate.md](../write-approval-gate.md), "A second read of payments and deletions"), and for the card the `host`, the element's `label`, the dialog or form it sits in (`context`) and an `amount` shown there or, for a payment, on the page's one total line, each left out when it was not read. Any failure to get an answer is a `deny` that tells the model the guard could not
   be asked: of a hook that throws, the SDK makes a card that says only that the policy could not be evaluated, and nothing at all where approval is off. Edit and free-text answers are not offered: the yes is
   bound to the exact call asked about. The arguments it sends are the ones the browser server will receive: the head's
   own `intent` argument (the fork's `describeIntent`, stripped before every MCP call) is dropped first, or the yes is
   recorded against a hash the shim never computes and the approved call is refused.
2. **`/browser-gate/preflight`** (`browser-gate-route.mjs`) takes `{ server, cdpPort, tool, args, toolUseId,
   conversationId, userId, initiator: "person" }`, reads the profile's pages itself from `127.0.0.1:<cdpPort>/json/list`
   (type `page`, `{ url, title }`, exactly as the shim reads them, so the call hash is the one `decide` will compute), runs
   the same classifier, and answers `allow` (not gated, or already approved once), `ask` (`reason` is one sentence in the
   tenant's language, plus `class` and `host`) or `deny` (the same call was declined in the last 30 minutes, or the request
   is malformed). **It is idempotent per `toolUseId`, for the same call** (a stored ask is replayed only to a preflight with the same tool and arguments; any other call under that id is `deny`): the SDK runs the hooks again when it resumes the paused call, and the resume fails if the reason changed. **A question is put once.** An ask still unanswered replays the same bytes, with no second push and no second audit row. Once it is answered, the replay no longer asks: a yes still standing answers `allow` (the shim spends it, once), a yes already spent or lapsed answers `deny` ("already answered"), and a no keeps replaying its stored ask on purpose (the SDK serves the answer from its resume value, so no card is drawn, and a `deny` would drop the call from a parallel batch and make the SDK refuse its approved siblings). A second tool-use id for an action whose ask is still unanswered, in the same conversation, **and younger than 2 minutes** (`BROWSER_DEDUPE_MS`), is answered `deny` ("already waiting for an answer in the chat"): the same action under two ids shares one question, one push and one audit row. A pause holds its run, so a duplicate arrives within moments of the first; an unanswered ask older than that belongs to a run that was stopped, expired or died, and a new ask supersedes it (the old one is dropped) instead of being refused for the 6 hours the ask is remembered. A spent yes answers `deny` on purpose: the hooks of a paused batch all run again on resume before any call executes, so a spent yes is only met by a hook that runs after the call was executed (not checked against the SDK's batch replay on the live head: the route's order is pinned by `browser-gate-route.test.mjs`). Once the first is answered and spent, the same action asked anew is a new question. The fork's resume route is idempotent the same way (`docs/develop/head/approvals.md`, "Answering once"), so a repeated approve is not shown as "expired or already handled". The first ask stores `toolUseId -> { callHash, rules,
   conversationId, userId, ... }` in memory, writes one audit row and sends **one** Web Push through
   `pushToSubscribers` (the chat's own presence routing: a phone is held behind an active desktop, since the question is in the chat) with `{ from, text, conversationId, url: "/c/<conversationId>", tag: "browser-ask-<toolUseId>" }`; `text` names the action without
   a subject and the host ("Question, tap to answer in the chat: OK to click on dashboard.example.com?"), never a decision link; a screen handoff or a password request is the other kind of push and starts "Take over the screen" or names the password, and carries a link, so the two are not confusable on a lock screen. The service
   worker (`client/sw/tenant-push.js`) opens an absolute `url` in a window of its own and ignores a relative one, so
   this one is only a hint: the tap navigates a chat tab to `/c/<conversationId>` from `conversationId`. The
   answer in step 3 closes this push on every device (`close` in `createBrowserGateRoute`, tag
   `browser-ask-<toolUseId>`), and so does opening the conversation or tapping the notification.
3. **The owner answers in the card.** The pause is the head's own (`action_requests[].description` carries the hook's reason).
   When the answer comes in, the fork's resume path posts `POST /browser-gate/chat-decision` with `{ toolUseId, decision:
   "approve" | "reject", conversationId, userId }` for every browser call of the action, before the run resumes (2 s,
   never blocking: a failure leaves the shim to refuse the call). It is accepted only for a stored ask with that
   `toolUseId` **and** that conversation and user. Approve records the one-shot approval described above; reject records a
   decline of that call hash; both write an audit row, and a row that cannot be written records nothing. It is not a
   standing approval for a class on a site.
4. **The shim still holds.** `decide` (`POST /browser-gate`) approves a gated call only against that one-shot approval,
   once. Without one it refuses at once, with no gate, no push and no link, in words that tell the model the chat
   asks first and to call again exactly as before. A call from a scheduled run has no chat, so its refusal says so and tells it to stop. Handoff and password gates are untouched.

The answer is **a yes for that call only**: a retry with a different argument, another page open, or another rule matching is
asked again, and `BROWSER_APPROVAL_MS` bounds how long an unused yes stays valid. `BROWSER_ASK_MS` (6 hours) is how long an ask is remembered for `chat-decision` and for the idempotent replay.

**An open question keeps the browser up.** The broker's idle sweep stops a profile nobody has called for `containerBrowser.idleMinutes`, and a question can wait for hours, so the escalation service tells the broker (`POST /hold`, then `POST /release`, with the browser gate's key) that the profile has a question open. It does so when the question is put and again when it is answered or replaced, and the broker keeps the fact and its expiry in memory, nothing about the call. The sweep leaves a held profile running; the answer starts a fresh idle window, so the approved call finds the tabs it was asked about. A hold lapses by itself: at the ask's own expiry, and never more than `BROWSER_BROKER_MAX_HOLD_MS` (30 minutes) after the broker was last told, so a forgotten question cannot keep a browser up. The escalation service says every open hold again once a minute with the time it has left, which is what keeps a question open for hours pinned, and a broker that restarted under one learns it again within the minute. A broker the service cannot reach is logged and the question still works: only the pin is lost, never the call.

#### Several users

The two head routes need the signed identity (`x-vera-identity`, audience `escalation`,
capability `browser.use`, `docs/administer/multi-user.md`) as well as the shared key; without it they answer 401, and an account
without `browser.use` 403. The hook signs it from the context the head gives it (the head signs it and hands it to the hook in
its context, since no guard process holds a key). The user id in the request body is not read: the question is
stored under the identity's user, only that user's `chat-decision` is accepted (another user gets "no such question", the
answer an unknown question gets), its push goes to that user's devices alone and the close after the answer likewise
(`pushToSubscribers(..., { userId })`). A preflight on a browser mount the caller cannot reach (`canReachServer`: a mount
with an `owner` is that user's alone) is denied before anything is asked, and so is a `profile` that is not the mount's
own (`mountOfProfile`). With one user none of this applies: no identity is needed, the body's user id keys the question,
and the push and the close are called as before.

### The classifier reads Italian too

`src/services/escalation/browser-gate.mjs` carries the Italian wording beside the English in every
class (`bonifico`, `rimborso`, `elimina account`, `conferma ordine`, `paga`, `acquista`, a
bare `Ordina`) and in the money-surface list (Italian banks and payment apps, `/pagamenti`,
`/bonifici`, `/abbonamenti`), which make a page one that moves money: there a commit button asks and no script runs ("A script only reads", below). Both the straight and the typographic apostrophe are folded before matching (in the escalation service and in the shim's pre-filter), so `Conferma l’ordine` and `Annulla l'abbonamento` are gated. A `purchase` class exists now for the buy/pay buttons neither
language had. The patterns are anchored so `Pagina iniziale`, `Ordinamento`, `Ordina per
prezzo`, `Busta paga`, `Buste paga`, `Gli abbonati` and `Acquisti recenti` pass (`Abbonati` is gated only as a whole label, or followed by `ora`/`alla`); `src/services/escalation/browser-gate.it.test.mjs`
holds the corpus of gated and passing strings and the two misses it accepts on purpose, each
with its reason.

### What the gate asks about

The gate's list is payments, purchases and transfers, deleting an account or data, sending a message or a
post in their name, rotating a key and switching a service to live. The gate reads what a call acts on and never the open tabs (a tab on a billing console would otherwise turn every mutating call into a question). The rule lives in one pure function,
`judgeCall` in `guard/gate-rules.mjs`, which the service classifies with and the shim pre-filters with
(same function, patterns from `/browser-gate/policy`, so a candidate is exactly a call the service would hold):

| Call | Asked about when |
|---|---|
| `navigate_page` | **never.** Navigation is reading. No URL pattern gates it. |
| `click`, `drag` | the label of the element, resolved from the newest snapshot that named its uid, plus the dialog or form it sits in, matches one of the six classes (Italian and English); or it is a send: a bare `Send`/`Invia`/`Pubblica`/`Posta`... in a composing dialog or page, on a mail or chat app, on X, LinkedIn, Facebook or Instagram ("Reply" there only in a composing one), or anywhere with the keys that send in its name (`Invia (Ctrl-Invio)`, `Send (⌘Enter)`). A `Cancel`/`Annulla` button does not inherit its dialog's words. A click that opens an entry of a list (below) is not judged by the classes on its name. |
| a uid the guard holds no label for | **never asked for that.** Before anything is judged the shim takes a fresh snapshot of the tab by code (a uid names the same element across snapshots), posts its labels and judges the element like any other. One that is still not there is not acted on, and the answer carries the page as it is now (below, "An element that is gone"). So is every Enter, Return, space, submit key and typed line break, so it is judged on the page as it is now; for a dialog accept, which no snapshot can precede, the tab's address is read. |
| `press_key`, `handle_dialog` | a call with no uid asks only on an action page, by the path of the page it acts on (`/checkout`, `/payouts`, `/transfers`, `/bonifici`, `/cassa`, `/delete-account`, `/elimina-account`, `/settings/danger`, `/api-keys`...; the host is never evidence, and neither is another tab). A key that presses no button (`Tab`, an arrow) never asks, and a dialog `dismiss` confirms nothing. **Enter, Return, space** (alone or in a chord) and a `type_text` with a `submitKey` press whatever has the keyboard and nothing names it: they ask when a button the keyboard could press matches a class (`Paga ora`, `Delete account`) or is a send, or a commit verb on a money page (below). **In a message box** an Enter or a typed line break is itself the send: always in a chat (WhatsApp, Telegram, Messenger, Slack, Teams, Discord, LinkedIn and X messages, and any box named "Write a message"/"Scrivi un messaggio"), with Ctrl or ⌘ on a mail or social page or composing dialog; in a comment box or a chat window (`Aa`) of a social site; Shift+Enter, a search box and a sign-in screen (an email, phone or password box) never. An Enter whose buttons the guard can list is judged through them alone; one with no button to read on an action page still asks. Which buttons: where the keyboard is is the element the last `click`/`fill` acted on, if that came after the newest snapshot of the tab, else the one the browser marked `focused`; a focused button is the only one; a search box or a field in a search landmark presses none; a field in a form or dialog presses that form's buttons; with no focus to read, every button of the page. |
| `fill`, `fill_form`, `type_text` | the value is a Luhn-valid card number, or the field is labelled as a card field (`Card number`, `CVV`, `Numero di carta`). **Nothing else typed asks**, an IBAN, an amount or the words of a message included: filling a form moves nothing until it is submitted, so the ask is on the click that submits. A `type_text` with a `submitKey` is a submit and is judged as an Enter (above). |
| a click, Enter or dialog answer on a commit verb, on a money page | **asks** (rule `label:commit-on-action-page`, class `moneyActionPage`): the label of the element is a commit verb (`Conferma`, `Confirm`, `Autorizza`, `Authorize`, `Paga`, `Pay`, `Esegui`, `Execute`, `Invia`, `Send`, `Submit`, `Acquista`, `Buy`, `Purchase`, `Place order`, `Ordina`, `Completa`, `Complete`; whole word, any case, trailing words allowed: `Conferma bonifico`) and the page it acts on (the tab's address on the debugging port, or one it cannot name) has an action path such as `/bonifico/`, `/checkout` or `/payouts`, or matches the money surfaces (a bank's own site, whose path says nothing). This is the click that moves the money on a bank's transfer page, whose button says only `CONFERMA` and matches none of the six classes. A step that only leads to a summary (`Prosegui`, `Continua`, `Avanti`) is not a commit verb; a back-out label (`Annulla`, `Indietro`) never asks. |
| `upload_file` | only by the control the file goes to, as a click on it would be. |
| `evaluate_script`, `fill_secret` | **never.** A script is refused or runs without a question (below), and the person typed the password for that very field. |

**Entries of a list.** A message, a search result or a document is named by what it holds, so "your payment could not be
processed" is what the entry is about, not what the click does. A click skips the six classes on the name when all of this holds:
the page is a known mail or document app, by the host and path of its address (the mail apps of the send rules, such as Gmail and
Outlook on the web, and Google Drive under `/drive`) and not a money or action page; the role is `row`, `option`, `article` or
`link`; the name is at least 40 characters; it carries a time, a date or a result's address; and it neither opens nor closes with
a call to action (`Paga ora ...`, `..., Conferma il bonifico`). Everything else is judged as before, self-hosted mail and search
pages included, since a page writes its own names. On those apps an imperative in the middle of an entry, or past the 160
characters a name is cut at, is not read.

**The address of the page a call acts on** comes from the profile's debugging port, read when the call is judged, for the tab the
call names (the shim tells the service which tab of the port each page number is). Nothing in a tool's text supplies it: the
browser server writes titles and names raw into a tree, so a tree can spell any address. A page the port cannot name (it does not
answer, the tab is gone) is judged as one that moves money: no entry is spared, a commit button, a send and an Enter or an
accepted dialog ask, and a read or an ordinary click does not. The address is read just before the call is forwarded. A click
names an element of one document, so after a navigation in between it finds nothing to hit; a key press names none and lands
where the keyboard is by then.

**Labels.** The shim reads every successful result of a tool that can carry a tree (`take_snapshot`, `wait_for`, which always
returns one, and the input and page tools when they are called with `includeSnapshot`; not `evaluate_script`, the console or the
network, whose text a page writes) into a cache keyed by the FULL uid (`uid=<snapshot>_<node> <role> "<name>"`, every role, with the
name of the dialog or form it sits in). A uid comes from a counter the browser server keeps for its life and is never reused, and the
server keeps a tree until the tab's next snapshot, so **a navigation clears nothing**: what is bounded is size (the last 4 snapshots of
a page, 12 in all, 20,000 labels, one hour). A label that fell out is looked up again (above). A restart of the shim restarts that
counter, so the shim tells the service to forget the profile when it starts (`POST /browser-gate/snapshot`, `{ cdpPort, reset: true }`).
Before it returns a tree to the model the shim posts its labels to the same route (`{ cdpPort, snapshot }`, in pieces under 100 KB so a
dense page never passes the 256 KiB body limit, retried once), because the head's hook (`preflight`) runs in another process and judges
the click before the tool does: it reads that store, and `decide` reads the `target` the shim attaches to its own `POST /browser-gate`.
`take_snapshot` is never forwarded with a `filePath` (the tree would go to a file and the guard would never see its uids).

**Parsing.** Only a line in the exact grammar of the real format counts (two spaces per depth, `uid=<n>_<n> <role> ...`). The formatter
does not escape names, so a name holding a quote is kept whole, quotes included, and only a well-formed attribute tail (`focusable`,
`value="..."`, `url="..."`) is split off. A uid that appears twice in one result (a name with a line break forging a second line) is
ambiguous and is left unlabelled, so it is not acted on.

**A lost post.** If the service never heard the labels, preflight reads the click as unlabelled and lets it through, while the shim,
which holds them, would refuse it with "the chat will ask" and no card would exist. So `decide` compares the shim's target with its own
store (the shim sends its `cdpPort`), and when the shim holds a label or a snapshot the service does not, it answers `labelsStale`: the
shim posts everything it holds again and tells the model `Not run: the browser guard could not ask ... Call take_snapshot, then repeat
the same action once`, and the repeat gets its card. The shim cannot re-ask the head's hook itself (it has no key and no tool-use id).

**What remains.** A page can name a button anything: a button labelled "Next" or "Download" that pays is not caught, which is the limit of
judging a click by its label and the reason the action-page rule and the card's own preview stay. A tree the shim
could not parse (over 4 MB) leaves its elements unlabelled, and they are not acted on. Several shims on one profile share one service store per
port and a new shim's reset empties it for the others, who get the `labelsStale` repair on their next gated click. The labels of a
page that has since navigated stay (they are still valid uids); the compose and page-path checks use the newest snapshot of that tab, which
can be of an address the tab has since left.

**Unchanged and fail-closed:** an unreachable policy makes every mutating call a candidate; an unreachable service refuses a
candidate; a preflight that errors is a `deny`.

**Section names.** The six classes read `pagamenti`, `bonifici` and `abbonamento` bare, so by role: on a `link`, `tab`, `menuitem`,
`treeitem` or any other non-button element a class counts only when the label also carries action wording (a verb or imperative: `Paga ora`, `Conferma bonifico`,
`Invia bonifico`, `Elimina account`, `Pay now`, `Transfer`...); `Cronologia pagamenti`, `Pagamenti`, `Bonifici` and `Payment history`
never ask there. On a `button`, a PLURAL noun as the WHOLE label (`Pagamenti`, `Payments`, `Fatture`, `Ordini`) is a section name too, a SINGULAR one
(`Pagamento`, `Payment`, `Bonifico`, `Ordine`, `Order`) is how a checkout labels its submit and asks, and any other button label is
judged by the classes as before (`Paga`, `Effettua il pagamento`, `Conferma bonifico` ask). Any role that is not a button counts as a section name here. A dialog or form
name counts toward a bare `Confirm` only when it has action wording itself. A label that only names a record of past payments (`Cronologia pagamenti`, `Payment history`, `Storico pagamenti`, `Ricevute`, `Receipts`) is a section name on a button too, unless it also carries action wording (`Cancella cronologia pagamenti` asks). The question in the chat names the clicked element from the profile's last snapshot (`Posso fare clic su "Paga ora"?`) and falls back to the site when the card has no label for it.

### A script only reads

`evaluate_script`, `navigate_page`'s and `new_page`'s `initScript` and a `javascript:` address are never asked about.

**On a page that moves money, or where a message is being written, none runs.** The page is the one the script targets, asked of
the browser at call time (for an `initScript`, the address being opened):

- **By its address**: its path is an action page (on a code host or a tracker, only its settings); its host or path matches the
  money surfaces of `RISKY_SURFACE` (never its query or title, so a repository, a search or an article about banks is ordinary);
  its title is a bank's own ("Home Banking", "... | Internet Banking"); or it is a mail or chat app or a compose page.
- **By what it shows**, in the page and the frames of its own site: a box holding words (a read-only one is not a box), a box
  named for a message, an editor beside a subject field, or an account (an IBAN, a balance and its figure; not on a code host).

The same when the page or the service's policy cannot be read. The model is told to read the page with `take_snapshot` or
`take_screenshot` and to act through `click`, `fill`, `press_key` and `upload_file`, whose controls are judged. A `javascript:`
address is refused everywhere.

**Elsewhere a script runs**, and the shim refuses one it can see acting (`guard/script-reader.mjs`), with the same pointer to
the controls: a click, a submit or a dispatched event; a request that is not a `GET` or `HEAD`, or has a body; an assignment to,
or a removal of, anything the script did not make itself; storage and cookie writes; going to another address (`location`,
`history`, `window.open`). A script that reads, scrolls, computes, fetches with `GET` or keeps values on `window.__name` runs.

**That is a guard against mistakes, not against intent.** It reads the source, not what runs: a name built while running
(`el['cli' + 'ck']()`), the page's own functions, `eval`, or anything else it cannot follow runs. So on an ordinary page a
misled model, or one repeating what a page told it, can still change that page or send from it with a script, which the
rule before this one also allowed whenever no money tab was open. What that rule covered and this one keeps out entirely is
where it matters: no script at all on a money or message page. A page the list and the draft look do not know (an in-house
payment tool on a bare path, a composer whose box is still empty on a site not listed) is an ordinary one.

### An answer is bound to the call it was given for

The gate's memory lives in `src/services/escalation/call-binding.mjs`, behind
`browser-gate-route.mjs` .

- **A decline** is stored under an equivalence hash of the action: the tool, the page it acts on
  (the origin the call's page list gives; a navigation that names a URL is its own target, while reload, back and forward keep the page), and the
  arguments after normalisation: the snapshot prefix of a `uid` dropped (a read-only snapshot
  renumbers it without the page changing), arguments that only tune the tool dropped
  (`includeSnapshot`, `dblClick`, `timeout`), labels lowercased with accents, punctuation, word
  order and English/Italian stopwords ignored, letters of any script kept with their combining marks (only Latin accents fold), a number such as `1.5` kept whole, URLs
  keeping their query minus tracking parameters and their fragment. A script body keeps every
  token in order. The same hash is refused for `BROWSER_DECLINE_MS` (30 minutes) with no new
  question, and the refusal the model reads says the person declined and that rewording does not change
  it. Only the person's "no" in the chat counts as a decline. A later yes for the same class on the same
  site lifts the declines recorded under it, which is the person's way to change their mind after an
  accidental "no".
- **An approval is one-shot, for one call.** The person's yes in the chat (`chat-decision`, below) is stored
  under the same equivalence hash as a decline, with the names of every rule that matched the call the person
  said yes to (`class:<name>` for each class, `page:action-path`,
  `value:card`, `field:payment`, `label:send` and `label:commit-on-action-page` from `gate-rules.mjs`, all from
  `matchedRules`; each pattern has a stable name, never a position). It lives `BROWSER_APPROVAL_MS`
  (10 minutes) and the first `decide` whose call has that hash uses it up: the next such call, even
  the identical one, is a new question. It is re-checked when it is used: a call matched by any rule
  the approval was not given under is a new question and the approval is dropped (an approved
  `sendOnBehalf` does not cover a call whose text also says `buy now`, nor an approved click once an open
  page is an action page too). A call matched by fewer rules is covered. There is no standing "yes, do
  payouts here" any more: a task that needs several clicks is asked once per click.

Both tables are in memory: a restart of the escalation service
forgets them.

### One audit row per gated decision

`src/services/escalation/decision-log.mjs` is the answer to "what ran while I was away": an
append-only JSONL, `~/.local/state/agent-escalation/browser-decisions.jsonl` (0600, next to the
escalation service's `state.json`; `BROWSER_DECISION_LOG` moves it), rotated by size
(`BROWSER_DECISION_LOG_MAX_BYTES`, 5 MiB, five segments). It is a host file rather than a Mongo `AuditLog` on purpose: that one guards the head's own events, and the gate must keep
deciding when Mongo is down. Append-only here means opened with `O_APPEND` and never rewritten;
it does not protect against the account that owns the file.

A row is `event` (`call`, `answer`, `outcome`, or `secret`), `tool`, `class`, `target` (URL without query,
snapshot uid, open hosts), `verdict` (`allowed`, `gated`, `refused`, `approved`, `declined`),
`outcome` (`ok` or `failed`, on outcome rows), `initiator`, `runId`, a prefix of an HMAC of the
arguments (key in `<log>.key`, 0600, beside the log, exactly 32 bytes or the append refuses; created atomically) and their length. A torn write is truncated back before the append throws. Path segments that look like
a token are hashed in `target`. **Never an argument value or a tool error text**: those are where a
password appears.

- **Audit before act, fail closed.** `browser-gate-route.mjs` writes the call row before it
  answers; a row that cannot be written turns the answer into a refusal (`auditUnavailable`),
  including for a call that would have been allowed and before a question would have been asked.
  The shim then reports how a call it let through ended (`POST /browser-gate/outcome`), a second
  row against the same decision. That report is best effort: the action has already happened.
- **Who started the run is not an argument.** The shim reads `BROWSER_INITIATOR` (`person`, `worker`, `scheduled`, `memory`; `worker` is kept for an unattended agent and nothing sets it now; unset means `unknown`, never `person`; the LibreChat mounts set
  `person` in the rendered `librechat.yaml` and `render-librechat.mjs`)
  and `BROWSER_RUN_ID` from the environment its launcher gave it and sends them with every
  call; the server never looks at the tool arguments for either. A value outside the kinds
  stops the shim at start, and a bad one on the wire is stored as `unknown`. Whatever launches a shim for an unattended agent, a schedule or a memory pass has to set them; nothing does today.
- **Accepted residual risk.** `/browser-gate` has always been an unauthenticated loopback
  endpoint (the shim runs in a host-networked container, so a secret would have to live in that
  container's environment too). `/browser-gate/outcome` and `/browser-gate/snapshot` (a process that can post one can blind the head's
  hook, which then lets a click through; the shim's own `decide` still holds the call, and a hook that was blinded is answered with
  `labelsStale`, so this cannot make a gated call run) are no
  weaker: they accept `application/json` only (which a web page's cross-origin POST cannot send),
  at most 256 KiB, a tool name that is a short identifier, a decision id this process issued, a
  signal the detector can emit, and capped strings. A local process that can reach 127.0.0.1:8321
  can still write rows under an initiator it picks, so the label is the shim's word, not proof
  against a hostile process on the box.
  `/browser-gate/preflight`, `/browser-gate/chat-decision`, `/browser-gate/challenge` and `/browser-gate/secret/*` are different (any local process could otherwise make the service ask a profile's owner for a password or raise a handoff in their name): the second can grant a
  gated action, and the ids they carry (a tool-use id, a conversation id) are not secret, since the model
  sees the first and the push carries the second. All of them therefore demand the header `x-browser-gate-key`
  (constant-time compare, `403` without or with a wrong one). `veractl render` creates
  `~/.local/state/vera/<tenant>/browser-gate.key` (0600, 32 random bytes as hex) when it is
  absent, never rotates it by itself, and writes `BROWSER_GATE_KEY=<value>` into the rendered `secrets.env`,
  which is the head's env: the hook reads it from there and the fork's resume notification sends the same
  header. `veractl render` also puts `BROWSER_GATE_KEY` in the env of every browser-guard shim mount in `librechat.yaml`, and the shim sends it on `challenge` and `secret/*`. The Origin / Sec-Fetch-Site / Host refusals on every `/browser-gate` route still apply before the key is checked. The service reads the same file on each request (`BROWSER_GATE_KEY_FILE` overrides the path; the
  default is `~/.local/state/vera/<tenant dir name>/browser-gate.key`); with no file it answers `503` to
  every one of these routes and `/health` says `browserGateKey: "missing: ..."`, so the hook denies every gated call rather
  than asking. The key keeps the model and a page out; a process of the same user can still read the file or
  the env, as it can every other secret here.
- **Reading it.** `node src/services/escalation/decision-log.mjs tail [N] [--initiator worker]
  [--json]`.

Only calls that reach `/browser-gate` (or `/browser-gate/preflight`, when it asks or denies) are rows: a mutating call the shim's local pre-filter
(`judgeCall` on the patterns `/browser-gate/policy` serves, the function the service classifies with) passes without asking, and a call refused because the service was unreachable, leave none.
Shipping the log anywhere else is out of scope.

### The reading the model gets

Most of what the browser tools return is a tree of the page, and in chrome-devtools-mcp's much of it is said twice: a link's words are
its name and again the text inside it, its address is written whole, and lines break inside names. So the shim gives the model a shorter
form of the same tree (`guard/short-reading.mjs`), wherever a tree reaches it: `take_snapshot`, `wait_for`, and the actions called with
`includeSnapshot`.

- **Left out**: the texts and pictures under a link, button, heading, cell or other element that takes its name from its content, **all of
  them together and only where, joined in their order, they are exactly that name** (white space aside). An element with nothing under it
  (a heading the server writes without its text) counts in the spelling and stays. Where the name says anything else (a label of its own,
  a comma the texts do not have, another order) all of them stay. A picture's description that only repeats its name is no state. Also:
  boxes with no name and no state (`generic`, `ignored` and the like, and a paragraph of one thing), whose content moves up a level;
  pictures with no name; blank texts and line breaks. The name of the page, of a table or of a dialog is a label of its own and takes
  nothing from inside.
- **Kept**: every control with its uid, role, name, value and states, every heading with its level, every text, in the server's order, and
  what the server nests. A line with a uid and words alone is text (`StaticText` is not written); it keeps its uid, since text is often what
  a page makes clickable. A level of nesting is one space. Line breaks in a name become a space, and in a value they are written `\n`.
- **Addresses**: one of the page's own site is written from its path (`url="/items/4"`, or `url="#part"` for a part of this page; a path
  that starts with `//` stays whole), another site's keeps its host. Tracking parameters (`utm_*`, `fbclid`, `gclid` and the like), what
  runs past 200 characters and the content of a `data:` or `javascript:` address are cut, and `…` marks the cut. The scheme, user, host and
  port are never cut. A line above the tree says so, and that `take_snapshot` with `verbose: true` gives every address whole.
- **`verbose: true`** asked by the model is the server's own answer, untouched: it is the call that asks for everything, and the way to get
  whatever the short form leaves out.

The tree the server nests is what is kept: its default form has no rows or cells for a plain table, and the guard does not rebuild them.

**The gate reads the whole tree.** Labels, the bot challenge check and the typed-password filter all read the server's own text, and the
shortening is the last thing done before the answer leaves. A held password is looked for in both texts, so one that the short form would
not show still withholds the result.

**A page can write a line that looks like a record**, since the server escapes nothing: the raw tree shows it too, and no reader of that
text can tell it from a real one. So that it cannot make real lines go, a text is left out only under an element that has all of what is
under it as its name, with a uid numbered before theirs, and where neither its uid nor one of theirs is written twice. Chrome writes one
uid for several texts it generates (a bullet, an asterisk), so a repeated uid holds back the elements that carry it and no other. On the
first snapshot of a page no number is left for a forged line to take; on a later one a page that guesses an unused one and repeats the
following words exactly can have those words read as its element's name, and never make them disappear.

A record whose quotes cannot be told from its attributes is passed on as the server wrote it, and a text that is not a tree, one over
1,000,000 characters, one that takes more than half a second or anything that fails is passed on whole: a page is never lost to this. It
costs about 40 ms for a tree of 400,000 characters.

### A long page

A reading whose short tree has more than **40,000 characters** is not handed over whole (`guard/long-reading.mjs`). The figure
is over the 90th percentile of the readings of 30 days (29,003 characters, unshortened), so most pages never meet it; the long ones
measured on public sites were 90,000 to 125,000 shortened. It applies to `take_snapshot`, `wait_for` and every action called with
`includeSnapshot`. `BROWSER_READING_LIMIT` in the shim's environment changes it (the eval does).

- **What is written**: a first line that says it is not the whole page and how much is left out; an open dialog, its controls before its words; the focused element;
  the outline (headings with their level, landmarks, dialogs, tables, lists, forms); the start of the main content; and, for each
  run of elements left out, one line with its controls, texts and characters, the heading it is under and the uid to ask for it.
  Short runs are written instead of named, and where the lines of the parts would take too much the outline names less. Every element
  is written or inside exactly one named part. The uid of a part is one the tree has once: Chrome gives every copy of a generated text
  (a bullet, a mark) one uid, so such a text names nothing.
- **`within: "<uid>"`** gives that part, or that element with all under it, or, for an element with nothing under it, that element and
  what follows it; a part still over the limit comes cut the same way. Where the uid is no longer on the page, the answer says that
  part is gone and gives the page as it is.
- **`find: "<words>"`** gives the elements whose name, text or value holds every word, with what is around each and the part it is in:
  20 at most, then how many more there are. A run of neighbouring elements that has the words one after another is given too, and said
  to be across neighbouring elements: it may be a sentence broken by a word in bold or two boxes side by side, which the tree does not
  tell apart. A long line is cut around the word. An address is not searched.
- An empty `within` or `find` counts as not given.
- **`full: true`** gives the whole short tree, as before. `verbose: true` without `within` or `find` is still the server's own.
- A line over 8,000 characters is cut, with a mark, in anything but a whole reading or `full: true`.
- A page no part of which could be named (no uid of its own anywhere in a stretch) gives its start, says it cannot be divided, and
  `find` and `full` still work.
- A tree the guard cannot take apart (over 1,000,000 characters, more than half a second, or not in the server's form) is not handed
  over whole either unless `full` asks: its start is given, `find` looks through it line by line and `within` says it cannot.

The three arguments are the guard's: it adds them to the schema of `take_snapshot` (about 300 tokens of a voice's eager budget) and
never sends them to the browser server. The guard's lines are those that do not start with `uid=` after their indent: a page's own
words are always on a line that does, and where a guard line quotes a page's heading it is in quotation marks.

**Each asking is a new reading.** `within`, `find` and `full` take a `take_snapshot` like any other, with its labels, its bot wall
check, its password filter and the handoff and held-browser rules, and cut what comes back. A `find` or a `within` is not, after a
handoff, the new look a click then waits for: only a reading of the page is. An element that is still there keeps its
uid, so a part named by one reading can be asked of the next. Nothing is held between calls. A first version kept each tab's last tree
and answered from it: it said a page did not hold words that had appeared on it since, and another mount's click left it naming a
button that had changed. Half a second of a new look costs less than knowing when an old one is still the page.

In read mode `take_snapshot` takes `within` and `find` and no `full`: a round is held to 40,000 characters of a tree, whatever it asks.

### An element that is gone

A form that is drawn again gets new elements, and a call made from the old reading names one that is not there. The call is not
done, and the answer says so and carries the short reading of the page as it is now, its labels already with the gate, so the
next call can be the action itself. This covers `click`, `drag`, `hover`, `fill`, `fill_form` and `upload_file`, whether the
guard finds out before forwarding or the browser server answers so. The browser server can still hold an element taken off the
page: it waits 5 seconds for it and gives up, and the guard then reads the page and answers this way only where the element is
no longer in it, without saying that nothing was done, since a wait can run out after the act. A `fill_form` may have filled the
fields listed before the missing one, and the answer says that too. The guard never picks another element, and the next call goes through the gate again:
an approval is bound to the whole uid (`call-binding.mjs`), so a yes for the old element does not cover the new one, while a
decline still matches by the second half of the uid. No reading is added while a typed password is held or asked for.

### How long each phase of a browser action takes

A click's duration as the head measures it starts when the call is dispatched, so it counts the wait behind the other calls sent with it and says nothing of where the time went. The shim therefore times every `tools/call` itself (`guard/call-times.mjs`) and, once the answer is written, posts one record to `POST /browser-gate/times`. Nothing waits for that post, and a service that cannot take it costs the figure and nothing else. A call the client gives up on is recorded at that moment, as failed.

A call is in exactly one phase at a time, so the phases add up to its total:

| Phase | What the time is |
| --- | --- |
| `wait` | before the guard acts on the call: the profile being started, the handoff check, the tab checks; the pause before a browser that was not answering is asked again |
| `gate` | the look at the element, the pre-filter and the service's answer (a script's refusal included) |
| `queue` | behind other calls in the browser server, which runs one at a time, for the call itself and for those the shim makes for it |
| `browser` | chrome-devtools-mcp's own time: the element lookup, the input, the wait for the page to settle after an action, the snapshot when one is asked. The settle wait (up to 100 ms for a navigation to start, 3 s for it to finish, then 100 ms without a DOM change, capped at 3 s) is inside its one call and leaves no trace outside it, so it is not told apart, and the server is not patched for it |
| `labels` | the snapshot's element labels sent to the service |
| `after` | what else is done on the answer before it leaves: the tabs told to the broker, password checks |
| `challenge` | the bot challenge check |
| `picture` | the picture for the panel |
| `own` | a tool the shim answers itself (`request_secret`, `fill_secret`, `keep_page`, the handoff and workspace tools), not split further |

`src/services/escalation/browser-times.mjs` keeps the records in `~/.local/state/agent-escalation/browser-times.jsonl` (0600, beside the decision log, so in the installation's own state), renamed to `.1` at 5 MiB or 30 days after its first record, so two segments are the most there is and a record is gone within two months of use. A record is a time, the tool's name (a name that is not shaped like one is `other`), `ok`, `failed` or `refused`, the total and the phases in milliseconds: **no address, text, uid, person, conversation or argument**, and the service writes only those fields whatever was posted.

```sh
node src/services/escalation/browser-times.mjs [--days 30]
# on a compose installation
docker exec vera-escalation node /opt/vera/src/services/escalation/browser-times.mjs
```

It prints, by tool, the number of calls, the middle case and the 90th percentile of the total and of each phase, and names the longest phase. Refused calls are counted and left out of the figures: they never ran. Spec: `guard/mcp-shim-times.test.mjs`, `browser-times.test.mjs`.

### A page that cannot be read

The model's client waits 120 s for an answer and learns nothing when it gives up, so the shim gives a **reading** up first: `take_snapshot`, `take_screenshot`, `list_pages`, `list_console_messages`, `get_console_message`, `list_network_requests`, `get_network_request` and `wait_for`, 14 s after the call arrives (`BROWSER_READ_LIMIT_MS`; a call that names a `timeout` waits that long plus 5 s). The answer comes within 20 s. **Nothing is reloaded or closed by the guard**: a page that is only slow gets there by itself, and a reload or a close that the model did not ask for can send a form twice or lose what somebody typed.

`chrome-devtools-mcp` runs one call at a time and cannot drop one, so a call waiting on a dead page holds every later one, on every tab, until puppeteer's own 180 s. Measured on 2026-12-26 with chrome-devtools-mcp 1.10.1 on Chrome 158, both `chrome-headless-shell` and the headed Chrome:

| The page | Does a reading hang? | What ends it |
| --- | --- | --- |
| a script that does not yield (also in a frame) | yes | the script ending, or closing the tab: a reload, a navigation and `Page.crash` from outside do nothing |
| a crashed renderer | yes | closing the tab (a reload from outside also does, which the guard does not do) |
| a dialog opened before the browser server attached (a restart of the head), headed Chrome only | yes, `list_pages` too | a person answering it, or closing the tab |
| a dialog the server saw open | no: it answers at once, naming `handle_dialog` | |
| a dialog under `chrome-headless-shell` | no | |
| `beforeunload` | no: the server accepts it | |
| still loading, a background tab | no | |

**What the answer says**, as far as the guard can tell: the call the server is on, its page and for how long; whether that page does not answer (a busy script or a dialog) or has crashed (`guard/page-state.mjs` asks it for a trivial result on its own debugging socket); that an earlier action is still running and may or may not have happened; that a person holds the screen; that the profile is still starting (nothing was sent to the browser).

**While the server is held** by a call a reading was given up on, a further call is answered at once with the same facts instead of queueing. When the held call is answered, everything works again by itself.

**`close_page` is the way out, and the model's choice.** While the server is held, `close_page` for the page that holds it is carried out by the shim through the browser's own `/json/close` (on a container, `/cdp-raw/json/close`), which needs nothing of the page. What is on the tab is lost. It is refused when a person holds the screen or the service that knows cannot be asked, when a password is held or being asked for, when an action is what holds the server or one was cancelled and never answered, when this conversation did not open the tab (the shim records that for `--turn-tabs`, in its own memory, so not after a restart or on a mount without it), when it is the only tab, when the page answers again, or when the server has moved on to another call while this was checked. Where the page answers and the reading is only slow, the answer does not offer the close. The person can then close it by taking control in the browser panel. It is said to be closed only when the endpoint answered 2xx and the tab left the list.

A call the client cancels is still running in chrome-devtools-mcp, which answers it with nothing, so the shim holds it as running until a `list_pages` of its own, sent after it, is answered. A late answer to a reading given up reaches nobody and does not count as the page read again after a handoff; the labels of a late tree still go to the gate. Spec: `guard/mcp-shim-unread.test.mjs` (fake browser) and `guard/mcp-shim-real-chrome.test.mjs` (a slow page whose POST arrives once, and a page that never yields, on a real Chrome).

### How a gate reaches the person's phone, and where it is answered

A browser confirmation is not one of these any more: it is asked in the chat (the next section). The text below covers handoffs and password requests.

Every question that must reach the person outside the chat (a screen handoff or a password request) is a gate in the escalation service's own store (one file per gate under
`~/.local/state/agent-escalation/gates/`), and `escalation` service turns each new
pending one into a Web Push.

- **Which gates.** Every pending gate in the store (`gate-delivery.mjs`): a password request and any other gate open their question in the head (a card for a password, a row for any other); a screen handoff opens the browser panel on its screen.
- **The push.** `gate-delivery.mjs` calls `pushToEveryDevice` in `src/services/notify/librechat-say.mjs`:
  every recorded subscription, whatever the presence file says (the chat's routing would hold a phone behind
  an active desktop, and a question has to reach the device in the person's hand), dead subscriptions pruned.
  The payload is `{ from, text, path, tag, conversationId? }`: `text` is the question's first paragraph as
  plain text with every address removed, `path` is **a path of the head's own app, never an address**
  (`src/shared/push-path.mjs`: `/c/new?browser=<profile>&ask=<gateId>` for a password request, `/c/new?ask=<gateId>` for any other gate) and `tag` is `gate-<gateId>`. `librechat-say.mjs` refuses a payload with a `url` or
  a `path` that leaves the origin, and the service worker (`client/sw/tenant-push.js`) opens or focuses the
  installed app on the path and nothing else. `deliver()` returns the tag and `server.mjs` keeps it in
  `postedGates`, because the tag is also how the notification is taken off the person's other devices when
  the gate is answered or ends with its run: `gate-close.mjs` sends one close push per answered gate, once
  (`closedAt`), from the answer itself and again from the poll (`docs/develop/head/notifications.md`, "Closing a
  notification once it is handled"). Zero recorded subscriptions or zero devices reached is a failed
  delivery: the gate shows in `/health` (`stuckGates`) after a minute and `veractl doctor` fails
  `escalation-gates`.
- **The card.** The app opens on the question and the card reads it through the head's tenant route
  (`GET /api/tenant/asks`, `docs/develop/fork.md`), which calls the service's `/head/asks` with the key the head shares
  with it and the signed identity of the signed-in person (`head-ask-route.mjs`). A gate is answered with an
  option by position (read back from the store, never from the browser) or, when it offered none, a line of
  text; the answer goes through `approval-decisions.mjs` (one synchronous claim per gate, shared with the task
  panel) and `gateBroker.resolve`. A gate already answered elsewhere, or expired, is said to be and nothing is
  resolved. The head's session and the signed identity are the proof of who answers; there is no link to spend.
- **Nothing to leak.** A push carries a path, so there is no credential in it, in a conversation, in a log line
  or in a gate record to leak or to revoke .
  `state.json` keeps `gateId -> { runId, decisionId: "head", postedAt, resolvedAt? }`; a record that still names a link is dropped on load while its gate is pending, and delivered again
  as a path.

### A bot challenge raises its own handoff

Whether to ask for a handoff on a Cloudflare or captcha wall is not the model's call. The shim judges **the page the call acted
on** after `navigate_page`, `new_page`, `select_page`, `take_snapshot` and `evaluate_script`, with `guard/challenge-detect.mjs`, a
pure function that mounts beside the shim (it imports nothing: the shim runs in the container). For `take_snapshot` that is the
snapshot; for the others the shim reads the page itself (its title, address, first 3,000 characters of visible text and captcha
widgets), and only when the page cannot be read its own line of the tab listing. A listing of tabs raises nothing, and another tab's
title or address never counts. It never solves or touches a challenge.

- **Markers**: `cf-mitigated: challenge` is always a hit (a response header is not page text).
  Cloudflare's `challenge-platform` path, a Turnstile, reCAPTCHA or hCaptcha widget element or
  iframe source and the accessible name of such an iframe follow the phrase rule below: an
  ordinary long page carries them too (the invisible reCAPTCHA v3 badge is an iframe titled
  "reCAPTCHA"), so they count only on a short text or in its head.
- **Phrases**, English and Italian ("Verify you are human", "Verifica di essere umano", "Attendi
  mentre verifichiamo il browser", "Confermi di essere una persona", "Non sono un robot"): a hit
  only on a short text (2500 characters) or in the first 300, so an article about captchas does
  not ring the person's phone. Ordinary-language phrases ("Just a moment", "Un momento", "Controllo di
  sicurezza") also need a second cue from the same wall. A short page whose heading says
  "Controllo di sicurezza" and also says "verifica" is therefore a hit; that is the accepted
  false positive, and it costs one phone notification.

On a hit the shim posts the tool, the signal and the profile's CDP port to
`/browser-gate/challenge`; `browser-gate-route.mjs` resolves the profile from the port through
`browserProfiles.list`, calls `requestHandoff` in `handoff.mjs` (`requestedBy: browser-guard`),
and remembers the open handoff per profile, then a cooldown after it closes
(`BROWSER_CHALLENGE_COOLDOWN_MS`, 15 minutes), so a snapshot taken while the person is on it, or of a page
that permanently carries a challenge-looking string, raises nothing more. The route checks the
report's signal against the detector's list and ignores one it does not know. The tool result the model gets keeps the page text and gains one line: a handoff was raised
(or why not), that the model must not touch the wall, and that it waits for the person. The decision log
gets a `botChallenge` row.

### The tabs of a turn

Every browser mount of the head runs the shim with `--turn-tabs` (the renderer adds it). The head sends the conversation id in the
call's `_meta` (`librechat/conversationId`), the shim passes it to the broker with every `/ensure`, with the tab the call names,
and reports to `POST /tabs` the tabs that conversation's `new_page`, `click` and `press_key` calls opened, the ones it typed into
and the ones the voice keeps with `keep_page`. A tab a turn opened is **the last conversation's that acted on it**. When a turn
that called a browser is over (completed, failed or stopped; one paused on a question is not), the head posts `POST /turn-ended`
to the broker (`api/server/services/tenantTurnEnd.js`), unless a background tool or a detached subagent of the conversation is
still working. In every profile the conversation used, the broker closes over the DevTools protocol
(`src/services/browser-broker/turn-tabs.mjs`) its tabs and the popups they opened, and any tab left on a bot wall by anybody. A
call of the same conversation that arrives meanwhile is its next turn, and stops the closing.

A tab stays when a person has the profile on screen (a handoff or a VNC client: the whole profile is left and looked at again at the
next turn end), when somebody put something in it (a field that differs from what the page served, a chosen file, a ticked box, a
picked option, an editable block with words, in the page or a frame of it; any filled field of a tab the voice typed into), when
the voice kept it, or when it cannot be read. Walls are left while a person's own tool holds a DevTools socket or a question holds
the profile. The records are in memory: after a restart of the broker or the head the older tabs are left to the idle stop.

### A mode that can only read

A round of the head's own, which runs with nobody watching (`docs/develop/head/new-chat.md`, "Initiative"), reads a signed-in
profile through the same shim started with `--read-only --read-start <address>` before the `--`, and one `--read-host <host>` for
each further host of that service (`guard/read-mode.mjs`). The head starts that process itself, one for a mount and a round, from
the mount's own entry with the mount's other flags left out and, of its environment, only the gate's, the broker's and the
browser's variables; there is no entry for it in `librechat.yaml`, so no voice mounts it and no picker lists it. The flags are the
process's arguments: a shim started without `--read-only` never becomes read-only, nor the reverse. It is not the pass-through
with a filter: nothing the client sends is forwarded, the file is the whole MCP server, and each call to the browser server is one
it builds.

The tool policy of the mount (`endpoints.agents.toolApproval`) still counts. A `deny` on `new_page`, `navigate_page`,
`take_snapshot`, `wait_for` or `close_page` of the mount refuses it. `ask` means nobody: no person is there to answer in a round,
so an `ask` on `navigate_page`, which the guard holds as changing a page, refuses the mount too; on the others, which the guard
holds as reads, it does not.

| tool | what it does |
| --- | --- |
| `open_page` | loads an address of the start's site in the round's own tab; with no `url`, the start |
| `take_snapshot` (`verbose`, `within`, `find`) | the open page's tree, shortened and, where long, in parts as for a chat (below); at most 40,000 characters, with how many lines are left out |
| `wait_for` (`text`, `timeout` at most 10 s) | waits for a text, then the tree |
| `scroll_page` (`down`, `up`) | one fixed script of the guard's, in a world the page's scripts do not reach |
| `close_page` | closes the round's tab |

Every other name, and every other argument (a page id, a file path, a script), is refused without the browser server hearing of it.

- **Frames.** A frame's address is judged like any other and one that would be refused is not loaded, another site's included.
  What a frame shows is left out of every tree as far as the tree tells it apart (a frame of the same site can write text that looks like the page's own), so a
  webmail that shows its messages in a frame reads as empty.
- **One tab, its own.** Opened in the background, never brought to the front, closed with the session; a helper process of its own
  closes it when the shim is killed. The person's tabs are never listed, selected or read. A popup of the round's tab is blocked,
  and one that opens anyway is closed; a dialog is dismissed.
- **Addresses.** The first one is the process's argument, set by code. Every document request is judged before it leaves, each
  redirect hop included (`guard/read-rules.mjs`): http or https only; no name or address of this machine or its network; only the
  start's own host (`www` aside) and the further hosts code named, never `http` from an `https` start and never another port; no
  sign-in page; no address that acts by being opened (sign out, delete, unsubscribe, confirm, approve, accept, pay, mark as read,
  read off its path and query, escapes read); no money, bank, password, account or settings page (the money surfaces the gate
  asks about, and words of the address). Only a `GET` loads. A link may be given as the short snapshot writes it (`/path`,
  `#part`): it is read from where the tab is, then judged.
- **A page it opens** is put under a CSP `sandbox` of the guard's (`allow-same-origin allow-scripts`), so the browser refuses its
  popups, dialogs, form submissions and downloads. A service worker is bypassed and the cache is off.
- **An app that is still empty.** After the load the page is left until its text holds still and nothing of its own is being
  fetched, at most 12 seconds, before `open_page` answers.
- **Signed out.** A redirect or a move to a sign-in page, a `401`, or a password field drawn on the page is answered `signed_out`,
  the tab is closed and nothing more is done in that session.
- **A person first.** Before and after every call, again right before the tab is made and before an address is loaded, and every
  2 seconds while the tab is open, the shim asks `POST /browser-gate/control` as an unattended caller. An open handoff, a password asked for or held on the profile, a record that
  cannot be read, a service that does not answer: the tab is closed and the session is over. It never opens a tab in that state.

**What it cannot promise.**

- The page's own scripts run with the person's session and can send requests (the site's own `fetch`, a prefetch, a beacon). What
  they leave behind, a cookie or a service worker, stays in the profile as with any tab.
- Opening something may mark it as read.
- An address that looks harmless may still do something when it is opened.
- A person typing directly in that Chrome, with no handoff open and no password asked for, is not noticed.
- If the whole head stops, the tab stays until the broker stops the idle profile.
- What is read is text written by others, not to be trusted.
- A tab in the background may not draw what a site loads only when it is on screen.
- The browser server, as in every mount, attaches to every tab of the profile to work, though none can be named through this mode.
- A site that needs a popup, a form or a redirect to finish signing its session in is answered `signed_out`.

### A password the person types outside the chat

**Off by default. Switch it on per mount with `--secret-tools` before the `--` (or `BROWSER_SECRET=1` in the
shim's environment), after reading "Not covered" below.** A tenant's `env:` takes credential names, never
values, so in `tenant.yaml` the switch is the flag, one added line in that mount's `args`:

```yaml
      args:
        - /app/browser-guard/mcp-shim.mjs
        - --secret-tools            # the added line: this mount offers request_secret and fill_secret
        - "--"
        - node
        # ...the browser server and its flags, as before
```

`veractl render` carries it into LibreChat's `mcpServers` entry unchanged (tested), a mount without it stays
as it was, and a new value is picked up by recreating the `api` container like any other mount change. Other
spellings (`BROWSER_SECRET=0`, `true`, `--secret`, a flag after the `--`) do not switch it on.

With it off none of the password flow runs: no `request_secret` or `fill_secret` in `tools/list` (a call to either name is answered
by the browser server as the unknown tool it is), no first-call sweep, no egress filter, no taint or tab bookkeeping, no argument
check, no change to the retry (`mcp-shim-dark.test.mjs`).

Which mounts: a mount whose voice logs in to third-party portals while a person is reachable on their phone and a
tenant with the escalation service running (`/health`), because the request
refuses without it. Start with one client mount (for example `browser-client`), not the personal
profile: a site that registers its own service worker cannot be asked on at all (rule 4), and the personal
profile has the most such sites and the most logged-in state to lose to anything listed under "Not covered".
Container mounts work the same way (the container's front serves `/json/list` with the target types).

What stays true when it is on, in one list (the full version is "Not covered" below, and the rules that make it
as small as it is): a page's own script and server read what is typed into it; a model that scripted an earlier
session of the same profile can leave state the site's own code will run (a stored payload); the filter has gaps
and is a whole-value oracle; a same-uid process can read the claim key and the value while
`ptrace_scope` is 0; Chrome's own save-password prompt on the person's phone is not preventable from the page; the
value is in the memory of three processes while held; a site with its own service worker cannot be asked on.

A client portal login used to need a whole-screen handoff, because the only other way to get a
password into a page was for the model to hold it: it lands in the transcript, the provider's
logs and memory. Now a mount that switches it on gets two tools from the shim next to `chrome-devtools-mcp`'s own
(`guard/secret-tools.mjs`, listed in `tools/list`, answered by the shim, never
forwarded):

- `request_secret({ uid, label, reason })` (plus `pageId` when the browser server requires one,
  chrome-devtools-mcp 1.9 and later unless `--no-page-id-routing`) pins ONE password field of a
  page, notifies the person through the same gate store and push the handoff
  uses (a card in the head), and returns a request id and a status. Nothing else.
- `fill_secret({ requestId })` waits (`BROWSER_SECRET_WAIT_MS`, 45 s; the model calls it again if
  the person has not answered) and, once they have submitted, types the value into the pinned field in one
  in-page call and returns only its length.

  A password asked for pins the profile at the broker like a question (`kind: secret`): from the request until it is answered or expires (`SECRET_REQUEST_TTL_MS`), and from the submission until the value is claimed or lapses (`SECRET_VALUE_TTL_MS`). Only the fact and its time left are told, never the value.

**The threat model is the model.** It drives a browser on the same host as the escalation
service, can run script in any page it opens (and so in any page of the same origin, through an
opener, a popup or a frame), can be lured to a page that lies, and reads every tool result. Four
reviews of this feature each found the model getting the password back. The common cause was a rule
keyed on something the model or a page can write to: one page, one tool, a URL, the text of a result, a
clock, a value the page computes, and, the last time, the model's own argument printed back by the
browser server. So the rules below do not look at one page, and **none of them reads state from text
that someone other than the guard can write**: which pages exist comes from the browser's debugging
port, an argument the browser server prints back is checked before it is forwarded, and a tool nobody
vetted is treated as script. They are the four in the head of
`secret-tools.mjs`; `secret-real-chrome.test.mjs` runs the attacks against a real Chrome (last
paragraph says what skips it).

**1. The egress filter.** From the fill until its page is closed (or until the shim has cleared
the field, see the hold below), the shim keeps the typed value in its own memory and looks for it
in everything that goes back to the model: every string AND key of every message, numbers as text,
and the line exactly as it is written (so a JSON value that is not a message, an array or a
notification is covered too). A message that carries it, or that is too large or deep to read to
its end, is withheld whole: a tool result is answered with an error result saying so, anything else
with a JSON-RPC error or, for a notification, dropped. The spellings looked for are the value, its
reverse, its percent-encodings (the `encodeURIComponent` set, the strict set, the form set with `+`
for a space, both cases of hex, latin-1, twice over), its JSON-escaped forms (plain, all-`\uXXXX` in
both cases, `\/`), JavaScript `\xNN`, its HTML-entity forms (named including `&apos;`, `&#39;`,
`&#x27;`, numeric, hex), its hex in both cases, and its base64 and base64url at each of the three
alignments it has inside a longer base64 stream; the text is also percent-decoded (twice) before the
search. That makes a page that copies the value into its title, the query string of a GET login, a
hash, a text node or a console line harmless to the model, and so is an in-band leak through any tool.
It is NOT complete, and the list is exactly what it is not: a value in a charset or normalisation
this does not generate (UTF-16, NFD, other escapes), case changes, separators or zero-width
characters inserted between the letters, rot13 or character codes, a value split across two results
or two content blocks, and an image. It is also a whole-value oracle: a model that can get a guess
rendered in the page (a fill and a snapshot) learns from a withheld result that the guess is right;
that costs it a page of guesses per attempt and gets it nothing the person has not typed. The
shim's own replies (its refusals and the answers of the two tools) are written directly and not scanned: they
never carry the value, and a common word typed as a password must not withhold the shim's own text.

**2. No model script, for the session.** Once the model has run a script anywhere in this browser
session (a shim process) `request_secret` is refused for the rest of it, and only a new session
clears that: not `close_page` (a script outlives the tab that ran it, in a popup it planted), not a
navigation. A script is `evaluate_script`, an init script on `navigate_page`, or an address on
`javascript:`, `data:`, `blob:` or `view-source:` in `navigate_page` or `new_page` (a `data:` page is
model-written markup and script, the lever of the forged-listing attack; a `blob:` page inherits the
origin that made it), the opt-in tools the deploy does not enable (`execute_webmcp_tool`,
`execute_3p_developer_tool`, the extension tools), and **any tool the guard does not know**: it could
be a newer or slimmer way to run script (the browser server has an `evaluate` in its slim mode), so
forwarding one taints the session even with nothing open. While a request is open or a value is held,
those are refused on EVERY page, because script in any page of the same origin shares the login
page's document (reproduced: an opener tab reading `window.w.document...value`). The rule is applied
twice: when a call arrives, and again in the same tick it is forwarded, because a mutating call can
wait at the gate for as long as the person takes to answer it (reproduced: a script and a request
sent together both went through). The browser server's own connection retry runs the rules again too, and
it is narrower than it was: it repeats only a read (never a call that changes a page or runs script, which
passed a gate once and is not run again; a script that threw `ECONNREFUSED` was run seven times for one
approval), and only when the FIRST LINE of a failed result is the browser server's own "Could not connect
to Chrome" text, not when that word is anywhere in text a script or page can write.
The request handler marks the request open before its own first await (the call has by then waited on the
profile broker, the handoff check and the first-call sweep, and a script that was forwarded in that time
has already tainted the session), and looks at the taint again before the person is asked; `fill_secret` looks at it once more, after the gate and the page checks and just
before the value is claimed. That last look is an assertion rather than a flow: from the moment a request
opens every call that taints is refused, so it cannot be reached through the tools, and if it ever is,
nothing is claimed and the service lets the value expire. (An earlier version had the shim tell the
service to drop the value for stated reasons; it was code in a password path that no test could drive,
and it is gone.) What it costs: a model that debugged a page with
`evaluate_script` cannot ask for a password in that session (the message says to use
`request_handoff` or a new conversation), and one that has typed a password cannot script until the
hold ends. The username goes in with `fill`/`type_text`, so a normal login costs nothing.

**3. No recorders, no files, no unknown tools.** While a request is open or a value is held, no
trace, screencast, Lighthouse run or trace analysis starts (a recorder that is already running may
be stopped, and a stop that names a file is refused), heap snapshots are refused, and so is any call
that names a file for the browser server to write (any argument called `...Path`; `upload_file`
excepted: it reads). A trace started with `autoStop: false` is recording from its start to its stop
and keeps a request and a fill from happening (the fill carries the value in its source, and Chrome
writes the source of compiled scripts into a trace, browser-wide: reproduced from a tab other than
the filled one); the default `autoStop` ends inside the same call and leaves nothing running.
`get_network_request` is refused while a value is held and, for the page a password was typed into,
for as long as that page is open: the login request's body carries it and the browser server keeps
it that long. Going `back` or `forward` is refused while a value is held and on a page a password
was typed into: the browser keeps the old document in its back/forward cache for minutes, with the
password still in its field (reproduced on Chrome 154), and a hold that ended with the page navigated
away would otherwise let script back in over it. A tool the guard does not list (`KNOWN_TOOLS`, the
pinned 1.10.1 with the flags the deploy passes and the opt-in ones it does not) is refused while a
request is open or a value held, and taints the session otherwise (rule 2). What keeps the table honest
is a test that reads the pin in `deploy/browser-container/package.json` and the tool list recorded from
that version (`secret-tools.test.mjs`), which fails when the pin moves without the list being read
again, and `secret-real-chrome.test.mjs`, which fails when whichever server it finds lists a name that
is not in the table. The live container's copy is a mount outside this repo and was 1.9.0 when this
was written, a version the table covers but nothing here pins.

**4. A fresh page, read from the debugging port.** The field must be in a top-level window (a frame is
refused: the shim evaluates in the element's own frame, so without the check the person was asked for a
password every fill then dropped) with no `window.opener`, and every open tab on its origin must be one
this session opened with `new_page`. A tab left from an earlier session could still run script that
session left in it, and a popup the page opened is not one the session opened. A navigated tab is NOT
fresh: the only way to a fresh one is a new tab, one call, with no bookkeeping of documents.

**A service worker outlives its tab.** One registered on the site by an earlier session persists in the
browser profile between sessions, is not a tab, and sees every request of every page of the site, the
login's own included (reproduced on Chrome 154: a worker registered through `evaluate_script` in one
session, the tab closed, a clean session opening the login page: the page was controlled by it, and a POST
body it saw was stored in an encoding the filter has no needle for). So a request is refused when the
page's own `navigator.serviceWorker.getRegistrations()` is not empty or the page has a controller
(`workersFn`; an idle worker has no entry on the debugging port, so only the page can say), when the page
cannot answer, and when the debugging port lists a `service_worker` or `shared_worker` target on the
origin (`staleOnOrigin`). **The cost is real**: a site that registers its own service worker (a PWA, many
portals) cannot have a password requested on it at all, and the message says to use `request_handoff`.
A shared worker dies with its pages; storage and cookies are not script.

**Where the guard learns which tabs exist.** From the browser's debugging port (`/json/list`), which
no page and no tool argument can format. Before a `new_page` and after it the shim reads the port:
exactly one new tab is the one this session opened (two, because a page opened a window meanwhile, or
none, or a read that failed, make nothing fresh). The MCP's `list_pages` is used only to learn which of
its page ids is which, and it is believed only if it matches the port line for line
(`parsePagesAgainst`): one `## Pages` section, ids ascending, every line ending in an address the port
lists (matched against the END of the line, each address used once) and the addresses accounting for
every page the port lists. The two sides print one tab differently in three ordinary cases, and each is
allowed for, because otherwise the listing could not be confirmed and a request, the first-call sweep and
every hold check would be refused for as long as the tab existed: the fragment (the comparison is up to
`#`, so a page that rewrites its own every 20 ms still confirms), a
`view-source:` tab (the port keeps the prefix), and a tab showing a navigation error (the MCP prints
`chrome-error://chromewebdata/`, the port lists the address that failed; such a line takes one leftover port
entry and has no web origin, so nothing can be requested on it). A title may hold U+2028 or U+2029 (a dot
does not match them; the match is `[\s\S]`). Four reads are tried, 80 ms apart, before a listing is
called unreadable. Anything else, an unparseable line, a repeated or descending id, an address
the port does not list, a page the list does not show, is *unreadable*: the guard keeps what it knew,
never deletes an id and carries on, and a request is refused with that reason. This is the fix for two
attacks that read guard state out of that text. A console line `x\n## Pages\n99: ...` was parsed as a
page list and made the guard believe the filled page was closed (reproduced, real Chrome). And the one
after it: `new_page` prints its `isolatedContext` argument raw at the end of its line, so
`isolatedContext: "x\n1: https://z.example/\n## Pages\n9: https://q.example/"` printed lines that read
as pages 2 and 9, the guard dropped the hold for the page it no longer saw, and `evaluate_script` read
the field (reproduced on Chrome 154 with chrome-devtools-mcp 1.9 and 1.10.1; the page the call opens
stays open, so every later listing would have been forged too). A page title cannot carry a line break
(`document.title` collapses whitespace), and a title that is a whole fake line fails the check against
the port, not the parse.

**Arguments the browser server prints back are checked before they are forwarded, always.**
`new_page.isolatedContext` must match `[A-Za-z0-9_-]{1,64}`, and no string argument of a known tool
except the free-text ones (a script, a typed value, an init script, a dialog answer, the extra headers of
`emulate`: the list is read from the pinned server's `tools/list`) may carry a line
break or another control character, U+2028 and U+2029 included (`unsafeArguments`). It is not
conditional on a request being open, because what the call creates outlives the request. The shim's
own pipes are framed at `"\n"` only, as the MCP SDK frames them (`lines.mjs`): `node:readline` also
ends a line at U+2028, U+2029 and a bare `"\r"`, so a page title or a typed value that held one reached
the shim as two half-messages that neither side could parse, one of them passed on unexamined. The same
framing is in every process of the chain: the shim, `mcp-http-client.mjs` (the child of a container voice's
shim) and `deploy/browser-container/front.mjs` (which carries its own ten lines, because it ships without
`packages/`); each had the problem, and a call that held one of them was never answered. Nothing could be
smuggled through it (a quote inside a string arrives escaped), so what it cost was availability.

**One `new_page` at a time.** Two calls issued together would diff the tabs against the same "before", each
would see two new tabs, and neither would be vouched for. The shim runs them one at a time, from the read of
the port before to the read after (a call that never comes back lets go after 30 s).

**A `new_page` that failed vouches for nothing.** A navigation that outlasts the browser server's 10 s answers an
error and leaves the tab it opened. One new tab of a failed call cannot be told from a popup a page opened
meanwhile, so it is not one a request may be made on: the refusal says so, and the way on is the one it gives,
to open the page again with `new_page` and have that call answer.

**The hold ends by clearing the field, not by a clock.** A hold has a due time
(`BROWSER_SECRET_HOLD_MS`, 60 minutes). When it is due the shim runs a function in the page that
clears the field it filled and every other input that took the value, tells the page (`input` and
`change` events, so a framework drops it too), deletes the record, and only then drops the hold
and the filter. If the page cannot be asked (no answer, or with `--no-page-id-routing` the page is
not the selected one), the hold is kept for another period. A page that closed takes its hold with
it, seen in a listing the port confirmed (an unreadable listing changes nothing). So script is not
allowed back while the value is in the page, which the previous version did at the 60-minute mark
(reproduced); the exceptions are the ones under "Not covered" (a page the guard cannot see, a crash).
What lifting the hold gives up: a copy the page made somewhere else (an address, a title, a text node)
is no longer filtered.

**Nothing else ends a request on a clock either.** The shim keeps a request open until the service says
it is settled (it asks, when a call would otherwise be refused): a value the person submitted stays
claimable for `SECRET_VALUE_TTL_MS` after the submit, longer than the request itself can have left, and
the previous version lifted the script ban at its own ten-minute mark while that value was still
claimable (reproduced: a hook planted in that gap received the fill). The request stays open, too,
while a fill is typing the value in, and the value is held and watched BEFORE it is sent to the page,
because a result that follows the fill's own answer in the same burst of output is read before the
fill's continuation runs. A second `fill_secret` for a request already being filled is told so and
changes nothing.

**A shim that dies leaves the value in the page, and the next one cleans up.** The record in the
page (a `WeakRef` to the field and a comparison closure under a `Symbol.for("vera.secret.<nonce>")`
key) survives the shim that made it. On its first call a shim looks for those on every web page (all
tabs at once under one deadline of `BROWSER_INTERNAL_SWEEP_TAB_MS` (2.5 s) plus 250 ms per tab, since the
browser server runs calls one at a time, with a log line for any tab that did not
answer; one call when the browser server has no page ids), clears the field each one points at and every input that holds the value, and deletes
the records, before the model can read the field or toggle it into view (`sweepFn`). It is attempted
ONCE per shim whatever the outcome: a browser server that cannot list its pages costs the first call
that bounded wait and no other call anything (with a browser server whose own `list_pages` never answers,
every ordinary call and `new_page` stay within a few milliseconds of base). When the listing failed,
the one thing that could read such a field is refused until a sweep works: a call that runs script
(`evaluate_script`, an init script, a script address) retries the sweep at most once a minute
(`BROWSER_INTERNAL_SWEEP_RETRY_MS`) and is refused while it still cannot. A sweep, the retry included, looks
for an earlier shim's records only: the nonces of this shim's own open requests and holds are named to it
(`sweepFn(keep)`) and their records are left in the page, so a retry that comes after a request was made does
not take its field, or the value a person typed for it. A tab that does not answer
its own sweep is skipped. A graceful end (the client closes the pipe, SIGTERM or SIGINT) clears the
field of each hold first, on the selected tab only when there are no page ids. A crash cannot, so
between a crash and the next shim's first call the value is in the page; and the shim that restarts has
forgotten the filter, so the copies a page made elsewhere are no longer looked for (the same loss as
the end of a hold). A page can forge such a record: that gets its own field cleared and nothing else.
A second shim on the same profile clears a live hold of the first, which breaks that login and leaks
nothing; the shims of two voices' mounts are different profiles.

**The origin is the browser's, not the page's.** What the person is shown and what is pinned is the
address `list_pages` prints from the CDP target. The in-page `location.origin` (read directly, with
no `String()` a page could replace) only has to agree, and the request is refused when it does not;
a page that forges the answers the browser server relays (it can replace `JSON`) is refused too. The
profile shown is the one the service knows from the CDP port. The label and reason are the model's
words: shown under a line saying so, quoted in the notification with control and format characters
(bidi overrides, zero-width), Markdown metacharacters, double quotes (the sentence puts the label in
quotes), schemes (`https://`, `mailto:`, `tel:`), dotted host names, `@` mentions and e-mail
addresses removed (a lock-screen line and the card show the label, and a bare address looks like part of the request), and a
length cap. The card shows it as text, never as markup or a link. A
compromised model can still ask for a password for a site it is not about to log in to, but the card
and the notification say which site it is; the person is still the control and the card says "if
this is not the site you expect, press Cancel". Plain `http` is refused except on a loopback host when
`SECRET_ALLOW_LOOPBACK=1` (tests only).

**The person's side.** The gate that announces the request carries only a sentence (no link, no option), and the
push the person gets opens the app on the request: `/c/new?browser=<profile>&ask=<gateId>` (`src/shared/push-path.mjs`).
There the card (`client/src/components/Chat/Asks/SecretAsk.tsx`, in the browser panel of that profile and in
the profile's chat card) shows what is asked from the service's own facts (`secret-store.mjs`'s `describe`: the
origin the BROWSER reported for the page and the profile its debugging port belongs to, never the page's script or
the model's word for them), the model's label and reason under a line saying they are its own words, one
`type=password` field and two buttons, send and cancel. That is the whole of it: one step, no second page.
The head's route (`GET /api/tenant/asks`, `POST /api/tenant/asks/<gateId>/secret` and `.../cancel`) is behind the
signed-in session (a bearer token a page on another site cannot send, so a post is not forgeable cross-site)
and the signed identity; it calls the service's `/head/asks`, `/head/ask/secret` and
`/head/ask/secret/cancel` with the key the head shares with it, and the service (`head-ask-route.mjs`) answers
only a request that is the caller's (one that is not is "not found") and only while it is pending. The value goes
into `secret-store.mjs` exactly as the phone form's value did (audit row first, a `Buffer`, zeroed on every
drop), so `fill_secret` and the egress filter below are unchanged. The card keeps the value in the input's own
DOM node, never in React state, a cache entry or a log line, and clears it on send; the field is
`type=password autocomplete=one-time-code` with the common password managers' opt-outs
(`data-lpignore`, `data-1p-ignore`, `data-bwignore`) because Chrome ignores `autocomplete=off` on a password field:
on Android Chrome, a field marked `off` drew "Aggiornare la password?" after the send, offering
to store the client password in the person's synced password manager, and the same field marked `one-time-code`
drew no prompt. The card is in the head's locale (`client/src/locales`); the gate's own sentence, which is the
push text, is in the tenant's `locale` (`chatStrings(tenantLocale())`). A person who cancels in the card cancels
the request, and the shim learns it from the service the next time a call would have been refused for it. The
password must be 8 to 1024 characters on one line:
a filter on a short or common word would withhold the page itself (a person who typed `Sign` found
the login page withheld from the model), and a PIN is for the screen handoff. A password that occurs
in the page's own markup, address or title is refused at the fill (nothing is typed, nothing is held)
and the model is told to ask for another or to use `request_handoff`.

**Who may claim the value: the shim, by a key the model never holds.** `status` and `claim` on the
escalation service's loopback port used to need only the request id, the profile's CDP port (which
is `939<slot>`, guessable) and the run id (null for every LibreChat mount). The model can
`new_page` to a redirect that lands on `http://127.0.0.1:8321/health`, a page on the service's own
origin, and `fetch` the claim route from it with a response it can read: the first review
reproduced the password coming back in an `evaluate_script` result with `fill_secret` never called.
Three layers close it, and the first is the one that holds:

- the shim makes a random claim key per `request_secret`, sends it with the request (the service
  keeps only its SHA-256), holds it in its own memory and presents it on every `status` and
  `claim`; a wrong or missing key is answered exactly like an unknown request;
- every `/browser-gate*` route refuses a request that carries an `Origin` or a `Sec-Fetch-Site`
  header, which a browser states on a POST and on most fetches to a loopback address, and the
  shim's Node `fetch` never sends. Chrome sends NEITHER for some spellings (`0.0.0.0` and
  `[::ffff:127.0.0.1]` among them), so this layer alone is not a boundary;
- every `/browser-gate*` route also refuses a `Host` that is not exactly `127.0.0.1:<port>` or
  `localhost:<port>` (the shim's is the first), which closes those spellings. Both checks are in
  `server.mjs`, before any route reads the request.

The shim refuses `navigate_page` and `new_page` to an address of the service's own: the escalation
port on a loopback spelling that is a literal address or a `localhost` name
(`127.x`, `0.0.0.0`, `[::1]`, IPv4-mapped IPv6, the numeric spellings the URL parser normalises); the same port on any other host is an ordinary
site, and a name that merely resolves to loopback is not recognised. A redirect or a script can
still land a page there, which is why the three layers above are what the design rests on. A client
cannot use the shim's own request-id space (`vera-secret-...`), and a late answer to one of the
shim's own calls (it timed out and was given up on) is dropped rather than relayed.

**What the key does not protect against.** It protects against the browser. It does not protect
against another process of the same uid: on this box the live shims run as `dev`,
`kernel.yama.ptrace_scope` is 0, and such a process can read the key and the request id from
`/proc/<shim pid>/mem` (reproduced) and claim the value with no browser at all. A tool with a shell as the same uid is such a process. The same process can
read the value itself out of the memory of the escalation service, of the shim, and of Chrome, so no
bearer key would change that; what would is an operator's decision, and nothing here changes a system
setting: `kernel.yama.ptrace_scope=1` (a process may only read its own descendants' memory), or running the MCP processes under a uid the other tools do not have. Binding the claim to the shim's pid
through a unix socket with a peer-credential check was considered and not built: Node cannot read
`SO_PEERCRED` without a native addon, and it would not stop a same-uid process that reads the value
from memory directly.

**Where the value is.** Typed on the phone, it is held in a `Buffer` in the escalation service's
memory (`secret-store.mjs`), zeroed on every drop, for at most `SECRET_VALUE_TTL_MS` (5 minutes)
after submit; the request itself lives `SECRET_REQUEST_TTL_MS` (10 minutes) from the ask, and the
shim treats it as open until the service says it is settled. At the
fill the service sends it in the one JSON response to the shim that asked (loopback), the shim puts
it in one in-page function sent to the browser server, and KEEPS it for the egress filter: a
not zeroed. The stored Buffers are zeroed; the copies made on the way are not and cannot be (the
head's request body and the string parsed from it, in the api container; the request body chunks and the
strings parsed from them, the claim's string and the JSON response in the service; the parsed response, the
function text and the needles in the shim; chrome-devtools-mcp's own copies), so the value is in the memory of
four processes and in Chrome while it is held, and a core dump of any of them would show it. It is never on disk,
never in a log line, an error message, `/health` (counts only), a tool result or the decision log.
An error from the browser server is withheld, never relayed: its text can echo the function that
carried the value. `/browser-gate/secret/*` log only an event name, the host, the profile and the
first eight characters of a request id.

**Pinned, and refused when it moved.** A request records the page origin (scheme, host, port), the
browser profile (CDP port), the run and the claim key's hash. Only a `person` conversation or a `worker` (an unattended agent's initiator; nothing sets it now) may ask. `scheduled`, `memory` and `unknown` initiators are refused, but note what that is
worth: every LibreChat browser mount sets `BROWSER_INITIATOR=person` (`render-librechat.mjs`), and a
LibreChat scheduled chat runs with the voice and tools of an interactive one
(`docs/develop/scheduling.md`), so a scheduled chat, or an injected page during one, still passes the check
and can ring the person's phone. The refusal covers only the launchers that set another kind. A profile is
limited to `SECRET_MAX_ASKS` (3) requests per 10 minutes, counting a replaced ask, so a looping model
cannot ring the phone without end. At fill time the shim reads the page's address from the browser
again and asks the page whether the pinned element still resolves; the service compares the
browser's origin with the pinned one and refuses with a tool error naming both when they differ,
and when the field is gone. The fill function then checks the origin, the connection, the type and
editability again in the same call that writes, so nothing can move between check and write. Every
refusal DROPS the value (a password that could not be placed where it was typed for is not parked
for a later try; the person is asked again), except that a page the shim could not read at all claims
nothing and leaves the value for a retry until it expires. The pinned element is kept as a `WeakRef`
under a `Symbol.for` key with a random nonce inside the page, because snapshot uids go stale at the
next snapshot: a navigation or a removed field loses the reference, which is "the element no longer
resolves".

**Password fields only (decision).** A text field's value appears in `take_snapshot` in the clear,
so a non-password field is refused rather than masked: the model could read a one-time code or a
username-like secret back from the next snapshot. A password field's value shows as bullets in a
snapshot and in a screenshot (for example
`textbox "Password" ... value="••••••••••••••••••••••••"`). A login that uses a one-time code in a
plain text field is not covered; the handoff is still the way.

**The picture.** The filter reads text; a picture it cannot. While the value is still in a field of
the filled page, a result that carries an image (a screenshot) is withheld when the value shows in
a field that is not masked (a "show password" toggle, a page that re-drew the field as plain text),
decided by asking the page (`stateFn`: every input and textarea of the document compared with a
closure that can only say "this is the typed value", never what it is; the closure is deleted from
the page when nothing holds the value). The check is answered only by the page that owns the record
(without page ids it lands on the selected page, and an answer from a page without the record is no
answer: the screenshot is withheld). A page that paints the value as text somewhere else (a welcome
line) shows it in a screenshot, and nothing here sees that.

**Not covered, said plainly.** What a page's owner can do, and what a model with script on the
origin can do, since the pinned origin is the trust anchor and the person's check of the site on
the form is the control:

- A page's own script reads what is typed into it, and so does its server: a page that logs it,
  sends it to a third party or paints it on the screen has the password, and a model that can make a
  page of the pinned origin run script (a reflected XSS, an open redirect into one) reads it too.
  Rule 2 stops script the model sends through these tools, not script the site already carries.
- A model with script on the origin BEFORE this shim's first call, in a session of the same profile: a tab
  it left is refused by rule 4 (it is not one this session opened), and a service worker it registered is
  refused by the check above. What survives is state the SITE's own code will run for it: a stored payload
  in the site's data or in `localStorage`/IndexedDB that the site's scripts evaluate (a stored XSS the model
  planted through a form), and the cookies and cache of a profile that is shared with other sessions. None
  of that is script this shim ever saw, so none of it is looked for. Same for a page the model reached that
  is not on the pinned origin but can open one in a window it controls.
- Chrome's own autofill on the person's phone: the field is inside the head, so Chrome may offer the saved
  sign-in password of the head itself (touch-to-fill, or the dropdown) when the field is focused, whatever its
  `autocomplete`; picking it would put the head's password into the client's page. The save prompt after a send
  is not offered (`one-time-code`, kept on the card's field);
  declining the sheet is the control.
- The value passes through the head: the signed-in session posts it to the head's route
  (`api/server/routes/tenantAsks.js`), which hands it to the service in one loopback call, so it is in the
  memory of the head's api process for the length of that request (it is never logged there: no handler
  reads or prints the body, and `tenantAsks.spec.js` pins that) and, on a public hostname, it crosses the
  tunnel, where Cloudflare terminates TLS: the same trust the tenant already gives it for every chat message.
  The head's own page script can read the field: the head is the product's own code, and a browser profile
  the model drives must not be signed in to the head (it would hold the person's session, which can answer
  questions too).
- Availability, not secrecy: when the MCP's list of pages cannot be matched to the debugging port even
  after the allowances above (a page opened between the reads on every try, a target type the MCP hides),
  a request is refused and a hold is kept; a page open under a name the guard no longer forwards makes
  every listing unreadable until it is closed.
- The filter's gaps are listed under rule 1. A hit costs the model that page until it is closed.
- A shim crash, and the end of a hold, leave the page's own copies unfiltered (above). Parallel calls
  can race the checks: admission is decided at the moment a call is forwarded, not inside the browser
  server, so a call forwarded a moment before a request opens still runs (and taints the session, so
  the request is refused). A second shim instance on
  the same profile does not know the first one's state; the shims of `chat` and `studio` are
  different profiles. A recording another client of the same Chrome starts is not seen.
- `fill`, `fill_form` and `type_text` still exist for what is not secret and the tool descriptions say
  never to use them for a password: a prompt, not a gate, since the gate cannot tell a password from
  other text.
- The fill is the native setter plus `input` and `change` events, which every mainstream framework
  accepts, not a trusted keystroke: a page that checks `isTrusted` would ignore them, the field would
  hold the text while the page's own state did not, and the fill would still report success (it can
  only see the field); the model finds out when the login fails.
- With `--no-page-id-routing` the pages are told apart by `[selected]` alone (two selected or none is a
  refusal) and the hold's check lands on the selected page.
- Refusals decided in the shim (a tainted session, a recording, a stale tab, a non-password field, an
  origin that disagrees, a page that cannot be read) never reach the service and leave no decision-log
  row; only what the service decides is on record.

**The gate and the log.** `fill_secret` is in the shim's `MUTATING` set: a held profile (handoff
open, or a handoff that ended since the last snapshot) refuses it, and it is recorded like any mutating call (`call` row, then an `outcome` row). It is never
asked about, a money page included: the person typed the password for that very field. It is never short-cut by the shim's
pre-filter, so every fill has a row. Beside those the service writes `secret` rows, each naming its
request by the first eight characters of its id so the rows of one request pair up:
`request_secret` `allowed` when the ask reaches the service (`refused` with the reason when the
service refuses it), `secret supplied, length N` when the person submits, `secret released to the browser,
length N` when the shim claims it, and a `refused` row for every drop (`page origin changed to
<host>, secret dropped`, `field no longer resolves to a password input, secret dropped`, `secret
expired unused`). Rows hold the uid, the origin's host and the initiator; never the value, the key,
the label or the reason. A row that cannot be written means no request, no stored value and no
release (audit before act, as the gate does). `/health` carries `secretRequests` (a count per
status) and `handoffGate.address`.

| Setting | Default | What it bounds |
| --- | --- | --- |
| `SECRET_REQUEST_TTL_MS` | 10 min | how long the person has to open the link and submit (the service's; the shim keeps a request open until the service says it is settled) |
| `SECRET_VALUE_TTL_MS` | 5 min | how long a submitted value waits to be filled |
| `BROWSER_SECRET_HOLD_MS` | 60 min | how often the shim checks a filled value's page and, if the field still holds it, clears it before letting go |
| `SECRET_MAX_ASKS` | 3 | requests one profile may make per 10 minutes |
| `SECRET_ALLOW_LOOPBACK` | off | accept an http page on a loopback host (tests only) |
| `BROWSER_SECRET_WAIT_MS` | 45 s | how long one `fill_secret` waits for the person |
| `BROWSER_INTERNAL_LIST_TIMEOUT_MS` | 5 s | how long the shim waits for its own `list_pages` (a failure backs it off for 15 s for the calls that can do without it) |
| `BROWSER_INTERNAL_CDP_TIMEOUT_MS` | 1 s | how long the shim waits for the debugging port's `/json/list` |
| `BROWSER_INTERNAL_CDP_DECIDING_TIMEOUT_MS` | 10 s | the same wait for a read the guard decides on (the tabs before and after a `new_page`, the checks of a request or a fill): a busy Chrome can leave the list unanswered for seconds, and a missed read there loses the tab `new_page` opened |
| `BROWSER_INTERNAL_SWEEP_TAB_MS` | 2.5 s | the bound on the first-call sweep's listing, and the base of its deadline (plus 250 ms per tab) |
| `BROWSER_INTERNAL_SWEEP_RETRY_MS` | 1 min | how soon a script call may retry a sweep whose listing failed |

**Mounting, and what it costs.** The shim adds the tools only to a mount that switched them on (top of this
section), so a voice that narrows that mount with `keep` must name `request_secret` and `fill_secret` to get them;
with `deny` empty they arrive behind `tool_search` and cost nothing eager. Neither goes in
`writeTools` (the shim already gates `fill_secret`). A mount with the switch off costs nothing. A mount that
switched it on costs, even for a session that never asks for a password: on its first call one `list_pages` and one in-page call per web tab, run at once and each
under one deadline (the sweep, once per shim whatever happens; a stuck tab can delay the model's next call once, by about that deadline), and two reads of the debugging port (a local
HTTP GET each, bounded to 1 s) around each `new_page`; nothing on any other call except a re-check of
the guard's own state in memory and the argument check, and, while a request is open or a value held, one
`list_pages` after a `close_page`, `select_page` or `navigate_page` and, for a navigation to a loopback
or tailnet address on one of the service's ports, a `/health` read; while a value is held, a scan of each
result. A browser server whose `list_pages` hangs costs the first call at most one bound and no other call
anything. The prompt side,
telling a voice to use the tools for a login instead of asking in chat, is `surfaces.md`, which lives
in the agents corpus outside this repo and is not changed here; the tool descriptions say it on their
own.

**Tests.** `src/services/escalation/secret-real-chrome.test.mjs` runs the model as the adversary
against the real escalation server, the real shim, a real headless Chrome and the real
chrome-devtools-mcp (found through `CHROME_BIN` and `CHROME_DEVTOOLS_MCP`, or `google-chrome` on
PATH and the npx cache; **it is skipped, with the reason, where there is neither**, so a box without
them runs the fake-browser tier only), and plays the person in a SECOND, real Chrome that opens the
link, presses the button, types and submits. Four browsers, because what a session has done is part
of what it may do next. A clean session: the tool table against the real server's list, a field in a
frame, a page that replaces `String`, one that replaces `JSON`; the login completing; a console line
forging a page list; a script on the filled page, on another page, after a fragment navigation, as a
`javascript:` address, as a `data:` page and as an init script; request bodies, heap, a trace and a
named file; a "show password" toggle read through `includeSnapshot`, `wait_for`, a snapshot and a
screenshot; closing the page releasing the hold. A second clean session: a popup the page opened, a
trace recording before the ask, a page copying the value into its title, console and text, a GET
login putting it in the address. A session where the model ran script: the opener chain and the
`close_page` chain, an init script, and the service's claim, status and request routes and
`/browser-gate/policy` fetched from a page on the service's own origin and on `0.0.0.0`, with and
without a key. A fourth: a hold coming due clears the field and ends; a crashed shim's value is
cleared by the next shim's first call; a graceful end clears it on the way out. Each ends with a
search of every tool result, both processes' output, the decision log and every file under the
throwaway `$HOME` for the canary in four encodings. `secret-flow.test.mjs` drives the same classes
against a fake browser server whose page really runs the code the shim sends (so they run
everywhere), `secret-admission.test.mjs` fixes the order of a slow gate and a request,
`secret-tools.test.mjs` runs the page code, the guard and the filter against an object model,
including every spelling above and a property-style pass of hostile strings through every argument of
every known tool. Mutations that fail tests: the egress filter off, the session taint off, the
forward-time re-check removed, the page list parsed from relayed text again, the argument check removed,
the hold armed after the fill instead of before it, the orphan sweep off. One does not: opening the
request marker after the first await instead of before it passes `secret-admission.test.mjs`, because
the forward-time re-check and the second look before the person is asked cover it; those two are what
the tests hold. The real-Chrome tier also runs the `isolatedContext` chain against the real browser
server: a plain name is listed and read, hostile names never reach it, and the value stays held. It also registers a service worker as an earlier session and checks that a clean session cannot ask on the site until it is
unregistered and gone, and that a title with U+2028, a tab rewriting its fragment, an error page and two parallel
`new_page` calls still leave the listing confirmed.

### A screenshot the model takes reaches it as a picture

A full-page or retina `take_screenshot` is a PNG of 0.5 to 1.2 MB (670,000 to 1,590,000 base64 characters). The head's agent runtime folds a tool's image into the model's tool result
inside the same character budget as its text, `calculateMaxToolResultChars` in `@librechat/agents`, 400,000 at most, and
an image over it is replaced by `[omitted 1 oversized atomic tool-content block: image_url]`: the person saw each picture
as an attachment, and the model read only "Took a screenshot of the current page's viewport.". chrome-devtools-mcp also
keeps a screenshot of 2,000,000 bytes or more in a file and returns only its path, which the model cannot open either.

So the shim (`guard/model-screenshot.mjs`, on every mount) forwards a model's `take_screenshot` as a JPEG,
quality 75 for the viewport and 50 for a full page (a lower quality the model asked for, WebP, and a `filePath` save are
kept), and replaces an image that is still over 350,000 base64 characters with a sentence telling the model it did not
see it and how to take a smaller one. A picture is never dropped on the way to the model without a word.

### A picture of each page the agent changed

**Off by default. Switch it on per mount with `--page-frames` before the `--` (or `BROWSER_PAGE_FRAMES=1` in the shim's
environment), after reading what it stores below.** A turn in which Vera used its browser shows the page it is looking at, under the tool
call, without opening the handoff, which is an interactive screen and a phone notification rather than a glance.
In a tenant's `tenant.yaml` it is one added line on each browser mount (every profile, so each profile's browser card can show its picture):

```yaml
      args:
        - /app/browser-guard/mcp-shim.mjs
        - --page-frames             # the added line: this mount keeps a picture of each page it changes
        - "--"
        - node
        # ...the browser server and its flags, as before
```

The client mounts carry it beside `--secret-tools` (a picture of a client's portal is a copy of what the person sees, kept for 15 minutes in the container: that is an accepted exposure). `veractl render` copies a mount's `args` unchanged (`render-librechat.test.mjs` pins it for
`--secret-tools`, which is the same mechanism), and the flag needs no schema change: `args` is a list of strings. A new
value is picked up by recreating the `api` container like any other mount change. Other spellings (`--frames`,
`--page-frame`, `BROWSER_PAGE_FRAMES=0` or `true`, a flag after the `--`) do not switch it on.

**What the shim does.** After a successful call of `navigate_page`, `new_page`, `select_page`, `click`, `drag`, `fill`,
`fill_form`, `type_text`, `press_key`, `upload_file` or `handle_dialog` (`FRAME_TOOLS` in `frames.mjs`; never a read, and
not `evaluate_script`, which only reads) it takes **one screenshot of the page that
call acted on** (the call's own `pageId`; for `new_page` the one `[selected]` line of its result), through the browser server
it already drives (`take_screenshot`, JPEG quality 70, a call made on the shim's own behalf and answered to the shim, never
to the model), keeps it **out of the model's context**, and adds exactly one text line to that call's result:
`frame: <32 lowercase hex characters> page: <n>`, 128 random bits and the `pageId` the call acted on (`frame: <id>` alone on a
browser server that does not route by page). The result is otherwise the browser server's own, byte for byte.
The model sees no image and no image tokens; it sees one extra short line, and the card maps *its own call* to *its own
frame* and its own tab, so an old message never shows a newer page (a "latest frame of the profile" route would) and a
turn across several tabs keeps one picture per tab (`docs/develop/head/browser.md`, "The browser card").

**The page is brought to the front first.** With chrome-devtools-mcp and Chrome:
`Page.captureScreenshot` of a tab that is not the active one of its window is never answered, and the browser server holds its
one tool lock while it waits. The shim's own step gave up after 8 s (`click: no frame, it took longer than 8000 ms` in the
container's log) and the model's next call then stood behind the hung one: `list_pages` took over 120 s in the reproduction.
The model acts on any tab by its `pageId` without bringing it forward, which is how most clicks on a second tab lost their
frame. So, after every check below has passed and before the shot, the shim calls `select_page` with `bringToFront: true` on the
page the call acted on (nothing is brought forward for a frame that is withheld; a handoff is withheld before it), and the
captures of one shim run one at a time, so two clicks on two tabs at once cannot take the front from each other between a
page's two calls. A page that cannot be brought forward has no frame.

**Two side effects of bringing a page forward, and what the shim does about them.** The browser server selects the page it is told to bring
forward, which moves the `[selected]` line the model reads in its page lists. With page routing a page tool without a `pageId` is refused by
the server's own input check ("Required at pageId"), so no call of the model can land on the page the shim selected; the shim
still notes the selected page first and puts it back after the shot (`select_page` without `bringToFront`), unless a `select_page` of the
model's own has moved it meanwhile, in which case that is left alone. And **the model's own `take_screenshot` of a tab that is not in
front**, which had the same hang and the same lock stall, now goes through the same step: on a mount with `--page-frames` or
`--secret-tools`, with page routing, and only when the same fail-closed handoff check says nobody drives the profile, the page it names
is brought forward just before the call is forwarded, held there until the answer, and the selection is put back before the model sees the
answer. With the page in front, a screenshot of a background tab is answered (about 100 ms) where it would otherwise hang.

**When there is no frame, and the result is the plain one.** Every one of these is a fail-closed check, in this order, and
each costs the frame and nothing else:

| Condition | How the shim knows |
| --- | --- |
| a typed password is held, or a `request_secret` is open (`--secret-tools` mounts) | `secretGuard.holding()`, `.pendingIds()`, `.armed()`: the same guard that withholds an image the model took, in memory, asked before the shot and again, with the handoff, before the file is written. **On a mount without `--secret-tools` there is no such request and this check is inert**: `chat`'s `browser` is one (see "Not covered") |
| a handoff is open on the profile, or the service cannot be asked, or did not look | `POST /browser-gate/control` with the profile's CDP port and `mutating: false`, asked before the shot and again after it. **It fails closed here**: any answer but `allowed: true` that the service looked at, an unreachable service, a timeout, a non-JSON body, all mean no frame (every other call's control check fails open). The service marks an answer it gave without looking (an unknown profile, a harness with no profiles, a check that threw, a handoff record that exists but cannot be read, a permission error or a corrupt file) `verified: false`, and the shim reads that as no frame. A refusal costs the service's usual decision-log row for a held profile |
| the call's own result shows a bot challenge | `detectChallenge` over the result text, the listing of tabs left out (a wall inside a frame shows in the tree alone) |
| the page itself is a bot challenge | one `evaluate_script` on the shim's own behalf, after the shot and not before it (so a password typed in between is still seen), reads the title, the first 3,000 characters of the visible text and the widgets (`iframe` titles and sources, `cf-turnstile`, `g-recaptcha`, `h-captcha`, `cf-chl-*`, the challenge scripts) and runs `detectChallenge` on them. A click that lands on a wall says nothing of it in its own text (measured: `navigate_page` to a "Just a moment... / Verify you are human" page returns a result the result-text detector does not flag), so this is the check that catches it. A page that cannot be read at all gets no frame. It is not `take_snapshot`: a second snapshot would renumber the model's `uid`s |
| a password field of the page holds a value | the same read: any input with a non-empty `value` that is `type=password`, has an `autocomplete` hint of a password, or is named, identified, labelled or given a placeholder like one in English, Italian, French, German or Spanish (a "show password" toggle makes the field type=text). Fields inside a shadow root or an iframe are not searched. A login in progress is not a page to keep a picture of (bullets in the usual case, the clear value behind a "show password" toggle). An answer that does not carry the field is treated the same way |
| the call failed, or the screenshot does not come back as a JPEG or PNG (by its first bytes, never by the mime type) within `BROWSER_FRAME_TIMEOUT_MS` (8 s for the whole step) | the result is forwarded as the browser server gave it. `chrome-devtools-mcp` does not return a screenshot of 2,000,000 bytes or more: it writes it under `<tmpdir>/chrome-devtools-mcp-XXXXXX/` and answers with "Saved screenshot to <path>." That file is outside the store, the time to live and the cap, so the shim removes it (the file and its directory, and only that exact shape of path, never through a symlinked directory), including when the browser server answers after the shim gave up waiting |

The checks cost a read of the page, two `/control` calls and a screenshot, and that delay is on the model's result for these
calls only: the cost is small: against a real Chrome on a local page, `navigate_page` took about 200 ms without the flag and 450 ms with it, and a read such as `list_pages` costs nothing extra. `mcp-shim-dark.test.mjs` still compares the bytes of a session
through the shim with the flag off to the verbatim baseline, and they are equal: with the flag off there is no call on the
shim's own behalf, no file, no line and no timer.

**What is stored, where, for how long, who can fetch it.**

- **One JPEG per frame** (a PNG if the browser server ever returns one), at most 2 MiB, named `<id>.jpg`, with a small record
  beside it, `<id>.json` (0600 as well): the profile's debugging port, the `pageId`, the host (a host and a port, never a path,
  query or credentials), the page's title (one short line, left out when Chrome made it up from the address, which carries the
  path), the tool and the time. The record is what lets the store keep a tab's newest picture; it holds nothing a page chose
  beyond that title. In
  `/tmp/vera-browser-frames` **inside the head's container**. Not a volume, not a git checkout, not the host: it is
  gone when the container is recreated, and a graceful end of the shim removes the files it wrote. The directory is 0700 and
  the files 0600, owned by the container's user (`1000:1000`); the shim refuses a directory that is a symlink, belongs to
  someone else, or is not a directory, and writes under a temporary name and renames, so nothing reads half a picture.
- **15 minutes** (`BROWSER_FRAME_TTL_MS`, shim, unchanged: privacy, not widened) and **at most 40 at a time**
  (`BROWSER_FRAME_MAX`, so a turn across several tabs keeps one picture each; at 100 to 300 KB each,
  under 12 MB of the container's `/tmp`): every write and a timer every minute remove what has expired, and a write over the
  cap removes the oldest first, **except that the newest picture of each tab** (profile port and page number, from the records;
  the tab of the picture being written counts as having a newer one) goes last, so a busy tab's older pictures make room before
  another tab's only one does. A picture with no record is of no known tab and goes before any tab's newest. The head's route enforces the 15
  minutes itself by the file's modification time, so a missed sweep serves nothing stale, and removes an expired file it meets.
  A shim that is killed rather than ended (SIGKILL, an out-of-memory kill, `docker restart`, which keeps the container's
  filesystem) cannot remove its files: they stay on disk, never served, until the next shim starts and sweeps or the container
  is recreated. That is why the card says the copy is available until a time, not that it is deleted then.
- **Fetched only through `GET /api/browser-frames/<id>`** on the head, behind the head's own signed-in session
  (`requireJwtAuth`). The id is checked against `^[0-9a-f]{32}$` before any file is touched; anything else, a missing or
  expired frame, a file that is a symlink or readable by others or not owned by the process, a body that is not a JPEG or a
  PNG, or one whose extension disagrees with its bytes is the same bare `404`. **Any signed-in session of the head can fetch a
  frame it has the id of**: the id is 128 random bits and is given only in the result of the call it belongs to, so it is
  reachable by whoever can read that conversation. This head serves one person; a head with several unrelated people would
  need the frame bound to a conversation, which this does not do.
- The card (`docs/develop/head/browser.md`, "The browser card") fetches it with that session and holds it as a blob URL for as long as it is
  on screen; nothing is cached by the browser (`no-store`).

**Not covered, said plainly.**

- **`browser` carries no `--secret-tools`**, so the typed-password guard (a held value, an open request) can never be true on
  that mount: what stands between a password and a frame there is the handoff check, the bot-challenge
  checks and the password-field read above, not the secret tools' guard. The three client mounts have both, so on them the secret tools' guard withholds a frame too while a typed password is held or being asked for. A password the model types with `fill` or
  `type_text` (a prompt forbids it, nothing can tell) is in the page's field when the call returns, so the field read withholds
  that frame; the frame of the call that follows it is withheld too, until the page navigates or the field is cleared.
- It **is a copy of whatever Vera sees**, on the container's disk for up to 15 minutes: the personal profile carries
  the person's Google, GitHub and social sessions, so a frame can show a mailbox, a bank page or a document. It is
  not redacted. The bound is the time, the count, the container boundary and the conditions above, nothing finer.
- A password the page shows in a field that is not a password field, or in its own text (a welcome line, a re-drawn field),
  is in the frame: the field read looks at password inputs only, and the screenshot is not read at all.
- The challenge check is a detector with the gaps `challenge-detect.mjs` has, and runs page script (one `evaluate_script` per
  frame, read only) in the page the model is driving; a page that lies to it gets a frame of itself, which is a picture of a
  page the person could open anyway.
- A same-uid process in the container (the MCP children) can read the directory; the container's own user is the boundary.
- A card exists only for the head: the same file is not reachable from the host, the escalation service or a worker.
- The frame is taken after the call returned. A page that finishes loading, redirects or opens a dialog afterwards is not in
  it; the next page-changing call has its own.

| Setting | Default | What it bounds |
| --- | --- | --- |
| `BROWSER_FRAME_DIR` | `/tmp/vera-browser-frames` | where the files are (tests only; the head reads the same default) |
| `BROWSER_FRAME_TTL_MS` | 15 min | how long a frame is kept (the head's route enforces the same 15 minutes) |
| `BROWSER_FRAME_MAX` | 40 | frames kept at once; the oldest goes first, each tab's newest last |
| `BROWSER_FRAME_MAX_BYTES` | 2 MiB | the largest picture stored |
| `BROWSER_FRAME_TIMEOUT_MS` | 8 s | the whole step, from the first check to the written file |

**Tests.** `guard/mcp-shim-frames.test.mjs` (37 tests) runs a real shim against a fake browser server and a fake
escalation service: a frame after each page-changing tool and none after a read; the one extra line and no image in the
result; a 0600 file in a 0700 directory; the page the call acted on (and a new tab's own page); nothing without the flag, in
any other spelling, and an unchanged tool list; no frame for an error result; none for a handoff that is open, a service that
is down, answers garbage or anything but `allowed: true`, or that opens while the picture is being taken; none for a
challenge in the result, on the page, or on a short page with a captcha widget (and one for a long page that merely carries
the badge); none for a page that cannot be read, a shot that is not a picture or never comes back, and no file written after the
deadline; PNG kept as PNG; the cap, the oldest dropped and the expiry; the files gone at a graceful end; and, with
`--secret-tools`, no photograph at all once a `request_secret` is open (the same click is framed before it), including one that
opens while the picture is being taken. Each of the five protections added by the review of this change (the late write, the
control answer that did not look, the password-field read, the oversize temporary file, the post-shot password check) was
removed in turn from the shim and the test that holds it failed. The store's own
tests refuse a body that is not a picture, a size over the cap, a directory of someone else's, a symlink and a plain file.

### The browser panel: every profile, live, in the head

**Off by default: `features.browserPanel` (needs `browser` and `escalation`, and `auth.kind: email-only`, see "Who may see it" below).** The per-profile card in the chat only knows what
a tool result said, so it is as old as the last call. With the flag on, the head shows the browser as it is now in a fixed,
resizable panel on the right, in the right panel slot (a column
only while the chat keeps at least 560 px beside it, a drawer over the chat's right edge on a narrower row, a bottom sheet under 768 px).
The header's globe toggle, at the right end of the header, opens it, and carries a live dot and the number of open tabs only while the
panel is open: the tabs need the panel's own stream. Closed, the toggle knows what the activity feed says (below) and no more: whether a profile runs, "In use" while the
Vera drives one, amber "Needs you" for a browser question the panel was not brought forward for. Before the feed answers it says "Browser" and makes no status claim. The chat keeps one line per profile per turn that opens it. The layout is the sketch the owner chose
(`docs/develop/decisions.md`): a chip per profile of the tenant (all of them, in every
conversation, "spento" when its port does not answer; the profiles the Settings area made are chips too, by the name that was typed, see "Which profiles it lists"), the chosen profile's tabs with a thumbnail, title, address and a badge
(`In primo piano`, `ferma`, `nascosta: <reason>`, cut to the card with its full words as a tooltip; an empty `about:blank` or new-tab page is "Scheda vuota", never "pagina riservata"; its avatar, in the card, in the blank history step and in the phone strip, is a dashed page icon (`BlankTabIcon`, the size of the `xs` logo tile), never the letters of "Scheda vuota"), one large picture of the chosen tab that follows the page near live (a "Live" chip while a front frame is under 3 s old, else its age), the tabs as a wrapping grid of cards (`repeat(auto-fill, minmax(8rem, 1fr))`, two columns at the default 440 px, more when the panel is wider, carried by the panel's own vertical scroll: no row that scrolls sideways), and that tab's navigation history as a
list of steps with the current one marked and the forward ones in grey. The front-tab badge says only that the tab is in front,
never who is driving it: Vera or the person may be. The panel's only action is "Prendi il controllo", which
starts the same screen handoff `request_handoff` starts (or, on a profile with a handoff already open, opens its screen: the button stays on and says "Su questo profilo c'è un handoff aperto"), and the screen opens in full screen with the remote fit (the button, a link or push with `control=1`, the panel's question, the person's own open handoff shown again after a reload, and the Settings wizards; Escape or the toolbar button leaves it). When that handoff (`requestedBy: person`) ends with no answer inside its window,
the chat line names the profile as the panel does ("Il controllo del browser Main è scaduto senza risposta; il link è revocato.",
`escalation/handoff.mjs` `expiredLine`) and does not say a requester stays blocked; a handoff Vera asked for keeps
"Handoff su `main` scaduto senza risposta; ... Chi lo aveva richiesto resta bloccato." A gated click's Yes and No stay in the chat as the approval card and
also show in the panel, on the profile that asked; one answer resolves both.

**The head opens and closes the panel by itself (`docs/develop/decisions.md`, "Browsers" and "How the browser panel opens and closes").**
*One activity state.* `client/src/hooks/Activity` derives, per conversation, what Vera is doing (idle, thinking, writing, using a tool with its
connector, driving a browser with its profile, waiting for the person on an approval, a question or a handoff, failed) from the newest
message's tool calls, `isSubmitting`, the pending approval, the person's open questions, and the activity feed. `reduceActivity` is a pure
function and `useActivitySync`, mounted once in `Presentation`, is its only writer; a component reads `useActivity`. It is derived from state, not folded from stream events, so a turn resumed
after a reload reads like one watched from its start. `hooks/Activity/__tests__/activityModel.spec.ts` replays five recorded turns (a plain answer, a tool call, a browser call, an approval, a failure).
*The activity feed.* `GET /live/activity` on the live service, `GET /api/tenant/browser/activity` on the head, is a second kind of stream the head keeps open whenever the page is
visible, panel or not: per profile whether it runs, who holds it (`handoffBy`) and `changedAt`, when its tabs last moved (a tab opened, closed or navigated, another one in front; the service's clock).
It carries no title, address, history or picture, the reader reads for it only each tab's visibility (no `Page.getNavigationHistory`), and **no capture ever starts for it**: `wantsPictures` counts only subscribers that
asked for pictures, and `live-reader.test.mjs` and `live-server.test.mjs` pin that with the fake debugging port. A profile that something other than the chat navigates therefore shows within about 2 s: a profile whose tabs moved in the last 6 s (`BROWSER_BUSY_MS`) reads as in use.
*Opening.* `useBrowserPanelAuto` (in `Presentation`, beside the slot) opens the panel on the first browser call of a turn, on that profile (`ActivityState.drives`: the voice's own call, or one of a helper it handed the work to, read from the helper's live transcript), on the 300 ms frame easing with its content fading in
and the picture's edge lit while it drives (below; there is no "driving" badge); and brings it forward for a handoff Vera asked the person to take, on that profile (a handoff opens the profile's screen, as its push
does). No approval opens it: the yes is asked in the chat and the toggle turns amber. The change is the head's, not the person's: `rightPanelAuto` marks it, and neither the opening nor the closing is written to the remembered key
(`browserPanelExpanded`). A close the person makes while a turn runs holds until the next turn: nothing reopens it, a reload of the page included (the tab keeps when the close was made, in `sessionStorage`, and it holds only a generation that had already started by then), an approval waits in the chat and the toggle turns amber.  On a phone nothing
rises by itself: a strip above the composer (the site's logo, the page's title, a small live picture, a still dot and the step under way in words, with no subject: "Reading the page") says so and a tap opens the sheet; the strip is the panel in its small form, so the picture stream is open
for it under the same capture rules. Under reduced motion the panel simply appears and disappears.
*A hidden page.* Hiding the page only pauses capture: both streams (`useLiveSse`'s `paused`) close their connection but keep the last live state, the last activity feed and the held pictures, so nothing the person sees changes. On return the connection reopens behind the last state, with no loader and no `connecting` flash, until the first event replaces it. The feed's ages are read at the moment the page was hidden (`ActivityFeed.frozenAt`) until its first event after the return, so a profile driven by someone else does not read as idle for the silence alone and the head neither closes nor reopens the panel because of visibility. A turn or handoff that really ended meanwhile closes the panel as usual. Only a closed panel (or the stream disabled for another reason) drops what the stream held.
*Closing.* The moment the turn has ended and nothing holds it (no approval pending, no handoff open, no profile driven by someone other than this chat), a panel the head opened closes, and the phone strip goes with it: no grace, no countdown, no pin ("Tieni aperto" and the "done" pill are gone). The chat's own last moves are not another driver's: the feed keeps a profile busy for 6 s after its tabs last moved, so at the end of the turn the head remembers the feed's `changedAt` of every profile the chat called (`ActivityState.touched`, `baselineOf` in `autoModel.ts`) and counts such a profile as driven by someone else only if its tabs moved after that; a profile the chat never called counts from its first move. A panel the person opened never closes by itself.
*Motion.* The frame keeps the right panel's width easing (`motion.panelMs`, `motion.panelEasing`); tabs and chips fade in, the live dot and the chips change colour on `motion.fastMs`, and while Vera drives the profile a light runs round the picture's blue edge (a conic gradient in `--status-info` over a thin `--status-info-border` frame,
the `browser-edge-running` class in `style.css`, a 2.4 s loop that stops with the drive; a still blue edge under `prefers-reduced-motion`). The waiting pill for an approval or a handoff stays. The dock rule is the right panel's (`rightPanelModel.ts`: a column only while the chat keeps 560 px beside the panel's width, 440 by default); the browser model keeps no copy.

**Where it reads from.** `browser-live` service (`src/services/browser-live/live-server.mjs`, `live-reader.mjs`) reads each
browser mount's own debugging port (the one in its `--browserUrl`) from the host: `/json/list` for the tabs, one CDP connection per
profile for each tab's `Page.getNavigationHistory`, and the front tab's picture. A container browser is read the same way
through its front: the front scrubs the websocket address from `/json/version`, so when that answer has none the reader asks the raw door,
`/cdp-raw/json/version` (docs/develop/servers/browser-container.md), and opens the socket it names, both with the bearer the head already derives for that
port (`authorizationForPort`), sent only to the profile's own loopback port; without that bearer it connects to nothing, shows the tabs it can list
with none in front and no picture, and writes the reason once to its log.
It serves a Server-Sent Events stream
(`GET /live/stream?pictures=0|1`) and a picture (`GET /live/picture/<profile>/<tab>`) on loopback, and the head's routes
(`/api/tenant/browser/*`) proxy them for the signed-in person with the key the head already shares with the escalation service
(`<state>/browser-gate.key`, 0600, header `x-browser-gate-key`, read on every request). Like the escalation service's `/browser-gate`
routes it refuses a request whose Host is not its own loopback address or that carries an `Origin` or `Sec-Fetch-Site`, so a page the
model drives cannot make the box fetch its own tabs. Tabs and history are read about every 1.5 s (`pollMs`) and **only while a panel is
connected** (a panel that is closed asks for `pictures=0` and gets no picture; with nobody connected the service reads nothing and
drops every picture and connection). **Near live:** while a panel that asks for pictures sees a running profile, that profile's front tab is captured in a loop of its own
about every `BROWSER_LIVE_FRAME_MS` (800 ms; `0` goes back to one picture per poll), the next shot never starting before the last one
ended (a slow page slows its own frames and queues nothing); a tab that has just come to the front is shot at once; and a tab shown in a
window of its own (visible, not in front, which is where a tab opened over CDP goes) is shot too, one at a time every
`BROWSER_LIVE_BACKGROUND_MS` (4 s, `backgroundTimeoutMs` 1.5 s), a hidden tab never, and one whose shot is not answered is not tried
again until its address moves. Each frame passes the same checks as before it is kept, with the page reads in flight beside the shot
and the person check asked again after it. A picture carries `at` (when it was last seen current, so it moves on every capture) and
`rev` (which image it is: it moves only when the bytes do, so the panel fetches an unchanged page once).

**What it never does.** It never calls the broker's `ensure`: a profile whose port does not answer is shown as off and stays off.
It never opens, closes, focuses, navigates or raises a tab; the commands it sends are `Target.attachToTarget` (flattened),
`Runtime.evaluate` of `document.visibilityState` with `document.hasFocus()` and of the frame probe, `Page.getNavigationHistory` and `Page.captureScreenshot`
(`live-reader.test.mjs` pins the list). It never captures a tab that is hidden, because `Page.captureScreenshot` of a
background tab is never answered and the shim's answer to that, bringing the page to the front, would take the window
from a person driving the profile: **there is one front tab per profile**. A tab opened over CDP gets a window of its own and
every window's tab reads `visibilityState` `visible`, so visibility alone
badged them all; `document.hasFocus()` is true only in the focused window and follows `/json/activate`, while `/json/list` and
`Target.getTargets` order do not follow it across windows. The front tab is the visible tab that has focus, else (no window has focus)
the first visible tab of `/json/list`. A blank step of a tab's history (`about:blank`, the new-tab page) is an empty step, "Scheda vuota",
like a blank tab, never "Pagina riservata". A hidden tab
keeps the last picture it had while it was in front until its address changes. The capture is a loop of single shots, not a CDP screencast
(near live, above): every frame must pass the withholding checks before it is kept, and a screencast would push frames the reader has
not been able to check.

**What is never photographed (the closed door).** A live picture of a logged-in Chrome is the most sensitive thing this product
streams, so the rule is a closed door with a short list of rooms opened (`live-policy.mjs`, `src/tenant/browser-live.mjs`):
- **Only `http:` and `https:` tabs** get a picture: never `chrome:` (its password pages included), `chrome-extension:`, `view-source:`,
  `file:`, `about:` or anything that does not parse.
- **A host on `neverPicture`** gets none. The product's built-in list (`DEFAULT_NEVER_PICTURE_HOSTS`) covers password managers
  (Vaultwarden, Bitwarden, 1Password, LastPass, `vault.*`, Dashlane, Keeper, Proton), banks and payment dashboards (`*bank*`, `*banca*`,
  PayPal, Stripe, Adyen, Braintree, Nexi, Revolut, Wise, N26, Poste, the Italian banks), account and security pages
  (`accounts.google.com`, `myaccount.google.com`, `appleid.apple.com`, `login.microsoftonline.com`, Microsoft account) and the pages
  that pair a session with a QR code (`web.whatsapp.com`, Telegram Web, Signal) and AWS's sign-in confirmation and device-code pages (`signin.aws.amazon.com`, `device.sso.<region>.amazonaws.com`, `*.awsapps.com`, which show the code a developer tool uses to take over a session; GitHub's and Microsoft's device-code pages sit on a path of a host that also serves ordinary pages, so a host list cannot name them; Microsoft's lands on `login.microsoftonline.com`, already listed): **whoever holds the stream could scan the code and take
  the session over**. A tenant's own `browserPanel.neverPicture` is added to it, never replaces it.
- **A tab whose title or path says a word of `neverPictureWords`** (built in: `vault`) gets none, on any host.
- **A profile the tenant set `browserPanel.pictures.<mount>: off`** is shown with its tabs and history and no picture, and the panel says so.
- **Read in the page** before the picture is kept, beside the shim's password read: an `autocomplete="one-time-code"` field, a card
  field (`autocomplete="cc-*"`), or an iframe from a card processor (Stripe, Adyen, Braintree, PayPal, Nexi). The same read returns where
  the tab is *now*, so a tab that moved to a closed-list page between the list and the shot is dropped. These are top-document reads, as
  the shim's: a card field inside a cross-origin frame that is not a processor's is not seen. An answer that is not the read's shape withholds.

**What a withheld or denied tab shows.** Its site (`https://host/`), a fixed title and **no history**: the title of a Gmail subject
with a code in it, a path with a reset token and the pages visited before the panel opened do not leave. A step of a shown tab's
history that is on a closed-list page is the same, in its place. In every address, **a path segment that looks like a token** (20 or
more characters of base64 or hex that are not a plain lower-case slug) is replaced by `…`. The tab list is read whether or not a
panel asks for pictures, and the page-level reads above run only on the front tab at a capture, so **a background tab that is not on
the list is shown by its title and path as the browser gives them** (a mailbox's subject lines are the case to know).

**Pictures are withheld where the shim withholds a frame**, with the shim's own functions (`frameProbeFn`, `probeText`,
`probeHoldsPassword` from `frames.mjs`, `detectChallenge`): a person holds the profile (the escalation service's
`/browser-gate/control`, **fail closed**, asked before the shot and again after it, and never answered with `verified: false`), the
page cannot be read, a password field of the page holds a value, or the page is a bot challenge. The badge says which
(`immagine nascosta: password`, `verifica anti-bot`, `sei tu al comando`, `pagina non leggibile`, `pagina riservata`, `dati sensibili`). While a handoff is open the
refusal is asked again at most every 10 s, because the service writes a decision-log row for each refusal. **One guard it cannot
read**: the shim's in-memory "a `request_secret` is open" lives in the shim's process in the head's container. What the reader
covers is the page itself, a field holding a value, which is what a typed password leaves behind; a picture taken between
`request_secret` and `fill_secret`, with the field still empty, shows an empty field. Pictures are JPEGs **in memory only** (never
on disk), at most `BROWSER_FRAME_MAX` (40) for `BROWSER_FRAME_TTL_MS` (15 minutes), the front tab's last to go, of at most
`BROWSER_FRAME_MAX_BYTES` (2 MiB). A tab's address is shown as origin and path, never the query, the fragment or credentials
(`live-history.mjs`); a title is one printable line of at most 120 characters.

**Which profiles it lists.** Every profile the person may use, not only the ones a voice mounts: the tenant's browser mounts, and the profiles the
Settings area made (`<state>/settings/browser-profiles.json`, with the owner each was made for) that the box's registry still lists, through the
harness adapter's `list()` (`src/services/browser-broker/profile-access.mjs`, asked by the live service every 10 s while a panel is open
and by the escalation service, so the two never disagree). A made profile is named as typed (`e2e-scratch`), a mount by its title. A mount is reached by `canReachServer` and a made profile only by the person it was made for
(a record of a made profile with no owner is nobody's; no role overrides an owner). `?browser=<name>` resolves by the panel's name or the registry's own.
A profile of the machine that is neither mounted nor made here is nobody's, as in the Settings area, unless the tenant sets
`browserPanel.machineProfiles: true`: then every profile of the registry is listed, named as the registry names it (`scratch`), and the
ones no mount drives and Settings did not make are the installation's, for its owner to use. It is off by default because the registry is the machine's,
and on a box that serves several tenants it holds the others' profiles and the operator's own.

**Who may see it.** Each person sees and takes only the profiles they may use, and the schema has no condition on `auth.kind`. Every request to the live
service carries the person's signed identity on top of the shared key (audience `browser-live`, capability `browser.use`), and the stream, the pictures and the
take-control button are scoped by `mayUseProfile` (`src/services/browser-broker/profile-access.mjs`): a mount is reached by `canReachServer` (a mount with an `owner` is
that person's alone, and the installation's owner does not get another person's), a profile Settings made only by the person it was made for. A picture of someone
else's profile is a 404, and the escalation service's `/head/screen/*` ask the same question by the profile's host name
(`mayUseProfileNamed`): another person's handoff, screen or profile is "not found", never "forbidden". This is the app's separation. The browser's own is below.

**Isolation at the browser.** The scoping above stops the head from showing or handing over another person's profile; it does not stop a process that
opens a TCP connection to that profile's debugging port. What does, per harness:

- Each profile is a container behind a per-profile bearer (`docs/develop/servers/browser-container.md`, "Isolation between people"). The front accepts only
  that bearer on `/mcp`, `/cdp`, `/screen` and the screen's `/websockify` upgrade, Chrome's own port is not published, and another container runs on a network that cannot
  reach another's published port at all. `deploy/install/browser-isolation-proof.sh` is the Docker-in-Docker proof of exactly that.

**Take control.** The head's `POST /api/tenant/browser/handoff` calls the escalation service's `POST /head/handoff/request` (the head's key, the signed identity for audience `escalation`, `browser.use`;
`src/services/escalation/head-handoff.mjs`; refused when the flag is off; it answers `{ granted, deadline }`, never an address, and with `withTicket: true` the screen's single-use ticket), which calls `requestHandoff` with the profile name
the live service reported for that profile (`handoffProfile`, from the harness's `browserProfiles.list()`; absent, the button is off). **A profile that is
off can be taken**: the head surface starts it first through the adapter's `up` (`ensureUp`, idempotent), and the panel shows "Starting <profile>…" while it
comes up; a start that fails is the answer, in words, and no handoff is opened. The handoff's gate is created **silent** (`silent: true`, `requestedBy:
"person"`): the person is looking at the screen already, so no push goes to their devices (`gate-delivery.mjs`; one Vera asks for is
pushed as ever). The request may carry `page`, an `http(s)` address (the head answers 400 to anything else), and the handoff opens the window on it: the browser wizard's sign-in step passes the site's sign-in page.
It is recorded as requested **by the person** (`requestedBy: "person"`), not by Vera: `end_handoff` closes only a handoff the
Vera asked for, so it refuses this one, and text on a page that talks the model into calling it cannot end the screen while the person is
typing. The phone push and the screen's gate behave as for any handoff; the reason they show is the tenant's own wording
(`panelHandoffReason`, in the tenant's locale) and names no person. A second handoff on a profile that has one open is refused with the reason, except for the person's own: a handoff opened *for* them (by their agent, a voice, a run or a connected machine's agent) is theirs to
take, so their take-control on that profile is attached to it (`requestHandoff` answers `{ granted: true, attached: true }` with the open handoff's id, gate and
deadline, and makes no second record, browser handoff or gate) and answering it from the screen resolves the gate its asker waits on. Anybody else's handoff on that profile
still refuses, and the refusal names who holds it (`alreadyOpen`: the requester and the deadline); another person's is "busy" and nothing more. A handoff on another profile is no obstacle.

**Several handoffs at once.** Every profile that waits for the person is marked on its chip and named in a banner under the chips. What the head
brings forward by itself never replaces the screen on show; a tapped push or banner opens its profile without ending the other, and going back to a
taken profile reconnects with a fresh ticket. A held profile has an "End the handoff" button that closes it without opening its screen.

**The screen, inside the panel.** With the handoff held, the panel shows the profile's live screen itself (`ScreenView`,
noVNC): the person clicks and types on it, on a phone too (tap is a click, a long press a right click, two fingers scroll, a keyboard
button types, a paste button sends the clipboard). It reaches the screen over the head's own session, never a link: the page gets a
20-second single-use ticket from the head (in the answer to the start, or from the ticket route when the stream says the handoff is
already held) and opens a same-origin WebSocket that the head bridges to the escalation service's loopback
`/head/screen/<profile>` (`docs/develop/servers/handoff.md`, "The screen is shown inside the head"). A handoff Vera asked for opens
the same way: its push carries `/c/<conversation>?browser=<profile>&control=1`; the panel opens on
that profile in control mode. Closing the panel leaves the handoff to its deadline (20 minutes); **Done** ends it.

**The screen starts as the page, and how long it took is logged.** From the press until the first frame of the screen is drawn the panel
keeps the last picture of the chosen tab (taken when control was asked for, dimmed) with a pill that names the step; a tab whose picture is
withheld has the brand mark on the plain box instead. The wait is short because the noVNC chunk is fetched when the button is offered and
loads while the screen opens, a handoff the stream says is not held is started at once and its answer carries the ticket (one request), and the
socket opens the moment that answer arrives. Each step is logged, so a slow handoff says where it was slow (`docker logs <head>`, the
escalation service's `handoff.log` and the browser container's own log):

- the browser container: `runtime: window took N ms (display a ms and shell closed b ms in parallel, headed browser ready c ms later)`, only when nothing had driven the browser yet
  (`docs/develop/servers/browser-container.md`);
- the escalation service, `handoff.log`: `handoff <id> (<profile>) granted in N ms (slot a, screen b, gate c)`, where `slot` is the `flock`
  child of `handoff-lock.mjs` (taken without holding the service's event loop) and `screen` is the browser container's answer; and on its own log
  `take control of <profile> granted in N ms (browser a, handoff b)`, `browser` being the start of a profile that was off;
- the head: `[tenant/browser] handoff of <profile> granted to user <id> in N ms`, and, reported by the page once the first frame is drawn,
  `[tenant/screen] <profile> live in N ms (handoff started; granted a, socket b, connected c, frame d)`. `live in N ms` is the time from the
  press to the drawn screen; the target is a median under 3 s and a slowest under 6 s over ten handoffs
  (`docker logs vera-librechat 2>&1 | grep 'live in'`).

What keeps the steps before the screen short: the profile list a take-control starts with reads the made profiles' volumes side by side (one `docker volume inspect` process each, through the broker), so its time is that of the slowest and not the sum, and probes the tenant file's profiles meanwhile; the screen's headers for a made profile the process has listed do not read the daemon again; and every raw hop of the screen's stream (the container's door, the egress sidecar's pipe, the escalation service's bridge) sets `TCP_NODELAY`, since the stream is small messages that each wait for an answer.

**"Ho finito".** "Done" in the screen calls the head's `POST /api/tenant/screen/<profile>/done`, which asks the escalation service's
`/head/screen/done`: a handoff recorded `requestedBy: "person"` is closed at once with the very `endHandoff` the chat's `end_handoff` uses
(`requester: "person"`); one Vera asked for is answered "I'm done" on its own gate (which resumes whoever waits), and
the screen closes with it within seconds. The panel knows which is which from the live stream: each profile carries `handoffBy`
(`person`, `other` or `null`), taken from `heldBy` in the `HUMAN_HAS_CONTROL` answer of the escalation service's `/browser-gate/control`
(`person` only for `requestedBy: "person"`; no Vera name is ever sent). The stream keeps `handoffProfile` while a handoff is held.

**The conversation resumes by itself.** The chat voice does not exist between turns, so a handoff it asked for used to end with
"write here to pick it up". Now the handoff's poller (`pollAndClose` in `escalation/handoff.mjs`) asks the head to start the conversation's
next turn when the person answers it (`resumeAfterHandoff`, then `resume` in `src/services/notify/librechat-say.mjs`, which calls the head's
`POST /api/tenant/resume` with the inbox sender token). A take-control the person started from the panel resumes the conversation it was
started from only when that conversation's latest turn called a tool of the same browser mount (the head decides, `latestTurnUsed` in
`api/server/services/tenantResume.js`); a handoff resumes on its gate as before, an expired one never resumes. The head waits for a
turn that is still answering, then admits one `continue` delivery of the agent trigger service under the thread's leaf, as the
conversation's own person, and tells the open tabs (`resume` on the inbox stream) to listen for the run. The turn's input is a fixed
English line the model reads plus one JSON line; the chat draws it as a system line ("Hai restituito il browser Main",
`Parts/browserReturned.ts`), never as the person's words. When the head cannot be reached or refuses, the old line is posted instead.

**Full screen.** The screen's "Full screen" is a fixed layer over the viewport (not the browser's Fullscreen API, which ends on
Escape, a key the remote page may want). While it is on and the stream is live, the panel calls the head's `POST /api/tenant/screen/<profile>/fit`
`{width, height}` (a box narrower than 800 px is asked for at 800, same shape; at most 4096 a side), which asks the escalation service's
`/head/screen/fit` (`screen-fit.mjs`, reached only through `screen-route.mjs`: the caller's own open handoff, the head key, the signed identity; no
route the model can call). The service gives the profile's Xtigervnc a custom RandR mode of that size (`xrandr --newmode/--addmode/--output`,
never `--fb`, which leaves the output disconnected) and maximises the Chrome window over its debugging port (`Browser.setWindowBounds`), so the
remote page is drawn at the viewport's size. On a container profile the display exists only during the handoff (`docs/develop/servers/browser-container.md`, "The screen a person takes over"): the fit runs after the screen is open, and a display that went with the handoff's end is a display that is gone, so the record is dropped. **What it changed is recorded first**, in `~/.local/state/agent-escalation/screen-fit/<profile>.json`
(handoff id, display, original mode and window bounds, the modes made), and put back by `POST .../unfit` on leaving full screen, by "I'm done" on
the person's own handoff, and by the screen route's sweep when the handoff is no longer open or no screen socket has been attached for 8 seconds
(a reconnect asks again once live). The service also runs `restoreStale` at start, so a restart in the middle never leaves a profile at the
phone's size. Only the first page's window of a profile is resized.

**Settings.** `features.browserPanel` is the tenant's switch, and the `browserPanel:` block of `tenant.yaml` holds the rest, each field with a
default (`src/tenant/tenant.mjs`, `BrowserPanelSchema`): `neverPicture` (host patterns added to the built-in list), `neverPictureWords`
(words added to `vault`) and `pictures` (`<mount name>: on|off`, default `on` for every profile). The port is `BROWSER_LIVE_PORT` (default 8326,
`src/tenant/browser-live.mjs`); the profiles, their ports and their chip labels come from the tenant's browser mounts (`--browserUrl`
and the mount's `title`, without the word "Chrome" and the words that only joined it to the name: "Chrome di Alice" and "Alice's Chrome" both read
"Alice", while "My Chrome" is kept whole; `profileLabel` in `live-history.mjs`). Nothing in the service names a tenant, a person or a profile.

**Tests.** `live-history.test.mjs`, `live-reader.test.mjs` (against `fake-cdp.fixture.mjs`, a real WebSocket server) and
`live-policy.test.mjs`, `live-server.test.mjs`: the closed door (schemes, hosts, words, the per-profile switch, the one-time-code, card and processor-frame reads, a tab that moved before the shot), a withheld tab's host-only shape, token path segments; the tabs, history and addresses; a stopped profile stays stopped and is only read by one GET; only the front
tab is shot and only with a panel asking; the withholding for a password, a challenge, an unreadable page, a person holding the
profile (before and during the shot) and an unanswered check; a hung screenshot; everything dropped when the last panel leaves;
the cap and the expiry; and the key, Host and `Origin` checks. The service's configuration, the schema flag and the head's env lines have
their own tests (`service-values.test.mjs`, `tenant.test.mjs`, `render-env.test.mjs`).

#### Logos in the panel

A tab and a step of its history are drawn with the logo of their site. `GET /live/logo/<profile>/<site>` (head route
`/api/tenant/browser/logo/<profile>/<site>`) answers it, with the same key, identity and Host checks as the rest, and only for a site the
caller's own profile has open or has just been to (`reader.logoSites`: an open tab's host, with the icon address Chrome's tab list gives for the
page as a hint, and the hosts of its history steps). Never for a blank tab, a page on the closed list (`neverPicture`, the same list that withholds
its picture) or a history step shown as "Hidden page": nothing is fetched for a page the panel will not describe, and the page draws a letter mark.
The fetch is `src/render/logos.mjs` (address policy, caps and what may come out are in `docs/develop/servers/settings.md`, "Logos"); the hint is used only
when it is on the same site. `GET /live/palette` answers the tenant's `brand.palette` (`/api/tenant/browser/palette`), the hues the letter mark of a
site with no logo is chosen from by name; Settings has the palette in its own state.

#### Several users

The panel service (`browser-live` service) asks for more than the
head key. Every request (`/live/stream`, `/live/picture/<profile>/<tab>`) must also carry the head-signed identity
(`x-vera-identity`, audience `browser-live`) of a person who holds `browser.use`: no identity is 401, a person
without the capability is 403, and the key is still checked first. `/health` stays open on loopback and says only how
many clients are connected.

What it enforces, per request:

- **The stream shows only the caller's profiles.** A profile is a browser mount; `canReachServer` decides. A mount with
  an `owner` is that person's alone, and the installation's owner and admins do not see it either. A shared mount is
  reached by the roles whose `connectors` list it.
- **A picture of a profile the caller cannot reach is 404**, the same answer as a tab that has none.
- **A profile nobody allowed to see it is watching is never read.** Each subscriber carries the set of profiles it may
  see; the reader opens a profile's debugging port (and takes its pictures) only while a subscriber that may see it is
  connected. A tab of B is not read, even once, for A's panel.

What the host does NOT enforce, because the host has no identity there: the browser mounts themselves. The profile
broker and the shim run in the head's container once per mount and know no user; a tool call on `browser-b` made on
behalf of A is not refused by them. The fork must refuse a tool call on a connector the user cannot reach
(`canReachServer`, per `servers[].owner` and `roles[].connectors`) before it reaches the mount. The escalation service's
handoff and the browser question routes scope by the run's owner (their own sections); `escalation/handoff.mjs`
lists every profile of the harness (`browserProfiles.list()`) for its own matching and must be scoped by whoever owns
that surface.

### The broker's raw door: a person's own tool drives a profile over DevTools

`src/services/browser-broker/profile-broker.mjs` serves `/raw/<profile>/json/...` and `/raw/<profile>/devtools/...` (HTTP, and a WebSocket upgrade on `/devtools/browser/<id>` or
`/devtools/page/<id>`), the broker's hop of the chain that lets a person's own tools on a connected machine drive that person's profiles with plain Chrome DevTools clients. The
caller is the head's machine relay, never a person's machine directly. Both a voice's profile and a made profile work.

- **Who may call.** The service key header (`x-browser-gate-key`) and a signed identity (`x-vera-identity`) allowed to use that profile, the same per-identity check `/ensure` makes.
  Refusals say which hop refused in one sentence: 401 for no or wrong key, or no identity that verifies; 403 when the identity may not use the profile; 404 for an unknown profile or a path
  that is not `json` or `devtools`; 502 when the profile's front cannot be reached. A call is refused before anything is started.
- **What it does.** Starts the profile on demand like `/ensure` (including the memory wait), takes the profile's own bearer the way the broker already does for its page-cap calls,
  forwards to the front's `/cdp-raw/<same path and query>` and pipes a WebSocket byte for byte, with no frame size cap. A JSON answer comes within 30 s or is a 502. The caller's key and
  identity never go to the front. `webSocketDebuggerUrl` and `devtoolsFrontendUrl` in an answer are rewritten to the broker's own base plus `/raw/<profile>`; a page's own `url` is left alone.
- **Idle sweep.** An open WebSocket is activity: the sweep does not stop a profile while one is open, and the idle clock restarts when the last one closes.
- **Audit.** The shim's gate does not see these calls, so each WebSocket opened, each `/json/new` and each `/json/close` writes a row to the decision log before it goes ahead
  (`event: raw`, `tool` `raw.websocket`, `raw.json_new` or `raw.json_close`, `initiator: machine-raw-cdp`, `person`, `profile`, and `machine`, the id the head's relay sends as `x-vera-machine`). A row never holds a URL, a query or page content, and a row that
  cannot be written refuses the call. `/json/list` and `/json/version` write none.

`profile-broker-raw.test.mjs` holds each refusal, the rewritten JSON, a piped WebSocket, the sweep with an open socket and the audit rows, against a fake front.

### A tool on a connected machine asks for a handoff

A tool driving a profile through the raw door meets a login wall like any other, and has the same way out: `vera browser handoff <profile> "<reason>" [--page <url>] [--timeout-min N]` on the machine, `vera browser handoff --end <profile>` to close it. The command is the client of the head's machine relay (`/api/machines/remote/browser/<profile>/handoff`, `docs/develop/head/machines.md`, "Machines: pairing and the relay"), which asks the escalation service (`POST /head/handoff/machine`, the same code as its profile-scoped surface `/handoff/<profile>`: `request_handoff`, `end_handoff`) as the machine's person, so the handoff is the one every other asker opens:

- **Whose gate.** The relay signs the person's identity for audience `escalation` and sends the head's key; the escalation service creates the gate with that user id and it is not silent (only a handoff the person took from the panel is), so it is pushed to their devices and opens `/c/new?browser=<profile>&control=1`, there being no conversation.
- **Who asked.** `x-vera-machine` names the machine, and only the `/handoff/<profile>` surface reads it (`src/services/escalation/machine-handoff.mjs`; a value that is not a machine id is a 400). The record is `requestedBy: "machine:<id>"`: the chat's `end_handoff` cannot close it and a machine's `end_handoff` closes only what that machine opened. The screen route reports it as `heldBy: "machine"`, the owner's "I am done" answers its gate like an agent's, and the chat line when it ends says the agent resumes by itself. `timeoutMin` is the window of the handoff (default 20 minutes, up to 60), because the agent waits for it.
- **Taking it.** The person takes the screen from the push, from its link, or from the panel's "Take control" on that profile, which stays on while a handoff is open. Their take-control is attached to the agent's handoff: no second record, browser handoff or gate is made, and "I'm done" in the screen answers the agent's gate, which ends its wait (exit 0, the same as when the handoff is answered anywhere else).
- **One per profile.** A profile Vera or the person already holds refuses; other profiles are free. A refusal comes back in the service's words and the command prints it and exits 2; it does not retry.
- **How it waits.** The relay's `GET` reads the handoff record through the escalation service's `/head/screen/status`, not the profile's `state` in the list (which follows the page's own tick and can lag by seconds), and adds the head's clock so the command can tell an expiry (exit 3) from an answer (exit 0).

Tests: `machinesRemote.handoff.spec.js` (the relay), `tenantClients.spec.js` (the wire to the escalation service), `machine-handoff.test.mjs`, `handoff-surface.test.mjs` (escalation) and `multi-user.test.mjs`, `screen-route.test.mjs` (`heldBy`), `vera.browser.test.mjs` (the command against a fake head), `handoff-attach.test.mjs` (the person's take-control attaches to the agent's handoff, and answering it ends the agent's wait), `BrowserPanel.spec.tsx` (the panel's button on a handed-over profile).

### Saving a file from a profile into the person's workspace

A browser mount whose voice also mounts the `workspace` server offers two more tools, `save_url_to_workspace` and `save_page_pdf_to_workspace` (`guard/workspace-tools.mjs`). They exist because a file could leave a
profile only as base64 in an `evaluate_script` result, cut near 40 KB and through the model, and because chrome-devtools-mcp has no print to PDF; the container's own download folder is a volume no voice can read
(`docs/develop/servers/browser-container.md`). The principle is that **the bytes never pass through the model**: the shim reads them out of the profile, sends them to the workspace service, and the tool answers with the path,
size, type and sha256 of what was saved.

- **Switched on by the renderer**, not by the tenant file: `veractl render` adds `--workspace-tools` before the `--` of a stdio browser mount when `features.workspace` is on and at least one voice mounts both that
  mount and `workspace`, with `BROWSER_WORKSPACE_URL` (the workspace service's origin), `BROWSER_WORKSPACE_KEY` (its bearer, by credential name, the one the `workspace` entry presents) and `BROWSER_WORKSPACE_MOUNT` (the mount's own name)
  in the environment. A tenant file that writes the flag itself does not load. Without the flag the shim is unchanged, and the three variables never reach chrome-devtools-mcp (`childEnv`).
- **`save_url_to_workspace({ url, path?, overwrite?, pageUrl? })`**: the browser fetches the address with the profile's own cookies (`Network.loadNetworkResource` with credentials, through a page of the profile: no CORS, and the body arrives as a stream, so size is no limit
  but the 25 MiB cap). A response that is not 2xx is refused with its status, so a link that needs a sign-in the profile does not have fails instead of saving a login page; a login page that answers 200 is saved as it came and `type: text/html` says so.
  The name is `path`, else the response's `Content-Disposition`, else the last part of the address.
  **Which addresses.** Only http(s), no user name or password, and only a public host as the address parses (`guard/host-class.mjs`: loopback, private, link-local, CGNAT, multicast and reserved addresses in any spelling, `http://2130706433/` and IPv6 forms included, a name with no dot, `localhost`, `.local`, `.internal`, `.lan`, `.docker` and the like are refused before the browser is asked).
  **Redirects** are followed inside Chrome's fetch and nothing tells the shim where they went (measured: no `Network` or `Fetch` event is raised for a `loadNetworkResource`, and an in-page `fetch` is stopped by the page's own CSP), so they are bounded by the network path instead: the tool runs only on a container
  browser (the mount holds a bearer), whose Chrome reaches everything through the egress proxy with `--proxy-bypass-list=<-loopback>` (`deploy/browser-container/proxy-flags.mjs`), so a redirect to `127.0.0.1` goes to the proxy, which refuses it. Without that flag Chrome sends loopback straight out and the redirect reached the container's own services
  (`proxy-flags.test.mjs` runs both against a real Chrome). A mount with no bearer (a Chrome with no egress filter) is refused for this tool; printing a page needs no network and still works. The container image must be rebuilt for the flag.
- **`save_page_pdf_to_workspace({ path?, overwrite?, pageUrl? })`**: `Page.printToPDF` of the page. The container's Chrome prints headed too (measured on Chrome 158, 30 December 2026: a PDF with selectable text); one that answers "not implemented", as older headed ones did (chromium issue 40533923), makes the shim take
  the fallback: the page's pictures, cut to A4 proportions (`Page.captureScreenshot` with `captureBeyondViewport`, at most 30 pages), put in a PDF without a library (`guard/image-pdf.mjs`); `via` says `print` or `pictures`, and the text of the second is not selectable.
  The pictures are taken under the rules a frame is: the front is held for the whole of it (another tab brought forward between two shots would be in the file), nobody holds the screen and no typed password is held, and the page is read with the frame probe first (a password field with a value in it, or a bot challenge, means no picture).
  The same checks run again after the last shot and the file is dropped, not uploaded, if anything changed meanwhile. A refusal says why and nothing is saved; with no way to ask, no picture is taken. The name of a printed page is its title with `/` and `\` made `_`, so a page cannot make folders. With several pages open the page is named by `pageUrl`.
- **How the shim reaches the page.** Over the page's own debugging socket, opened for the length of one call: a devbox Chrome names it in `/json/list`; a container browser's front keeps it behind its raw door (`/cdp-raw/devtools/page/<id>`, the mount's `BROWSER_TOKEN` as bearer), and the bearer goes only to the host and port the mount was started with.
  It needs a `WebSocket` client in the head's Node (22 or later).
- **Whose files.** The head signs the identity for the workspace audience (the person from the session, the voice of the agent whose tool this is, exactly as for the `workspace` server's own header, but for 300 seconds, the longest an identity may live, because the shim fetches before it uploads and a cold profile can take minutes) and, for a stdio server started with `--workspace-tools` only, puts it in the call's
  `_meta` as `vera/identity` (`docs/develop/head/mcp-calls.md`). The shim takes it out of the call before anything is forwarded and sends it on as `x-vera-identity`; it holds no key that signs. No argument names a profile, a voice or a person (each is an unknown argument).
  A call with no identity saves nothing.
- **What the workspace service checks** (`POST /v1/save`, `src/services/workspace/save.mjs`, `docs/develop/servers/workspace.md`): the identity (audience `workspace`, with a voice), that the voice is one the person may use, mounts `workspace` and mounts this browser, and that the browser mount is one the person reaches
  (a mount with an `owner` is that person's alone, an administrator included).
- **Not asked.** A save writes the voice's own folder, where the trash undoes an overwrite, so it asks for no approval and is not in the shim's gated set. A name already taken is refused unless `overwrite` is set.
- **Not built: "the next download".** A click that starts a download saves into the container's own volume, which the shim cannot read; the voice takes the link's address from the page and passes it to `save_url_to_workspace`.

Spec: `guard/workspace-tools.test.mjs` (the client against a fake profile with real page sockets, a devbox's and a front's), `guard/mcp-shim-workspace.test.mjs` (a real shim, the real workspace store behind real HTTP, the head played by the test),
`src/services/workspace/save.test.mjs`, and the fork's `MCPManager.test.ts` ("the workspace identity in _meta").

### Making a profile and importing a login from the Settings area

The guided flow in the Settings area (`docs/develop/servers/settings.md`, "Browser profiles and cookie import") lists the profiles the tenant
owns, makes an empty one and puts a cookie export into one, through `browserProfilesFor(tenant).create`/`.importCookies`. It
refuses a profile a person is in (the same pin this guard's idle sweep respects) and does not prove a site is signed in.

What a profile is signed in to is read back from the running browser: `browserProfiles.readSession` asks for its cookies and its tab list over the
DevTools Protocol (the container harness through the front's `POST /cdp`) and hands the Settings service
cookie names, domains and expiry and the tabs' addresses and titles, never a cookie value; the service turns that into the accounts the Browsers area shows, with the
account where a tab shows it (`docs/develop/servers/settings.md`, "Browser profiles and cookie import"). It starts nothing: a profile that is not running is not read.

### Telling a voice which profile is for what

A voice that can drive several of a person's profiles learns which one is signed in to a site from one tool, `list_browser_profiles`, on the escalation server. It takes no argument and
answers one line per profile of the person it speaks to:

```
Browser profiles of the person you speak to, with what each is signed in to (a profile is the browser tools of the server in brackets):
- personal (browser): signed in to Google (name@example.com), GitHub, Linear (example). For: the person's own accounts: mail, code, the tracker.
- studio (browser-studio): signed in to Google (studio@example.com), Stripe. For: the studio's billing and mail.
```

(`src/services/browser-broker/profile-listing.mjs`, served by `src/services/escalation/browser-profiles-tool.mjs`.) The model opens a site with the browser tools of the server in brackets, which is
how it already tells the profiles apart: the server's name is part of every browser tool's own name.

**Whose.** The person is the signed identity the head puts on every call to the escalation server (`identityServers`, `docs/administer/multi-user.md`): never an argument, never
something the model writes. The answer holds the profiles that caller may use (`mayUseProfile`, the rule the browser panel and the screen handoff apply: a mount by `canReachServer`, so by its
`owner`, and a profile made in Settings by the person it was made for). Another person's profile is not in the answer, not even by name. A person who holds `browser.use` and has no profile is told so in one sentence;
a person without `browser.use` is refused (a 403, as for `request_handoff`). A profile that no browser mount drives has no tools to call and is left out.

**What each line says.**

- *Signed in to*: what the browser itself showed, read by the Settings service every minute while the profile runs (`docs/develop/servers/settings.md`, "Browser profiles and cookie import"): the service and, where a tab showed it,
  the account, then what the profile's own `services` list names that detection did not find. The listing reads the profile's record at every call, so a sign-in detected a minute ago is in the next answer and one that went
  is gone. A site the product cannot name is listed by its host.
- *For*: the mount's `limit`, the line the tenant file's author wrote to be read (it is also what the head shows beside the connector), or, for a profile made in Settings, the one line its maker typed. The registry's own
  `purpose` of any other profile is the operator's notes (credential paths, account numbers) and is never read.

**Delivery, and why this one.** Three ways were weighed against the eager ceiling (`AGENTS.md`, "The tool budget and the eager ceiling"). Budget tokens are `chars x 0.67`, the accounting `veractl sync` prints; the
figures are for a chat voice (ceiling 20,000, one mount `browser`, seven eager browser tools) and for five profiles of about 105 characters a line, 651 characters in all.

| Delivery | Eager cost | Current? | Per person? |
| --- | --- | --- | --- |
| The list in the browser tools' descriptions | 7 eager tools x 651 characters = about 3,050 budget tokens (15% of the ceiling), and the same again for every mount a voice has | No: a description is read when the head connects to the server [INFERENCE], so a sign-in detected later shows only after a reconnect | No: the shim is a stdio child of the head that signs for no listing (a mount with `--handoff-tools` signs only for the handoff, `docs/develop/servers/handoff.md`), so the text can only be the mount owner's, and a mount names one profile |
| A section rendered into the voice's prompt at `veractl sync` | 651 characters on every turn of every conversation, used or not | No: only as fresh as the last sync | No: a voice's prompt is the same for every person who may use it |
| A listing tool on the escalation server | **216 budget tokens** for the schema (322 characters, 1.1% of 20,000), once, and the 651 characters of answer only on a turn that calls it | Yes: read at the call | Yes: the signed identity of the call |

The tool is the only one of the three that is both per person and current, which settles it before the cost does. It is eager without the tenant file naming it: `sync-agents.mjs` adds
`list_browser_profiles_mcp_escalation` to the eager set of every voice that mounts `escalation` and a browser mount (`src/tenant/auto-eager.mjs`), so the model has it in hand when a site is named and no `tool_search` round trip
stands in front of it. It is priced like any eager tool: a voice it would push over its ceiling fails the sync naming the tools, as for any tool (raising a ceiling is an operator's decision); a voice opts out by denying the tool
(`deny.escalation`). Run `veractl sync` after a change and read the voice's budget line. A client voice that drives one profile has the handoff tools on its own browser mount (`--handoff-tools`), which do not carry the
tool: it has nothing to choose between, and the listing there would name the person's other profiles to a client's voice, which that surface exists to prevent.

The listing is a function of the caller and the voice mounts it knows nothing about: a voice that mounts only some of its person's browser servers is still told all of the person's profiles, and a profile it has no
mount for has no tools it can call. Naming the server in each line is what lets the voice tell the two apart.

**How a model picks.** A model reads the list, matches the site the person named against the accounts, and calls the browser tools of that line's server. A live model's choice cannot be measured offline. What is proved is the part
that does not depend on the model: the deterministic tier (`tools/evals/scenarios-det/profile-pick-work.json`, `profile-pick-books.json`, `docs/develop/evals-model-double.md`) boots the head with a `browsing` voice that mounts the
tool and two profile servers, scripts the model to call the listing and then the tool of the profile whose line names the site, and checks from the servers' side that those two calls, and no others, were made.
The unit tests (`profile-listing.test.mjs`, `multi-user.test.mjs`) prove that one person is told their profiles and accounts only and that the answer follows what the browser detects.

## Checking it

`veractl doctor` shows `service vera-browser-broker` and `service vera-escalation` (running, healthy), a `server <name>` row per browser mount, the `handoffs` row (an open handoff past its deadline fails, and so does a gate-control check that failed and has not succeeded since, or a gate that is not listening), and the `paths` rows for the sockets the browser services use.

## Limits

Profiles are started on demand and stopped after 15 idle minutes. The broker waits to start one when the box has less than about 1.5 GB of available memory (`readAvailableMemoryGB` in `src/shared/host-memory.mjs`, which a desktop of the workspace service is held to as well). One handoff is open at a time per profile; how much each open screen costs is in `docs/develop/servers/browser-container.md`.
