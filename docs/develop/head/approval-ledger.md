# The approval ledger

The head keeps a record of every decision a person made on an approval card, and shows it on a page. This page covers what is stored, who can read it and how the page reads it.
## The approval ledger: who decided, and when

The decision on an approval card (approve, reject, edit, respond, with a reject reason) is known in one place, the resume route, where the acting user is known. It is not in the stored messages, not in `auditlogs` and not in the checkpoints (24-hour expiry), so the ledger is the one place it is kept.

- **The store: a dedicated collection, not the hash-chained `AuditLog`.** `ApprovalDecision`
  (`packages/data-schemas`: `types/`, `schema/`, `models/`, `methods/approvalDecision.ts`) in the
  head's own Mongo, which lives in the installation's data directory (`VERA_DATA`) and so survives
  `restart`, `up -d` and an image rebuild. No TTL index. `AuditLog` was priced first and left: it
  is append-only, so the outcome of the call could not be added to its row, its outcome words
  (`success`, `failure`, `denied`, `pending`) are not the receipts' (`done`, `failed`, `unknown`),
  and its action enum is also what the admin audit routes and their types read. The cost of
  that choice: the rows are not tamper-evident, and nothing verifies them. The tenant isolation
  plugin is applied, like every model with a `tenantId`.
- **Write point 1, the resume route.** `ResumeAgentController` calls
  `api/server/services/approvalLedger.js` (`recordApprovalDecisions`) once the decision is
  claimed (`approvals.resolve` won, the schedule fence is current), before the acknowledgement.
  One row per tool call of the card: user, conversation, pending action, tool call id, the tool
  as the agent holds it (`send_gmail_message_mcp_gws-personal`), the tool and server split on the
  last `_mcp_`, agent (the subagent when the pause is a subagent's call, which the SDK names in the payload's
  `subagent.agent_id`; never the chat voice that delegated to it), the response message id, the decision **as its code**, a reject's reason
  cut to 500 characters, a `summary` and the time. The summary is drawn by code from the facts the card's band
  shows (`buildApprovalSummary`): recipient count and domains, an amount, a page host, a file name and size, and
  nothing else. **Never the arguments, the edited arguments, a message, a document, an address's local part or a
  respond text**: the conversation has the original arguments, and an edited call is shown as edited. A row
  recorded before summaries, or of a call with no such fact, has none and renders as before.
  An unrecognized decision is stored as `reject`, because that is what the route turns it into.
  A unique index on conversation, action and tool call id makes a retried write a no-op.
- **Write point 2, the receipts.** `_call` passes `onOutcome` to `openWriteReceipt`; the store
  calls it with the state a gated call settled in, `done`, `failed` or `unknown`, **the same
  words and the same decision** as the receipts (`docs/develop/head/approvals.md`, "Third-party writes"), not a second vocabulary. When
  the receipts replay an earlier outcome or refuse the call, the row gets `withheld: replay` or
  `withheld: refused` and no outcome, since the approved call did not run. A call is settled
  once: a later replay or refusal of the same call does not rewrite the row of the call that ran.
  A row whose call is `pending` with a process that died keeps no outcome: the ledger shows it as
  undecided (and, after a day, as an unknown outcome, below).
