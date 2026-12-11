# Brief: the live run panel in the chat

Agreed with the owner 2026-09-15 (LOR-334). Ten lines, one per axis, each answering a question
that the implementation is not allowed to re-decide. The taste axes already settled for every
surface of the owner's live in the owner's taste profile and are not repeated
here.

1. **Subject.** A dispatched worker's output, arriving line by line while it works, shown
   inside the chat the owner is already reading rather than on a page the owner has to remember.
2. **Audience.** The owner alone, most often on a phone, usually while something else has the owner's
   attention. Nobody else ever sees this surface.
3. **The job it does.** Answer "is it moving, and on what" in under two seconds of looking,
   without leaving the conversation and without losing the message that started the run.
4. **Where it lives.** ~~Inside the message that talks about the run.~~ Superseded 2026-10-15
   (LOR-597): a dispatched task lives in the tray on the composer and opens as a bottom sheet or a
   right drawer, not under the message; the message keeps a one-line reference that opens the tray
   on that task. See `brief-tasks-tray.md`. The 2026-09-15 reason, the phone, is the reason the
   tray exists: a panel inside a message scrolls away with the conversation.
5. **Lifecycle.** It subscribes while the run is live and stops when the run ends. **The
   report stays**: when the run finishes the panel remains in place next to the fenced report
   rather than collapsing away, so the conversation keeps both the progress and the answer.
6. **Scrollback.** The full history of the run, scrollable, not a tail of the last N lines.
   Follows the newest line while the owner is at the bottom, stops following the moment the owner scrolls up,
   and offers an explicit way back to live.
7. **Type and colour.** The deployment's existing tokens, no new values: monospace at the
   body size for run lines, the app's own muted foreground for timestamps and step prefixes,
   and status colour only on the run's state, never on individual lines.
8. **Density.** Compact: this is a log, so line height stays tight and the panel is capped to
   a readable height on a phone with the scroll inside it, never growing the message
   indefinitely.
9. **States that must be designed, not improvised.** Connecting, live and following, live and
   scrolled back, waiting on an escalation (the run is blocked on the owner and the panel has to say
   so), finished successfully, failed, and connection lost with a retry that does not lose the
   lines already received.
10. **Non-goals.** ~~No control surface.~~ Superseded 2026-10-15 (LOR-597): the tray answers a task's
    question, a gate and a handoff, and nothing else (`brief-tasks-tray.md`). Still out: cancelling or
    retrying a run, syntax colouring of the worker's output, and the notification queue, which is a
    different card.
