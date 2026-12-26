# The write-action approval gate

A tool call that writes (sends a mail, changes a calendar, creates or deletes something in a tracker, spends money) pauses outside the model: the run is suspended and the head asks the person, in one sentence with a yes and a no, before the call reaches any server. This page describes the mechanism, the rule for deciding which tools ask, the sentence a call is asked with, the receipt that keeps a retried approved write from going twice, the ledger of decisions, the cards a model composes or a voice presents, how to add a tool to the lists, and what to decide when several people share one installation.

## What "structural" means here, precisely

LibreChat's agents endpoint carries a native human-in-the-loop policy,
`endpoints.agents.toolApproval`. It is evaluated by the SDK, not by the model: `deny → ask →
allow → bypass → dontAsk → fallthrough(ask)`, and `deny` wins even under `bypass`. A tool call
matching `ask` (or falling through to it) suspends the run to a durable checkpointer and shows
a question in the chat itself, before the call reaches any
server. Because it is the SDK and not the model that pauses, it holds when the model does not ask, or claims that "yes" was already given.

**The name the policy matches is not the MCP tool name.** Read an agent's `tools` array (`GET /api/agents/<id>`): the name the policy has to match is `<tool>_mcp_<server>`, `send_gmail_message_mcp_gws-personal`, never `mcp:gws-personal:send_gmail_message`. Every pattern below uses the verified spelling. A rule written in the doc-comment's spelling would silently match nothing, which is a worse failure than an error, since `bypass` would auto-approve everything the rule was supposed to catch.

## The sentence a call is asked with

The question is written by the head's code from the paused call, so it is on screen with the pause: no model writes it and nothing waits for it. It says one thing (`ask`), one line under it (`line`: how much, until when, who sees it, whether it can be undone), and offers two buttons, the first named after the action and "No". "Details" is closed and holds the readable facts first and the call as the tool receives it last. It is drawn right above the composer (`Chat/approval/AskDock`), one question at a time with "1 of 3" where several calls wait, a delegated voice's included; the browser panel only says that a yes waits in the chat. A decided call folds to one line in the thread, which opens to who decided, when and what ran. A call that is a message is not asked here: it is drawn on the message card (`docs/develop/head/approvals.md`, "The message card").