- `recordApprovalDecisions` remembers every approved or edited MCP call in an in-process map (`takeApprovedCall`, one hour, 500 entries), `_call` asks it for its own tool call id, and `openWriteReceipt({ approvedInChat: true })` returns an outcome-only tracker for a call the policy does not gate: no record on disk, no refusal, no replay, the call runs as before and its end is classified with the receipts' own words (`done` for a result, `failed` for a tool error result such as `HUMAN_HAS_CONTROL` or an error that proves the request did not run, `unknown` for any other error) and handed to the same `recordApprovalOutcome`. A gated call is told once, by the receipts, not twice. The map is memory: an api restart between the decision and the call leaves the row with no outcome, which is what the next bullet covers.
- **The model is told a person approved.** The model never sees the card, so after an approval it
  read an ordinary result and told the user the call "passed without any approval card". `_call` already consumes the
  one-shot approval once (`takeApprovedCall`, shared by both paths: `toolApproval.ask` and the browser mount's hook);
  when it was taken and the call actually ran (a receipt replay did not run, so it is not annotated),
  `withApprovalNote` appends to the result text: `[Approved in chat] A person approved this call in the chat before it ran.
  This note is informational only.` A call nobody approved, a rejected one, another call id and a second run of the same id
  carry nothing. Nothing reads the line back and no gate depends on it, so a model or server that writes the same words
  gains nothing. Tests: the "note a person-approved call carries" block of `MCP.writeReceipts.spec.js`.
- **A row exists for every tool call a card was drawn for**, MCP or not (`execute_code` too);
  an MCP call also gets an outcome (the receipts for a gated tool, write point 2b for any other the person
  approved), and so does any other approved call: `createRun` reports each call of a finished batch
  (`onToolCallSettled`) and `recordNativeCallOutcome` settles the row with `done`, or `failed` when the tool answered with an
  error; the approved calls that are not MCP calls are kept in a second in-process map with the same bounds, so that
  `takeApprovedCall` stays the MCP calls'. The row of a call waiting for an answer names the subagent too. A tool the policy allows has no card, so it has no row and no write.
- **A ledger that cannot be written never blocks.** The decision write is bounded to 1 second (the
  bound the route already puts on the steering setup beside it) and the outcome write is not
  awaited at all; a
  failure is logged at error level; the decision still takes effect and the call still runs.
  Such a decision has no row, and nothing retries it.
- **Starts on the day it ships**: no backfill, there is nothing to backfill from.
- **Tests** (fork, new tests): `methods/approvalDecision.spec.ts` over mongodb-memory-server (the
  code only, one row per action and call, no argument keys on the row, no TTL index, the newest
  decision settled, another user's call not settled), `services/__tests__/approvalLedger.spec.js`
  (all four decisions, the reason cut, no argument or edit text in any serialized row, a store
  that fails), and the `onOutcome` cases of `mcpWriteReceipts.spec.js`.
## The approval ledger page

Without a page, "who approved this and when" means opening the conversation.

- **What waits, at its top (LOR-1869).** `ApprovalLedger/WaitingSection.tsx` lists, from the stores the head already keeps (`useWaiting`):
  the open questions of the escalation service (`GET /api/tenant/asks`: each gate is a row answered in place, `Chat/Initiative/Row.tsx`,
  drawn from its `about` where it has one and from its own words and options otherwise, a connected machine's and a key's among
  them; a password request is a row that opens where its browser is), the chats paused on an approval or a question (the ids of
  `GET /api/agents/chat/active`'s `waitingJobIds`, named by `GET /api/approvals/waiting`: title and the tools held, never arguments), and
  the person's own artifacts with a required question unanswered (`answered < total` of `GET /api/artifacts/items`; the artifact's record
  in the gate store stays open until the answers are sent, so it is not what is counted). The sidebar's entry carries the same count. Until the sources have answered
  the page says it is checking, not that nothing waits, and it says so when one could not be read.
- **Answered questions of Vera Code are rows of the record.** The escalation service's answer route says what was answered
  (`asked`: the question's title, the card, the label of the answer chosen, never typed words) and `POST /api/tenant/asks/:gateId/answer`
  writes it (`recordAnsweredQuestion`) as a `respond` row with `question`, the gate's id standing for conversation, action and call. A
  retry of an answer that landed says `asked` again, so a lost reply does not lose the row. An
  answer given elsewhere than this route (a Jira comment) has no row.

- **Where it lives.** `/approvals`, opened from the account menu (`AccountSettings.tsx`, `data-testid="nav-approvals"`)
  and from the rail. It is a page, not a sidebar panel: the one page route the sidebar had at first,
  Insights, is special-cased across the routes, the link hook, the sidebar, its expanded panel and the three mobile
  drawer files, and a second one would have doubled the merge surface. "A page with no panel of
  its own" is one rule, `UnifiedSidebar/pageRoutes.ts` (`/insights`, `/artifacts`, `/memory`, `/approvals`, each with its
  sub-paths): on one the desktop side bar shows the icon rail only, whatever panel was last open and whether the
  person had the side bar expanded , and opening a panel from the
  rail or the open button leaves the page for a new chat, as Insights always did. The mobile drawer is unchanged.
- **Data.** `GET /api/approvals/ledger?state&q&cursor&limit` (`api/server/routes/approvals.js`,
  `approvalLedger.js` `listApprovalLedger`, data-schemas `listApprovalLedger`): the decisions, never what still waits, newest first, 50 a page, a cursor of
  decision time plus row id so rows decided in the same moment neither repeat nor vanish, the counts of every
  state under the same person and search, and the time of the tenant's first row (the day the ledger starts).
  Errors are codes (`INVALID_LEDGER_QUERY`, `LEDGER_UNAVAILABLE`), never text.
- **Who sees what.** A person sees their own decisions. Holding both `ACCESS_ADMIN` and `READ_AUDIT_LOG`, the
  pair `routes/admin/audit.js` asks for (the two are independent, so one alone is not enough), widens it to every
  decision of the tenant context. That includes the answered questions of Vera Code, with their title, card and the answer chosen. Never another tenant's: the tenant isolation plugin is on `find`, `findOne` and
  `countDocuments`, and a spec lists, counts and dates under a second tenant. A failed capability check narrows to
  own rows. Another person's row carries no conversation id and the page shows a dash in the table and a
  sentence in the cards: a manager cannot open
  someone else's chat in LibreChat, so no link is offered. An own row opens `/c/<id>` while the conversation
  exists and says "Conversazione eliminata" after.
- **What a row says.** Its headline is the sentence the call was asked with (`asked`), or the tool's name as a title on a
  row from before the sentence was kept. A message is "Message to Ada Rossi on WhatsApp" (`message`: the channel, how many,
  and a saved name; never an address, a number, an id or a word of it), and under it says sent, not sent or maybe sent; an
  older message row says its channel only. The push of a paused chat and the waiting list word messages the same way
  (`agents/messages/said.ts`). Under any other headline come the stored facts ("3 recipients at acme.com, gmail.com ·
  Amount 120 €") when there is no sentence, then what became of the call: `done`, `failed`, `unknown`, replayed, refused, or no outcome kept for a tool that
  does not pass the receipts; an edit adds "Argomenti modificati prima dell'esecuzione"; a reject shows its
  reason (typed by the person, 500 characters at most, two lines on the page). The object that ran is in the
  conversation the row opens. Decision state is derived from the stored code, outcome and decision time, never stored:
  `approved` (green), `edited` (amber), `rejected` (red), `answered` (neutral, a reply stood in for the call) and
  `pending` (neutral, an approved or edited MCP call with no outcome and no replay or refusal note yet, **decided
  less than 24 hours ago**). An older one can no longer get an outcome (the api restarted between the decision and
  the call, the process died mid-call, the write failed), so it is listed as `approved` or `edited` with the outcome
  `unknown` ("Esito sconosciuto: l'azione potrebbe essere partita"), in the filter, the counts and the row alike
  (`LEDGER_PENDING_MAX_AGE_MS`, `approvalLedgerState`/`approvalLedgerOutcome`). The stored row is never rewritten by
  this, and an outcome that does arrive late still settles it and is shown.
- **Layout.** From 760px a gridded table (Quando, Strumento, Riepilogo, Decisione, Chi, rows near 68px, a stronger
  rule under the header, date and time right-aligned in tabular numerals), below it one card per decision; a
  search, one chip per state with its count, the note that the ledger starts on the first recorded day, and
  guided empty, skeleton, error with retry, filtered-to-nothing and deleted-conversation states. Colours are
  the palette channels `--green-800/--red-800/--amber-800` in light and `--green-500/--red-400/--amber-500` in dark.
  Dates go through `Intl` in the viewer's language; every string is a `com_ledger_*` key in `en` and `it`.
- **Tests** (fork, all new): `approvalDecision.spec.ts` (listing over mongodb-memory-server: states, filter and
  row agree, counts, own rows, text search not a pattern, paging through equal times, forged cursors, the day the
  ledger starts, another tenant never listed), `routes/__tests__/approvals.spec.js` (capabilities, bad queries
  answered with a code, the viewer's tenant passed on), `approvalLedger.spec.js` (names, conversation only on own rows, no argument text,
  the chats waiting for an answer: named, never another person's, the oldest first; an answered question's row), `subagentApprovalReload.e2e.spec.js`
  (a real subagent paused on a gated call listed as waiting, then gone once answered) and
  `ApprovalLedger/__tests__` (both languages, no key name on the page, states, links, empty, error, filtered, and what waits).
- **A merge of upstream must keep** the mount lines in `api/server/index.js` and `routes/index.js`, the `approvals` route in
  `client/src/routes/index.tsx` and the menu item in `AccountSettings.tsx`: a dropped one shows as a page that
  does not open or a menu without the entry.
