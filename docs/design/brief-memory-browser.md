# Brief: the memory browser

Draft 2026-10-06, from the OpenHuman evaluation (its `Memory.tsx` page: engine, ask, explorer,
learnings, conversations, brain, background and settings tabs, read from a shallow clone at commit
60a03436). Taste axes in the owner's taste profile apply and are not repeated.
Lines marked *inferred* wait for a yes. Where it lives (inside LibreChat, as a fork patch) was
decided by the owner on 2026-10-06.

```
Subject      What Aria remembers, read from Hindsight: search a bank, read what it holds, see
             where an item came from. (inferred)
Audience     the owner only. Acme has `features.memory: false`, so no client ever sees it.
The job      Answer "what does Aria think it knows about X, and is it right" without leaving
             the chat or opening the Hindsight UI. (inferred)
Palette      No new value; LibreChat tokens. Hue only on state: amber for an item flagged by
             `memory_defense`, red for an error. (inferred)
Type         Inter. Monospace for ids and bank names. (inferred)
Density      Airy in reading. One column of cards at every width, the decision of 2026-10-06. (profile)
Signature    Each item shows its provenance line (the conversation or document it was retained
             from, and when). Whether Hindsight returns provenance on every item is not
             verified: the brief assumes it and the first implementation step is to check it.
States       Guided empty bank, skeleton, search with no hit, error with remedy, a bank that
             is still retaining (retain is async, about 40 s). (inferred)
Constraints  Multilingual from the first commit: every string is a locale key in `en` and `it`
             with identical key sets, none a literal; the memory text itself is data in
             whatever language it was retained in and is never translated here; dates format
             through `Intl` with the user's language. Italian strings run about 20% longer.
             Read only, no second store: LibreChat's own
             memory feature is off on purpose (the rendered `librechat.yaml`, "One memory, in
             Hindsight"), so this surface never writes to Mongo `memoryentries`. The key to
             Hindsight is never in the browser: the fork calls a route, the route holds it.
Non-goals    No editing, deleting or retaining from here in the first cut. No cross-bank search.
             Not a replacement for the Hindsight UI, which stays the operator tool.
```

## What exists already (verified 2026-10-06)

- The Hindsight UI answers on loopback `127.0.0.1:9999` (HTTP 307). I did not open it, so I
  cannot say what it shows or whether it works on a phone.
- The fork already contains a Memories side panel (`client/src/components/SidePanel/Memories/`:
  list, search, partition filter, edit and create dialogs). It reads Mongo `memoryentries`, which
  is empty by design here. Reusing its list and skeleton components for Hindsight items is
  *inferred* to cut the patch size, and was not checked.
- Hindsight is mounted per bank by URL (`/mcp/<bank>/`). The memory-bank rule in `AGENTS.md`
  applies: the boundary is the URL handed over, so the route must be bound to the voice's own
  bank and never accept a bank id from the client.

## Where it costs

A fork patch for the page, and one more for the read-only route, on top of the ceiling bump
named in `brief-approval-ledger.md`. Sequence it after the ledger: the ledger answers a client
question, this one answers a personal one.

## Built (LOR-575, 2026-10-07)

Shipped as option A, one column of cards. Four lines of the brief did not survive the data. Provenance is not on
every item: a fact names the note it was retained from, an observation the memories it was built from, nothing names
a conversation, and an item with neither says no origin is recorded. Search is Hindsight's substring match over text
and context, not a semantic recall, because `recall` is a POST and the route sends only GETs. "Amber for an item
flagged by `memory_defense`" became amber for the `[REDACTED:...]` mark the defence leaves in the text, since the
bank redacts before it stores and flags nothing else. The page is open to anyone signed in to a head that renders a
bank, not only to the owner. The type filter names the bank's own three kinds (Mondo, Esperienze, Osservazioni). The
data, the binding, and the proof are in the DECISIONS rows of 2026-10-07 and `docs/fork.md`, "The memory page".


## Two archives and tags (LOR-638, 2026-10-27)

The page gains the group's archive next to the person's own, and a tag filter. A structural change to an existing
surface, so this section is shown to the owner on a drawing before any markup (design: "The memory page" in
`design-memory-per-person.md`). Lines not listed here are unchanged above.

