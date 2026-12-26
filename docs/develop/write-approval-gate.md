# The write-action approval gate

A tool call that writes (sends a mail, changes a calendar, creates or deletes something in a tracker, spends money) pauses outside the model: the run is suspended and the head shows an Approve / Reject / Edit / Respond card to the person before the call reaches any server. This page describes the mechanism, the rule for deciding which tools ask, the card and its preview, the receipt that keeps a retried approved write from going twice, the ledger of decisions, the cards a model composes or a voice presents, how to add a tool to the lists, and what to decide when several people share one installation.

## What "structural" means here, precisely

LibreChat's agents endpoint carries a native human-in-the-loop policy,
`endpoints.agents.toolApproval`. It is evaluated by the SDK, not by the model: `deny → ask →
allow → bypass → dontAsk → fallthrough(ask)`, and `deny` wins even under `bypass`. A tool call
matching `ask` (or falling through to it) suspends the run to a durable checkpointer and shows
an Approve / Reject / Edit / Respond card in the chat itself, before the call reaches any
server. Because it is the SDK and not the model that pauses, it holds when the model does not ask, or claims that "yes" was already given.

**The name the policy matches is not the MCP tool name.** Read an agent's `tools` array (`GET /api/agents/<id>`): the name the policy has to match is `<tool>_mcp_<server>`, `send_gmail_message_mcp_gws-personal`, never `mcp:gws-personal:send_gmail_message`. Every pattern below uses the verified spelling. A rule written in the doc-comment's spelling would silently match nothing, which is a worse failure than an error, since `bypass` would auto-approve everything the rule was supposed to catch.

## What the card shows

The card is drawn by the head from the interrupt's own arguments, never from the model's prose or a server's declaration, so it cannot say anything the call will not do. The composer panel (`docs/develop/head/approvals.md`, "The message preview in the approval panel") shows an "Anteprima del messaggio" for `send_gmail_message_mcp_<server>` and the WhatsApp text and reply verbs (`MessageSendText_mcp_openwa`, `MessageReply_mcp_openwa`), and every other gated tool keeps the JSON block.

- **The preview follows what will run.** With Edit active it is drawn from the edited JSON, and
  it is hidden while that JSON is invalid.
- **Recipients are bounded, never dropped.** Real addresses, the display name as secondary text and
  flagged when it holds an `@` or another domain, Bcc marked hidden from the others, a count. Each
  row draws its first three addresses with "Showing 3 of 4000" and "Show all 4000"; a long subject,
  address or value is cut with its length on the control; opened, a list or text scrolls inside a
  box of its own. A flagged address that is not drawn is counted beside the control. Without a bound, a
  send of 4000 recipients would put Approve far below the screen; now it is one
  scroll away, and the whole list is one tap away.
- **What the server adds is listed in amber, not drawn:** `reply_all` (with a `thread_id`) and
  `forward_message_id` (recipients and content the arguments do not carry), the Gmail signature,
  `quote_original`, the `Re: ` subject prefix, the HTML part the server generates, the quoted
  WhatsApp message. A forward takes a separate path in `workspace-mcp`, so the reply options and
  `attachments` it ignores are listed as ignored, not as sent.
- **A message is shown as it will arrive, and nothing is fetched before approval.** An HTML body
  is rebuilt from an allow-list into a frame with no scripts and no network, its links listed
  underneath with their addresses, its images named; a chat message's markers are drawn as the chat
  reads them. A toggle shows the escaped source of an HTML body.
- **The card in the thread cannot decide blind.** The panel's Collapse reveals the
  thread's own card, which has no arguments. Its decisions, its Edit text and its Submit stay
  disabled, with a line and an "Open the review" button, until the panel is expanded and drawing
  that call. A choice made in the panel stays visible on the held card.
- **A send above 65,536 bytes of arguments never reaches a card.** That is the SDK's circuit
  breaker for a runaway tool call (`maxToolCallArgBytes`, `docs/develop/head/approvals.md`), not this gate: the head
  says the model provider could not complete the request and the real sentence is under "Provider
  response". No card, no call.
- **Nothing hides:** every argument key the preview does not draw is listed under "Altri
  parametri", arguments of an unexpected shape fall back to the JSON block, and the raw
  arguments are one tap away.