- **The sentences are data of the connector catalog** (`src/services/settings/connector-catalog/questions.mjs`), rendered into `toolApproval.questions`. An entry matches a call by tool name, server and, where one tool does several things, by its arguments (`when`); its slots are filled from the arguments, from what the browser guard read on the page (the button's label, the amount, the site), and from the names the chat already read for an id. An entry whose question cannot be filled whole is skipped, and a sentence of the line that cannot is left out, so nothing is ever guessed. A connector that joins the catalog writes its entries there.
- **A call no entry fits** is asked with the tool's own name in words, the server's title and the subject its arguments name, and says that Vera does not know what it changes. A sentence a person could not understand is a missing entry, to be added.
- **What the gate knows is added:** that a saved memory is shared with everyone on the installation, that a page is a shared project's, that a call could not be read, and the name and size of a file the call hands over.
- **What the question keeps.** The pause carries it (`pendingAction.questions`, by tool call id), the push says its first sentence, and the ledger row keeps the sentence and the line a done call keeps: names and amounts, never a message or a document.
- **A send above 65,536 bytes of arguments never reaches a question.** That is the SDK's circuit breaker for a runaway tool call (`maxToolCallArgBytes`, `docs/develop/head/approvals.md`), not this gate: the head says the model provider could not complete the request and the real sentence is under "Provider response".

The engine is `packages/api/src/agents/hitl/question.ts`, and `api/server/services/approvalQuestions.js` gives it what it reads.

## The policy

Asking is the tenant's choice, not a rule of the loader: owner's decision of 2026-12-16, a card is for what cannot be taken back (a payment, an unrecoverable delete, a message sent to another person in the owner's name). The loader does not require `watch`, `pages` or a `fileRefs` tool to be in `writeTools` or `approval.ask`; a tenant may list them, and an unlisted one runs without a card.

The gate uses `mode: bypass`, which auto-approves anything not denied, plus a narrow, deliberately justified `ask` list and a `deny` list of the few things that must never run unattended. `mode: default` (ask about anything not explicitly allowed) would turn every read into a click, which is the noise the gate exists to avoid. A tenant does not write this block by hand: it declares each server's mutating tools as `servers[].writeTools` (or `approval.ask` and `approval.deny`) in its `tenant.yaml`, and `src/render/render-librechat.mjs` renders them into the endpoint-level policy with a card `reason`:

```yaml
endpoints:
  agents:
    toolApproval:
      enabled: true
      mode: bypass
      deny:
        - executeDestructive_mcp_<tracker>
      ask:
        - send_gmail_message_mcp_<mail server>
        - manage_event_mcp_<calendar server>
        - save_*_mcp_<tracker>
        - create_*_mcp_<tracker>
        - delete_*_mcp_<tracker>
        - share_issue_mcp_<tracker>
```

There is no `checkpointer:` block: the default (`type: mongo`) is the app's own database.

### The organizing rule

Take the inventory from the running head (`GET /api/mcp/tools`, cross-checked against each agent's actual `tools` array, since a tool can be on a server and never mounted). A mounted write tool is gated (`ask`, or `deny` if the tool's own description
calls it irreversible/destructive) when at least one holds:

- **(a) it can reach, or change what is visible to, somebody who is not the person**, a real
  inbox, a calendar invite, a comment on a tracker somebody else reads, a merged diff.
- **(b) it deletes**, on any account, the one write verb this ticket names explicitly, and the
  one where "undo" is never guaranteed regardless of whose data it is.
- **(c) it spends money**, a payment or a billing change.

A write stays **un-gated** (bypasses silently) when it only ever touches the person's own account,
is reversible or low-stakes, and gating it would only add friction to something the person does
constantly. This mirrors the browser-guard's own classification in `AGENTS.md`
("everything else, at worst, damages the person's own account"), the same principle, applied to every server
instead of just the browser.

## Pauses and restarts

The pause is durable at the storage layer: the checkpoint is written to Mongo. The index that lets the resume route find the paused run is the job registry, which is in memory unless Redis is configured. So a pause in flight when the api process restarts is lost and shows as `Cancelled`, and the write never happened. It fails safe: a lost pause means the action never ran, not that it ran and the record was lost. A `Cancelled` tool call is "not done", never "probably went through": the voice says so and the person asks again. A deployment with several api instances needs Redis streams for the job registry (`docs/develop/scheduling.md`).

## An unclassified tool is a write, on tenants that opt in

Everything above fails open on purpose: `mode: bypass` plus a narrow `ask` list, so a tool added to a mounted server runs un-gated until it is classified.
A tenant file can invert that per server with `gateUnclassified: true` and a `readTools`
list (`docs/self-host/tenants.md`). The SDK order is `deny -> ask -> allow -> bypass`, so `ask` cannot be
carved open by `allow`; the rendered block therefore switches to `mode: default` with an
`allow` list covering the other servers whole, the opted-in server's reads and LibreChat's own
tools, and the unmatched fallthrough is the card.

## Reads told apart by their arguments

Some connectors ship one generic tool that reads or writes depending on what the call says: a Wix site's `CallWixSiteAPI` takes a `method`, a `url` and a `body`, so a GET and a delete are the same tool name. A name list cannot tell them apart: under `gateUnclassified` with no `readTools` every call asks, and listing the tool in `readTools` opens every write. A server entry can say which calls of such a tool are reads instead (`servers[].readCalls`, `docs/self-host/tenants.md`); every other call of the tool still asks.

```yaml
servers:
  - name: wix
    gateUnclassified: true
    readCalls:
      - tool: CallWixSiteAPI
        when:
          - { argument: method, oneOf: [GET, HEAD] }
      - tool: CallWixSiteAPI
        when:
          - { argument: method, oneOf: [POST] }
          - argument: url
            pattern: '^https://www\.wixapis\.com/(wix-data/v2/items|blog/v3/posts|site-media/v1/files)/(query|search)(\?[^#]*)?$'
```

With that, a GET of anything and a POST to `/wix-data/v2/items/query`, `/blog/v3/posts/query` or `/site-media/v1/files/search` run with no card. An insert (a POST to `/wix-data/v2/items`), a PUT, a DELETE, a draft publish, a call on another host and a call whose arguments are missing, not a text or not an object all ask. A rule holds a list of conditions that must all hold; a condition names one argument and either `oneOf` (texts, compared without regard to capitals or the spaces around the argument: a method is a method in any case, and `fetch` upper-cases it) or `pattern` (a regular expression).

How it works, and why it fails closed:

- **The head allows the tool from its rules and then tightens it.** `render-librechat.mjs` writes the rules as `toolApproval.readCalls` (the tool under its full name, `CallWixSiteAPI_mcp_wix`) and no `allow` entry for it. The head adds the tool to `allow` itself, only from rules it has loaded (`withCallRuleAllows`), so a head that dropped the rules (an older image, an admin override that replaced them) finds the tool unlisted and asks for every call: an allowance cannot be left behind without its rules. The fork registers a `PreToolUse` hook for a policy that has rules (`packages/api/src/agents/hitl/readCalls.ts`), and hooks only tighten: a call that matches no rule becomes an `ask`, so it pauses before it runs, with a reason that quotes the arguments the rules looked at, and a check that throws asks too. A tool the policy also asks about by name (`ask`) keeps asking.
- **A pattern must be anchored and cannot backtrack without end.** It starts with `^` and ends with an unescaped `$`, compiles, has no backreference, uses only `(...)` and `(?:...)` groups, has no group followed by `+`, `*` or `{`, and no group holding an alternation or another group followed by `?`; `tenant.yaml` is refused otherwise, and a server lists at most 32 rules. The head wraps the body whole, so a top-level alternation (`^a|b$`) cannot leave one side open, matches with RE2 (`re2js`, linear time whatever the value), and treats an argument longer than 4,096 characters as never a read. A pattern the head cannot honour matches nothing, so its call asks, and the head logs it at start (`[toolApproval] readCalls rule never matches`).
- **A connected machine is refused, not asked.** The relay of a paired machine lets a tool that only asks go through, because the machine's agent asks (`docs/develop/head/machines.md`). For a tool with `readCalls` rules the relay refuses a call that is not one of its reads (an error answer, the connector is never called), since the machine has no card to answer.
- **Anything it cannot read asks.** Arguments that are not an object, a missing condition argument, a value that is not a text: no rule matches, so the call asks.
- **A batch is judged request by request.** Some generic tools also take a list of requests (`requests: [{ method, url }, ...]`). When an argument is a list whose entries hold the arguments the rules look at, each entry is one request: the call is a read only when every one of them is, and one entry that cannot be read makes the whole call ask. Arguments of the rules beside the list are judged too.
- **"Always allow" is never offered for such a tool**: remembering the tool would let every call of it through. The write receipts (below) treat a call that is not a read as gated, so an approved insert is still not sent twice.
- **A rule is as strong as its pattern.** `readCalls` says a call is a read because its arguments say so, not because the server proves it: a pattern wider than the endpoints it names (a `.*` where one path segment is meant) turns writes into reads. Anchor it on the host and the whole path, and list reads one endpoint at a time.
- **The question says why.** The person is asked what the request does, with its `method` and `url` in the details; the model is told that the call is not one of the reads the tenant listed. A connector Check in the wizards runs such a tool only with arguments that are one of its reads.

## Asking only for the calls that cannot be taken back

`readCalls` starts from "everything asks" and lists the reads. The same tool can need the opposite: a server that is open by default, where a model works freely and only a payment, a delete that cannot be recovered or a message sent to another person in the owner's name should stop for a card. A server entry says which calls of such a tool ask instead (`servers[].askCalls`, `docs/self-host/tenants.md`); every other call of the tool runs without a card. The rules have the shape of `readCalls` rules and are matched by the same code (`packages/api/src/agents/hitl/readCalls.ts`, one matcher for both lists): a condition names one argument and either `oneOf` or an anchored `pattern`, and the conditions of a rule must all hold.

A Wix site is the worked example. `CallWixSiteAPI` takes a `method`, a `url` and a `body`, and `ExecuteWixAPI` takes code the model writes. The server is open, so the site is edited without a card, except for a delete:

```yaml
servers:
  - name: wix
    # no gateUnclassified: the server is open by default
    askCalls:
      - tool: CallWixSiteAPI
        when:
          - { argument: method, oneOf: [DELETE] }
      - tool: CallWixSiteAPI
        when:
          - argument: url
            decode: true
            pattern: '^[\s\S]*/([rR][eE][mM][oO][vV][eE]|[dD][eE][lL][eE][tT][eE]|[tT][rR][uU][nN][cC][aA][tT][eE])/?([?#][\s\S]*)?$'
      - tool: ExecuteWixAPI
        when:
          - argument: code
            pattern: '^[\s\S]*([dD][eE][lL][eE][tT][eE]|[rR][eE][mM][oO][vV][eE]|[tT][rR][uU][nN][cC][aA][tT][eE])[\s\S]*$'
```

With that, a GET, an insert, an update and a query POST run with no card. Three things ask. A `DELETE`, in any case and with spaces around it (`oneOf` ignores both). A call, under any method, whose URL ends in a path segment `remove`, `delete` or `truncate` (`/bulk/items/remove` ends in `remove`), whatever its host, with or without a trailing slash, a query string or a fragment, in any capitals. And code that contains `delete`, `remove` or `truncate` anywhere, in any capitals, so `deleteContact(`, `removeItem(`, `bulk_remove(`, `bulkRemove` and `softDelete(` ask. The URL rule has no method condition because the method does not make a path a delete, and it is host-agnostic because the call's own host is not what makes it one. `decode: true` reads the URL the way a URL parser does before the pattern sees it: tabs and line breaks removed, the edges trimmed, percent-escapes decoded once (`items%2Fremove` and `rem%6Fve` are `items/remove` and `remove`); a URL that does not decode is unreadable, so it asks. The code rule is the `/(DELETE|remove|delete|truncate)/i` rule written in the `readCalls` syntax: a pattern cannot carry the `i` flag, so each letter of the word is a two-letter class, and `[\s\S]*` stands for "anything, newlines included". It has no word boundary on purpose, so a word that only contains the name (`deleted`, `removed`, in a string or a comment) asks as well: a card too many costs a click, a delete that ran costs more. Do not set `decode` on a code or plain-text argument: it would read `%` in text as an escape.

How it works, and why it fails closed:

- **The tool is allowed, and the hook asks for the matching calls.** `render-librechat.mjs` writes the rules as `toolApproval.askCalls` (the tool under its full name, `CallWixSiteAPI_mcp_wix`). On an open server the tool is already allowed; on one that also sets `gateUnclassified` the head allows the tool by name from the rules it loaded (`withCallRuleAllows`, the same function that grants a `readCalls` tool). The fork registers a `PreToolUse` hook for a policy that has `askCalls` rules (`createAskCallsHook`, beside the `readCalls` hook), and hooks only tighten: a call that matches a rule becomes an `ask`, with a reason that quotes the arguments the rules look at. A subagent's call goes through the same registry, so it asks the same.
- **A server may carry both `gateUnclassified` and `askCalls`.** The tool in `askCalls` is classified by its rules (the doctor counts it as such), and every other unlisted tool of the server still asks. A tool is listed in `readCalls` or in `askCalls`, never both (`tenant.yaml` is refused), and, as for `readCalls`, in no `readTools`, `writeTools` or `approval` entry; a memory server cannot list any.
- **A call that cannot be read asks.** This is the opposite default of `readCalls`, on purpose: arguments that are not an object, a condition's argument that is missing or not a text, a value longer than 4,096 characters (a delete could sit past the cap), a pattern the head cannot honour, a rule that throws when it is evaluated: each counts as a match, so the call asks. A rule that definitely does not match (the `method` is a text and is not `DELETE`) lets the call through. A tool that had rules when the run started and has none in the policy later asks for every call. The head logs a pattern it cannot honour at start (`[toolApproval] a readCalls or askCalls rule cannot be honoured`).
- **A batch is judged request by request**, as for `readCalls`: a batch in which no request matches a rule runs without a card, and one matching or unreadable request makes the whole call ask, with the reason naming which request.
- **The question of a call that could not be read says so.** When no request is shown to match a rule and one could not be read, the reason says the call could not be read (`APPROVAL_UNREADABLE_CALL` in the data provider), and the question tells the person that instead of calling it a change.
- **A pattern must be anchored and cannot backtrack without end**, exactly as for `readCalls`: `tenant.yaml` is refused otherwise, at most 32 rules a server, matched with RE2 in linear time.
- **A connected machine is refused, not asked.** The relay of a paired machine refuses a call of an `askCalls` tool that matches a rule, as it refuses a call that is not one of a `readCalls` tool's reads (an error answer, the connector is never called), since the machine has no card to answer. A connector Check in the wizards runs such a tool only with arguments that match none of its rules.
- **"Always allow" is never offered for such a tool**, and the write receipts treat a call that matches a rule as gated, so an approved delete is not sent twice.
- **Deploy rule: update the head before the tenant file carries `askCalls`.** A head older than this change does not know the key: it drops `askCalls` when it loads `librechat.yaml`, and an open server then runs every call free, a delete included. Build and roll the head image first, then add the rules and `veractl up`. No doctor check looks for this.
- **A rule is as strong as its pattern, and a rule over code is a guard against a mistake.** A URL rule reads the arguments the call really sends. A rule over model-written code reads text the model chose: it catches a model that writes `wixData.remove(...)` without thinking, not a model trying to hide a delete (a string built from pieces, an encoded name, a call made through a variable). Use `askCalls` over code to catch slips; where a delete must be impossible without a person, keep the tool behind `gateUnclassified` and list its reads, or deny it.

## What the product knows of a connector

Where a tenant file sets `gateUnclassified` on a connector the product knows (a catalog entry, or Wix added by its address), the render writes
`toolApproval.chat` from `src/services/settings/connector-catalog/chat.mjs`, so an installation gets it without editing its file. Only the chat's own
hook and the write receipts read it: MCP App views, connected machines and connector checks are answered by the rest of the policy, as before.

- **`readCalls` and `writeCalls`**: calls that read, or change what can be undone. A rule is closed: every argument given is named by its `when` or
  `optional` conditions, which it satisfies, or by `plain`, and then holds text with no mention, image, embed or formula (an object only with keys of
  `plain`). A change run this way is receipted.
- **`script`**: the argument is one async function (`ExecuteWixAPI`'s `code`) that reaches the service only through `wix.request({ method, url })`, and every
  such request is a read. `packages/api/src/agents/hitl/readScript.ts` parses it: allowed syntax, methods and globals only, every name resolved in its
  lexical scope, no global or capability declared anywhere, a literal method and a literal or template url, no header, no computed property that is not a
  number. Anything else asks. It is a guard over code the model wrote, not a sandbox.
- **`hints`**: a tool of the connector that nobody sorted runs when its latest `tools/list` declares `readOnlyHint` and not `destructiveHint`, at the address
  the file names, and already said so when the connector was accepted (the changed-tool watch). A tool the catalog says sends, changes or cannot be undone is excepted, and so is a
  catalog read the file left out. A tool the head has not listed since it started asks.

A tool the tenant file names in `writeTools`, `approval`, `readCalls` or `askCalls` is left to the file; a Wix server whose file sorted its tools gets the call
rules and no more. Every other tool asks at each call: a yes covers the arguments on the card, so it is not carried to the next call of the run.
A head older than `toolApproval.chat` drops it, so those calls ask.

## A second read of payments and deletions

A person approves quickly, and nobody has compared the recipient, the amount, the dates and the target of a call with what was asked. So while the question of a payment or a deletion is on screen, a second model re-reads it. Messages are never re-read: the person reads their text on the card.

- **Which calls.** A browser call the guard classes `purchase`, `refund`, `payoutOrBank`, `moneyActionPage` or `deletion` (the chat hook tells the head the class). A connector call whose tool's name, or whose `action`, `operation` or `method` argument (an operation id such as `PostRefunds` included), says it pays or deletes, an update with `trashed: true`, a label change that adds `TRASH`, a `url` to a payments, refunds, transfers or payouts path or ending in remove, delete or truncate, or `code` that calls a delete (`packages/api/src/agents/hitl/secondRead.ts`). A read and a message never are.
- **What is sent, and to whom.** To the provider of the reader's model go: the person's last messages and answers; what the turn's tools answered (a subagent's too, the latest by time in most detail), **as they answered, clipped but not masked**, so mail bodies, page snapshots of a bank and field values go whole; the calls with their arguments, where only credentials are masked; and for a browser call the sentence the card asks with. All of it is data to compare. That provider is the one of `models.services.secondRead`, which the installation chooses, and may differ from the chat's; a person without that model is re-read on the provider of their own chat, and on another of their own only when that one has no model left that did not make the call.
- **What it can do.** One line under the question, only where a call does not add up: its remark. It never approves, declines or changes a call, and no other field of its answer is read. The remark is plain text, one line, 200 characters at most, without markup, control or invisible characters.
- **Never in the way.** It is asked after the question is on screen and never holds it. 6 seconds, grants included, and the reader is asked to think as little as its model allows: about 1.6 seconds for Sonnet, Haiku or Opus on a small case. Slow, missing, failing, unusable or agreeing: nothing is added.
- **Which model.** `models.services.secondRead` if the person may use it, else a tier below the voice among the ones they may, their chat's provider first ("The model of a job, for one person", `docs/self-host/tenants.md`); never a model that made the call, the voice's or, for a subagent's or a helper's call, its own, whichever provider serves it. With no other they may use, it is not re-read.
- **Without an answer.** A Settings service that does not answer: not re-read. No Settings service at all (`features.settings` off): the voice's own model on an API key re-reads a call another model made (a subagent's, a helper's, or a chat put on another model); the voice's own calls, and a voice on a plan, are not re-read.
- **Cost and wait.** Metered as `second-read` in the ledger and in the answer's usage; the head logs the calls re-read and the milliseconds, never their content.
- **Where.** `api/server/services/secondRead`, asked by `AgentClient.handleRunInterrupt` and added to the waiting pause when it answers (`secondRead`, by tool call id), if the question still waits.

What it cannot do: it reads the same pages and documents as the voice, so a text that steers the voice may steer the reader into agreeing. It is one more pair of eyes, not the gate.

## When a connector changes its tools

A rule names tools as they were on the day it was written, and a connector's maker can rename or add them on any day. Two things keep a
rule from going quiet.

**A rule that asks or refuses matches by words too.** `approval.ask`, `approval.deny`, `writeTools` and the tool of an `askCalls` rule also
match the same words written another way (case, `_`, `-`), so `delete_*` covers `DeleteIssue` and `deleteIssue`, and not `DeletedIssues`. It
is the head that does it, at the call, so it holds before any sync, in a chat and in the head's direct calls (a connected machine's relay, the
connector check, a surface, a project's work). A rule that grants (`readTools`, `readCalls`) matches only as written. A
voice's `deny` covers a respelled tool the same way at the sync.

**What nobody has looked at asks.** At each sync, and at each self check for the connectors it can list by itself (a key in a header), every
name and pattern of `approval.ask`, `writeTools`, `readTools`, `approval.deny` and the voices' `keep`, `deny` and `eager` is compared with
the tools the server lists (`src/shared/tool-watch.mjs`). The first look takes the list as known, and names a rule that asks or refuses
and already matches nothing, which holds nothing. After it:

- a tool that is new, that no rule names, and that does not both declare itself read-only (`readOnlyHint`) and start with a reading verb, is **unsorted** and asks;
- a rule that matched and matches nothing any more is **quiet**; a quiet rule that asked **holds** the server, and every unsorted tool of it asks, old or new.

The state is `<state>/tool-watch/tool-watch.json`, mounted read-only into the head, which reads it at each call (`toolApproval.watch`), so a
tool renamed to words no rule covers asks at its first call. Where the file is missing, and on a connector with no rule that asks, nothing
changes; a server with `gateUnclassified` already asks. The owner gets one push per connector (`features.selfMonitor`), and Settings,
Connectors, lists the quiet rules and the unsorted names with **I have looked**: what is listed now is known from then on, and stops asking.
That takes cards away from everyone who uses the connector, so it needs `settings.write`; a person's own connector is its owner's to look at, on
their Connections page.
Sorting a tool means writing it in the tenant file or the connector's editor, like any other.

Two limits. A connector that only a sync can list (a per-person sign-in) is compared at syncs alone, and the head's list carries no
`readOnlyHint`, so a new read of one asks until somebody looks. Deploy the head with the product: a head older than this drops
`toolApproval.watch` and matches names only as written.

## A retried approved write is not sent twice

The card cannot tell a retry from a new request: after a lost response, a model that re-issues the call, or a resume delivered twice, a second card for the same send is a normal-looking question, and approving it sent twice. The mail, WhatsApp and Slack servers are third-party and keep none.

What the person and the model see:

- **An identical send after a recorded success is not sent again.** The tool returns the recorded
  outcome prefixed `[replay, not executed]` and the server is not called. The second card still
  appears: the receipt is what stops the second send, not the card.
- **A different message, recipient, server or conversation is a different send** and runs. So is
  a deliberate return to an earlier state: after set X, set Y, a new set X runs, because a
  different write that settled in between supersedes the first record (an identical retry with
  nothing in between is still replayed). A failed write, or one still running, does not supersede
  anything. A turn that is re-run with the same tool call ids replays every write it made: a
  re-run is never read as a deliberate revert.
- **A send the server reported as failed runs again on retry.** The server said it did nothing,
  and a retry is the only way a failed send can go out. That includes a quota or validation
  error. It does **not** include a timeout, a dropped connection or a Stop: those are the lost
  response itself, the server may have acted, so the retry is refused once with "may or may not
  have gone through", the model is told to check the destination (the sent folder, the chat) and
  tell the person, and the person's next approval of the same call runs. That refusal holds for
  24 hours whatever the tool call id, so coming back later with a new card does not skip it.
- **Two deliberate identical sends within 5 minutes** are replayed as one; the model is told to
  change what the second carries or wait. After 5 minutes the same words are a new send. The
  same tool call id keeps its record for 24 hours (a resumed node).
- **Where it lives.** One small file per call under `/app/data/mcp-write-receipts` in the api
  container (the `librechat-data` named volume), holding the server, the tool, a state and an
  outcome cut to 2000 characters. The arguments are only hashed, so the message body and the
  recipient are not in it. It survives `restart`, `up -d` and an image rebuild, and is lost with
  the volume (`docker compose down -v`); files older than 24 hours are deleted.
- **If the record is missing or unreadable.** A missing record is a first send and runs. A
  corrupt record is refused once, quarantined, and the next approval runs. A disk that cannot be
  read or written (a root-owned or read-only volume, a full disk) does not block a send and does
  not refuse for good: records fall back to a bounded in-memory map with the same states, an error
  is logged, and that fallback is **lost when the api restarts**, so only the volume protects
  across a restart.
- **More than one api worker.** There is no lock to wait on. Each call claims its record by creating
  the next generation of its identity's directory exclusively (the newest generation is never deleted, and an outcome replaces its own generation in place), so two workers on the same `/app/data` cannot both
  run the same call: the one that loses sees the winner's record and is refused as already running,
  or gets its result replayed.

What this does not give. It does not make a pause survive an api restart (above: that is the
accepted "ask again" limit, and it fails safe). It covers only tools the policy asks about:
`draft_gmail_message` and the other ungated writes are not receipted. It does not see a send made
outside the chat, or one made before the patch. It assumes one container's pid namespace and
directory (the liveness check of a running call, which is the pid plus the writer's process start
time, so a pid a restarted container handed to another process reads as a dead call at the first
retry and not after five minutes).

## Who decided, and when

- **What a row holds:** the person (the head's user id), the conversation, the tool and server,
  the decision as a code (`approve`, `reject`, `edit`, `respond`), a reject's reason (500
  characters at most) and the time. After the approved call ran, the row also gets what became of
  it in the receipts' words (`done`, `failed`, `unknown`), or a note that the receipts replayed
  or refused it instead of running it.
- **What it never holds:** the arguments, the edited arguments or a respond text. They are in
  the conversation (the original arguments), and an `edit` row says only that the person changed
  them. The head does not keep the edited value; only a server that logs its own calls would have it (`gws`, `openwa` and `slack` keep no record).
- **It does not expire.** The rows are deleted only with the Mongo data, so unlike a receipt or a
  checkpoint they answer the question next month. There is no backfill: a decision made before
  the day the patch shipped has no row.
- **What it is not:** not tamper-evident (a person with write access to the database can change
  a row), and not the browser gate's log (`src/services/escalation/decision-log.mjs`), which
  covers only calls through the browser shim and is a host file the head cannot read. The page
  that shows the rows is the approval ledger page (`docs/develop/head/approval-ledger.md`).

## Surfaces a voice presents

A voice with `voices[].asks: true` (`docs/self-host/tenants.md`) may put a surface in the chat on purpose with the `present` tool: cards, pictures, choices, drafts and tables in the card language (`docs/develop/decisions.md`, "Cards and questions share one declarative language"). It is not an approval and cannot become one: a voice's surface is model output, and a page or a mail that steered the model may have written it, so the head treats it as untrusted at every step.

- **The tool.** `present` (`packages/api/src/agents/hitl/present.ts`) takes a `title` (80 characters at most), `components` (a flat A2UI component list with one `root`), optional `data` for bindings, `refs` to data the head resolves for the person, up to three `questions` and `wait` (by default it waits when the surface asks something). The surface is validated against the catalog, the caps and the rules below before anything is drawn; a surface that fails goes back to the model as the tool's error once, and the next one that fails is shown as its text only. The tool rides with `ask_user_question`: wherever that tool is equipped (the voice's agent lists it, the admin has not filtered it out, the caller can resume) `present` is equipped beside it, never alone, and it is exempt from the approval policy the same way, because it decides nothing.
- **The pause.** With `wait` the run stops on the same interrupt and resume path as a question: the surface is one `ask_user_question` batch (question `card`, carrying the document and, as its options, the buttons by component id; question `form` for what the person filled in), so the pause, the checkpoint, the resume route, the one-shot answer and the stamp onto the stored message are the ask pipeline's own (`isAskToolName` is the one place that treats the two tools alike). A press posts `answers: { card: "<button id>", form: "<JSON of the values>" }`.
- **One card for a message.** Nothing is sent from a surface, so a voice calls the sending tool and the message card (`docs/develop/head/approvals.md`, "The message card") is the only card: it shows each message, lets it be changed and sends on one press. A `vera.MessageDraft` is for a text nobody will send from here: the surface does not wait, its draft takes no edit, and one with a button that answers or calls, or with `questions` or any other input, is refused, as is a button on any surface that calls a sending tool (judged by the action and the tool's name, never by the button's words). A voice is told that a message it means to send is the call, for the tools that raise a card (`render-prompt.mjs`); for any other it shows the text and waits for a yes.
- **Actions.** `answer`, `open`, `call_tool` and `dismiss`. `approve`, `decline` and `send_edited` are refused, so a surface cannot approve its own action or anyone else's, and nothing it posts reaches a pending approval, a gate or another card: its press answers its own ask pause and nothing else.
- **Read against the stored surface, never against the press.** On the resume pass the tool body runs again with the arguments the call was checkpointed with, rebuilds the surface and reads the answer against it: a button id it does not have presses nothing, a value for an input it does not have, or of another kind, is dropped, and the action, the tool and the arguments of the pressed button are the checkpoint's, not what the request carried.
- **`call_tool` makes no call.** It may name only a tool the voice already holds, with arguments of at most 4,000 characters that are written or bound to the surface's own data and inputs, never to a reference, and the surface writes the tool and arguments out under the button's name. The press answers the pause; the tool's result tells the model that the person asked for that call with exactly those arguments and that the press is not an approval; the call the model then makes is an ordinary one that meets the voice's mounts, `approval.ask`, `writeTools` and the browser hook like any other.
- **`open`.** One of the head's own paths from a fixed table (`/c/<id>`, `/approvals`, `/artifacts`, `/artifacts/<slug>`, `/schedules`, `/skills`, `/memory`, `/connections`, `/search`) or an `https` link with no credentials in it (`resolveOpenTarget`, `packages/data-provider/src/cards.ts`). An `https` link opens in a new tab with `noopener,noreferrer`, the host written after the label. It never answers the pause.
- **A surface that does not wait.** `answer` sends the button's words, with what was filled in, as the person's next message, `call_tool` sends a message asking for that call, `dismiss` hides it and `open` opens the target. It is drawn only after the tool confirmed it showed it.
- **The answered line opens** to the surface with what was filled in, what was pressed and when; an unanswered one says nobody answered.
- **Reload.** The pause stamps the batch onto the tool call part and the answer onto its output, so a reloaded thread draws the surface folded to its title and the button that was pressed ("Answered"), one nobody answered before the turn ended reads "Expired", and one still waiting is drawn by the live pause alone. A chat that holds a call to the card tool `present` replaced shows that card's title and note as text.
- **In later turns.** The call and its outcome stay in the history the model reads (a pressed card's row holds the posted answer, so what was pressed is read back against its surface), and each card is also quoted with the retained answers (its title, what was pressed and filled in, or that it was not answered), so a summary does not lose it.
- **Drawn** by `Chat/Surface/SurfaceView.tsx` on the card frame.
- **Specs.** `present.spec.ts`, `present.integration.spec.ts` (a real run with the gate on), `api/server/controllers/agents/__tests__/present.e2e.spec.js` (the real resume route), `data-provider/src/a2ui/a2ui.spec.ts` and `Surface/__tests__/`.

## How to add a tool to the lists

1. Find the tool's **real** name: `GET /api/agents/<agent_id>` (authenticated) and read its
   `tools` array, or `GET /api/mcp/tools` for the full per-server catalog. The name the policy
   has to match is `<tool>_mcp_<server>`, never the doc-comment's `mcp:server:tool` shape (see
   the naming gotcha above).
2. Decide `ask` vs `deny` against the organizing rule above: reaches somebody else, deletes, or
   spends/starts something real → `ask`; the tool's own description calls it irreversible or
   destructive → `deny`. Prefer a prefix glob (`save_*_mcp_<server>`) over a long list of exact
   names when a whole verb-class on one server qualifies.
3. Edit the tenant's `tenant.yaml` (the server's `approval.ask`/`approval.deny`, or its `writeTools`) and write down *why* next to the entry: a bare tool name with no reasoning is what this page exists to prevent.
4. Apply: `veractl render all --tenant <id>`, recreate the api container (`veractl up --tenant <id>`),
   then `veractl sync --write --tenant <id>`.
   A bare `veractl sync`, with no `--write`, is a dry run: it prints what would change and PATCHes nothing. Only `--write` changes the live agents' tool lists and instructions.
