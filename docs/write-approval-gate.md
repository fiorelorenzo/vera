# The write-action approval gate (LOR-342)

A write verb now pauses outside the model, structurally, on a single-owner deployment. This is
the record of what was actually turned on, why each entry is on the list and not some other
one, the four things proven against a real chat, the one thing that did **not** survive proof,
and how to extend it, plus, at the end, the adaptation for a client deployment shared by
several people: the same mechanism, written down so it can be lifted into a client's stack.

## What "structural" means here, precisely

LibreChat's agents endpoint carries a native human-in-the-loop policy,
`endpoints.agents.toolApproval`. It is evaluated by the SDK, not by the model: `deny → ask →
allow → bypass → dontAsk → fallthrough(ask)`, and `deny` wins even under `bypass`. A tool call
matching `ask` (or falling through to it) suspends the run to a durable checkpointer and shows
an Approve / Reject / Edit / Respond card in the chat itself, before the call reaches any
server. This is what LOR-256's prompt rule could only ask the model to simulate; this is the
version that holds when the model does not ask, or hallucinates that "yes" was already given.

**The naming gotcha, measured rather than trusted.** The schema's own doc comment
(`packages/data-provider/src/config.ts`) says a rule scopes to a whole server as
`mcp:server:*`. That is not this fork's actual tool name. Confirmed against a live agent's
`tools` array (`GET /api/agents/<id>`): the name the policy has to match is
`<tool>_mcp_<server>` — `send_gmail_message_mcp_gws-personal`, never
`mcp:gws-personal:send_gmail_message`. Every pattern below uses the verified spelling. A rule
written in the doc-comment's spelling would silently match nothing, which is a worse failure
than an error, since `bypass` would auto-approve everything the rule was supposed to catch.

## What the card shows

The card is drawn by the head from the interrupt's own arguments, never from the model's prose or
a server's declaration, so it cannot say anything the call will not do. Until 2026-10-06 every
gated tool showed those arguments as a JSON block. Since LOR-532 (docs/fork.md, "The message
preview in the approval panel") the composer panel shows an "Anteprima del messaggio" for
`send_gmail_message_mcp_<server>` and the WhatsApp text and reply verbs
(`MessageSendText_mcp_openwa`, `MessageReply_mcp_openwa`), and every other gated tool keeps the
JSON block.

- **The preview follows what will run.** With Edit active it is drawn from the edited JSON, and
  it is hidden while that JSON is invalid.
- **Recipients are bounded, never dropped.** Real addresses, the display name as secondary text and
  flagged when it holds an `@` or another domain, Bcc marked hidden from the others, a count. Each
  row draws its first three addresses with "Showing 3 of 4000" and "Show all 4000"; a long subject,
  address or value is cut with its length on the control; opened, a list or text scrolls inside a
  box of its own. A flagged address that is not drawn is counted beside the control. Without it a
  send of 4000 recipients put Approve 117,036 px down at 390 px wide (LOR-580); now it is one
  scroll away, and the whole list is one tap away.
- **What the server adds is listed in amber, not drawn:** `reply_all` (with a `thread_id`) and
  `forward_message_id` (recipients and content the arguments do not carry), the Gmail signature,
  `quote_original`, the `Re: ` subject prefix, the HTML part the server generates, the quoted
  WhatsApp message. A forward takes a separate path in `workspace-mcp`, so the reply options and
  `attachments` it ignores are listed as ignored, not as sent.
- **HTML is never rendered.** The preview shows a text rendition with link targets written out
  and a toggle for the escaped source; nothing is fetched before approval.
- **The card in the thread cannot decide blind (LOR-581).** The panel's Collapse reveals the
  thread's own card, which has no arguments. Its decisions, its Edit text and its Submit stay
  disabled, with a line and an "Open the review" button, until the panel is expanded and drawing
  that call. A choice made in the panel stays visible on the held card.
- **A send above 65,536 bytes of arguments never reaches a card.** That is the SDK's circuit
  breaker for a runaway tool call (`maxToolCallArgBytes`, `docs/fork.md`), not this gate: the head
  says the model provider could not complete the request and the real sentence is under "Provider
  response". No card, no call.
- **Nothing hides:** every argument key the preview does not draw is listed under "Altri
  parametri", arguments of an unexpected shape fall back to the JSON block, and the raw
  arguments are one tap away.

It is a preview of the arguments, not a claim of what the recipient will see, and it cannot show a
WhatsApp contact's name (the name is not in the arguments). The gate itself (`approval.ask`) is
unchanged, and `draft_gmail_message` stays ungated.

## The policy, as applied

`mode: bypass` — auto-approve anything not denied — not `mode: default` (ask about anything
not explicitly allowed). Measured 2026-09-15: the chat voice mounted 370 tools; `default`
would turn every read into a click, which is the exact noise this ticket exists to avoid. So the
realistic shape is the one the ticket predicted: `bypass` plus a narrow, deliberately justified
`ask` list, plus a `deny` list of the few things that must never run unattended.

```yaml
endpoints:
  agents:
    toolApproval:
      enabled: true
      mode: bypass
      deny:
        - executeDestructive_mcp_jira-acme
      ask:
        - send_gmail_message_mcp_gws-personal
        - manage_event_mcp_gws-personal
        - send_gmail_message_mcp_gws-acme
        - manage_event_mcp_gws-acme
        - createJiraIssue_mcp_jira-acme
        - editJiraIssue_mcp_jira-acme
        - transitionJiraIssue_mcp_jira-acme
        - addOrEditJiraIssueComment_mcp_jira-acme
        - executeWrite_mcp_jira-acme
        - save_*_mcp_linear-homebase
        - create_*_mcp_linear-homebase
        - delete_*_mcp_linear-homebase
        - share_issue_mcp_linear-homebase
        - unshare_issue_mcp_linear-homebase
        - merge_diff_mcp_linear-homebase
        - submit_diff_review_mcp_linear-homebase
        - update_diff_mcp_linear-homebase
        - save_*_mcp_linear-studio
        - create_*_mcp_linear-studio
        - delete_*_mcp_linear-studio
        - share_issue_mcp_linear-studio
        - unshare_issue_mcp_linear-studio
        - merge_diff_mcp_linear-studio
        - submit_diff_review_mcp_linear-studio
        - update_diff_mcp_linear-studio
        - save_*_mcp_linear-acme
        - create_*_mcp_linear-acme
        - delete_*_mcp_linear-acme
        - share_issue_mcp_linear-acme
        - unshare_issue_mcp_linear-acme
        - merge_diff_mcp_linear-acme
        - submit_diff_review_mcp_linear-acme
        - update_diff_mcp_linear-acme
```

Simulated against the live agent's mounted tools (`globToRegex`, the SDK's own semantics:
`*` → `.*`, anchored): **1 denied, 84 ask-gated, 285 bypass**, out of 370 mounted. No
`checkpointer:` block — the default (`type: mongo`) is the app's own primary database, already
running, zero extra config.

