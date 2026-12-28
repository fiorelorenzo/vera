# Scheduled chats

A scheduled chat runs a voice on a timetable, with that voice's own tools, and leaves the result as a conversation. The head provides it (an upstream LibreChat feature, on in every rendered tenant), and Vera adds a notifier that tells the person on their phone what each run did. Paths in this page are under `apps/librechat` unless they start with `src/`.

## What the head does

| Question | Answer |
| --- | --- |
| Where a schedule is made | The Scheduled chats page of the head's left rail (the form opens in a side panel, empty or from a person's message with "Make recurring"), and `POST/PATCH/DELETE /api/schedules` (`api/server/routes/schedules.js`). A voice cannot create a schedule: a standing, paid piece of work is made only through the interface |
| Cadences | hourly, daily, weekdays, weekly on chosen days, or a raw cron expression (`packages/data-provider/src/types/schedules.ts`). One-time and monthly are not offered |
| Where they run | In the head's process. A 30-second tick fires each due schedule as a loopback request to the agent chat route carrying a trigger token for the owner. Nothing runs while the head's container is down |
| Topology | The engine refuses to arm without Redis unless `SCHEDULES_SINGLE_PROCESS=true`, which `deploy/compose/librechat.env.tmpl` sets: an installation runs one head with an in-memory job store, which is enough for a run that can pause for an approval. An update runs a second head beside the first for a few minutes, with `SCHEDULES_DISABLED=true` ([install.md](../operate/running.md#how-an-update-keeps-the-head-answering)) |
| Identity | The schedule's owner: the run is the owner's user, on the chosen voice, with that voice's mounted tools, in a new conversation. A scheduled run has exactly the voice and tools an interactive run of that voice has |
| Browser initiator | Every browser mount sets `BROWSER_INITIATOR=person`, scheduled runs included, so the browser guard cannot tell a scheduled run from a conversation: a scheduled chat can still ask the owner's phone for a password |
| Connector checks | Every connector of the schedule voice itself is checked when a schedule is created or enabled and before each fire; one outside the installation that does not answer is left out ("A connector that does not answer", below). The connectors of a voice that is only its subagent or handoff child are not checked up front: a run that delegates to that child and needs one fails or asks inside the run, as an interactive turn does. A server that needs browser-only credentials or an OAuth consent cannot run unattended: `mcp_reauth_required`, `mcp_configuration_missing` and `mcp_permission_denied` disable the schedule at once; `mcp_unavailable` counts as a failure. Header-bearer servers are fine |
| Approvals | The run pauses as `requires_action` in its own conversation and waits there without blocking later occurrences. The owner approves from the chat when they open it. The checkpoint lives 24 hours (`DEFAULT_CHECKPOINT_TTL_SECONDS`), after which the run is settled `interrupted`. With the in-memory store a pause does not survive a head restart: the run is then settled `interrupted` |
| Failure | A failed run is a `scheduleruns` row like any other, so the notifier reads it. Only a run that ends `error` counts: three consecutive errors disable the schedule with `disabledReason: too_many_failures`, and a success clears the streak. `interrupted` and `skipped_*` do not count, and five consecutive balance skips disable too. The conversation shows a sentence in the person's language; the operator's text stays in the row's `error` and the logs |
| A provider error | A turn that ends in the model provider's error is a failed run: the head decides the status from what the turn persisted (`packages/api/src/schedules/outcome.ts`). A stop, an empty preempt boundary or the tool-call limit stay `interrupted` |
| Restart | Crashed runs are settled `interrupted`. An occurrence overdue by more than 15 minutes is skipped forward, never replayed (`MISFIRE_GRACE_MS`); within 15 minutes it fires once. Stopping the process does not count toward failures |
| Limits | `interface.schedules` in `src/render/render-librechat.mjs`: `maxPerUser: 10` (a paused schedule still holds a slot), `minIntervalMinutes: 30`, `autoDisableAfterFailures: 3`, `fireConcurrency: 1`. An overlap of the same schedule is skipped (`skipped_overlap`). The floor and the cap are enforced on create, on edit and again at fire time, so raising the policy stops existing schedules (`src/tenant/schedule-rules.test.mjs` pins the numbers) |

A run's row in `scheduleruns` is the one record of it: the schedule card's `lastRun` is a projection of that row, the notifier reads it, and a 90-day TTL on `settledAt` is its only expiry. The head keeps the rows of a live schedule when it settles a run; only a deleted schedule's rows are erased.

## A connector that does not answer

A connector **outside the installation** (reached by an address that is not this machine, a container of the installation or its own domain: `packages/api/src/schedules/unanswered.ts`) that gives no answer to the check before a fire (the network, a timeout, a 5xx, a 408 or a 429) does not stop the run. A server that hangs gets 60% of the check's time, so the others are still checked.

- **The run goes without it.** The fire's trigger carries the server's name. Its tools are listed, loaded or behind `tool_search`, with the description "X does not answer now", and a call answers that sentence without connecting (`api/server/services/unansweredMcp.js`). The model is told to say in the first line of its answer what is missing when the task needed it, which is the line the notification shows. Approval rules are unchanged.
- **The run waits** when the schedule was made for that connector (its name or instructions name the connector or its title, or it holds the schedule's consent), or when no connector of the voice would be left. An occurrence the clock fired stays due and is tried again with the claim's lease as the pause, for eight minutes past its time; then it ends `error`, and the notification names the connectors that did not answer. **Run now** ends at once. Such a failure never switches the schedule off.
- **Anything the server does say stays what it was**: a refused key, a missing tool or a needed sign-in stops the run as before, and so does a connector of the installation's own.

Vera's own rounds and daily visits do not use this check: they read each source on its own and go on without one they cannot read.

## The page, its runs and the unseen count

The Scheduled chats page lists a person's schedules (name, voice, cadence, next run, last outcome as a badge, the switch, and a menu with Runs, Run now, Edit and Delete). Its second tab, Recent runs, shows one schedule's last ten runs: when, the outcome, how long it took, the reason of a failure in one line, and the chat it left.

| Route | What it does |
| --- | --- |
| `GET /api/schedules/:id/runs` | the last ten `scheduleruns` rows of the caller's own schedule, newest first, as an allowlist (`toWireRun`): scheduled time, status, fire and settle times, duration, chat, the structured connector outcomes. The operator's `error` text never travels |
| `POST /api/schedules/:id/seen` | stamps `resultsSeenAt` on the schedule (no revision bump, never moves back). Open to a viewer who may only use schedules |

An unseen result is a run that settled (`success`, `error`, `interrupted`) after the schedule's `resultsSeenAt`, or that is waiting on an approval and was fired after it; until the person first opens a schedule the baseline is its creation. A skipped occurrence leaves no chat, so it never counts. The list route carries the count on each schedule and the rail icon shows their sum. The page marks a schedule seen once its runs are on screen.

**Ready tasks.** A new schedule's form opens with a short list of ready tasks above the fields (`client/src/components/Schedules/templates.ts`): a morning briefing of the day's calendar and mail, an evening check, a weekly summary of open tasks, a daily check of a page or price and a weekly memory review. Picking one fills the name, the prompt, the frequency, the day and the time in the person's language; the zone, the project and the rest stay theirs, and nothing is saved until they press Create. The voice is the installation's assistant voice, the start voice of `/api/config`: with the voice picker off it always replaces whatever voice the form held (the head refuses to save a schedule on another), with the picker on a voice the person already chose stays. The tasks name no client, person or tool: the briefing and the summary say "the connected calendar and mail" and say so in one line when there is none. The evening check and the daily check of a page or price end with a line that makes the voice answer with exactly the quiet marker (`Nothing to report`, `Niente da segnalare`) when there is nothing, so the notifier stays silent for them; the marker is the one of the person's language, and a person whose language is not the tenant's gets a note where the tenant's marker would have been silent. Editing a schedule and starting from "Make recurring" show no list.

**Make recurring.** A person's own message in a chat has a "Make recurring" button in its toolbar (`client/src/components/Schedules/RecurringButton.tsx`, only where the person's role may create schedules). It opens the page on a new schedule prefilled with the voice the chat was with and the words of the message, handed over in the navigation state, never in the address. The person names it, picks when it runs and saves it; the button creates and spends nothing.

## The notifier

`features.routineNotify` (on in `standard` and `full`) runs the `routine-notify` service (`src/services/routine-notify`). It is a poller, not a server: no port, nothing to authenticate to. Every 60 seconds (`ROUTINE_NOTIFY_POLL_MS`) it reads each person's `scheduleruns` and `schedules` from the head's database, decides in `notify.mjs`, and posts through `src/services/notify/librechat-say.mjs`, which writes the message into the run's own conversation and pushes it to the phone with the installation's VAPID key (the container never holds a person's session).

| Outcome | Message |
| --- | --- |
| `success` | one short note in the run's conversation, so the push opens the result; it carries the first line of the answer (markdown stripped, at most 140 characters), or only says the run is done when the answer is a presented card. The answer is what the voice wrote after its last step (tool call); a presented card is part of it, not a step |
| `success` with nothing to read (no text and no card) | nothing |
| `success` whose answer is not saved yet | read again on the next poll, for up to an hour |
| `success` whose first line is the quiet marker | nothing; see below |
| `error` | one message for the first failure after a success; repeats are silent |
| `requires_action` | "waiting for your approval, it expires after 24 hours" |
| `interrupted` | stopped without a result, with the head's reason |
| schedule switched off by the head | one notification with the reason (it belongs to no conversation); switching it on again forgets it, so a later switch-off is said again |

Messages are written in the tenant's language (`chatStrings(locale).routine` in `src/render/chat-strings.mjs`; a language the phrasebook does not carry reads as English). The push of each is shorter than the message: the schedule's name as its title (with "failed", "stopped" or "switched off") and one fact as its text, the result's first line for a success (`docs/develop/head/notifications.md`, "What a notification says"). The error text of a failed run is the head's own and is passed through as it is.

**A check that only speaks when something is wrong.** A success with something to read pushes a note every time, so a daily check would ping every day. When the first line of the answer, the text after the last step (markdown stripped), is exactly the tenant language's quiet marker (`chatStrings(locale).routine.quiet`: `Nothing to report`, `Niente da segnalare`; case, surrounding space and a trailing full stop ignored, no other match), the notifier records the run as handled and sends nothing. A sentence the voice writes before or between its steps does not count. Write the schedule's prompt so the voice ends with an answer whose first line is exactly the marker when everything is fine, and with what is wrong otherwise. Only a `success` can be quiet: an error with the marker still notifies, and a voice that forgets the marker produces a notification, never silence. The run stays in the scheduled chat's history.

**State.** `<state>/routine-notify.<userId>.json` (0600) holds a cursor, the last outcome per schedule, the switched-off set and a bounded list of already-handled `runId:status` keys, saved after every delivered message. A first start with no file replays nothing; a corrupt file is an error, not a first start. A refused send stops the pass without recording anything after it, so it is tried again on the next poll. If a save fails after a message went out, the state that includes it is held in memory and only the save is retried, so a full disk costs one duplicate at most.

**Several people.** The notifier runs one pass per inbox sender user and per person who has a schedule (`passes.mjs`, read at every poll, so a person invited meanwhile is told from their first run), in one process. Each pass has its own state file, reads only that person's schedules and runs, and posts as that person (their sender's token, else a two-minute token signed with the notifier's own key), so the summary reaches that person's chat and devices only. A person with no state yet is told of runs from the service's start on. A pass that fails does not stop the others. `ROUTINE_NOTIFY_USER_ID`, when set, restricts the service to one of those users. The flag needs `inbox.senders`; a tenant with none is refused at load and at render.

To run it by hand against a tenant: `node src/services/routine-notify/server.mjs --tenant <id>`. `veractl doctor` shows the service's container; there is no other probe because the process has no port.
