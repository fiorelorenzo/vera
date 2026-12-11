# Structured result cards in the chat (LOR-534)

A finished Linear list, calendar window or Stripe list used to show as the JSON or text the tool
returned, one tap behind a disclosure, and a settled group of tool calls collapsed even that.
The head (the fork's result cards, `docs/fork.md`) now draws the result as a card under the call row, above
the model's own answer, which stays unchanged and should stay short. The raw output is still one
tap away.

This is the same route as the approval panel's message preview (`docs/design/DECISIONS.md`,
2026-10-05): a fork React component keyed by the **mounted tool name** of a call that happened.
These cards are not built from a `ui://` resource: no MCP Apps iframe, nothing fetched, no server change. (The head does draw the `ui://` resources a third-party MCP server returns, in the message where the model places them; `docs/fork.md`, "What the head renders of an MCP server's `ui://` resource", says from which servers, in what kind of frame and what its buttons can do next to the card a voice presents.) A voice that does not
mount the tool never has a call to key on, so it never has a card.

## Which tools get a card

| Mounted tool name | Servers it exists on today | Card |
| --- | --- | --- |
| `list_issues_mcp_<server>`, `list_my_issues_mcp_<server>` | `linear-homebase`, `linear-studio`, `linear-acme` | A table: issue id, title (a link to the issue), status chip, priority, assignee, labels, updated date. The chip colour comes from Linear's `statusType` (started, backlog, unstarted, completed, canceled, triage), never from the status name. |
| `get_events_mcp_<server>` | `gws-personal`, `gws-acme` | A day-grouped agenda: all-day events first, times written in each event's own UTC offset (the offset is named only on a row whose offset differs from the first timed event), a link to the calendar event. |
| `stripe_api_read_mcp_<server>`, `stripe_api_search_mcp_<server>` | `stripe-acme` | A table per object type of a list or search result: subscription, invoice, customer, charge, payment intent. Amounts are read from minor units and written with the currency in the reader's locale (Stripe's zero-decimal and three-decimal currencies follow Stripe's own table), the status is a chip, a row links to the Stripe dashboard. |
| Every tool of a browser mount, `<tool>_mcp_browser` and `<tool>_mcp_browser-<profile>` | `browser`, `browser-acme`, `browser-studio` | Not a card per call: **one live card per profile per assistant message**, anchored where the profile is first used and fed by every later call of it, reads included. It shows the steps with their outcome, the open tabs from the newest page list a result carried, the newest page picture the shim kept (`frame: <id>`, a short-lived file served by the head's own route, `docs/servers/browser.md`, "A picture of each page the agent changed"), and, while a held action of that profile waits, the question with its yes and no. |

Anything else keeps showing as it did: `get_issue`, `save_issue`, `stripe_api_details`,
`stripe_analytics`, every other tool, and any result of these tools whose shape a parser does not
recognise.

The browser card (LOR-533, rebuilt by LOR-592 and LOR-593) is the exception to "nothing fetched" and to "one card per
call": its brief is `docs/design/brief-browser-card.md`, its account is `docs/fork.md`, "The browser card", and what it
never shows, a typed value or a URL path or query, is in its model's tests (`ToolResultCards/__tests__/browserSessions.test.ts`
in the fork).

## The Stripe caveat

**The Stripe card is built on Stripe's documented API shape and has not been checked against a
live call.** The Stripe server is a client production account that cannot be sampled, so
the parser reads only the documented list object (`object: "list"` or `"search_result"`, `data`,
`has_more`) whose items are all one supported `object` type. The card says so in a footnote. The
first real `stripe_api_read` may wrap the object differently; the parser then draws nothing and the
raw output shows as today, which is the intended failure. The dashboard links are built from a
validated Stripe id (`/subscriptions/sub_...`, `/invoices/in_...`, `/customers/cus_...`,
`/payments/ch_...` or `pi_...`, with a `/test` segment when `livemode` is false); those routes are
also unverified. When a real result is available, put it in
`client/src/components/Chat/Messages/Content/ToolResultCards/__tests__/fixtures/` of the fork, make
a test of it, and delete this paragraph and the footnote.