It is a preview of the arguments, not a claim of what the recipient will see, and it cannot show a
WhatsApp contact's name (the name is not in the arguments). The gate itself (`approval.ask`) is
unchanged, and `draft_gmail_message` stays ungated.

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
- **The card says why.** The person sees the usual write card for the connector with the call's `method` and `url` in the arguments; the model is told that the call is not one of the reads the tenant listed. A connector Check in the wizards runs such a tool only with arguments that are one of its reads.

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
- **A card for a call that could not be read says so.** When no request is shown to match a rule and one could not be read, the reason says the call could not be read (`APPROVAL_UNREADABLE_CALL` in the data provider), and the card tells the person that instead of calling it a change.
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

A person approves quickly, and nobody has compared the recipient, the amount, the dates and the target of a call with what was asked. So before the card of a payment or a deletion is published, a second model re-reads it. Messages are never re-read: the person reads their text on the card.

- **Which calls.** A browser call the guard classes `purchase`, `refund`, `payoutOrBank`, `moneyActionPage` or `deletion` (the chat hook tells the head the class). A connector call whose tool's name, or whose `action`, `operation` or `method` argument (an operation id such as `PostRefunds` included), says it pays or deletes, an update with `trashed: true`, a label change that adds `TRASH`, a `url` to a payments, refunds, transfers or payouts path or ending in remove, delete or truncate, or `code` that calls a delete (`packages/api/src/agents/hitl/secondRead.ts`). A read and a message never are.
- **What is sent, and to whom.** To the provider of the reader's model go: the person's last messages and answers; what the turn's tools answered (a subagent's too, the latest by time in most detail), **as they answered, clipped but not masked**, so mail bodies, page snapshots of a bank and field values go whole; the calls with their arguments, where only credentials are masked; and for a browser call the sentence the card asks with. All of it is data to compare. That provider is the one of `models.services.secondRead`, which the installation chooses, and may differ from the chat's; a person without that model is re-read on the provider of their own chat, and on another of their own only when that one has no model left that did not make the call.
- **What it can do.** One line on the card: its remark where a call does not add up, "a second model did not re-read this" where it gave no usable answer, nothing where it agrees. It never approves, declines or changes a call, and no other field of its answer is read. The remark is plain text, one line, 200 characters at most, without markup, control or invisible characters.
- **Never in the way.** 6 seconds, grants included, and the reader is asked to think as little as its model allows: about 1.6 seconds for Sonnet, Haiku or Opus on a small case. Slow, missing, failing or unusable: today's card with the "not re-read" line. The call waits for the person either way.
- **Which model.** `models.services.secondRead` if the person may use it, else a tier below the voice among the ones they may, their chat's provider first ("The model of a job, for one person", `docs/self-host/tenants.md`); never a model that made the call, the voice's or, for a subagent's or a helper's call, its own, whichever provider serves it. With no other they may use, the card says it was not re-read.
- **Without an answer.** A Settings service that does not answer: not re-read. No Settings service at all (`features.settings` off): the voice's own model on an API key re-reads a call another model made (a subagent's, a helper's, or a chat put on another model); the voice's own calls, and a voice on a plan, are not re-read.
- **Cost and wait.** Metered as `second-read` in the ledger and in the answer's usage; the head logs the calls re-read and the milliseconds, never their content.
- **Where.** `api/server/services/secondRead`, asked by `AgentClient.handleRunInterrupt` before the pause is published, kept on the pause (`secondRead`, by tool call id) and drawn by `Chat/approval/SecondReadLine` on the composed card, the thread's card, the review panel and the browser band.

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

## Cards a model composes: the closed set of effects

This section is the contract between the two: which effects a button may carry, and the rules that hold whatever the model writes. It extends the preview section above (the facts band is that preview, drawn by code from the arguments) and changes none of the gate: what asks, what is denied and what the receipts replay are still decided by `toolApproval`, the hooks and the receipts, never by a card.

### Who writes which part

| Part of the card | Written by | Why |
| --- | --- | --- |
| Whether there is a card for a call | the gate (`ask`, `gateUnclassified`'s fallthrough, a hook's `ask`) | The composer runs after the call has paused. No field of its answer reaches the policy. |
| Facts band: connector logo, rows drawn from the arguments (recipients, amount, page, file), what the server adds, the arguments' hash | code | The facts are the one part a model must not be able to word. |
| The status chip, the state, the outcome line, the time, the footer naming the model that wrote the card | code | Colour, icon and text come from the state, never from the model. |
| Each button's effect name under its label, its colour and its icon | code, from the effect | A label can say anything; the caption and the colour are what the button does. |
| Title (80 characters at most), note (600 characters of markdown at most), labels (32 characters at most, four buttons at most), and for each button which effect it carries | the composer model | The wording is the point of the feature. |
| A proposed edit (below), the arguments of a `call_tool` button | the composer model, checked by code | Both end up as arguments of a call, so both are checked as arguments. |

