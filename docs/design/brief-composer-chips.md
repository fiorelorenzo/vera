# Brief: smaller composer chips and plan usage as rings (LOR-755)

Approved 2026-10-30 for LOR-755, before any markup. The owner asked for chips "più sintetici, più piccoli e più carini" and for
plan usage drawn as concentric rings. The taste axes in the owner's profile apply and are not repeated (flat and drawn, no shadows;
semantic hue on a state only; a status carries colour, icon or shape, and words). `brief-models-accounts-usage.md` (its rule that a
measurement has one home) and the 2026-10-26 row for LOR-724 in `DECISIONS.md` (the chip is the state of the tightest window, and
"icon, colour and words, never colour alone") apply as written. Lines marked *inferred* were filled from the repo and the profile;
the rest come from the card or the owner's answers. The owner chose from an option sheet (artifact `assistant-composer-chips`).

```
Subject      The chips in the composer's action row: the model in use, the plan account's limits together with the
             conversation's cost, and the coding agent a task goes to. Three components today (`ModelChip`, `SpendChip`,
             `AgentChip`), four things said. (inferred)
Audience     the owner, on a phone most of the time; later people on a team who never saw a rate limit. They know "Claude
             plan" and "this chat cost", not a window id. (inferred)
The job      Answer at a glance, without opening anything: which model answers, how close the plan account is to a limit,
             what the chat cost, which agent a task goes to. A tap opens the popover that says it in words.
Palette      No new value. Ring fill is the state colour from the status tokens, light `status-success`, `status-warning`,
             `status-error` (the 700 steps) and dark the 300 steps, chosen by `windowState` with the Usage area's
             thresholds (default 80% and 95%). Ring track is `border-medium`, the chip outline stays `border-medium`,
             text `text-primary` and `text-secondary`. No raw hex, no `--provider-*` colour, no shadow.
Type         Inter, `text-xs` (12px) `font-medium` for every chip, `tabular-nums` on the amount and any percentage.
Density      compact: 28px high on desktop and phone (today 36px, and 44px under 768px), 10px side padding, 6px between an
             icon and its text (the one gap of the 2026-10-23 row), 8px between chips (4px under 640px as today). On a
             phone the hit area stays 44px: the chip is 28px to see and is extended invisibly to 44px to tap.
Signature    The rings: weekly window outside, 5-hour window inside, concentric, each filled clockwise from twelve o'clock
             to its used percentage in its own state colour; one ring when the account has one window.
States       In scope, each drawn in the artifact: two windows ok / one warning / one error (each ring coloured by its own
             state), one window, no window read (amount alone, no ring), nothing spent yet (rings alone), nothing to say
             (no chip, as today), an account with no window and no spend (an empty track, so the popover stays reachable;
             inferred), the chip open, disabled and loading (model and agent chips keep their spinner and alert
             glyphs), a 40-character model name, Italian amounts ("0,42 USD").
Constraints  Every string a locale key, `en` and `it` identical. The words stay: the chip's accessible name and tooltip say
             every window ("Weekly window: 61% used, Within limits"), not only the tightest, and the popover is untouched.
             Light and dark from tokens, 390px and 768px, WCAG 1.4.11 (a ring against its chip 3:1), motion behind
             `motion-safe` (120ms ease on the fill when a reading changes, none on first paint). The popover, the cost
             table, the account routing and what the chips count do not change.
Non-goals    What the chips count, the popover's contents, the account pool and routing, the tightest-window rule (the
             chip still names the tightest, as the number shown in warning or error), the other controls of the row
             (attach, badges, token usage, send stay 36px), a new provider mark.
```

## What exists today (read from the tree at `ad7ffd8de`)

| Chip | File | Today |
| --- | --- | --- |
| Model | `Chat/Input/ModelChoice/ModelChip.tsx` | provider mark (16px), label up to 12rem, chevron (12px), or a spinner or an alert glyph; label hidden under 640px |
| Usage and cost | `Chat/Input/SpendChip/SpendChip.tsx` | the tightest window as a state icon plus "5 h 42%" (hidden under 640px when there is a cost), then a `Coins` icon (`:235`) before the amount, or the coins alone |
| Coding agent | `Chat/Input/AgentChoice/AgentChip.tsx` | agent mark (16px), label up to 12rem, chevron, or a spinner or an alert glyph |

