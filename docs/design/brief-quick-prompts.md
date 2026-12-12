# Brief: quick prompts on the new chat screen (LOR-762)

Written 2026-11-01 for LOR-762, before any markup. The taste axes in the owner's profile apply and are not repeated (flat and
drawn, no shadows; semantic hue on a state only; Inter; subtle feedback). Two rows of `DECISIONS.md` are already settled and are
not reopened here: the new chat screen carries no voice description, and a tap on a quick prompt fills the composer and never
sends. Lines marked *inferred* were filled from the repo and the profile; the rest come from the card or the owner. The owner
chooses from an option sheet (artifact `assistant-quick-prompts`, mockups at 1440px and 390px, six questions).

```
Subject      A short set of suggested first messages under the greeting of an empty conversation, written for one
             person from what that person already does with the assistant, replacing the voice's description line
             and the fixed conversation starters. (inferred)
Audience     the owner, on a phone most of the time; later people on a team who open the app, do not know what to
             ask, and would never write a prompt from scratch. Each sees only their own. (inferred)
The job      Answer "what do I usually start with?" in one tap: the thing they asked last week and will ask again,
             the run that is waiting on them, the schedule that failed. The tap puts words in the composer; the
             person edits and sends.
Palette      No new value. Ground `presentation`, chip or row `surface-primary` with `border-light`, hover
             `surface-hover`, text `text-primary`, the source label `text-secondary`. No hue on a prompt: a
             prompt is not a state. A stale or failed refresh is shown by words, not colour.
Type         Inter. Prompt `text-sm` (14px) `font-medium`, source label `text-xs` (12px) regular. One line each,
             truncated with an ellipsis at the end; the full text is in the accessible name and fills the composer.
Density      A prompt is 36px high on desktop (the control height, `--theme-control-height`) and 44px under 768px
             (the hit-area rule of the composer chips). 8px between prompts, 24px between the greeting and the
             first prompt. Radius `--theme-control-radius`. No icon unless the source label needs one.
Signature    A prompt is the person's own words, shortened: it reads like something they would type, in their
             language, not like a menu item. No emoji, no "Try asking".
States       In scope, each drawn in the artifact: with history (prompts present); no history (a first
             conversation: see the sixth question); loading (the screen never waits: the last computed set is
             drawn, or nothing); stale (a set older than its limit is still shown, with no marker, until a new
             one lands, and dropped past a hard limit); refresh failed (the old set stays, nothing is shown to
             the person); one prompt only; a 120-character prompt; Italian text; light and dark; a person with
             several voices (the set is the person's, not the voice's).
Constraints  Computed in the background, never while the screen waits (below). Only the signed-in person's own
             data, in every case (below). Every fixed string a locale key, `en` and `it` identical; the prompts
             themselves are in the language the person wrote in. A tap sets the composer's text and focuses it,
             and does not submit (`useSubmitMessage` is not called). Motion behind `motion-safe`, 120ms fade on
             first paint, none when the set is unchanged.
Non-goals    Sending anything on tap; a prompt library the person edits; suggestions inside a conversation or in
             the composer while typing; a new page or a setting per prompt; the temporary chat screen (it keeps
             its own description); the voice picker.
```

## What exists today (read from the tree at `bfbf81365`)

| Piece | File | Today |
| --- | --- | --- |
| New chat screen | `apps/librechat/client/src/components/Chat/Landing.tsx` | icon, the voice's name or the tenant greeting (`useGreeting`), then `Description` (`entity.description`, a model spec description or `conversation.greeting`), then `AgentContact`. The description is what this card removes. |
| Starters | `Chat/Input/ConversationStarters.tsx` (mounted at `ChatView.tsx:201`, only on the landing page) | reads `conversation_starters` from the agent, the model spec or the assistant docs; each button calls `submitMessage({ text })`, so **a tap sends**. Agents often have none (`isAgent` returns `[]` when the agent has none). |

Both are static and per voice. Nothing today is drawn from what the person did. The starters component is the place that
changes: its tap becomes "fill the composer" and its source becomes the person's computed set, with a few fixed prompts from the
tenant file as the fallback for a person with no history yet (the sixth decision).

## What per-person data exists

| Source | Where it lives | Reach | Notes |
| --- | --- | --- | --- |
| Conversations | the head's Mongo (`conversations`, `messages`), each row stamped with the user | the head, by user id | the richest signal: what the person asks, how often, in which voice. Titles exist already (`titles.model`), so a conversation has a short label before any new model call. |
| Scheduled chats | Mongo `schedules` and `scheduleruns` (`docs/scheduling.md`) | the head and the notifier, by user | what recurs, what failed (`error`, `disabledReason`). Empty on the owner's install on 2026-10-05. |
| Open dispatch runs | dispatch's `list_runs` through `GET /api/tenant/runs` (`docs/servers/dispatch.md`, the tasks tray) | the head, signed identity per call | a run waiting on an answer or a gate is the strongest "continue" prompt. A run belongs to its user; another person's is "not found". |
| Memory | the person's bank, through the memory gate (`src/services/memory-gate/gate.mjs`, port 8333) | the head presents `MEMORY_GATE_KEY` and the bank in the URL is the signed-in person's | only the bank in the URL is served, tags are added by the gate; the head's memory page already lists (`GET`, never `recall`). Client voices' banks are not the person's: a `client:<x>` tag is not read. |

