# Brief: the question cards (a push opens the app on the question)

2026-10-20 (LOR-672, LOR-673). The owner asked that every interaction happen inside Vera, with no page on another
origin, and that a password be given in one step. Design picks were delegated to the agent while the owner was away.
It replaces the decision page (`/d/`, LOR-590) and the password form (`/s/`, LOR-522). Taste axes in the owner's
profile apply and are not repeated; lines marked *inferred* were filled from the repo and the profile.

```
Subject      The questions that wait for the owner and that no run's task panel answers: a password request from the
             browser, and a worker's question that belongs to no run. A card per question, in the surface the push opens.
Audience     the owner, on the phone first, often one-handed and in a hurry; no pasted links, no second page. (inferred)
The job      Tap the push, see what is asked (the site and the profile, never only the model's words), type one value or
             tap one option, done. Or decline, in the same place.
Palette      No new value. The head's tokens: a hairline `border-*` whose colour is the state and nothing else
             (`status-warning` waiting, `status-success` done, `status-error` failed, neutral closed), `bg-surface-primary`
             for the field. No glow, no shadow. (inferred)
Type         Inter, as the head. Heading `text-sm` semibold, labels `text-xs`, the field `text-base` so a phone does not
             zoom in on focus. The site is the one bold value; the model's own words are italic and marked as such.
Density      One compact card: heading, one line of reassurance, a labelled list (site, profile, asked by, page, asked
             for), the field, two buttons (send, cancel) at least 44px tall. At 390px the buttons wrap, never the text.
Signature    The card grows in (grid-rows 0 to 1, 150 to 200 ms, ease-out) and folds away four seconds after it was
             answered. Nothing else moves. Everything sits behind `prefers-reduced-motion`.
States       Waiting (the form), sending (the button shows it, the field is locked), sent, cancelled, expired,
             answered on another device, failed (the field is kept, one sentence says what went wrong, the button
             reads "Try again"). Each has its own words in English and Italian.
Constraints  The typed value lives in the field's DOM node, never in React state, a cache entry or a log; the field is
             `type=password` with `autocomplete=one-time-code` and the password managers' opt-outs. WCAG AA in light and dark.
Non-goals    No answer by writing "yes" in the chat. No link or token in a push, a message or a run record. No card for a
             run's own gate (the tasks panel keeps it), and none for a browser action's approval (the chat card keeps it).
```