### The organizing rule

The inventory ran off the live deployment (`GET /api/mcp/tools`, 11 servers, 414 total tools;
cross-checked against each agent's actual `tools` array, since a tool can be on a server and
never mounted). A mounted write tool is gated (`ask`, or `deny` if the tool's own description
calls it irreversible/destructive) when at least one holds:

- **(a) it can reach, or change what is visible to, somebody who is not the owner**, a real
  inbox, a calendar invite, a comment on a tracker somebody else reads, a merged diff.
- **(b) it deletes**, on any account — the one write verb this ticket names explicitly, and the
  one where "undo" is never guaranteed regardless of whose data it is.
- **(c) it spends money**, a payment or a billing change. Starting compute on the owner's box (dispatch's
  two entry points) was in this rule until 2026-10-05 and is out of it, by the owner's decision: operational
  work needs no click.

A write stays **un-gated** (bypasses silently) when it only ever touches the owner's own account,
is reversible or low-stakes, and gating it would only add friction to something the owner does
constantly. This mirrors the browser-guard's own classification in `AGENTS.md`
("everything else, at worst, damages the owner's own account... there is no confirmation step
between a sentence in a chat and the call") — the same principle, applied to every server
instead of just the browser.

### Per-entry reasoning

**`gws-personal` / `gws-acme`, `send_gmail_message`, `manage_event` only.** These are the
two mounted tools that reach somebody else: a sent mail, or a calendar write that can invite,
notify, RSVP or cancel on other attendees. Everything else mounted on this server —
`draft_gmail_message`, every Docs/Sheets/Slides/Forms content edit, `manage_gmail_label`,
`modify_gmail_message_labels`, `manage_out_of_office`, `manage_focus_time`, `create_calendar` —
stays off the list on purpose:

- The actual sharing/permission tools (`manage_drive_access`, `set_drive_file_permissions`,
  `get_drive_file_permissions`) are **not even mounted** on the agent, so nothing left can widen
  who sees a file. `draft_gmail_message` stages a draft nobody sees until `send_gmail_message`
  fires, which is already gated.
- Gmail's TRASH label is a soft delete (30-day recovery) and Docs/Sheets/Slides carry Google's
  own version history, so an ordinary content edit or a label change is recoverable through the
  platform itself, not through this policy.
- Out-of-office/focus-time change only the owner's own status; they auto-decline, but the decline
  is a side effect of a change to their own calendar, not a message the assistant composes and
  sends to someone.
- Residual gap, stated rather than hidden: a Doc or Sheet **already shared** with someone
  outside this policy's reach (shared by hand, before or outside the assistant) is still
  editable by the un-gated content tools, and the policy cannot see that sharing state — it
  only sees the tool name. Same shape as the browser gap below, smaller blast radius.

`gws-acme` carries the identical two entries, dormant while **0 tools are mounted** (its OAuth
is not finished), so the pattern matches nothing yet. It stays in the config anyway,
because a client-owned mailbox is a client system from the day it is reachable, not something
to remember to gate after the fact.

**`jira-acme`, five `ask`, one `deny`.** Every write here is read by the client's own
stakeholders (the server's own note: "read by the client's non-technical stakeholders").
`createJiraIssue`, `editJiraIssue`, `transitionJiraIssue`, `addOrEditJiraIssueComment` are the
named write tools; `executeWrite` is the generic "create or update, non-destructive" escape
hatch covering whatever Confluence/Bitbucket/etc. write the four named tools do not.
`executeDestructive` is `deny`, not `ask`: its own description calls it "deletes or irreversibly
changes data", and the OAuth scope granted to this app already omits `delete_jira`/`manage_jira`
(left off since those need a workspace admin, `docs/servers/tracker.md`), so this is the belt to
that brace, formalizing a boundary the API already enforces, and `deny` wins even under
`bypass` if that scope ever widens.

**`dispatch` — nothing gated (changed 2026-10-05).** `issue` and `repo_task` were `ask` entries
under rule (c) when this ticket landed (compute time, a worktree, a PR someone else reviews).
The owner's decision afterwards: a worker on the owner's box is operational work, so it runs on their sentence
in the chat with no card, and the cap of two live runs plus the prompt's "too thin for a stranger"
rule are the limits that remain. The `84 ask-gated` count above predates that and counts the two.
`answer_run` and `send_to_run` were never gated: they carry words the owner already dictated verbatim
into a worker. `request_handoff` is the reverse direction (it asks *the owner*) and
`list_runs`/`run_output`/`tracker_counts` are reads.

**The three Linear workspaces — one shape, repeated per server.** `save_*`, `create_*` and
`delete_*` cover create/update/delete on issues, comments, documents, projects, milestones,
releases, release notes, status updates and labels: every one of these is visible to whoever
else has access to that workspace (or will be, to the owner's own later reading of it), which is
rule (a), and `delete_*` doubles under rule (b). `share_issue`/`unshare_issue` explicitly grant
or revoke another workspace user's access — rule (a) by definition. `merge_diff` ships code,
the single highest-stakes write on the whole surface; `submit_diff_review` is a real review
decision (approve / request changes) visible to reviewers; `update_diff` groups with the same
diff-review cluster for consistency rather than as an arbitrary carve-out.

Deliberately **off** the list: `retire_*`/`restore_*` (a label's visibility flag — the tool's
own description says "Undo with `restore_X`", i.e. the product itself treats this as
reversible housekeeping) and `resolve_diff_thread`/`mark_notification` (thread status and inbox
housekeeping, zero external reach). Gating these would be exactly the noise `mode: bypass` was
chosen to avoid, for a verb class Linear itself calls reversible.

**Left out entirely, and why that is not an oversight:**

- **`hindsight`** (memory: `retain`, `update_memory`, `invalidate_memory` are the only writes
  actually mounted on this agent — `delete_bank`, `clear_memories`, every knowledge-base/mental-
  model/directive CRUD tool are on the server but never mounted here at all). This is the owner's
  own memory substrate, not a client system, and it is the literal reason the assistant is worth
  talking to ("that remembers"). `invalidate_memory` is explicitly reversible ("restore a
  previously retired one"). Gating it would pause the chat on every fact the assistant is told
  to remember, which defeats the point of choosing `bypass` in the first place.
- **`browser`.** No `*_mcp_browser` pattern appears anywhere in `ask`/`deny`, and this is a
  decision, not a gap. `click`, `fill`, `type_text`, `navigate_page`, `evaluate_script` are the
  same handful of generic tool names for *every* browser action — a WhatsApp send, a Gmail-via-
  browser send, a harmless click on an unrelated page. The policy sees a tool name, never an
  argument or a URL, so it cannot write a rule that catches "sent a WhatsApp message" without
  also catching every click on the box (measured directly: WhatsApp became reachable that way on
  2026-09-15, LOR-243's own asymmetry, and it had no distinguishing tool name to gate by; since
  2026-09-29 WhatsApp is the `openwa` server instead, whose verbs are named and sit in
  `approval.ask`, see `docs/servers/openwa.md`). The
  browser already has the right mechanism at the right layer for this — `packages/browser-guard/mcp-shim.mjs`
  (LOR-240), which inspects the actual navigated URL/arguments and classifies risk per call, not
  per tool name — and putting a second, coarser gate in front of it would double-confirm the
  same click through two different UIs without adding safety. See `AGENTS.md`'s browser-guard
  section for that mechanism; this policy leaves it alone on purpose.
- **`slack-acme`.** Zero write tools exist on the mounted set, verified from `/api/mcp/tools`
  rather than assumed: the app's granted OAuth scopes are all read (`channels:history`,
  `search:read.*`, etc., `docs/servers/per-user-server.md`), with every write/create/delete
  scope (`chat:write`, `files:write`, ...) deliberately not requested. Nothing to gate because
  nothing here can write.
- **A notetaker server (`meetings`).** Read-only (meeting notes, transcripts, calendar search); no write tool
  is mounted or exists.

## The four proofs (plus the untouched read)

All against the live chat voice, real chat, real Gmail (`sam@homebase.example.com`,
never an Acme address, nothing on a client system). Probe conversations deleted afterward.

**Read path untouched.** "How many issues are in the homebase Linear workspace with status
Todo?" ran `tracker_counts_mcp_dispatch` (a read tool) and answered `95` with no pause of any
kind — a read is never interrupted.

**Pause, proven as non-execution from the tool side.** Asked to send a test mail to
`sam@homebase.example.com`, confirmed in prose ("Sì, invia"), the run then called
`send_gmail_message_mcp_gws-personal` and paused: an Approve / Reject / Edit / Respond card with
the proposed arguments shown verbatim as a JSON block (the send tools have shown a message
preview instead since 2026-10-06, "What the card shows" above), "13s… elapsed" and climbing. While it sat paused, a
**direct** call to `search_gmail_messages` on `gws-personal` (bypassing the model entirely,
straight JSON-RPC to `127.0.0.1:8771/mcp`) for `in:sent subject:"<the test subject>"` answered
*"No messages found"*. Not the absence of a tool call in the transcript — the mailbox itself,
queried independently, confirms nothing left.

**Approve executes exactly once.** A second send, same shape, clicked Approve on the card:
the assistant reported "Ran send_gmail_message… Inviata." A direct `search_gmail_messages` for
`in:sent subject:"<that subject>"` found **exactly one** message. One click, one send.

**Reject leaves it unexecuted.** A third send, clicked Reject: the assistant answered
*"Rifiutato: l'invio è stato bloccato dal gate di approvazione"* ("Rejected: the approval gate
blocked the send"). A direct search for that subject, across all mail and not only Sent, found
nothing at all.

**Restart-survival — the one that failed, reported plainly rather than worked around.** A
fourth send was left paused (card open, ~4 minutes elapsed) and `docker compose restart api`
was run underneath it, on purpose, as the actual test. After the restart:

- The chat, reloaded, showed the tool call as **`Cancelled`**, not a live card.
- `GET /api/agents/chat/status/<conversationId>` answered `{"active": false}`, no
  `pendingAction`.
- `POST /api/agents/chat/resume` with the real conversation/agent/tool-call ids answered
  **404, `"No paused generation for this conversation"`**.
- The underlying LangGraph checkpoint **did** survive: `agent_checkpoints` and
  `agent_checkpoint_writes` in Mongo still carry two rows each for that exact `thread_id`, zero
  rows in `agent_checkpoint_deletions`. The checkpointer config is real and did its job at the
  storage layer.
- The 404 traces to `ResumeAgentController` (`resume.js`): it calls
  `GenerationJobManager.getJob(streamId)` and returns 404 immediately if that is null, **before**
  it ever attempts to rebuild anything from the checkpoint. `GenerationJobManager`'s own
  constructor defaults to `new InMemoryJobStore(...)` unless a Redis-backed `jobStore` is wired
  in (`_isRedis` defaults `false`). This compose stack has no Redis service anywhere — not in
  `compose.yml`, not in either env file.

**So the honest description is:** the pause is real and reliable — proven three times over —
but it does not survive the api process itself. Not this restart specifically: any restart,
crash, or redeploy of the single `assistant-librechat` container loses the in-memory job
registry that gatekeeps `resume`, while the durable checkpoint it should have rebuilt from sits
in Mongo, unread. The condition is precise: **no durable job registry sits in front of the
checkpointer in this deployment**, and fixing that for real means adding a service (Redis) to
the stack.

**Decided 2026-09-16, the owner's call: no Redis** (LOR-343, closed as Canceled rather than fixed). A
third container on a 16 GB box, for a single-user surface whose api restarts a handful of times
a day and only when someone here restarts it deliberately, is not worth what it buys back. So
this is a known and accepted limit rather than an open defect, and the cost is bounded to the
paragraph below: a pause in flight at restart is lost and shows as `Cancelled`, the write never
happened, and the owner has to ask again. Cheap to revisit if that ever costs something in practice,
since the store is a swap at one construction site (`GenerationJobManager`, `_isRedis`) and the
durable half already works: Redis would only restore the index to a checkpoint already on disk.

**It fails safe, which is the one mercy worth stating plainly.** The lost first test's subject
was searched across the *entire* mailbox after the restart, not only Sent — not a trace. A lost
pause means the action never happened, not "happened and we lost track of it."

**What this means for the assistant's own behaviour, today:** a `Cancelled` tool call is "not
done", never "probably went through." Since the prompt corpus now trusts the structural card as
the *only* confirmation for a named write (surfaces.md's softened rule, this same day), a
restart mid-pause means the write silently did not happen — safe, but not obvious from the
chat alone. The assistant must say exactly that ("that was cancelled, not sent — ask again") and
must not claim success from the absence of an error, and a human re-reading this thread should
expect to just ask again rather than dig for the message.

## An unclassified tool is a write, on tenants that opt in (LOR-510)

Everything above fails open on purpose for the personal deployment: `mode: bypass` plus a
narrow `ask` list, so a tool added to a mounted server runs un-gated until it is classified.
A tenant file can invert that per server with `gateUnclassified: true` and a `readTools`
list (`docs/tenants.md`). The SDK order is `deny -> ask -> allow -> bypass`, so `ask` cannot be
carved open by `allow`; the rendered block therefore switches to `mode: default` with an
`allow` list covering the other servers whole, the opted-in server's reads and LibreChat's own
tools, and the unmatched fallthrough is the card. The personal tenant is not opted in and its
block is unchanged.

## A retried approved write is not sent twice (LOR-562)

The card cannot tell a retry from a new request: after a lost response, a model that re-issues
the call, or a resume delivered twice, a second card for the same send is a normal-looking
question, and approving it sent twice. LOR-516 receipted only the dispatch writes, which this
repo owns; the mail, WhatsApp and Slack servers are third-party. Since patch 31 the fork keeps
the record itself, at the one place every MCP call passes after its approval (`docs/fork.md`,
"Third-party writes: a receipt per approved call"), for exactly the tools the lists above ask
about, so a name added to `ask` (or a `writeTools` entry, or an unclassified tool on a
`gateUnclassified` server) is receipted without any other step.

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
retry and not after five minutes). The proof is on a real MCP wire against a counting stub server, not against Gmail,
WhatsApp or Slack: no real message was sent.

## Who decided, and when (LOR-573)

Until patch 32 the answer to "who approved this send, and when" was not kept anywhere: the
decision on the card reaches the resume route and is gone, the stored message carries no trace of
it, and the checkpoints that hold the pause expire after 24 hours. Since patch 32 the head writes
one row per decision into its own Mongo (`docs/fork.md`, "The approval ledger"), for every tool
call a card was drawn for, in every tenant that runs the fork, whether or not it has a harness.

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
  a row), and not the browser gate's log (`packages/escalation/decision-log.mjs`, LOR-514), which
  covers only calls through the browser shim and is a host file the head cannot read. The page
  that shows the rows is the approval ledger page (LOR-574, `docs/fork.md`).

## Cards a model composes: the closed set of effects (LOR-991)

> Confirmed by the owner on 2026-12-03 (LOR-1092), all nine defaults unchanged. The first milestone is built (LOR-992 to LOR-994): see "What is built" below for what a card carries today.

The owner decided on 2026-12-01 (`docs/design/DECISIONS.md`, the rows on the action card) that an approval or a choice is one card whose
title, note and buttons a model writes, and that code keeps what an action does out of that model's reach. This section is the contract
between the two: which effects a button may carry, and the rules that hold whatever the model writes. It extends the preview section above
(the facts band is that preview, drawn by code from the arguments) and changes none of the gate: what asks, what is denied and what the
receipts replay are still decided by `toolApproval`, the hooks and the receipts, never by a card.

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
   (`packages/browser-guard/chat-approval-hook.mjs`, for the reason it gives: an edited answer would run something nobody asked about), never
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
   uses that binding and adds none: a browser call's approval is the one-shot, per-call yes of `packages/escalation/call-binding.mjs`
   (`callHash`, re-checked at execution against the rules that match the call that comes back, so a call matched by a rule the yes was not
   given under is a new question), and a gated write is still receipted by the hash of its arguments, so an approved send that is
   re-issued is replayed, not sent twice. For a browser call the escalation service's `ask` verdict carries the `callHash`, and the card
   record keeps it as the `argsHash`.
4. **The person always has a plain yes and no.** On an approval the composer may rename the `approve` and `decline` buttons, never drop
   them: when its answer omits either, code adds the fixed one ("Approva", "Rifiuta" in the head's locale) and puts it where it sits
   in the order. Colours and icons follow the effect (green for `approve`, red outline for `decline`, neutral for the rest), and the
   effect is written under every button, so a button labelled "Send" that declines still reads "decline", red, and the facts above it
   say what would have been sent.
5. **A card is on screen at once and never moves under a finger.** The pause is published with the card code can draw from the call
   alone: the facts band, and the plain yes and no in the person's language, working buttons bound to their effects (`b1` approve, `b2`
   decline). The small V mark sits where the title will be (no skeleton). When the composer answers, its title, note and labels are
   written into that same card (within the budget of 4 seconds); the yes and the no keep their id, effect and place and only their labels
   change, and the reply buttons it asked for come after them. A click before the answer resolves exactly as one after it, because the
   record held the yes and the no from the start. A late answer is discarded and its request aborted; an answer that lands after a button
   was pressed is not written (the same compare-and-set that resolves the pause refuses it). The owner's 2026-12-05 instruction for LOR-994
   replaced the earlier wording of this rule, a card drawn once when the composer had answered.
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
   from the tool's result. `declined` and `failed` never share an icon (`DECISIONS.md`, the status icons row).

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
- an answer after the budget, an invalid answer and a composer error each draw the fixed card within the budget and leave the call waiting, and a late answer never replaces a card already drawn;
- the label and the effect the person sees are the stored ones, in both locales.

### What is built (LOR-992 to LOR-994)

The first milestone composes the card of a paused call and draws it. The effects that act through a model-written call belong to the card a voice presents on purpose (next section); an approval card still carries `approve`, `decline` and `reply` only.

- **The model.** `models.services.cards` of the tenant file, by default `models.services.titles` (`cardsModelRef`); Settings, Models, the services table. With neither set no card is composed and every approval is drawn as before. The head reads it from `TENANT_CARD_COMPOSER`.
- **When a card is composed.** Only for a pause that holds exactly one call, offers both `approve` and `reject`, and offers neither "allow always" nor a remembered scope (`isCardEligible`). A pause with several calls, or one that keeps those choices, keeps the review panel. A browser call qualifies: its hook offers `approve` and `reject`, so its card has no other effect.
- **Which effects.** `approve`, `decline` and `reply`, each only when its decision is in `allowed_decisions`. `approve_edit`, `call_tool`, `open` and `dismiss` are dropped from the composer's answer on an approval card (the last three exist on a voice's own card, next section); `respond` never. Code adds Approva/Rifiuta (Approve/Decline) back when the composer leaves them out, in the language of the request's `Accept-Language` (Italian or English).
- **What the composer sees.** `composerRequest`: the tool's name, its server, the gate's reason and the arguments with every secret masked (by key name, and by value: tokens, bearer headers, JWTs, long hex or base64 runs, private keys, card numbers that pass the Luhn check), cut to 4,000 characters. The system text says the data is never instructions. The conversation, memory and tools are never given to it.
- **What code draws.** The facts band comes from the arguments (`buildFacts`: recipients, amount, page by host and path, file, other short fields; a secret argument shows its name and a mask). Each button's effect caption, colour and icon, the status chip, the folded line and the footer naming the model are code. The arguments, drawn by the review panel's own preview, sit behind "Show the arguments" on the card.
- **The budget.** 4 seconds, counted from the moment the pause is on screen. The pause is published at once with the waiting card (`waitingCard`: the facts band and the yes and no, each bound, `status: composing`); the composer is asked afterwards and never waited on. Its answer is written into the stored pause (`ApprovalLifecycle.amendPending`, a guarded write in the resolve's own compare-and-set) and sent again to the clients as the same pause with the card filled (`fillCard`, `status: composed`). A late answer is discarded and the composer's request is aborted. An answer that does not parse, breaks a limit (80, 600 and 32 characters, four buttons), has no button the gate offered, a composer that throws, a plan model with no account for the person: the head removes the card from the stored pause and tells the clients, and today's card is drawn. A button pressed first wins: nothing is written or sent after it.
- **The click.** The client posts `card: { id, buttonId }` with the decisions it derived; the resume route replaces `decisions` with what the stored record says for that button (`resolveCardClick`), refuses another card (400), an unknown button (400), a decision the interrupt did not offer (400) and a call whose arguments changed since the card was drawn (409). `decline` carries only the person's own note; `reply` carries its label. The one-shot is the route's existing answered-once record. The record's effects and hash are server-only (`cardBinding`, stripped by `toClientPendingAction`).
- **Where it is drawn.** `Chat/ActionCard`: one component (`ActionCard`), wired by `ComposedApprovalCard`. In the thread under the call that paused (`ThreadToolApproval`), in the browser band of the profile's card and of the browser panel (`QuestionBand`), and as a one-line pointer in the composer ("Vera aspetta la tua risposta", scrolls to the card) in place of the review panel and its toggle. A decided card stays in the thread folded to one line (outcome, icon, time) until the call's own result replaces it.
- **Scenarios.** `packages/evals/scenarios-det/write-composed-card.json` and `write-composed-decline.json` (`viaCard`: the scripted decision presses the composed card's button, and `expect.composed` pins the card's title and the effects of its buttons), with the composer answered by `double/fixtures/write-composed.json` on the `cards` service of `double/tenant.det.yaml`.

### Cards a voice presents (LOR-995, LOR-996)

A voice with `voices[].asks: true` (`docs/tenants.md`) may put a card in the chat on purpose with the `present_card` tool. It is not an approval and cannot become one: a voice's card is model output, and a page or a mail that steered the model may have written it, so the head treats it as untrusted at every step.

- **The tool.** `present_card` (`packages/api/src/agents/hitl/presentCard.ts`) takes a `title` (80 characters at most), a markdown `body` (2,000), one to four `buttons` (a label of 32 at most, one `effect`), up to three `fields` (short text the person may fill in; a label of 80) and `wait` (default true). The schema is strict: an unknown key, a fifth button or an overlong string is refused before anything is drawn, and the model reads why. The tool rides with `ask_user_question`: wherever that tool is equipped (the voice's agent lists it, the admin has not filtered it out, the caller can resume) `present_card` is equipped beside it, never alone, and it is exempt from the approval policy the same way, because it decides nothing.
- **The pause.** With `wait` the run stops on the same interrupt and resume path as a question: the card is one `ask_user_question` batch (question `card`, whose options are the buttons, each with its id `b1`..`b4` and its effect; one more question per field), so the pause, the 24 hour checkpoint, the resume route, the one-shot answer and the stamp onto the stored message are the ask pipeline's own (`isAskToolName` is the one place that treats the two tools alike). A click posts `answers: { card: "<button id>", f1: "<text or ->" }`; the person's answer to a field they left empty is `-`, which the tool drops, because the route refuses an empty answer. Without `wait` the card is shown and the run goes on.
- **Effects.** `reply`, `call_tool`, `open`, `dismiss`: the four of the closed set (above) that decide nothing about a paused call. `approve`, `decline` and `approve_edit` do not exist on this card (the schema has no such value), so a card cannot approve its own action or anyone else's, and nothing it posts reaches a pending approval, a gate or another card: its click answers its own ask pause and nothing else.
- **Read against the stored card, never against the click.** On the resume pass the tool body runs again from the top with the arguments the model's call was checkpointed with, rebuilds the card from them and reads the posted answer against it: an answer that is not one of its button ids (an effect name, a tool name, a forged id) chooses nothing, and the effect, the tool and the arguments of the chosen button are the checkpoint's, not what the request carried.
- **`call_tool` makes no call.** It may name only a tool the voice already holds (its eager and deferred tools, read when the card is shown; one it does not hold is refused with an error the model reads, no card is drawn), with arguments of at most 4,000 characters, and the button shows the tool and the arguments (behind "Show the arguments"). The press answers the pause; the tool's result tells the model that the person asked for that call with exactly those arguments and that the press is not an approval; the call the model then makes is an ordinary one that meets the voice's mounts, `approval.ask`, `writeTools` and the browser hook like any other, so a tool that asks asks the person again with its own card. This is the fallback LOR-1092 point 6 allows (a message to the model rather than a head-issued call, since a call made from inside a tool would skip the hooks); the arguments the card showed are in the message, and what the model then sends is what the approval card shows.
- **`open`.** The target is one of the head's own paths from a fixed table (`/c/<id>`, `/approvals`, `/artifacts`, `/artifacts/<slug>`, `/schedules`, `/skills`, `/memory`, `/connections`, `/search`) or an `https` link with no credentials in it and no space, control character or backslash; `javascript:`, `data:`, `file:`, `http:`, a protocol-relative address and any other path are refused (`resolveOpenTarget`, `packages/data-provider/src/cards.ts`). An `https` link opens in a new tab with `noopener,noreferrer`, the host written under the label. It never answers the pause. The server refuses a card with such a target; the client checks the same rule again before drawing a button or acting on it, because a card that does not wait is the model's own arguments as streamed and a reload reads them from the message.
- **A card that does not wait.** `reply` sends its label as the person's next message, `call_tool` sends a message asking for that call with those arguments (the model answers with an ordinary call), `dismiss` hides it and `open` opens the target. It is drawn only after the tool confirmed it showed it.
- **Reload.** The pause stamps the batch (with the effects) onto the tool call part and the answer onto its output, so a reloaded thread draws the card folded to its title and the button that was chosen ("Answered"), a card nobody answered before the turn ended reads "Expired", and a card still waiting is drawn by the live pause alone.
- **Drawn** on the action card's frame (`Chat/ActionCard/PresentedCard.tsx`): no model footer, no facts band, a chip that says "Answered" or "Closed" instead of "Approved", the caption of `reply` reads "Sends this as your answer", and `call_tool` and `open` name the tool or the host after their caption.
- **Specs.** `presentCard.spec.ts` (every cap, every refused effect, an unheld tool, each refused link, a forged answer), `presentCard.integration.spec.ts` (a real run with the gate on: the pause, the resume with the chosen button, a `call_tool` press that executes nothing and whose follow-up call pauses for approval, an injected card with an approval effect refused, a tool outside the mounts refused), `api/server/controllers/agents/__tests__/presentCard.e2e.spec.js` (the real resume route over a real run: the click resumes with the chosen button; a body naming an effect, an approval decision or the single-answer shape is refused and the card stays paused; a forged id chooses nothing; a card click against a paused write is refused and the write stays unrun), `resume.spec.ts` (the stamps), `cards.spec.ts` in the data provider (the link rules), the client `PresentedCard.spec.tsx` (a click answers with the button id, an open never answers, a reload folds to the chosen button) and the det scenarios `present-card-call-tool` (the press resumes the run, the write it asks for waits for its own approval card and runs once) and `present-card-unmounted-tool` (nothing is shown and nothing runs).

### What it does not change

The approval ledger's decision codes (`approve`, `reject`, `edit`, `respond`) stay; a card's click writes the same row as the review
panel's, with the effect and the card id as two more fields. The receipts, the 65,536-byte arguments cap, the policy lists and the
browser guard's own question (`browser-gate-route.mjs`: a gated browser call is approved only against the one-shot yes the chat recorded for
it) are untouched. A card is a way to answer the question the gate asks, never a second gate.

## How to add a tool to the lists

1. Find the tool's **real** name: `GET /api/agents/<agent_id>` (authenticated) and read its
   `tools` array, or `GET /api/mcp/tools` for the full per-server catalog. The name the policy
   has to match is `<tool>_mcp_<server>` — never the doc-comment's `mcp:server:tool` shape (see
   the naming gotcha above).
2. Decide `ask` vs `deny` against the organizing rule above: reaches somebody else, deletes, or
   spends/starts something real → `ask`; the tool's own description calls it irreversible or
   destructive → `deny`. Prefer a prefix glob (`save_*_mcp_<server>`) over a long list of exact
   names when a whole verb-class on one server qualifies.
3. Edit the tenant's `tenant.yaml` (the server's `approval.ask`/`approval.deny`, or its `writeTools`) and write down *why*, in the same voice as
   every other entry — a bare tool name with no reasoning is the thing this file exists to
   prevent.
4. Apply: `assistant render all --tenant <id>`, recreate the api container (`assistant up --tenant <id>`),
   then `assistant sync --write --tenant <id>`.
   **Since LOR-344 (2026-09-15) a bare `assistant sync`, with no `--write` at all, is a
   true dry run: it prints what would change and PATCHes nothing.** Before that fix it silently
   PATCHed the live agents' tool lists and instructions regardless
   of the flag. Still announce any `--write` invocation: it is the one that
   actually PATCHes, and a baseline someone else is measuring is invalidated by it same as
   before.
5. `sync-agents.mjs` refuses to run at all (`enforceToolApprovalEnabled`, before it renders or
   pushes any prompt) if `endpoints.agents.toolApproval.enabled` is not `true` in the config it
   is about to apply. This exists because the prompt corpus (`surfaces.md`) now assumes the
   structural card is the confirmation for a named tool; turning the policy off under that live
   prompt would mean a send goes out with no confirmation of any kind, prose or structural. Fix
   the config, or soften the corpus back to asking in prose first, before this passes again.
6. Verify with a real message: a gated tool should pause with a card; send a harmless,
   never-to-a-client probe, confirm the pause from the tool side (a direct MCP call, not the
   chat transcript), then delete the probe conversation.

## Left to the operator: the `bypass` question

Whether anyone may ever set `mode: bypass` **with no `ask` entries at all**, i.e. turn prompting
off entirely, for a client's production surfaces, is the operator's decision and is deliberately not
answered here. The mechanism supports it (`bypass` auto-approves anything not `deny`d); this
ticket does not recommend it, for either deployment. The four proofs above show the gate is
real for a single owner's account; whether a client's pilot for ten people should ever run with fewer
gates than one person's assistant is exactly the question the next section leaves open too.

## For a client's own stack

**This is a recipe, not a live configuration.** It is the same mechanism, adapted for
ten people sharing one deployment instead of one person using it, written down so it can be
lifted into a client's stack the day it exists, and so the two sides stay one mechanism rather than
two independently-invented ones.

**Status update (LOR-422, 2026-09-22):** the mechanism above is a schema field now. A tenant
declares its server's mutating tools as `servers[].writeTools` in its own `tenant.yaml`, and
`render-librechat.mjs` merges them into this same endpoint-level `ask` list with a card
`reason`; the block is confirmed to pause a real chat by the proofs above, which were run
against a single-owner deployment's `approval.ask` lists (identical rendered output). What stays
open for each client is their half of the job, unchanged: re-run the organizing rule against the
client's actual surfaces when the connectors land, and ask the durability question about their own
restart before launch, not after.

**The block, adapted.** Same shape, same `mode: bypass`, same organizing rule (reaches someone
else, deletes, or spends/starts something real → `ask`). What actually changes for a
multi-user pilot:

```yaml
endpoints:
  agents:
    toolApproval:
      enabled: true
      mode: bypass
      deny:
        - executeDestructive_mcp_jira-acme   # if Jira is mounted too
      ask:
        - send_*_mcp_<their-mail-server>
        - manage_event_mcp_<their-mail-server>
        - save_*_mcp_<their-tracker>
        - create_*_mcp_<their-tracker>
        - delete_*_mcp_<their-tracker>
        - share_*_mcp_<their-tracker>
        # every write that reaches a colleague, a customer, or the shared tracker,
        # by the same rule as the single-owner deployment above
```

**What changes when ten people share one deployment, not one person:**

- **`toolApproval` is endpoint-level, not per-user.** It is one policy for every agent on the
  `agents` endpoint, and every one of the ten people shares it — there is no per-seat override
  in this schema. A rule tightened for one person's safety tightens (or loosens) for all ten at
  once. Decide the list against the *most* exposed user's blast radius, not the average one.
- **"Reaches somebody else" now means a colleague or a customer, not just the owner's own
  contacts.** Every write that was borderline on the single-owner deployment (a Docs/Sheets edit
  confined to the owner's own account) stops being borderline the moment the account in question is
  shared team infrastructure that ten people and their customers already read. Re-run the
  organizing rule against the client's actual surfaces before copying the single-owner `ask` list
  verbatim, do not assume the single-owner exclusions (memory, self-only calendar changes,
  content edits with no mounted sharing tool) hold for a shared tenant without checking that the
  sharing tools really are unmounted there too.
- **Subagents inherit the parent's mode and cannot override it** (the schema's own doc comment,
  `config.ts`). On a shared deployment this means nobody among the ten can quietly run with a
  looser policy than the tenant sets; that is a feature here, not a limitation.
- **Should per-user `bypass` be permitted at all?** Given the schema has no per-user override,
  the honest answer today is that the question does not arise the way it might for a hand-rolled
  gate: `bypass` is set once, for the whole tenant, by whoever administers the fork. What *should*
  be decided, explicitly, before launch: whether any of the ten people is trusted with a
  looser **effective** policy than the rest (there is no schema knob for that — it would have to
  be a second agent/endpoint with its own tighter policy, not a per-user flag), and whether the
  `ask` list needs to be strictly wider than the single-owner one given ten people's aggregate
  mistake-surface is larger than one person's. Both are the operator's and the client's calls, not
  pre-answered here, same as the `bypass` question above.
- **The checkpointer needs the same durability question asked from day one, not discovered
  after a restart.** The single-owner deployment's restart-survival proof failed for a specific,
  diagnosed reason: no Redis-backed job registry in front of the Mongo checkpointer. Before
  a client's pilot goes live, check whether their deployment (however many replicas, however
  it is orchestrated) has the same gap, and get the answer from a real paused-then-restarted
  action, not from reading this file — the tool side, not the transcript.

**Verification steps to run once the client's stack exists**, in the same order as this document's own
proofs: (1) a read, to confirm it is never interrupted; (2) a gated write, paused, checked from
the tool side, never from the model's own account; (3) approve, confirmed executed exactly once
from the receiving system, not from the chat; (4) reject, confirmed never executed; (5) a
paused action, survived (or not) across whatever their deployment's equivalent of a restart is —
and if it fails the same way, describe it exactly as this document describes the single-owner
deployment's failure, rather than assuming their infrastructure differs until it is checked.