5. `sync-agents.mjs` refuses to run at all (`enforceToolApprovalEnabled`, before it renders or
   pushes any prompt) if `endpoints.agents.toolApproval.enabled` is not `true` in the config it
   is about to apply. This exists because the prompts assume the
   structural card is the confirmation for a named tool; turning the policy off under that live
   prompt would mean a send goes out with no confirmation of any kind, prose or structural. Fix
   the config, or soften the prompt back to asking in prose first, before this passes again.
6. Verify with a real message: a gated tool should pause with a card; send a harmless
   probe to yourself, confirm the pause from the tool side (a direct MCP call, not the
   chat transcript), then delete the probe conversation.

## Calls from an MCP App

A view of an MCP App may ask the head to call a tool of its own server (`POST /api/mcp/app-tool-call`). There is no card for such a call, so the head makes it only when the policy lets it run without one (`approvalOf` of `api/server/services/tenantMcpCall.js`, the reading every call outside a chat takes, under the name the agent sees the tool by). A tool that is denied, that asks, that nobody has classified or sorted since its connector changed, or whose arguments are not one of its listed reads is refused on the server, whatever the view's own dialog said. With the policy off every such call is refused. A call that goes through writes no receipt.

## Left to the operator: the `bypass` question

Whether anyone may set `mode: bypass` with no `ask` entries at all, which turns prompting off entirely, is the operator's decision and is deliberately not answered here. The mechanism supports it (`bypass` auto-approves anything not denied); this page does not recommend it.

