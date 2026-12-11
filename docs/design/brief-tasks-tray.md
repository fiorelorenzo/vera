# Brief: the tasks tray on the composer

2026-10-15 (LOR-597). The owner chose option A of two drawn options (a pill on the composer's edge that opens a sheet or a
drawer, over a dock of cards above the composer; sheet `~/.cache/tmp/tray-options/options.png`). It replaces the 2026-09-15
brief's line 4 ("Where it lives", `brief-live-run-panel.md`) and its non-goal "no control surface": a dispatched task no
longer lives under the message that started it, and the tray is where the owner answers it. Taste axes in
the owner's taste profile apply and are not repeated; lines marked *inferred* were filled from the repo and
the profile.

```
Subject      The tasks Aria dispatched (coding-agent runs) as a set: what is running, what waits for the owner, what ended in
             the last day. One tray on the composer, one pill when closed, one sheet or drawer when open.
Audience     the owner, on the phone first, usually with something else in the owner's hand. The owner knows what a task is and never
             reads a run's JSON. (inferred)
The job      From any conversation, in one tap: "is something waiting for me, and what" and then answer it, read the
             live log, or read the report, without scrolling back to the message that started the task.
Palette      No new value. The head's tokens: `border-border-light`, `bg-surface-primary`/`surface-secondary`,
             `text-text-secondary`. State pills use the status pairs: `status-info` running, `status-warning` waits
             for the owner, neutral finished, `status-error` failed. A button that names a yes is the head's green submit
             (`surface-submit`), one that names a no an outlined `text-destructive`, anything else the neutral
             outline (the 2026-10-14 rule); the label decides, so an unrecognised label is neutral. (inferred)
Type         Inter, as the head. Titles `text-sm` semibold, meta lines `text-xs` in `text-text-secondary`. The log is
             the head's mono at `text-xs`, as the run panel already was. Nothing else is monospace.
Density      Compact. A row is title, one meta line (repo, start time, elapsed) and a pill; the selected row opens in
             place with the question band, the log (capped, scrolls inside) and the report. Phone: bottom sheet up to
             78% of the viewport. Desktop (768px and up): a drawer on the right, 28rem wide. (inferred)
Signature    The pill on the composer's top edge: "● 2 in corso · [1 attende te] ›". It exists only while a task is
             live or ended unseen, and the "waits for you" part exists only while one is. It counts up and down, and
             pulses once (never loops) when a task starts waiting.
States       Hidden (no live and no recent-unseen task); pill with running only; pill with waiting; sheet or drawer
             open on the list; a task selected with each of: waiting on a question with options, with free text,
             on a gate (options, or "decide in the notification" when the head may not), on a handoff ("Apri lo
             schermo" plus its options), on a password (nothing to press: it is typed on the form its push opens); the log as connecting, following, scrolled back with "Back
             to live", connection lost and retrying; finished with the report; failed. A rejected answer says why
             (already answered, expired, unreachable) next to the buttons and leaves them usable.
Constraints  Multilingual: every string a locale key, `en` and `it` with identical key sets; Italian runs about 20%
             longer, so a row wraps at 390px instead of cropping. Light and dark from tokens only. Reduced motion:
             the sheet slides up and the drawer slides in over about 200ms with a short ease, the pill's count change
             and its single pulse run, all behind `prefers-reduced-motion: no-preference`; with reduced motion the
             sheet is there at once. Focus is trapped in the open sheet and returns to the pill on Escape or close;
             the pill is a real button with an `aria-label` naming the counts; a polite live region says "a task
             needs you" when one starts waiting. `?task=<identifier>` on a conversation URL opens the tray on that
             task (what a worker question's push opens).
Non-goals    No cancel, retry or restart of a task (those stay where they are). No in-message panel any more: the
             message keeps a one-line reference ("Task LOR-597 · open") that opens the tray on that task. No
             multi-task log view. A finished task leaves the list once it was opened or cleared, on every device (LOR-675,
             DECISIONS 2026-10-20); one nobody opened stays seven days. The answer never takes a free-text reply to a gate:
             a gate's options are its answers.
```
