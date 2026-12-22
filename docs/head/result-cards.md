# Result cards in the head

How the head draws the result of a finished tool call as a structured card (Linear issues, a calendar agenda, Stripe lists). `docs/result-cards.md` says which tools get a card and what a card never does; this page is the head's implementation and its merge seams.
## Structured result cards for Linear, calendar and Stripe

A finished `list_issues`, `get_events` or Stripe list call would otherwise be a JSON or text block behind a disclosure, which a settled tool group collapses. The card follows the approval message preview's route (`docs/head/approvals.md`): a head React component keyed by the **mounted tool name** of a call that happened, not built from a `ui://` resource (no MCP Apps iframe, nothing fetched, no server change; the head does draw a third-party server's `ui://` resources, `docs/head/mcp-calls.md`). The reasons are in `docs/decisions.md`.

- **Files.** `safe.ts` (text cleaning, URL allowlist, result unwrapping), `linear.ts`,
  `calendar.ts` and `stripe.ts` (three pure parsers, each returning a plain data object or `null`),
  `index.ts` (`hasToolResultCard`, `parseToolResultCard`, `collectToolResultCards`) and
  `ToolResultCard.tsx` (the three card components and the choice between them). Wired into `ToolCall.tsx`
  (`packages/chat/src/components/parts/`: one `ToolResultCard` under the row, through the host's `renderResultCards`, `AppToolResultCards` in `Providers/hostSlots.tsx`), `ToolCallGroup.tsx` and `ActivityPhaseGroup.tsx` (which
  draw the cards of their calls under the fold, as they do `groupAttachments`, and publish
  `ToolResultCardsHoistedContext` so the calls inside do not draw them a second time) and
  `ContentParts.tsx` (one prop), plus `com_ui_card_*` strings in the `en` and `it` locale files.
- **Keyed by the call.** `ListIssues` (and the former `list_issues` and `list_my_issues`) on any Linear server, `get_events` on any
  Google server, `stripe_api_read` and `stripe_api_search` on any Stripe server, matched on
  `<tool>_mcp_<server>`. A voice that does not mount the tool never has a call, so never a card.
  Only a finished call with no error, failure or cancellation gets one.
- **Keyed on the server as well** (`<tool>_mcp_linear*`, `_mcp_gws*`, `_mcp_stripe*`), a Linear link tied to
  the row's own identifier, a subscription amount drawn only when it is certain (interval count,
  metered, package pricing and discounts all mean no amount), ISK and UGX scaled by 2 and shown with
  0 digits, the agenda time zone stated once in the header, and a `CardErrorBoundary` around every card.
- **Fail closed.** A parser returns `null` for any shape it does not recognise (and a thrown error
  is caught), and nothing extra is drawn: the raw output shows exactly as before. The checks that
  matter: a Linear result is `{ issues: [...] }` with an id and a title on every drawn row; a
  calendar result is the header line plus one `- "title" (Starts: ..., Ends: ...) ID: ... | Link: ...`
  line per event, the count agreeing, every date real; a Stripe result is a list or search
  result whose items are all one supported object type. Only the first 25 rows are read.
- **Untrusted text.** Text only through React, control, bidi and zero-width characters replaced,
  strings capped, a result over 1 MB not parsed. A link is drawn only for an https URL without
  credentials or port on `linear.app` (issue path), `www.google.com` or `calendar.google.com`
  (`/calendar/`), or `dashboard.stripe.com` (built from a validated id), with `target="_blank"
  rel="noopener noreferrer"`; otherwise the text is unlinked. The link colour is `!important` on
  purpose: a global `li a` rule colours links blue and would otherwise win.
- **Layout.** Linear and Stripe are a `role="table"` of `div` rows: below 760px a row is flex-wrapped
  with the title first and a meta line under it, from 760px a grid with a hairline between columns
  and a stronger rule under the header. The calendar is a two-column agenda at every width. Status
  colours are LibreChat's `status-*` tokens, chips for a Linear status come from `statusType`.
- **What this does not do.** A billing server that is not Stripe has no card; the Stripe card is built on the documented API
  shape (it says so in a footnote).
- **Tests** (fork, all new, all pass): `ToolResultCards/__tests__/parsers.test.ts` (the shapes, the
  hostile and oversized inputs, the caps, the tool-name matching, the collector) and
  `ToolResultCard.test.tsx` (the DOM: links, chips, locales, the 25-row line, inert hostile text),
  fixtures under `__tests__/fixtures/`; placement cases in `ToolCall.host.test.tsx`,
  `ToolCallGroup.test.tsx` and `ActivityPhaseGroup.test.tsx`.
- **A merge of upstream must keep** the three wiring seams (`AppToolResultCards` for `ToolCall`, `ToolCallGroup`, `ActivityPhaseGroup`)
  and the `ToolResultCardsHoistedContext` pairing: a seam dropped in a merge shows as a missing
  card, and a context dropped shows as the same card twice.