All three take `composerControlClasses()` (`packages/client/src/utils/composer.ts`): `h-theme-control` (2.25rem, 36px),
`rounded-theme-control-round`, `border-border-medium`, `text-sm font-medium`, `shadow-sm`, `hover:shadow-md`, with
`max-md:min-h-11` (44px) added on each chip. The same function sizes the capability checkboxes, the MCP selector and the
code-approval selector of the row, so it must not shrink: the chips get a compact variant beside it.

The spend chip already reads a `next.account` with `windows` (`5h`, `7d` or `30d`, each `utilization` 0 to 1), the alert
thresholds in `next.alerts` and `windowState`. Nothing new is fetched.

## The ring rule

| Windows read | Rings |
| --- | --- |
| `7d` and `5h` (a plan account) | two: `7d` outside, `5h` inside |
| one window of any id | one ring |
| three or more | the longest outside, the shortest inside; the rest only in the popover (inferred: no account reports three today) |
| none | no ring: the amount alone, or the empty track when there is no amount either |

Geometry, on a 20-unit box drawn at 18px: outer ring radius 8.5, inner 5, stroke 2, round caps, track `border-medium`; a single
ring radius 7.5, stroke 2.5. A value above zero is never drawn shorter than the stroke, so 2% is visible. Colour is never the
only signal: the arc length is the percentage, the chip's accessible name and tooltip carry the words, and a warning or error
gets the number beside the rings (the second decision below).

The cost is the amount alone, `formatUsd(total, lang)` as today ("$0.42" in English, "0,42 USD" in Italian), with no icon.

## Decisions (approved 2026-10-30)

1. **Structure: separate chips, names kept.** Each chip appears, hides, wraps and disables on its own, as they already do (the
   model chip is hidden when the person may pick only the voice's model, the usage chip with no account and no spend, the agent
   chip with a single agent). They are not joined into one capsule: a capsule cannot wrap mid-way and reads as a single chip when
   a segment is missing.
2. **A number only when it matters.** When the tightest window is in warning or error, its percentage shows beside the rings
   ("83%", in the state colour, `tabular-nums`); in the ok state the chip is silent. The chip widens by about 30px with the state.
3. **Names stay on the desktop.** The model and agent names show as today (up to 12rem) from 640px, and under 640px only the
   marks, as today. The row loses nothing it has now except the chevrons.

## Built from what exists (for the implementer, after approval)

- `composer.ts` gets `composerChipClasses()` (28px, `text-xs`, `border-border-medium`, no shadow, a hit-area extension under
  768px through a pseudo-element), with its line in `composer.spec.ts`; the three chips use it, the shared control classes stay.
- A `UsageRings` component beside `SpendChip.tsx`: SVG only, `text-status-*` with `stroke-current` for the fill and
  `stroke-border-medium` for the track, `aria-hidden`; the chip's `aria-label` lists every window.
- `SpendChip.tsx` drops the `Coins` import and the `WindowFace`; `SHORT_WINDOW` and the `com_ui_spend_window_*` keys go if nothing
  else reads them. Model and agent chips drop the chevron and the shadow and shrink their marks to 14px.
- Specs: `SpendChip.spec.tsx`, `ModelChip.spec.tsx`, `AgentChip.spec.tsx` for the visible words and the number rule. Proof is a real
  render of the head at desktop and under 768px (`skill://ui-visual-review`): an account with two windows shows two rings, one with a
  single window one ring, the cost has no icon.

## Decision

Approved by the owner on 2026-10-30 (artifact `assistant-composer-chips`, three answers: A, A, A); the row is in
`docs/design/DECISIONS.md`, "Composer chips and plan usage rings (LOR-755)". The artifact stays open until the change ships.