**A billing server that is not Stripe has no card.** It has no sample result and its shape is unknown
here, so nothing is guessed: its tools show as before.

## Money and time, stated carefully

- **Keyed on the server too.** The card matches the tool name and a server name that starts with
  `linear`, `gws` or `stripe` (`list_issues_mcp_linear-acme`, `get_events_mcp_gws-personal`,
  `stripe_api_read_mcp_stripe-acme`); a tool of the same name on any other server gets no card.
  A Linear row links only when the URL's issue segment is the row's own identifier (case-insensitive).
- **A subscription amount only when it is certain.** One flat per-unit price per item, one currency,
  one cadence (interval and interval count), no metered usage, no package pricing, no discount, at most
  20 items. A price on a cadence other than one interval reads "every 3 months", never "per month".
  Anything else has no amount at all.
- **Stripe scales.** The API integer is divided by the currency's scale; the digits shown can differ.
  Zero-decimal currencies have scale 0, ISK and UGX have API scale 2 and display 0 digits (5 UGX is 500
  in the API), three-decimal ones scale 3.
- **The agenda states its time zone once**, in the header, from the first timed event's offset; a row
  whose offset differs names its own. Events in a day are ordered by instant, all-day first.
  When the header count and the lines agree, a line that is not a readable event is left out and the
  rest are drawn; a count that disagrees draws nothing.

## What a card never does

A tool result is untrusted text. Each of these is a test in the fork
(`ToolResultCards/__tests__/`):

- Text only through React: no `dangerouslySetInnerHTML`, no markdown or HTML from a result field.
  Control, bidi and zero-width characters are replaced by a space, every string is capped (a title
  at 160 characters), a result over 1 MB is not parsed.
- A link is drawn only for an `https` URL without credentials or a port on `linear.app` (an issue
  path), `www.google.com` or `calendar.google.com` (a `/calendar/` path) or `dashboard.stripe.com`
  (built by the card from a validated id, not taken from the result). Otherwise the text is drawn
  unlinked. Every link is `target="_blank" rel="noopener noreferrer"`.
- At most 25 rows or events, then "N more in the full result"; a Linear `hasNextPage` and a Stripe
  `has_more` say that more exist beyond the page.
- Fail closed: an unrecognised shape, an unreadable date, a count that disagrees with the lines,
  the detailed calendar layout, a mixed Stripe list or any thrown parse error draws nothing.
  Only a finished call without an error, a failure or a cancellation gets a card.

## Layout

Below 760px a table turns into stacked rows (title first, a meta line under it); from 760px it is a
gridded table with a stronger rule under the header, as the approval ledger decided
(`docs/design/DECISIONS.md`, 2026-10-06). Light and dark come from LibreChat's own status, border
and surface tokens, and every string is a locale key with `en` and `it` entries.

A card sits under the call row, except inside a group of tool calls or an activity phase: those
collapse when they settle, so the group (or phase) draws its calls' cards itself, below its fold,
the way it lifts attachments out.

## The prompt

The tenant's `prompts/surfaces.md` does not have to mention the cards (a tenant's prompts are its
own repository). The model should answer a Linear list, a
calendar window or a Stripe list with one or two sentences and not repeat the rows, since the table
is already on screen. A line for that file, if wanted: "The chat draws a Linear issue list, a
calendar window and a Stripe list as a table above your answer: summarise in a sentence or two and
do not repeat the rows."

## Proof

`pnpm run eval:det` has seven scenarios on a `cards` voice (`packages/evals/scenarios-det/cards-*.json`):
this week's Linear issues, a 30-issue result (the 25-row cap), a hostile result (a script tag, a
`javascript:` link, a 10,000-character title, a right-to-left override), the calendar, a Stripe
subscription list and a Stripe invoice search. They prove the head executes the calls; the rendering was
driven in a real browser against a held stack, 390x844 and 1280x800, light and dark (screenshots in
`docs/design/DECISIONS.md`'s evidence column). The group path (two calls in one turn, so a collapsed
group) has the `cards-grouped` det scenario, which declares the two calls as a parallel group so either
run order passes; it proves the head executes both calls and answers. The group's card layout is covered by the
fork's `ToolCallGroup` specs and was driven in the browser.
