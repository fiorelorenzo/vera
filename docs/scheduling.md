# Scheduling: what the head already does, and what is added around it

Audit for LOR-537, 2026-10-05, by reading the fork (`apps/librechat`, branch `product`) and the
rendered config. No schedule was run: a real run needs the api, Mongo and a model call, and the
only stack on this box is the live one. Statements below come from code unless marked
`[INFERENCE]`.

## What exists

LibreChat ships "scheduled chats" (upstream, experimental, default off). Paths are relative to
`apps/librechat`.

| Question | Answer |
| --- | --- |
| Where created | The head's Chat pianificate page (a page of the left rail, `/schedules`; the form is in its 720 px side panel, opened empty or from a person's message with Rendi ricorrente) and `POST/PATCH/DELETE /api/schedules` (`api/server/routes/schedules.js`). There is no agent tool: a voice cannot create a schedule, unlike OpenBot's `create_routine`. |
| Cadences | hourly, daily, weekdays, weekly on chosen days, or a raw cron expression (`packages/data-provider/src/types/schedules.ts`). One-time and monthly are listed as missing in `packages/api/src/schedules/FOLLOWUPS.md`. |
| Where they run | In the api process. `initializeScheduleEngine` arms a 30 s tick in `api/server/index.js`; each fire is a loopback `POST /api/agents/chat/agents` carrying a trigger token for the owner (`services/Agents/triggers.js`). Nothing runs while the api container is down, and the budget guard stops that container when the shared window runs out (`assistant-budget-guard.service`). |
| Multi-replica | Refuses to arm without Redis unless `SCHEDULES_SINGLE_PROCESS=true`, which `deploy/compose/librechat.env.tmpl` sets. The same assertion is what lets a run that can pause for an approval start (`isTopologySafeToArm`, used by `AgentClient`): one instance with the in-memory job store is enough, Redis streams are needed only for several instances (LOR-742). Before 2026-10-29 the fork demanded Redis for every such run, so on this deployment (one instance, no Redis) every scheduled run of a voice with write tools failed at once. |
| Identity | The schedule's owner: the run is the owner's user, on the chosen agent (a voice), with that voice's own mounted tools, in a new conversation (`target` is always `new`). So a scheduled run has exactly the voice and tools an interactive run of that voice has. |
| Browser initiator | Every LibreChat browser mount sets `BROWSER_INITIATOR=person`, scheduled runs included, so the browser guard's decision log and its refusal of unattended initiators for a typed password (LOR-522, `docs/servers/browser.md`) cannot tell a scheduled run from a conversation: a scheduled chat can still ask the owner's phone for a password. |
| MCP tools | Preflighted before every fire (`schedules/mcp.ts`). Servers needing browser-only credentials or OAuth consent cannot run unattended; `mcp_reauth_required`, `mcp_configuration_missing` and `mcp_permission_denied` disable the schedule at once, `mcp_unavailable` counts as a failure. Header-bearer servers (all of ours) are fine. |
| Approvals | The run pauses as `requires_action` in its own conversation and waits there. It does not block later occurrences. The owner approves from the chat when they open it; the checkpoint lives 24 h (`DEFAULT_CHECKPOINT_TTL_SECONDS`), after which the run is settled `interrupted` (`recordExpiredScheduleApproval`). Approvals therefore work, but only if someone looks within a day, and nothing tells them to look (the notifier below does). With the in-memory store a pause does not survive an api restart: the run is then settled `interrupted` by reconciliation. |
| Failure | A failed run is a `scheduleruns` row like any other (`error` with the conversation id; the card's `lastRun` is a projection of that row, never the only record), so the notifier below reads it. The conversation shows a sentence in the person's language (`com_error_scheduled_run_cannot_pause` for a run that could not wait for an approval), never the operator's English text, which stays in the row's `error`, the logs and the push. Only a run that ends `error` counts. `autoDisableAfterFailures` consecutive errors (3 here) disable the schedule with `disabledReason: too_many_failures`; a success clears the streak. `interrupted` and `skipped_*` do not count; five consecutive balance skips disable too. MCP credential problems disable on the first. |
| Restart | Stale-run reconciliation settles crashed runs as `interrupted`. An occurrence overdue by more than 15 min is skipped forward, never replayed (`MISFIRE_GRACE_MS`); within 15 min it fires once. Stopping the process does not count toward failures. |
| Limits here | `interface.schedules` in `packages/core/render-librechat.mjs` (`STATIC_INTERFACE`): `maxPerUser: 10`, `minIntervalMinutes: 30`, `autoDisableAfterFailures: 3`, `fireConcurrency: 1`. Overlap of the same schedule is skipped (`skipped_overlap`). |
| Enabled | Yes: the rendered `librechat.yaml` carries the block. A read-only check of `assistant-mongo` on 2026-10-05 found collections `schedules` and `scheduleruns` present and both holding 0 documents. It had never been used. |

Interval floor and `maxPerUser` are enforced on create, on edit, and again at fire time, so
raising the policy stops existing schedules.

## The page, its runs and the unseen count (LOR-1080, 2026-12-01)

Chat pianificate is a page of the rail on the shared frame (`client/src/components/Schedules/`), no longer a rail panel. Its table lists a
person's schedules (name, voice, cadence, next run as a time with the relative one beside it, last outcome as a badge, the switch as the
row's action, a three-dot menu with Esecuzioni, Esegui ora, Modifica and a red Elimina asked about in a dialog). Its second tab, Esecuzioni
recenti, shows one schedule's last ten runs: when, the outcome, how long it took, the reason of a failure in one line, and the chat it left.

| Route | What it does |
| --- | --- |
| `GET /api/schedules/:id/runs` | The last ten `scheduleruns` rows of the caller's own schedule, newest first (`RECENT_RUNS_LIMIT`), as an allowlist (`toWireRun`): scheduled time, status, fire and settle times, duration, chat, the structured connector outcomes. The operator's `error` text never travels: the page reads the reason from the status and the connector outcomes and points a plain failure at the chat, as the conversation itself does (see Failure above). |
| `POST /api/schedules/:id/seen` | Stamps `resultsSeenAt` on the schedule (a plain field: no `configRevision` bump, no `updatedAt`, never moves back). Open to a USE-only viewer, who reads results too. |

An **unseen** result is a run that settled (`success`, `error`, `interrupted`) after the schedule's `resultsSeenAt`, or that is waiting on an approval and
was fired after it; until the person first opens a schedule the baseline is its creation. A skipped occurrence leaves no chat, so it never counts. The
list route carries the count on each schedule (`unseenRuns`, one read for the whole list: `countUnseenRunsBySchedule`) and the rail icon shows their sum
as a count in the info colour. The page marks a schedule seen once its runs are on screen; the dots of that visit stay until the person leaves.

### Rendi ricorrente (LOR-1081, 2026-12-01)

A person's own message in a chat has a Rendi ricorrente button (`Schedules/RecurringButton.tsx`, in the message's toolbar, only where the role may create
schedules). It opens Chat pianificate on a new schedule prefilled with the voice the chat was with and the words of the message, handed over in the
navigation state (never in the address: a prompt can be 32,000 characters). The person names it, picks when it runs and saves it; nothing is created or
spent by the button, and a voice still has no way to create a schedule. The state is dropped as the form opens, so a reload does not reopen it.