Nothing is fetched from a third party. Gmail, calendar and documents are out of scope: they would be a new reach the owner has not
granted for this.

## Where they are computed

- **A job, not a request.** A background job in the head's process (the same place the scheduler and the title generator run)
  computes one set per person and writes it to one small document in Mongo (`quickprompts`: `user`, `prompts[]`, `computedAt`,
  `inputsHash`, `model`). The landing screen reads that document with the other startup queries and never calls a model: it
  costs one indexed read, so it cannot slow the screen. If there is no document, nothing is drawn, and the screen is as fast as
  it is now.
- **Input is bounded and mostly deterministic.** Before any model call the job builds a short digest: the last 30 days of
  conversation titles with counts and the date of the last one, open runs (title, state), failed or due schedules, and at most 20
  memory items of the types the memory page already lists. Message bodies are not sent. If `inputsHash` is unchanged since the last
  run, the job stops without a call.
- **Kinds of prompt, by source.** "Continue": reopen a recent topic ("Pick up the Stripe webhook retry"). "Waiting": a run
  needs an answer. "Again": something asked on a rhythm ("Summarise this week's open issues", said on Monday mornings). The
  source label under or beside the prompt names which: Recent, Waiting, Again. A prompt with no source in the digest is dropped.
- **Stale rule.** A set is fresh for 24 hours, shown without a marker up to 7 days (a quiet person's last set is still right),
  dropped after 7 days, because a prompt about a run that finished last week misleads. A prompt whose run ended or whose schedule
  was deleted is filtered when the screen reads, from a cheap check on ids, not by waiting for the next job.
- **Failure.** A failed refresh leaves the old document, is logged with the person's id and the reason, and retries at the next
  slot. The person is never told: the screen is the same as before the card.

## Which model, how often, what it costs

The job needs one short structured completion per person per run: the digest in (about 1,500 input tokens), at most the configured
number of prompts out (about 200 tokens at the default 4). It goes through `ModelGateway.complete` on the model the Settings area
names for quick prompts (a model reference of the tenant, `models.routing.*`; by default the title model), as translation does,
never an omp-only path.

| Model | About per call (inferred from the digest above, at list prices) | Fit |
| --- | --- | --- |
| The title model (`titles.model`, a small model) | well under one cent | enough to turn titles into a sentence in the person's own voice; the cheapest and the one the tenant already tuned for short text |
| The memory agent's model (`models.routing.memoryAgent`) | a few cents less than the chat model | already trusted with the person's memory; paid with the provider key or gateway bearer, never a plan |
| The chat model | one to a few cents | best wording, wasted on one-line outputs |

A run after the day's last conversation, at most hourly, and skipped when `inputsHash` is unchanged, comes to about one call per
active day per person, so the title model costs cents per month for the owner and the same for each added
person. The job runs only for people who opened the app in the last 7 days, so an idle account costs nothing. The call is metered
in the usage ledger like any other (a `purpose: quick-prompts` tag, inferred: the ledger groups by conversation today, so a call with
no conversation needs a place in its schema, to be checked at build). On a plan model (a subscription; the owner's title model is one) the call is routed like the person's own chat turn: through the proxy with an account the Settings service gives that person, never another's. A person with no account for that plan is skipped: no call, nothing shown to them, one log line.

## Privacy

- The job reads one person's rows at a time and writes that person's document. Every query carries the user id; with
  `access.multiUser` another person's conversation, run, schedule and memory are not found, as everywhere else in the head.
- The model sees titles, counts and memory text of that person only, and the prompts that come back are checked to be about
  things in the digest. Nothing from one person's digest ever reaches another's, and no digest is logged (the log keeps the id, the
  model, the token counts and the outcome).
- A client voice's memory (`client:<x>`) and a client's conversation are not used: a prompt must never expose a client's work on a
  screen another voice also shows. The set is the person's, drawn from their conversations with the root voice and the
  schedules and runs they own.
- A memory item that carries a `[REDACTED:...]` mark is skipped. A person can clear their set (one action in Account settings,
  "Clear suggestions", which deletes the document and stops the job for them): inferred from the memory page's "read only" rule,
  a delete here is the person's own data, and it is the one write this card adds. The owner may prefer an off switch only; see
  the question list.
- The set is not a record: it is deleted with the person, and rebuilt, not backed up.

## Decided (2026-11-01)

The owner answered the artifact on 2026-11-01; the row is in `docs/design/DECISIONS.md`.

1. **Shape: A.** A wrapped row of pills under the greeting, the source as a small word inside.
2. **How many: B, then made dynamic by the owner the same day.** The count is not fixed: the job returns only the prompts the
   digest supports (none is padded in), up to a maximum an administrator sets in the Settings area, 4 by default. An empty set
   draws nothing, or the tenant's fixed prompts for a person with no history (the sixth decision).
3. **What it draws on: C.** Conversations, open runs, schedules and memory. Memory is read through the memory gate with the
   person's own bank only; a `client:<x>` item and an item carrying a `[REDACTED:...]` mark are skipped, as in "Privacy" above.
4. **How often: B.** When the person's last conversation of a day ends (30 quiet minutes), at most once an hour.
5. **Which model: A, as a setting.** An administrator picks the model in the Settings area (any model of the tenant's
   providers, as for the other model roles); by default it is the title model, so a tenant that never touches it gets A.
6. **When there is nothing yet: B.** A few fixed prompts from the tenant file, the same for everyone, until the person has
   history.

Not asked, decided by the implementer as the reversible default: "Clear suggestions" deletes the person's set and stops the job
for them, as drawn above (it is the person's own data, and a later "off switch" can be added without a migration).

## Built from what exists (for the implementer, after approval)

- `Landing.tsx` loses `Description` and `AgentContact` stays; the heading and icon stay.
- `ConversationStarters.tsx` reads the person's set (a new `GET` route in the fork, one `findOne`), and its `onClick` writes the
  textarea (`useChatContext().textAreaRef` or the form's `setValue`) and focuses it; `submitMessage` is no longer imported there.
  Its spec asserts that a tap does not submit and that the composer holds the text.
- The job lives beside the scheduler in the head, with a spec for the digest bounds, the unchanged-hash stop, the idle-person skip,
  and the user scoping (a second user's rows never enter the digest). Its tenant switch is `features.quickPrompts` (default off).
- Proof is a real render of the head at 1440px and 390px (`skill://ui-visual-review`): prompts present, none, one prompt of 120
  characters, Italian, and a tap that fills and does not send.

## Decision

Answered by the owner on 2026-11-01, with two changes the same day (the model is a setting, the count is dynamic up to a set
maximum); the row is in `docs/design/DECISIONS.md` and the artifact is closed.

LOR-762.

## Revision: next steps, not past prompts (LOR-973)

Written 2026-11-30, before any markup. The owner, on the shipped screen: the prompts are mostly his last prompts said again, which
makes no sense; he wants follow-ups and things related to what he asked, never the same ones, and no contact line under the voice
(an installation is used inside one team). Measured on his own set of 2026-11-28: all four prompts were a conversation title
rewritten as a request. The cause is the job, not the model: the digest carries titles only and `SYSTEM` asks for the message that
would "continue or repeat" each one, and a title asked twice is labelled «Di nuovo».

```
Subject      The suggestions under the greeting of a new chat, now next steps drawn from where the person's recent work
             stands, and the screen around them without the voice's contact line.
The job      Answer "what is the next thing to do?" in one tap: a follow-up to where a conversation ended, a related
             step across conversations or memory, the run or schedule that waits on the person. Never a prompt the
             person already sent, reworded.
Palette      Unchanged from LOR-762: no new value, no hue on a suggestion (a kind is not a state).
Type         Unchanged: Inter, suggestion `text-sm` `font-medium`, kind and origin `text-xs` `text-secondary`. (inferred)
Density      Unchanged control height and radius; the shape is the open question below.
Signature    Every suggestion says why it is there (its kind, and the conversation it follows when it has one).
States       As LOR-762, plus: a follow-up whose conversation moved on after the set was written is dropped when the
             screen reads; a suggestion that restates a recent title or first message is dropped when the job writes.
Constraints  The restatement check is code, not an instruction to the model. A tap fills and never sends (LOR-762).
             Every fixed string a locale key, `en` and `it` identical.
Non-goals    Suggestions inside a conversation; sending on tap; the voice picker; the temporary chat screen.
```

Asked of the owner on an option sheet (artifact `assistant-next-step-prompts`): the shape (A pills with an icon per kind, B cards
with their origin, C a ruled list under the composer), what the job may read (A the first request and the end of the last reply
of the latest conversations, which reverses LOR-762's "no message body is ever read"; B titles only), and where a tap on a
follow-up lands (A in its own conversation with the composer filled; B the new chat, as today). Recommended: B, A, A.

Answered by the owner on 2026-11-30: **B, A, A**, as recommended. The row is in `docs/design/DECISIONS.md` and the artifact is
closed.
