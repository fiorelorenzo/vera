# Brief: borrowing OpenHuman's token ladder for the chrome

Draft 2026-10-06, from the OpenHuman evaluation (`app/src/styles/tokens.css` and the product
screenshot in its gitbook, read from a shallow clone at commit 60a03436). Taste axes in
the owner's taste profile apply. Lines marked *inferred* wait for a yes.

This is the narrow reading of "take inspiration from the look". The wide reading, copying the
look, contradicts decided axes and is a non-goal below.

```
Subject      The surface ladder behind LibreChat's existing screens: how canvas, card, input
             well, hover and pressed fill differ from each other in both themes. (inferred)
Audience     Everyone who opens the head: The owner on a phone, later about twenty Acme staff.
The job      Make a card readable against its page and a hover readable on a card, in light
             and dark, without adding a colour or changing any layout. (inferred)
Palette      No new hue. The change is the ladder of neutrals between today's surfaces, each
             step measured; semantic hues stay the only colour signal (profile axis 4).
Type         Unchanged. Inter.
Density      Unchanged.
Signature    None. If a reviewer can point at it, it is too much.
States       Light and dark, hover, pressed, focus-visible, disabled. (inferred)
Constraints  Overlay only: values reach the build through `deploy/overlay/patch-css.mjs`, which
             today rewrites eight literals (`--accent-primary`, `--surface-submit` and their
             hover states, per theme). No fork patch, no component edit. A new value needs a
             render and a measured contrast, never a guess. WCAG AA on both themes.
Non-goals    No mascot, no illustration, no photographic wallpaper, no glass or blur, no pill
             sidebar, no inset content card with a drawn edge: each one contradicts the profile
             ("flat and drawn", no illustration, no glassmorphism) or changes layout, which the
             2026-09-17 brief already ruled out.
```

## What is worth taking

OpenHuman keeps every colour as a space-separated RGB triple and wraps it as
`rgb(var(--token) / <alpha-value>)`, so opacity modifiers keep working. The fork already compiles
its theme the same way (`docs/overlay.md`), so that part is not new. What is borrowable is the
named ladder of surfaces and borders: `surface`, `surface-canvas`, `surface-muted`,
`surface-subtle`, `surface-strong`, `surface-hover`, and `line`, `line-strong`, `line-subtle`.
Each step has one job, which is the discipline LibreChat's compiled scale lacks.

## The gate says this is not a new surface

Nothing here is a route, a page or a component, and no structure changes. By
the UI brief-first practice that makes it a small edit plus a rule: no canvas, a row in
`docs/design/DECISIONS.md`, and a screenshot of the real rendered head before and after, light
and dark, taken with `uishot` and gated with `--axe --fail-on serious`.

## First implementation step

Measure the contrast of today's ladder on the live head in both themes before changing a value.
If every pair already clears 4.5:1 for text and the card steps are visible, the honest result is
to change nothing and record that.

## Measured 2026-10-06 (LOR-576): nothing to change

I read the resolved value of every surface, border and text token from the live head
(`https://assistant.homebase.example.com/login`, headless Chrome, `html` and `html.dark`, `rgb(var(--token))`
read from a probe element) and paired them the way the fork's own components pair them: a
script over `apps/librechat/client/src` (pinned `eeaa71e00`) lists every `bg-surface-*` that sits in
one class string with a `text-text-*` or `border-border-*`, resolving hover and focus variants to
the colour that applies in that state (a same-string match, so a count of sites is an upper bound).
Contrast is WCAG 2.x relative luminance; step size also as CIEDE2000. `deploy/overlay/patch-css.mjs`
rewrites eight accent literals and nothing in this ladder (run on the live CSS, it changes exactly
`--accent-primary`, `--surface-submit` and their hover states, in both themes), so Acme's head
carries the same neutrals as Aria's. Only the login page is reachable without a session, so no
authenticated screen was rendered: the pairs come from the tokens and the source, not from a shot
of the chat.

**The rule applied.** A pair fails when text on a surface is under 4.5:1 (1.4.3), when an icon-only
control is under 3:1 (1.4.11), or when a step a person has to read is invisible: canvas to card,
card to input well, hover over canvas, card or input well, and pressed after hover, each needing a
CIEDE2000 of at least 1, about the just-noticeable difference of two adjacent patches. None failed:

- 27 shipped text pairs, both themes. The lowest text pair is `text-tertiary` on `surface-tertiary`
  in dark at 4.56:1; everything else is 5.4:1 or more. Two pairs read under 4.5 and are icon-only
  buttons: `text-tertiary` on `surface-hover` in dark (3.94, two dot-menu buttons) and `text-destructive`
  on `surface-hover` (3.76 light, 4.18 dark, one trash button); both clear 3:1.
- The smallest step in the list is 1.7 (page to card fill in light), and the card also carries
  `border-light` (CIEDE2000 4.3 against the card, on 83 shipped uses). Against the stricter 2.3 bar
  (the CIE76 figure), three light steps fall short: page to card (1.7), input well to hover (1.9)
  and hover to pressed (1.9). I did not gate on it: they are visible, and 2.3 would turn a measurement
  into a redesign of the light ladder.
- axe (`uishot --axe --fail-on serious`, login page, desktop width, both themes): no contrast finding,
  one moderate `region`.

**What the table also shows, not failures of the rule above.** Fills that coincide: in light,
`surface-hover`, `surface-active-alt` and `border-light` are all `#e3e3e3`, so a hovered row and the
selected row look the same; in dark, `border-light`, `surface-tertiary`, `surface-active-alt` and
`surface-chat` are all `#2f2f2f`, so a hairline on those fills disappears into its own fill (the
element's edge is then its fill against what it sits on, which is visible). Control outlines
(`border-medium`, 1.15 to 1.93:1 on the surfaces they sit on) are under the 3:1 that WCAG 1.4.11
asks of an outline that alone identifies a control; the login inputs rely on their placeholder as
well, and axe does not test this rule. Fixing either means a visible change to every outline or to
the selected state across the app, which this brief's "no new look" scope excludes, so it is
The owner's call and not a repair. No token changed, `patch-css.mjs` is untouched, and no fork patch
is involved. The full table is on LOR-576.
