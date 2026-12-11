---
name: ui-visual-review
description: Use when UI code is written but not yet shown or called done, when reviewing a UI change or PR, when a visual defect must be reproduced, or when about to claim that a page, screen or component looks right. It verifies an implemented surface renders as claimed.
metadata:
  audience: worker
---

# Look at it

A UI claim without a rendered screenshot is a guess. Headless Chrome renders on any box that has it, so
there is no excuse for describing what you have not seen. **The render gate does not move**: an artifact
or mockup is a drawing of a direction, never a render of the product. Implement, then render the real
surface at 390px and 1440px in both themes with an accessibility audit as the gate, then report.

## The loop

1. Get the surface running (dev server, or a standalone HTML file for a component).
2. Render it at mobile 390x844, tablet 768x1024 and desktop 1440x900, light and dark.
3. Read the picture. Compare it against the brief and the repo's decisions file, not your intention.
4. Fix what the checklist below catches. Re-render. Repeat until clean.
5. Only then report, with the images and the findings you fixed.

Tooling: the installation's screenshot command if the repo's `AGENTS.md` names one, else a short
`puppeteer-core` or Playwright script against system Chrome plus `axe-core` injected into the page. Wait
on a real condition (a selector, a response), never a fixed sleep, and flag per shot: horizontal
overflow, HTTP errors, console errors.

- **Edited the token layer? Restart the dev server first.** After changing a `:root` or `.dark`
  property, prove the page resolves the new value (`getComputedStyle`) before the audit, or clear the
  framework cache and restart. A stale stylesheet audits the old design and reports confident ratios for
  values no longer in the file; a token can also keep its light value in dark and look like a missing
  override.
- **An axe run audits one page state at one viewport.** A tool that shoots three viewports may audit only
  the last and print the others as clean. When the count per viewport is the deliverable, run once per
  viewport and theme and keep each result.
- **A deny-by-default app screenshots its login page, silently.** Check the route guard before believing
  a shot. Set the session cookie before navigation, reusing what the repo's own end-to-end setup
  produces; a script that runs after load is for opening a modal or seeding storage. With no session, say
  the route was not rendered. Give each agent its own session token (a shared one is revoked when any
  holder signs out) and stop a keyboard focus sweep before the sign-out control.
- **`matchMedia('(hover: hover) and (pointer: fine)')` is false in headless Chrome**, so that branch is
  unreachable and its fallback renders, looking fine. Confirm which arm you are in:
  `skill://ui-visual-review/references/driver-traps.md`.
- **A state that exists only when an upstream API answers cannot be shot plainly**: the fallback arm
  renders, quietly. Use request interception, with interception, navigation, interaction and screenshots
  in one script (interception is scoped to the run). Then audit once with the state stubbed and once
  without and diff the violation sets; a page with five pre-existing violations says nothing about your diff.

## Checklist, in the order defects appear

**Layout**: horizontal overflow at 390 and at 320; a two-line clickable label; text colliding with a
container edge; a grid track that will not shrink (`1fr` instead of `minmax(0, 1fr)` around an image);
alignment off by pixels against its neighbour.

**Hierarchy**: one focal point per screen. An even grid of same-weight cards reads machine-made.

**Content stress**: the longest real string in the product's language, not "Save". A six-figure amount.
An empty list. Numbers and dates in the product's locale format.

**States**: empty, loading, error, disabled, focus. Every interactive element has a visible
`:focus-visible`. Skeletons have the shape of what they replace.

**Contrast and a11y**: axe catches contrast, missing labels, `lang`, landmark and heading structure.
`serious` and `critical` are blockers, not notes.

**Tokens**: a raw hex, px or shadow value outside the token layer is a defect (`skill://ui-design-tokens`).

**AI-default tells**: vibe purple, gradients, perma-dark with grey body text, 1-2-3 steps, stat banner,
badge above the H1, emoji nav, glassmorphism, coloured glow, accent stripe on cards, centred Inter hero,
templated display fonts, hero font mix, FAQ accordion. Use a detector if the installation has one (5 to
10 percent false positives: read the named pattern, a score is no verdict); otherwise judge by eye and
say it was the weaker check.

## A green DOM test suite is not a render

jsdom has no cascade, no font loading and no bundler: it confirms structure, never appearance. If a
change renders anything, the render is the evidence. A surface mounted into someone else's page (a shadow
root, an extension panel) has its own traps: `skill://ui-visual-review/references/injected-surfaces.md`.

## What a screenshot cannot prove

Motion, keyboard order, screen-reader output, hover-only affordances. Drive the page: the accessibility
tree for names and roles, repeated Tab presses plus `document.activeElement` for focus order, an
observation after a click for what changed. Animation is frozen for stable pictures; turn it on when
motion is the subject.

- **A clean screenshot can be a stale reading of the clock**, and a silent UI can be your own query. Wait
  on the state, then shoot; scan leaf text across shadow roots before concluding a page shows no error
  (`driver-traps.md`).
- **An `aria-*` state property whose value lies passes every gate above.** The driver's accessibility
  tree omits `aria-current` and axe has no rule for it: read the platform accessibility API
  (`skill://ui-visual-review/references/aria-state.md`).
- **axe measures only the resting state.** A pair fine by default and wrong on `hover:`, `focus-within:`,
  `aria-selected:` or an active item is invisible to a screenshot. Drive the state and read the resolved
  `getComputedStyle` (traps and cascade-order check in `driver-traps.md`). Resting value bare, state
  marker in the variant.
- **`prefers-color-scheme` is often not what switches the app.** With a class or attribute toggle, a
  "light" run may render dark and a light defect appear in neither shot. Two shots with the same
  background mean one theme was never exercised: drive the app's own switch
  (`skill://ui-visual-review/references/themes-measuring.md`, which also covers diffing every computed
  property of two elements and measuring a rejected option instead of asserting it).
- **Fonts.** Headless `system-ui` renders a fallback: judge type from web fonts the page loads.

## Reporting

Problems, not prescriptions: name the user-facing consequence, not the CSS fix. Severity prefix on every
item, nothing without evidence:

```
[Blocker]  The primary button wraps to two lines at 390px and covers the total.
[High]     Contrast 3.67:1 on secondary text (#857a6a on #f4efe4), axe: color-contrast.
[Medium]   The amount column does not use tabular figures, so the sums dance between rows.
[Nit]      The table header and the first row carry the same weight.
```

Keep renders you will still need in an hour out of a scratch directory that gets cleaned. A before-shot
comes from a checkout of the base ref, never from reverting a file in your own tree. A file path is not a
delivery: publish the render as an artifact the owner opens (`skill://publishing-artifacts`); recipes in
`skill://ui-visual-review/references/showing-the-render.md`.

## Red flags

| Thought | Reality |
| --- | --- |
| "The CSS is obviously right" | Then the screenshot costs 10 seconds and proves it. |
| "It builds and the tests pass" | Neither one looks at the page. |
| "I checked desktop, mobile will be fine" | Mobile is where the two-line button and the overflow live. |
| "I'll describe what it looks like" | Attach the picture. Prose about pixels is not evidence. |
| "Here's the mockup artifact, it looks right" | An artifact is a drawing of a direction. Implement it, then render it. |