## Gaps against OpenBot's routine rules

Reference: OpenBot `docs/routines.md` and `server/src/work/queue.ts`.

| OpenBot rule | Here | Verdict |
| --- | --- | --- |
| 15 min floor | 30 min, enforced in the dialog, API and at fire | Covered, stricter (LOR-550) |
| At most 20 enabled | At most 10 stored per user (`maxPerUser`); a paused one still holds a slot | Covered, stricter (LOR-550) |
| Ten consecutive failures switch off | Three consecutive errors switch off | Covered, stricter (LOR-550) |
| One failure message, then a final switch-off message | None. The head records it on the schedule card and nowhere else; no message, no push | Gap closed by `features.routineNotify` (LOR-552, LOR-550, wired by LOR-560); off until a tenant sets it |
| Missed windows skipped, not replayed | Same, 15 min grace | Covered |
| Leases on the DB clock | Worker clock plus a skew margin (`claimDueSchedule`) | Not a gap: one replica by assertion, so there is no second clock to disagree with |
| Create by asking a bot | UI and REST only | Gap, deliberate: a voice can mint standing paid work only through the UI. Not changed |
| Worker-health signal | The engine is in-process, so "api up" is "scheduler up" | Not a gap |
| Phone notification on completion | None. A run lands as a conversation; the PWA push route (`api/server/routes/tenant.js`) is only called from `librechat-say.mjs`, outside the head | Gap closed by `features.routineNotify` (LOR-552, wired by LOR-560); off until a tenant sets it |

