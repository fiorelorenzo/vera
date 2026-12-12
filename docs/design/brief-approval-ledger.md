# Brief: the approval ledger

Draft 2026-10-06, written from the OpenHuman evaluation (its `ApprovalHistoryPanel`, read from a
shallow clone at commit 60a03436). The eight taste axes in
the owner's taste profile apply and are not repeated. Lines marked *inferred* were
filled from the repo and the profile and are waiting for a yes; the rest were decided by the owner
(where it lives: inside LibreChat, as fork patches, 2026-10-06).

```
Subject      The ledger of every write action the approval gate stopped: tool, a one-line summary
             of the call, the decision, who decided, when. (inferred)
Audience     the owner on desktop. For Acme, a manager who is not technical and has to answer
             "who approved this and when" without opening a conversation. (inferred)
The job      Answer "did this action leave with someone's yes" in one row, and jump to the
             conversation it came from. (inferred)
Palette      No new value. LibreChat's own tokens plus the semantic hues already in the profile:
             green approved, red rejected, amber edited before approval. (inferred)
Type         Inter. Monospace only for the tool name. (inferred)
Density      Airy in reading, rows near 68px, gridded ledger with a stronger rule under the
             header, date and time right-aligned in tabular numerals. (profile axes 1 and 5)
Signature    The summary cell reuses the message preview component of LOR-532 (`ArgumentsPreview`)
             so the row shows the object that ran, not a JSON block. (inferred)
States       Guided empty ("approvals will appear here after the first gated action"), skeleton
             rows, error with its remedy, filtered-to-nothing, and a row whose conversation was
             deleted. (inferred)
Constraints  Multilingual from the first commit: every string is a locale key in `en` and `it`
             with identical key sets, none a literal; a decision is stored as its code
             (`approve`, `reject`, `edit`, `respond`, pending), never as text, and its label
             comes from the locale; dates and numbers format through `Intl` with the user's
             language (03/10/2026 is only what Italian renders). The tool name and the
             one-line summary are data, not copy, and stay as they were written. Italian
             strings run about 20% longer. Light and dark, whichever
             LibreChat already ships. Phone is secondary. Acme staff see only their own
             tenant. Nothing the preview does not already show goes into the row.
Non-goals    Not a control surface: nothing is approved, rejected or retried from here. No export
             and no analytics in the first cut. It does not change the gate or its rules.
```

## Where it lives, and what that costs

Inside LibreChat, so it is a fork patch. The patch ceiling was full at 30 after LOR-532 and
The owner raised it to 50 on 2026-10-06 (`docs/fork.md`), which leaves room. Two patches, not one:
the server write at the resume route, and the client page.

## The data source (verified 2026-10-06 against the repo, the fork and the live Mongo)

There are two gates and only one of them logs. This brief is about the one that does not.

- **The browser gate already has a decision log (LOR-514, Done).**
  `src/services/escalation/decision-log.mjs` appends one JSONL row per decision to
  `~/.local/state/agent-escalation/browser-decisions.jsonl` (0600, no argument values, an
  `initiator` the tool call cannot set). It covers calls that go through the browser shim and the
  escalation service, and nothing else. On the live box that file does not exist yet (the state
  directory holds only `state.json`), so there are no rows to show. Acme has `harness: none`,
  so it has neither the shim nor the service: no log there at all.
- **The chat approval card has no log.** That is the `approval.ask` gate that stops the Gmail,
  Stripe, a second billing vendor, Jira and database writes, the one an Acme manager would ask about. The
  decision exists in one place: the resume route maps `body.decisions` (each carries
  `tool_call_id`, `decision` of `approve`, `reject`, `edit` or `respond`, plus `reason` and
  `editedArguments`) in `packages/api/src/agents/hitl/runtime.ts` and
  `api/server/controllers/agents/resume.js`, where the acting `userId` is also in hand.
- The host approval hooks are `PreToolUse` only. They see the question, never the answer, so a
  hook can record "asked" and cannot record "approved".
- The outcome is not recoverable from stored messages. In the live database, 743 `tool_call`
  parts in the last 5,000 messages carry `id, type, args, name, output, progress, stepId,
  runStepStatus, runStepDurationMs, mcpServerName, subagentIdentity, subagent_content`, and
  nothing about approval, decider or time (every `runStepStatus` is `completed`). Whether a
  rejected call's `output` text says so I did not check.
- The agent checkpoint collections do not hold it either: `agent_checkpoints` and
  `agent_checkpoint_writes` are empty on the live box, and the writes carry a 24-hour TTL index
  (`upserted_at`), so a resume value would not outlive a day even where one is written.
- The fork's own Mongo `AuditLog` is the store LOR-514's header already points at: hash-chained,
  with list, CSV export and chain verify routes under `api/server/routes/admin/audit.js`. It is
  empty on the live box and its action enum holds four grant and permission actions, so a tool
  approval needs new actions. It also needs Mongo, which Acme has and the escalation service
  does not. Reusing it is an *inference* that fits the actor model (`user`, `agent`, `service`);
  it is the first option to price against a dedicated collection.
- **One ledger, two sources, or one source?** The page can read only the new chat-approval rows,
  or also merge the browser log. The merge is not free: the browser log is a host file the fork
  cannot read, so the escalation service would have to expose it. Default for the first cut: chat
  approvals only, and the page says so.
- Rows exist only from the day the write ships. There is no history to backfill.

## Built (LOR-574, 2026-10-07)

Shipped as the gridded table of option A. Two lines of the brief did not survive the data: the summary cell
cannot reuse `ArgumentsPreview`, since the arguments are not stored, so it says what became of the call; and a
row cannot be "pending" before a decision, since a row is written at the decision, so pending means an approved
gated call with no outcome and no replay or refusal note yet. Who sees what, the page's entry point and the extra "answered" state are in the
DECISIONS row of 2026-10-07 and `docs/fork.md`, "The approval ledger page".