## Several people on one installation

The same mechanism serves an installation shared by several people; what changes is how the lists are chosen.

- **`toolApproval` is endpoint-level, not per person.** One policy applies to every agent on the `agents` endpoint, and every person shares it: there is no per-seat override. A rule tightened for one person tightens it for everyone. Decide the list against the most exposed user's blast radius, not the average one. A tenant that needs a looser policy for someone needs a second endpoint with its own policy, not a per-user flag.
- **"Reaches somebody else" means a colleague or a customer.** A write that is borderline for one person's own account (a Docs or Sheets edit confined to their account) stops being borderline when the account is shared team infrastructure. Re-run the organizing rule against the installation's actual surfaces, and check that the sharing tools of a server really are unmounted before relying on an exclusion.
- **Subagents inherit the parent's mode and cannot override it** (the schema's own doc comment, `config.ts`). Nobody can quietly run with a looser policy than the tenant sets.
- **A restart loses pauses in flight** (see "Pauses and restarts"). Check it for the installation's real topology with an actual paused-then-restarted action before launch.

To verify a new installation, run in this order: (1) a read, which is never interrupted; (2) a gated write, paused, checked from the tool side and not from the model's account; (3) approve, confirmed executed exactly once from the receiving system; (4) reject, confirmed never executed; (5) a paused action across a restart, described exactly as it behaves.