## The notifier (`packages/routine-notify`, LOR-552 and the fatigue rule of LOR-550)

A poller, not a server: no port, nothing to authenticate to. Every 60 s (`ROUTINE_NOTIFY_POLL_MS`)
it reads one owner's `scheduleruns` and `schedules` from the loopback Mongo (`127.0.0.1:27018`,
the same host-local read `packages/skills` already does), decides in `notify.mjs`, and posts
through `librechat-say.mjs`, which writes the message into the run's own conversation and pushes
it to the phone (the VAPID key lives on the host, the container never holds it).

| Outcome | Message |
| --- | --- |
| `success` | one short note in the run's conversation, so the push opens the result; it carries the first line of the answer (`result-line.mjs`, read from the run's conversation by `store.resultLines`, markdown stripped, at most 140 characters), or only says the run is done when the chat has no text yet (LOR-1081) |
| `error` | one message for the first failure after a success; repeats are silent |
| `requires_action` | "waiting for your approval, it expires after 24 hours" |
| `interrupted` | stopped without a result, with the head's reason |
| schedule switched off by the head | one message with the reason; switching it on again forgets it, so a later switch-off is said again |

State is `<state>/routine-notify.json` (0600): a cursor, the last outcome per schedule, the
switched-off set and a bounded list of already-handled `runId:status` keys, saved after every
delivered message. First start (no file) replays nothing; a corrupt file is an error, not a first
start. A refused send stops the pass without recording anything after it, so it is retried on the
next poll. If a save fails after a message went out, the state that includes it is held in memory
and only the save is retried (nothing is sent meanwhile), so a full disk costs one duplicate at
most. Scoped to one user: `ROUTINE_NOTIFY_USER_ID`, or the single user the tenant's
`inbox.senders` deliver to. The user must match a sender entry and every message is posted with
THAT sender's credential (`LIBRECHAT_INBOX_TOKEN_FILE` is set from it), because the inbox route
picks the target user from the token alone; a user with no sender, or a tenant with several users
and no choice, is refused at start.

Run it by hand: `node packages/routine-notify/server.mjs --tenant <id>`. As a service it is
`features.routineNotify` (default off, LOR-560), which renders `assistant-routine-notify.service`
(`Type=simple`, same shape as `assistant-skills.service`, no port). The unit pins
`ROUTINE_NOTIFY_USER_ID` to the tenant's one inbox user, so the sender, the token and the user whose
schedules are read cannot disagree. A tenant with several inbox users is refused with the reason,
at load time and again at render time, because the package would refuse to start there; a tenant with
no `inbox.senders` is refused too. `assistant doctor` shows the unit (`is-active`); there is no
other probe because the process has no port. The real lines to add and the commands that apply them
are the last section of `docs/servers/watch.md`, which enables both services in one go.

Test overrides: `SKILLS_MONGO_URI`, `LIBRECHAT_INBOX_URL` and `LIBRECHAT_PUSH_FILE` must ALL point at
throwaway values in any proof run, and the tenant must be a throwaway one whose
`deploy.credentialRoot` holds the token; leaving the URL or the push file unset reaches the live
inbox and the live push subscriptions.

Messages are written in the tenant's `locale` (`en` or `it`; `chatStrings(locale).routine` in
`packages/core/chat-strings.mjs`, LOR-567), and so is the sender name the push shows. A locale the
phrasebook does not carry reads as English. The error text of a failed run is the head's own and is
passed through as it is.

### Several users (LOR-637)