```
Subject      What I remember (my archive, bank `<identity>` or `<identity>-<user key>`) and what the group
             remembers (the installation's shared archive), read only, filterable by tag.
Audience     Any person signed in. An administrator also sees who added each group memory; others see
             "del gruppo" without a name. (design doc: "an administrator sees who wrote each one")
The job      Answer "is this mine or the group's, and which client or project is it about".
Palette      Unchanged. Tag chips are neutral (border-medium, text-primary); the selected chip uses
             surface-active-alt like the type filter. No new hue: the group mark is a neutral chip, hue stays
             for state only. (inferred)
Type         Unchanged (Inter, mono for tags, ids and bank names).
Density      Airy, one column of cards at every width, unchanged. The tab bar is 44px high, chip rows 36px.
Signature    The provenance line: a group card says "Del gruppo" first, then "aggiunta da <name>" (admin
             only), then the existing note/derived/date pieces.
States       Per archive: guided empty (own archive: unchanged text; group archive: says what will live
             here and how it gets filled), skeleton, no hit, error with remedy, group not configured
             (`MEMORY_NOT_CONFIGURED` for `archive=group`, worded as "the group has no archive on this
             installation", and the tab is then hidden, not shown disabled). A filter with no hit offers
             "Togli i filtri".
Constraints  Every string a locale key in `en` and `it` (keys `com_memory_archive_*`, `com_memory_tag_*`,
             `com_memory_prov_group*`), identical key sets. Tag keys (`client`, `project`, `role`) are
             labelled from the locale; tag values are data and shown as written. Tabs are a `tablist`
             with arrow-key navigation; chips are `aria-pressed` buttons. 390px first, light and dark.
Non-goals    Still read only: no move to group, no edit, no delete (those stay chat actions). No
             cross-archive search: search and counts follow the active tab. No free-form tag typing.
```

### Behaviour

- **Tabs "Mia" / "Del gruppo"** sit directly under the title block and above the search field; the selected
  tab is stored in the URL (`?archive=mine|group`, default `mine`) so a reload and a shared link keep it. Each
  tab shows its count. The type counts (Mondo, Esperienze, Osservazioni) belong to the active archive.
- **Tag chips** are grouped by key, in the order client, project, role, each group with its own small label.
  A chip shows the value and its count in the active archive. Several chips of one group are an OR, groups
  combine as AND on the page side; the route receives them as one `tags=` list with `tags_match=any`
  (Hindsight's tag filter), so the page labels the combined result honestly: "OR" inside a group only.
  (inferred, to confirm in the drawing's note.) Untagged memories show only when no chip is selected.
- **Provenance line**: a group card starts with a neutral "Del gruppo" chip; for an administrator it continues
  "aggiunta da <name>, <date>". Where the name is recorded is an open data point: Hindsight has no author field,
  so it is either a `by:<user key>` tag written by the card that adds a group memory, or absent (then the line
  says only "Del gruppo"). The page never invents a name.
- **Empty group archive**: "Nessuna memoria del gruppo. Quando una persona propone un fatto per tutti e lo
  conferma dalla scheda in chat, comparirà qui." No illustration, no button to write (the page is read only).
- **Empty own archive**: unchanged.

### Two layouts to choose between (drawn in the artifact `memory-two-archives`)

- **A, tabs on top, one chip row**: tabs above everything; the tag chips are one wrapping row below the type
  filter, groups separated by a hairline and a mono key label. Optimises: the archive is the first and
  loudest choice, the page is one vertical flow that works the same at 390px and 1440px. Costs: with many
  tags the chip area grows tall on a phone and pushes the cards below the fold.
- **B, segmented switch plus a tag filter panel**: the archive is a segmented control in the header row, the
  tags collapse into a single "Filtri (2)" button that opens a panel on a phone and a left column of three
  labelled groups on desktop. Optimises: cards start high on a phone and tags scale to dozens. Costs: the tag
  filter is one tap away, so which filter is active is only visible as a count and a summary line, and
  desktop gets a second column unlike the rest of the app.
