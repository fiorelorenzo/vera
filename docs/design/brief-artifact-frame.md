# Brief: every artifact in one standard frame, with one question panel (LOR-758)

Approved 2026-10-30 for LOR-758, before any markup. The owner asked for "un container standard, con un padding sempre uguale" and
one consistent look for the questions. The taste axes in the owner's profile apply and are not repeated (flat and drawn, hairlines,
no shadows; the same element looks the same on every page). The decisions this builds on are in `DECISIONS.md`: 2026-10-19 (the
Artifacts page, top bar and "Open in a new tab"), 2026-10-21 (`PageShell`: one frame, `max-w-7xl`, header and body sharing an inset)
and 2026-10-26 (questions inside an artifact, LOR-728). Lines marked *inferred* were filled from the repo and the profile; the rest
come from the card or the owner's answers. The owner chose from an option sheet (artifact `assistant-artifact-frame`). LOR-753
(images blocked in the same viewer) is in flight beside this card: it edits `publishedArtifacts.js`, `headers.ts` and
`ArtifactViewer.tsx`, so this lands after it, not over it.

**Revised 2026-11-18 (LOR-878):** the frame has no width cap any more (`PAGE_FRAME_FULL`, the same insets), and inside the head the
sheet is as tall as the page, which reports its height, so the head's page scrolls. The `max-w-7xl` lines below describe the frame
before that change; `DECISIONS.md` has the row.

```
Subject      The page one artifact opens in at `/artifacts/<slug>`: the header, one standard container around the agent's
             page, and the one panel that asks the artifact's questions. (inferred)
Audience     the owner, on a phone most of the time, arriving from a push; later people on a team who open what an agent
             made for them. They never see how a page was written. (inferred)
The job      Look at what an agent drew and answer its questions, without relearning each page's own edges, background and
             answer buttons.
Palette      No new value. The head's tokens: `presentation` for the page ground, `surface-primary` for the sheet,
             `border-light` for its hairline, `text-primary` and `text-secondary`; `surface-submit` for a chosen answer
             (as the question component draws it today), `status-*` for an error and "all answered". Light and dark both
             from tokens.
Type         Inter, as the head. The header is `PageShell`'s (title `text-lg` on a phone, `text-xl` from 768px, semibold).
             The panel: question `text-sm` medium, answer buttons `text-sm` medium, the open answer `text-base` so a phone
             does not zoom in on focus (all as today).
Density      Airy around the page, compact in the panel. The sheet sits inside the shared frame (`PAGE_FRAME`: `px-4`,
             `md:px-6`, `max-w-7xl`, centred) with a 20px top inset on a phone and 24px from 768px; its own padding is
             16px on a phone and 24px from 768px. Panel rows keep 44px targets.
Signature    One sheet: a hairline box with a 12px radius, the same inset on every page, with the agent's page inside it.
States       In scope: loading (the shared `Loading`), closed or failed (as today), a page with no questions (no panel), no
             answer yet, some answered, all answered with each outcome of LOR-728 (sent, none, gone, unsent), a page that
             paints its own background and one that paints nothing (in dark too), a page with its own outer margin, a page
             taller than the sheet (the page scrolls inside it), a page wider than the sheet (the page scrolls sideways
             inside it), six questions on a phone.
Constraints  Every string already has its `en` and `it` key. The iframe sandbox stays `allow-scripts allow-popups allow-forms`,
             with no `allow-same-origin`. 390px, light and dark, axe clean. LOR-753 changes the same route and viewer.
             "Open in a new tab" must not become a second, different look.
Non-goals    What is inside a page (its layout, type, colours stay the agent's). The publishing API and retention. How
             answers are stored and posted (LOR-728). The Artifacts list page. Making a page's own buttons work: they never
             post anywhere, and the skill says not to draw them.
```

## What exists today (read from the tree at `ad7ffd8de`)

- `ArtifactViewer.tsx` renders `PageShell bleed` (no body padding, no width cap) and then an `<iframe className="min-h-0 w-full
  flex-1 border-0 bg-white">` that fills the area under the header, with the panel (`ArtifactQuestions`) below it. So the page
  is edge to edge on hard white in both themes; its margins, width and background are whatever its HTML decided.
