# Brief: the product's identity and the mark family

Written 2026-09-17 for LOR-374, before any pixel ships. The eight taste axes settled for every
surface of the owner's (their taste profile: airy, Inter, flat and drawn,
semantic multi-hue, gridded ledger, dense forms, guided states, subtle feedback) apply and are
not repeated. Lines marked *inferred* were filled from the repo and the taste profile; the rest
were asked.

```
Subject      The identity of an assistant platform: one tenant mark, one glyph per voice, seen
             on the login page, the agent picker, every chat bubble, the browser tab and the
             installed PWA icon.
Audience     the owner, on a phone most of the time, on a desktop the rest; later ten
             non-technical Acme staff who never saw LibreChat. Everyone must tell WHICH
             identity is speaking at a glance, because the voices hold different tools.
The job      Answer "who is talking to me, and as whom" in the width of one avatar. The rest
             of the interface is LibreChat's and stays so.
Palette      Neutral chrome, hue only on identity: ink #1f2328 (Aria, the root: the primary
             stays neutral so the client hues remain the only colour signal), green #1a7f37
             (Acme, health), blue #0969da (Studio), amber #9a6700 (Outpost); each with its
             pale surface (#eaeef2 #dafbe1 #ddf4ff #fff8c5) and a dark-theme pair (fg
             #e6edf3 #3fb950 #58a6ff #d29922 on #2d333b #12261e #0c2d6b #2e2205). Measured on
             their surfaces: every light pair above 4.5:1 (inferred from the profile's
             measured amber 4.84, blue 6.16, green 4.79 on white; re-measured by LOR-375's
             test on the tinted surfaces). No indigo, no violet.
Type         Inter only (the interface already loads it). A mark with a letter uses Inter 600.
Density      Not applicable to a mark; where the mark sits in a row, the row is LibreChat's.
Signature    The mark family: the same construction for every voice, the glyph and the hue as
             the only variables, so a new voice gets an avatar from the tenant file and no
             designer. Two constructions were drawn and shown (see below).
States       24px (chat bubble), 40px (picker row), 96px, 192px and 512px (PWA, maskable with
             a safe zone), light and dark. No animated state on the mark itself; the root
             voice's animated face is its own component (DECISIONS, 2026-12-01, LOR-1010).
Constraints  The PWA icon is irreversible on a device that already installed the app, so the
             icon ships after this brief is approved and never before. Italian strings around
             the mark run about 20 percent longer than English. Assets are generated from the
             tenant file (LOR-375), applied through the overlay image (LOR-376): the fork gets
             no commit for brand.
Non-goals    Redesigning LibreChat's interface, colours or layout. Drawing Acme's or Studio's
             corporate logo: their marks are theirs and, when they want them, replace the glyph
             through the tenant file. Any illustration or emoji. (A mascot was a non-goal until
             2026-12-01, when the owner asked for a face for the root voice: DECISIONS row of
             that date, LOR-1010.)
```

## The two constructions shown

Rendered side by side at 24, 40 and 96px, light and dark, in a picker row and a chat bubble:
(a throwaway sheet, not kept in the repo; the real
generator is LOR-375).

- **A · initial in a hairline ring.** Optimises recognisability of the name: the letter says it.
  Costs: two voices can share an initial, so at 24px they are told apart by hue
  alone, which fails anyone who does not read colour; and the letter needs a font at render
  time, so the PWA icon and the picker can drift by a hinting difference.
- **B · geometric glyph on a tinted square** (recommended). Optimises distinctness at 24px and
  independence from fonts: four glyphs drawn on one 64 grid with one stroke weight (Aria an
  open check that stops short, Acme a plus, Studio a lens, Outpost two commits and the arc
  between them), on a 10-of-64 radius square with a 1.5px ring. Costs: a glyph has to be
  drawn for every new voice (a rule in the tenant file: a voice without a glyph falls back to
  the initial), and Aria's check can be misread as a "done" control if it ever sits next to a
  real checkbox, so it never appears inside a form.

## Decision

See `docs/design/DECISIONS.md`, row of 2026-09-17.