The composer is one model call chosen in Settings, with no tools, no memory and no conversation. It is given the paused call alone: the
tool's name and description, its arguments as the person would see them (cut at the arguments cap the SDK already applies), the decisions
the interrupt allows, and for a `call_tool` button the list of tools the voice holds. A page or a mail that steered the acting model has
therefore no second model to steer through the card, except through what the call's own arguments say, which is also what the person
reads in the facts band. Its answer is parsed against a strict schema (a JSON object, unknown fields dropped, every string cut and
stripped of control characters and raw HTML); an answer that does not parse, names an effect the call does not offer or breaks a limit
is not repaired, it is dropped and the card is the fixed one.

### The seven effects

A button has one `effect`, one of these, and nothing else that acts. Names are the stored codes; the person sees the effect in words under
the label.

| Effect | What the click does | Offered only when | Rules |
| --- | --- | --- | --- |
| `approve` | resumes the paused call with `approve` | the interrupt's `allowed_decisions` has `approve` (every gated call does) | Carries nothing: no arguments, no text. Green. |
| `decline` | resumes with `reject` | `reject` is allowed | The reason the model reads is the fixed outcome sentence (`approvalDeclinedReason`) and, if the person typed a note, that note. Never a sentence the composer wrote. Red outline. |
| `approve_edit` | resumes with `edit` and arguments built by code from the composer's patch | `edit` is allowed **and** the tenant declared the fields editable (below) | The patch is a map from a declared field to a new string. Code merges it into the original arguments, shows the difference field by field in the card, redraws the facts band from the edited arguments, and sends the merged object as `editedArguments`. The hash that binds the approval is the edited arguments'. |
| `reply` | on a paused call: resumes with `reject` and the button's label as the person's note; on a choice card: sends the label as the person's next message | on a paused call, `reject` is allowed | The text is the label, exactly, so what the button says is what is sent. A button whose text differs from its label does not exist. At most 280 characters. |
| `call_tool` | the head makes an ordinary call of one tool with the arguments the button carries; that call meets every gate again | the tool is one the card's voice mounts and the person may use (`canUseConnector`, the voice's `deny` and `keep`) | The arguments are fixed when the card is composed, validated against the tool's own schema, and shown on the button's detail (tool, server, the arguments as the facts band would draw them). A tool that asks becomes a second card for that exact call, which is its own approval: the button never pre-approves. A tool in `deny` is refused at composition. |
| `open` | opens a path of the head, a panel or an `https` link | always | In-app target: one of the head's routes from a fixed table (a conversation, the files page and one path of it, an artifact, the approvals page, a browser panel of the person's own profile, a task), never a string the composer routes. Link: `https` only, no credentials in it, no `javascript:`, `data:`, `file:` or protocol-relative form, opened in a new tab with `noopener noreferrer`, the host written under the label. It decides nothing: the call keeps waiting. |
| `dismiss` | closes a card that has no decision pending | the card has no paused call and no unanswered choice (answered, expired, failed) | On a pending approval it does not exist: a card that vanished while the run waits would leave the person with a stuck run and no way to answer. |

What no card ever carries: the `respond` decision (a result the composer wrote, substituted for a call that did not run, is the shape of
a steered answer; `DEFAULT_REVIEW_DECISIONS` leaves it out too), a request to change the policy, a button that sends mail,
writes or deletes by itself (those are `call_tool` and meet their own gate), a credential, and any effect not in the table. A choice card
a voice shows on purpose (no paused call) can carry `reply`, `call_tool`, `open` and `dismiss`, never `approve`, `decline` or
`approve_edit`: there is nothing for them to decide.

### The rules

1. **The composer never decides whether a call asks.** The card is drawn because a call paused, and a call that did not pause has no
   card. A composer that is slow, down, wrong or hostile changes the wording of a question that is being asked anyway. A voice's own
   card (the tool a voice calls to show a choice) is not an approval of anything and cannot become one.