- `ArtifactQuestions.tsx` is already the head's one component for questions: a full-width band, `border-t`,
  `bg-surface-primary`, `max-h-[45dvh]` scrolling, content inside `PAGE_FRAME`, a collapsible header ("Questions", "N of M
  answered"), choices as 44px buttons (outline, or `submit` with a check for the chosen one), an open answer as a textarea, and the
  LOR-728 outcomes. What it lacks is a rule: nothing stops a page from drawing option buttons or an answer field of its own, and
  `skills/shared/publishing-artifacts/SKILL.md` does not say it should not.
- The route that serves the page, `publishedArtifacts.js` `serve()`, answers every file with `Content-Security-Policy: sandbox
  allow-scripts allow-popups allow-forms; frame-ancestors 'self'`, `nosniff`, `no-referrer`, `no-store`, and honours byte ranges.
  The page is the file at `/view/<ticket>/`, and the top bar's "Open in a new tab" opens that same address, so the new tab shows the
  page bare, with no header, frame or questions.

## What the container controls

| Control | The shell served by the route |
| --- | --- |
| Padding, width, radius, hairline, ground around the page | yes |
| Light and dark of that ground | `?theme=light\|dark` from the viewer, the system setting in a new tab |
| The page's own `html` and `body` margin | yes: one injected rule `html,body{margin:0!important}` |
| What the page paints inside (background, padding on its wrapper, max-width) | no, and it should not: "what is inside stays free" |
| A new tab | shows the same frame |
| Questions in a new tab | none (no session), as today |

The card's test is "two artifacts written with different margins open in Vera with the same insets". A margin an agent puts on
`body` is inside the iframe document, where only the page's own document can change it, so a frame drawn by the head around the
iframe could not meet that test; the route can.

## Decisions (approved 2026-10-30)

1. **Who draws the container: a shell the route serves.** `/view/<ticket>/` answers a small shell document (sheet, padding,
   ground, both themes) whose one child is the page in a nested iframe with the same sandbox, served at
   `/view/<ticket>/index.html` so relative files still resolve. The page's HTML gets one injected `<style>` that zeroes the margin
   of `html` and `body`; the style goes after the first `<head>` or `<html>` start tag, after the doctype and never before it, or
   the page falls into quirks mode. A rewritten file cannot be served by byte range, so the HTML answer is a whole 200 with a new
   `Content-Length`. The shell is a second document and carries the same CSP. The theme in a new tab follows the system, not the
   head's switch. The sheet is drawn once, by the shell; the viewer keeps the header, the panel and "Open in a new tab". This
   changes the route LOR-753 changes, so it follows that card. The head's own frame around the iframe was drawn and not taken.
2. **Behind a page that paints no background, in dark: the head's own surface (`surface-primary`).** The sheet is the same
   material as the rest of the head and a dark mockup blends in; the inner iframe gets `color-scheme` set to the theme so an
   unstyled page has light text on it. Always white was drawn and not taken. The cost is a rule in the skill: a page paints both a
   background and a text colour, or neither, because a page that sets only a dark text colour is unreadable in dark.
3. **Where the panel sits: under the page, inside the same frame.** The page keeps the full width (a desktop mockup needs it);
   six open questions take up to 45% of the viewport and there are two scroll areas. A right column on desktop and a bottom bar on
   a phone was drawn and not taken.

## Questions: one panel, no page-drawn controls

The panel stays `ArtifactQuestions`, now sharing the sheet's width, side inset, hairline and radius (a card in the frame, not a
full-bleed band). The rule goes into `skills/shared/publishing-artifacts/SKILL.md`, under "Drawing one":

- Put every decision in `questions`; a page never draws option buttons, an answer field, a form or a submit of its own. The head draws
  the questions in one panel with one look, and a control drawn in the page posts nowhere.
- The page fills the frame: no outer padding or margin on `body`, no page-level width cap, and it paints its own background and text
  colour together, or neither (the frame's own ground shows).

The skill is the only guard: a publish-time warning for a `<form>`, `<input>` or `<textarea>` in the page is possible later and is not
part of this card.

## Built from what exists (for the implementer, after LOR-753 lands)

- **Route.** `serve()` in `publishedArtifacts.js` branches: a request for the directory (`/view/<ticket>/`) answers the shell, a
  request for `index.html` (or any `text/html` file) answers the page with the one injected rule, everything else is served as today.
  The shell and the page carry the same headers as today (the `sandbox` CSP, `frame-ancestors 'self'`, `nosniff`, `no-referrer`,
  `no-store`). A small module builds the shell and the injection; specs in `publishedArtifacts.spec.js` cover the shell, the
  injection point (after the doctype, in a page with no `<head>`, in a page with attributes on `<html>`), a whole 200 for HTML
  even when a `Range` is sent, and the sandbox spec LOR-753 adds.
- **Tokens.** The shell is another document, so it carries a copy of the head's values (the 2026-10-14 decision page did the
  same): `presentation`, `surface-primary`, `border-light`, the frame inset and radius, light and dark. A spec compares them with
  `style.css` so a token change cannot drift unseen. The frame's width cap and side insets are `PAGE_FRAME`'s numbers
  (`max-w-7xl`, 16px, 24px from 768px), so the shell and the head's panel align.
- **Viewer.** `ArtifactViewer.tsx` frames the shell (`src` plus `?theme=light|dark` from the head's theme; a change of theme reloads
  it), drops `bg-white`, and keeps the header, the "Open in a new tab" button and the panel. The new tab opens the shell without
  `?theme`, which follows the system setting.
- **Panel.** `ArtifactQuestions.tsx` stops being a full-bleed band: a card in the same frame, same width and side inset as the
  sheet, the sheet's hairline and radius, still collapsible, still capped at 45% of the viewport.
- **Skill.** The two bullets above go into `skills/shared/publishing-artifacts/SKILL.md` under "Drawing one".
- **Locale keys:** none new. **Docs to update with the change:** `docs/fork.md` ("The artifacts page") and `docs/servers/artifacts.md`.
- **Proof** is a real render of the head with two artifacts written with different margins, light and dark, desktop and 390px, and
  their panels side by side, plus the same two in their own tab (`skill://ui-visual-review`).

## Decision

Approved by the owner on 2026-10-30 (artifact `assistant-artifact-frame`, three answers: B, A, A); the row is in
`docs/design/DECISIONS.md`, "One standard frame for every artifact (LOR-758)". The artifact stays open until the change ships.
