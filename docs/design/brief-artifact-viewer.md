# Brief: the artifact page at full height, a floating question card, one access choice (LOR-876)

Approved 2026-11-17 for LOR-876, from the option sheet `assistant-artifact-viewer-876` (three answers: A, A, A). The taste axes in
the owner's profile apply and are not repeated (flat and drawn, hairlines, no shadows, 120ms transitions behind `motion-safe:`, 44px
targets, visible focus rings). It builds on `brief-artifact-frame.md` (LOR-758) and the LOR-759, LOR-760 and LOR-875 rows of
`DECISIONS.md`. Lines marked *inferred* were filled from the repo.

```
Subject      The page one artifact opens in at `/artifacts/<slug>`: the page itself, the card that asks its questions, and the
             dialog the owner shares it from. (inferred)
Audience     the owner, mostly on a phone, answering an agent's question while looking at what it drew; people it is shared with.
The job      See the whole page and answer without losing it; say in one place who can open it and copy the one address that works.
Palette      No new value: `surface-primary`, `border-medium`, `border-light`, `text-primary`, `text-secondary`, `status-*`.
Type         As today: question `text-sm` medium, pill `text-sm` semibold, the open answer `text-base`.
Density      Compact card, 44px rows and toggle, 24px inset from the corner on desktop and 16px for the pill on a phone.
Signature    A pill in the bottom-right corner that says "Questions · 1 of 2 answered" and opens into a card.
States       In scope: no questions (nothing drawn), unanswered (open), all answered / posted / reader (collapsed), partial send
             pending (open), six questions (the card scrolls inside itself), 390px (sheet over the lower 60%), share dialog with
             each of the three access choices, loading and error.
Constraints  Every string has its `en` and `it` key. The shell, the sandbox and the routes do not change. 390px, light and dark.
Non-goals    What is inside a page; how answers are stored and posted; the list page.
```

## What exists today

- `ArtifactViewer.tsx` stacked the frame and `ArtifactQuestions` (a card under the page with `max-h-[45dvh] overflow-y-auto`), so the
  page and the panel scrolled as two boxes.
- `ArtifactShare.tsx` had an "Everyone" switch, a "public link" switch with its own address and copy row, the people list and a search.
- The shell the route serves is already `height: 100%` with a flex sheet, so the page scrolls inside it and no route change was needed.

## Decision (approved 2026-11-17, A, A, A)

1. **Card position A: floating in the bottom-right corner over the page.** The frame takes the whole height under the header (one
   scroll, the page's own). The card is absolute over the corner: 32rem wide (`max-w-lg`; it was about 26rem until the owner asked
   for it wider on 2026-11-18, LOR-890), 24px inset, at most 70% of the area. It
   collapses to a pill in the same corner that keeps the count. Open by default while a required question is unanswered or a partial
   send is pending, closed otherwise. On a phone, open, it is a sheet across the width over the lower 60%. Escape collapses it.
2. **Frame A: keep the LOR-758 frame, full height.**
3. **Share dialog A: access as one menu.** Title "Share “<title>”", people search on top, the people list (the owner first), a
   "General access" select (Only people added, Everyone in Vera, Anyone with the link), footer "Copy link" left and "Done" right.

## Supersedes

Decision 3 of the LOR-758 row ("under the page, inside the same frame") and the dialog shape of the LOR-759 and LOR-760 rows (an
Everyone switch, a public-link switch with its own copy row). The behaviour behind them (the share, the public token) is unchanged.

## Revised 2026-11-18 (LOR-878)

After rc.26 the owner asked for the whole width on a large screen and for the page, not a box inside it, to scroll. Decision 2
changes: the frame has no width cap, the sheet is as tall as the artifact's page (the page reports its height through a script the
frame adds), and the area under the header scrolls. The card of decision 1 keeps its corner of the screen while the page scrolls under
it. A page whose height cannot be read keeps the full-height frame with its own scroll.