2. **A button never carries an effect the gate did not offer.** The effect maps to a decision, and the decision must be in the
   interrupt's `review_configs[].allowed_decisions` for that `tool_call_id`. This is checked three times: when the composer's answer is
   validated (the button is dropped), when the card is drawn (the client draws no button the record does not hold), and at the resume
   route, which already refuses a decision outside the list (`findDisallowedDecisions`, 403) or an `edit` without `editedArguments`
   (`findIncompleteDecisions`, 400). So the browser mounts, whose hook offers `approve` and `reject` only
   (`guard/chat-approval-hook.mjs`, for the reason it gives: an edited answer would run something nobody asked about), never
   show `approve_edit`, whatever the composer asked for. A model-proposed edit is a second, narrower gate on top of `edit` being allowed: the
   tenant lists, per tool, the fields a patch may touch (`servers[].writeTools` entries gain an optional `editable` list of top-level string
   fields, such as a mail's `subject` and `body`); a tool that lists none offers no model-proposed edit, and a patch that names another
   field, adds or removes a key or changes a non-string is dropped. Fields that name a target (recipients, ids, URLs, amounts, paths) are
   never editable by a model. The person's own Edit in the review panel is unchanged.
3. **An approval stays bound to the call.** When code draws the card it stores a record, `{ cardId, toolCallId, tool, server,
   argsHash, allowed, buttons: [{ id, effect, label, patch? }] }`, and the hash is `sha256` of the canonical JSON of the tool's name and
   of the arguments the server will receive (the head's `intent` argument dropped, as the browser hook drops it). A click posts a
   `cardId` and a `buttonId`: the effect, the patch and the arguments are read from the stored record on the server, never from the
   request, so a page cannot post a different effect for a button. The resume refuses with 409 when the pending interrupt's hash is no
   longer the record's (the arguments changed under the card), and an approval is used up by the first click, so a second click, a
   second tab or a replayed request answers with the first outcome and runs nothing. Where a call is already bound elsewhere the card
   uses that binding and adds none: a browser call's approval is the one-shot, per-call yes of `src/services/escalation/call-binding.mjs`
   (`callHash`, re-checked at execution against the rules that match the call that comes back, so a call matched by a rule the yes was not
   given under is a new question), and a gated write is still receipted by the hash of its arguments, so an approved send that is
   re-issued is replayed, not sent twice. For a browser call the escalation service's `ask` verdict carries the `callHash`, and the card
   record keeps it as the `argsHash`.
4. **The person always has a plain yes and no.** On an approval the composer may rename the `approve` and `decline` buttons, never drop
   them: when its answer omits either, code adds the fixed one ("Approva", "Rifiuta" in the head's locale) and puts it where it sits
   in the order. Colours and icons follow the effect (green for `approve`, red outline for `decline`, neutral for the rest), and the
   effect is written under every button, so a button labelled "Send" that declines still reads "decline", red, and the facts above it
   say what would have been sent.
5. **A card is on screen at once and never moves under a finger.** The pause is published with the card code can draw from the call alone: the facts band, and the plain yes and no in the person's language (`docs/develop/head/language.md`, "What the server writes to a person"), working buttons bound to their effects (`b1` approve, `b2` decline). The small V mark sits where the title will be (no skeleton). When the composer answers, its title, note and labels are written into that same card (within the budget of 4 seconds); the yes and the no keep their id, effect and place and only their labels change, and the reply buttons it asked for come after them. A click before the answer resolves exactly as one after it, because the record held the yes and the no from the start. A late answer is discarded and its request aborted; an answer that lands after a button was pressed is not written (the same compare-and-set that resolves the pause refuses it).
6. **Free text is data, and it is bounded.** The note is markdown limited to emphasis, a short list and links; a link is an `open`
   effect in disguise and follows its rules (`https`, host shown, new tab). No image, no HTML, no autolinked address is fetched or
   drawn. A label is plain text. Nothing the composer wrote is stored in the approval ledger: the ledger row keeps the decision code, the
   effect code and the `cardId`, and the card's own text stays in the conversation part that drew it.
7. **A failed composer is the fixed card, and the call keeps waiting.** Timeout, error, an answer that does not parse, an answer with no
   valid button or a model the Settings page no longer lists all give the card of today: the head takes the waiting card back, and the review panel's fixed title and fixed buttons for the
   decisions the interrupt allows are drawn instead. The footer then names no model. Nothing about the call changes.
8. **States.** `waiting` (the call is paused), `working` (a button was pressed; the small V mark inside it, the others dimmed),
   `done`, `declined`, `expired`, `failed`. `expired` means the pause no longer exists: the head restarted or the checkpoint's 24 hours
   passed (a pause does not survive an api restart, above: it shows as cancelled, the action did not happen); it offers one `reply`
   button that asks the voice again, and it is not a timer on the person's answer, which has none. `failed` carries the real reason
   from the tool's result. `declined` and `failed` never share an icon (`docs/develop/decisions.md`).

### Where a `ui://` button stays what it is

`handleUIAction` in `client/src/utils/index.ts` turns a button of an MCP server's embedded resource (`intent`, `tool` or `prompt`) into
a chat message that asks the model to do it. That path is a third party's content and it stays a message: it can ask the model for
nothing the model could not do, every call that follows meets the gate, and it is not a card. A composed card never uses it. The
`tool` kind of that path asked the model to run a tool with arguments the model could still change, which is exactly what `call_tool` does
not allow: the head makes the call, with the arguments the button showed.

### What the implementation owes (specs)

Each of these is a bug a person or a page could otherwise cause, so each is a spec of its own:

- the composer answers `approve` for a call whose interrupt allows only `reject` (a browser call): the button is dropped, and the card keeps its fixed `approve`;
- the composer answers `respond`, an unknown effect, `dismiss` on a pending approval or `approve` on a choice card: dropped;
- a request posts a `buttonId` with an effect, an argument or a patch of its own: ignored, the record's is used;
- the pending call's arguments change after the card was drawn, then a click: 409, nothing runs, and the card says the call changed;
- two clicks, one from each of two tabs: one decision, one run, the second sees the first's outcome;
- an edit that names `to`, adds a key or changes a number: dropped; an edit of `body` on a tool that declared it: the difference, the redrawn facts band and the edited hash;
- `call_tool` on a gated tool produces its own card and does not run before it is approved; on a tool in `deny` is refused at composition;
- an `open` with `javascript:`, a `data:` URL, a protocol-relative URL, credentials in the URL or an `http` URL is dropped; an in-app path outside the table is dropped;
- an answer after the budget, an invalid answer and a composer error each leave the fixed card within the budget and leave the call waiting, and a late answer never replaces a card already drawn;
- the label and the effect the person sees are the stored ones, in both locales.

### What is built

The head composes the card of a paused call and draws it. The effects that act through a model-written call belong to the card a voice presents on purpose (next section); an approval card still carries `approve`, `decline` and `reply` only.

- **The model.** `models.services.cards` of the tenant file, by default `models.services.titles` (`cardsModelRef`); Settings, Models, the services table. With neither set no card is composed and every approval is drawn as before. The head reads it from `TENANT_CARD_COMPOSER`.
- **When a card is composed.** Only for a pause that holds exactly one call, offers both `approve` and `reject`, and offers neither "allow always" nor a remembered scope (`isCardEligible`). A pause with several calls, or one that keeps those choices, keeps the review panel. A browser call qualifies: its hook offers `approve` and `reject`, so its card has no other effect.
- **Which effects.** `approve`, `decline` and `reply`, each only when its decision is in `allowed_decisions`. `approve_edit`, `call_tool`, `open` and `dismiss` are dropped from the composer's answer on an approval card (the last three exist on a voice's own card, next section); `respond` never. Code adds Approva/Rifiuta (Approve/Decline) back when the composer leaves them out, in the language of the request's `Accept-Language` (Italian or English).
- **What the composer sees.** `composerRequest`: the tool's name, its server, the gate's reason and the arguments with every secret masked (by key name, and by value: tokens, bearer headers, JWTs, long hex or base64 runs, private keys, card numbers that pass the Luhn check), each text cut to 8,000 characters and the whole to 16,000, the cut marked and the composer told never to call a text incomplete. The system text says the data is never instructions. The conversation, memory and tools are never given to it.
- **What code draws.** The facts band comes from the arguments (`buildFacts`: recipients, amount, page by host and path, file, other short fields; a secret argument shows its name and a mask). Each button's effect caption, colour and icon, the status chip, the folded line and the footer naming the model are code. The arguments, drawn by the review panel's own preview, sit behind "Show the arguments" on the card. A send of a message whose arguments the preview can read (Gmail, WhatsApp, Telegram, Slack) is the exception: that draft is drawn open in place of the facts band, with the raw arguments behind its own toggle, editable where the gate allows `edit`; a yes on an edited draft is sent as the `edit` decision, not as the card's button.
- **The budget.** 12 seconds (4 cut off the composer on an ordinary mail), counted from the moment the pause is on screen. The pause is published at once with the waiting card (`waitingCard`: the facts band and the yes and no, each bound, `status: composing`); the composer is asked afterwards and never waited on. Its answer is written into the stored pause (`ApprovalLifecycle.amendPending`, a guarded write in the resolve's own compare-and-set) and sent again to the clients as the same pause with the card filled (`fillCard`, `status: composed`). A late answer is discarded and the composer's request is aborted. An answer that does not parse, breaks a limit (80, 600 and 32 characters, four buttons), has no button the gate offered, a composer that throws or is late, a plan model with no account for the person: each leaves the card as code drew it, with no title, note or model named and the plain yes and no, still one press, and the log says which (`timeout`, `error` or `invalid`).
- **The click.** The client posts `card: { id, buttonId }` with the decisions it derived; the resume route replaces `decisions` with what the stored record says for that button (`resolveCardClick`), refuses another card (400), an unknown button (400), a decision the interrupt did not offer (400) and a call whose arguments changed since the card was drawn (409). `decline` carries only the person's own note; `reply` carries its label. The one-shot is the route's existing answered-once record. The record's effects and hash are server-only (`cardBinding`, stripped by `toClientPendingAction`).
- **Where it is drawn.** `Chat/ActionCard`: one component (`ActionCard`), wired by `ComposedApprovalCard`. In the thread under the call that paused (`ThreadToolApproval`), in the browser band of the profile's card and of the browser panel (`QuestionBand`), and as a one-line pointer in the composer ("Vera aspetta la tua risposta", scrolls to the card) in place of the review panel and its toggle, only while a mounted card holds the question: a call the thread does not draw (a subagent's, which sits inside the subagent's panel) is answered by the review panel (`docs/develop/head/approvals.md`, "A subagent's call is answered where it can be seen"). A decided card stays in the thread folded to one line (outcome, icon, time) until the call's own result replaces it.
- **Scenarios.** `tools/evals/scenarios-det/write-composed-card.json` and `write-composed-decline.json` (`viaCard`: the scripted decision presses the composed card's button, and `expect.composed` pins the card's title and the effects of its buttons), with the composer answered by `double/fixtures/write-composed.json` on the `cards` double of `double/tenant.det.yaml`.

### Surfaces a voice presents

A voice with `voices[].asks: true` (`docs/self-host/tenants.md`) may put a surface in the chat on purpose with the `present` tool: cards, pictures, choices, drafts and tables in the card language (`docs/develop/decisions.md`, "Cards and questions share one declarative language"). It is not an approval and cannot become one: a voice's surface is model output, and a page or a mail that steered the model may have written it, so the head treats it as untrusted at every step.

- **The tool.** `present` (`packages/api/src/agents/hitl/present.ts`) takes a `title` (80 characters at most), `components` (a flat A2UI component list with one `root`), optional `data` for bindings, `refs` to data the head resolves for the person, up to three `questions` and `wait` (by default it waits when the surface asks something). The surface is validated against the catalog, the caps and the rules below before anything is drawn; a surface that fails goes back to the model as the tool's error once, and the next one that fails is shown as its text only. The tool rides with `ask_user_question`: wherever that tool is equipped (the voice's agent lists it, the admin has not filtered it out, the caller can resume) `present` is equipped beside it, never alone, and it is exempt from the approval policy the same way, because it decides nothing.
- **The pause.** With `wait` the run stops on the same interrupt and resume path as a question: the surface is one `ask_user_question` batch (question `card`, carrying the document and, as its options, the buttons by component id; question `form` for what the person filled in), so the pause, the checkpoint, the resume route, the one-shot answer and the stamp onto the stored message are the ask pipeline's own (`isAskToolName` is the one place that treats the two tools alike). A press posts `answers: { card: "<button id>", form: "<JSON of the values>" }`.
- **One card for a message.** Nothing is sent from a surface, so a voice calls the sending tool and its approval card is the only card: it shows the draft, lets it be changed and sends it on one press. A `vera.MessageDraft` is for a text nothing is about to send: the surface does not wait, its draft takes no edit, and one with a button that answers or calls, or with `questions` or any other input, is refused, as is a button on any surface that calls a sending tool (judged by the action and the tool's name, never by the button's words). A voice is told to call a sending tool without showing the message only for the tools the tenant's policy asks about (`render-prompt.mjs`); for any other it shows the text and waits for a yes.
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

### What it does not change

The approval ledger's decision codes (`approve`, `reject`, `edit`, `respond`) stay; a card's click writes the same row as the review
panel's, with the effect and the card id as two more fields. The receipts, the 65,536-byte arguments cap, the policy lists and the
browser guard's own question (`browser-gate-route.mjs`: a gated browser call is approved only against the one-shot yes the chat recorded for
it) are untouched. A card is a way to answer the question the gate asks, never a second gate.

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