The notifier runs one pass per inbox sender user (`passes.mjs`), in one process. Each pass has its own
state file, `routine-notify.<userId>.json`, reads only that
user's schedules and runs (`createStore({ mongo, ownerUserId })`) and posts through that user's own sender with
`say({ userId })`, so the summary reaches that user's chat and devices only. A pass that fails does not stop the others. A
unit pinned with `ROUTINE_NOTIFY_USER_ID` runs that user only; the rendered unit leaves it empty
(the services' values do not refuse several inbox users).

## Decisions

- LOR-550 needs no fork change. Floor (30 min), cap (10) and switch-off (3) are already in the
  config the renderer writes, are stricter than OpenBot's, so the numbers are kept and
  `packages/core/schedule-rules.test.mjs` pins them to OpenBot's bounds. The missing "tell him
  once" half of the fatigue rule is the notifier above.
- LOR-552 needs no fork change either: the head has no completion hook, but every outcome is a
  durable row the notifier can read.
- LOR-551 is a separate standalone server (`packages/watch-mcp`), see `docs/servers/watch.md`. It
  does its own scheduling instead of using the head's, because a watch is a poll, not a chat: it
  must cost no model call and must not count against the head's ten schedules.

Two things the audit found that are not fixed here:

1. A schedule cannot be made by a voice (above). If wanted, it is a fork patch adding a
   `create_schedule` agent tool over `createSchedulesService`.
2. The 24 h approval expiry is the head's constant (`DEFAULT_CHECKPOINT_TTL_SECONDS`), not ours.

### A settled run keeps its row (LOR-742, LOR-552, 2026-10-29)

A live check found `schedules.lastRun: success` and an empty `scheduleruns` collection, so the notifier saw nothing and no push
went out. The cause was in the head, not in the notifier: after every settled run `recordScheduleOutcome` attempts "erase-on-settle"
(`eraseScheduleIfDrained`), a call meant to finish the erase of a schedule its owner deleted, and that method deleted the run rows
of any schedule it was given, a live one included. A run's row therefore lived for the few milliseconds between its terminal write
and the erase, far less than the 60 s poll. The method now returns `false` and touches nothing unless the schedule is soft-deleted
(a schedule whose row is already gone is acknowledged as erased and its run rows are left alone: since v0.8.9 upstream keeps that history, see the
peer-erased case in `schedule.methods.spec.ts`). The `scheduleruns` collection stays the one record: the card's `lastRun`
is its projection, the notifier reads it, and the 90-day TTL on `settledAt` is its only expiry. Specs: `retention.spec.ts` (the deployed path:
`SCHEDULES_SINGLE_PROCESS=true`, process-local job store, fire, then the completion hook, against a real Mongo) and the
"erase-on-settle never touches the runs of a live schedule" block in `schedule.methods.spec.ts`.

### A turn that ends in the provider's error is a failed run (LOR-742, 2026-10-29)

A daily schedule on a voice whose model the account could not serve left a conversation holding one `error` content part
(`The model provider could not complete this request.` plus `{"type":"upstream_model_error","status":400}`), yet its run row and the
card's `lastRun` said `success`, and the notifier pushed "completed". The head, not the notifier, decided wrong: `AgentClient`
catches a provider failure and persists it as an `error` content part instead of throwing, so the controller's completion hook saw a
turn that returned normally and settled it `success`. The hook now decides the status from what the turn persisted
(`resolveScheduledTurnOutcome`, `packages/api/src/schedules/outcome.ts`, used by `request.js` and by `resume.js` for a resumed turn): a stop, an
empty preempt boundary or the tool call limit stay `interrupted`; otherwise a turn with an `error` part is settled `error` with that
part's text. It then follows every other run error: the failure streak, `autoDisableAfterFailures`, the notifier's one failure message.
The conversation keeps the stored English text plus its typed payload, which the client already renders in the person's language
(`com_error_upstream_model`, `com_error_upstream_model_status`) in a scheduled conversation as in a normal chat. Specs: `retention.spec.ts`
(one `error` row and `lastRun.status: 'error'` on the deployed path), `outcome.spec.ts`, and the "scheduled run outcome" block of
`request.resumeMetadata.spec.js` plus one case in `resume.spec.js` (these fail without the change).
