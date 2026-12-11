---
name: ui-brief-first
description: Use when a UI surface is about to exist or change shape (a new page, screen, component or landing, or a redesign that restructures one) and before any markup, CSS or styled component is written, or when it is unclear whether a UI choice needs a picture or a decisions-file row.
metadata:
  audience: worker
---

# Brief before pixels

A UI nobody agreed on is rework wearing a screenshot. The brief is the contract: ten lines,
approved, before any markup. Most of it is already answered by what the repo and the owner have
recorded, so read that first and ask only about what it does not cover.

## The gate

**New surface** = a route, page, screen, modal or component that does not exist yet, or a redesign
that changes the visual structure of one that does. No markup, no CSS, no component file until the
brief is approved. When the owner has to choose between structures, publish an artifact (a drawing
outside the repo, not product markup) and ask. State the brief, stop, wait.

**Small edit** = a fix inside an existing surface whose structure stays: spacing, a wrong token, a
broken breakpoint, a missing state, copy. Skip the brief and the artifact. Make the change and report
it with a render (`skill://ui-visual-review`).

**A rule, not a picture** = a decision with nothing to draw: a naming convention, a data rule,
something a component can violate. Skip the brief and the artifact. Write one row in the repo's
decisions file (ID, round, question, answer, the rule it creates). Its default path is
`docs/design/DECISIONS.md`; the repo's `AGENTS.md` says where it is if it differs.

Unsure which? It is a new surface.

## Where the answers already are

Before asking anything, read in this order and stop asking about what is settled:

1. The repo's `AGENTS.md` (design section), its token layer and its decisions file.
2. `docs/design/brief.md` and any `docs/design/brief-*.md` the repo keeps for this product.
3. The owner's recorded taste, if the installation keeps it (a taste file in the repo's design docs,
   a skill the installation adds, or memory when the session has it). A question the owner has
   already answered is a defect to ask again.

## The brief (ten lines, no more)

```
Subject      what this screen is, in the product's own words
Audience     who reads it, what they already know
The job      the one action or answer this screen exists for
Palette      4-6 named hex/oklch values, each with the role it plays
Type         2 faces max, each with its role (display / body / data)
Density      compact | middle | airy, plus the row height it implies
Signature    the one element this screen is remembered by
States       which of empty / loading / error / long-content are in scope
Constraints  i18n (translated strings often run 20% longer), dark mode, existing tokens, framework
Non-goals    what this explicitly does not do
```

Fill every line from the sources above (existing tokens win over invention). Mark the lines you
inferred. Ask only about the rest.

## When the owner has to choose, show, do not describe

The brief is the input to an artifact, not a message negotiated in chat: a self-contained HTML page
the owner opens in the head, drawn on the repo's own tokens, with every option defensible. Drawing,
publishing, recording the answer and closing it are the publishing-artifacts skill. The order:

1. Read the repo's token layer and draw each option on it.
2. Publish, and look at the render before sending the link.
3. Ask through your ask channel: the artifact link, one line per option (what it optimises, what it
   costs), your recommendation in one sentence with the reason, the question answerable with a single
   letter. Then stop and wait.

Laddering questions (density, then font, then colour) is the tax this removes: one message, one
picture, one letter. For choices with many dimensions at once, publish an interactive page whose output
names only the non-default values.

## After the answer

Write the decision where it belongs (the repo's decisions file for a UI rule, a tracker comment for
the work around it, memory for a lasting preference), then close the artifact. If the owner's taste
was decided, add it to wherever the installation keeps taste, with the date and the one-line reason.
Implement from the decision row and the repo's real tokens (`skill://ui-design-tokens`), never by
lifting CSS from the artifact: a raw hex in a component is a violated rule even when the artifact it
came from used the same value.

## Handing off to a generator

Once the brief is approved, a design-generation skill the installation provides (a greenfield landing
or "make this not look AI-generated" generator, an aesthetic-direction skill) may take the brief; do
not let it re-ask audience, use case or tone, those are lines 2 and 3. Anything with existing tokens
goes through `skill://ui-design-tokens` first, then build. Always finish with
`skill://ui-visual-review`: the brief is not proof and neither is the artifact; the render of the
implemented surface is.

## Red flags

| Thought | Reality |
| --- | --- |
| "The request is clear enough, I'll build it" | Clear about the what, silent about the look. That silence is where rework lives. |
| "I'll describe the options in chat" | The owner chooses blind. Publish an artifact and ask with the link. |
| "I'll leave the artifact up in case" | Close it once the decision is written; an unclosed one is swept anyway. |
| "I'll pick the safe defaults" | Safe defaults are the AI-default cluster. Recorded taste exists so you do not guess. |
| "It's just a small component, no brief" | A component that does not exist yet is a new surface. |
