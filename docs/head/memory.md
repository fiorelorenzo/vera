# The memory page

The head's page for what Vera remembers (a list, a map, the Maintenance tab with the questions about contradicting memories and the cleanup, a switch to pause memory): a person's own archive and, when the installation has one, the group archive, read from Hindsight through a route bound by the deployment to the signed-in person's bank. LibreChat's own memory feature is off on purpose: the one memory is Hindsight's, reached through the memory gate (`docs/servers/hindsight.md`). The decisions are in `docs/decisions.md`.


- **Where it lives.** `/memory`, opened from the account menu (`AccountSettings.tsx`, `data-testid="nav-memory"`), for
  the reason the ledger is: a sidebar entry would have copied Insights' special case across the sidebar and the
  mobile drawer. The entry shows only where `/api/config` (the post-login payload, never the anonymous one) says
  `memoryBrowserEnabled`, which is true only when both variables below are set, so a client tenant never sees a menu
  item that dead-ends. A person who types `/memory` anyway gets a page that says the deployment has no memory.
- **Bound to two banks by the deployment, never by the browser.** `TENANT_MEMORY_URL` is the person's own bank URL
  (`<origin>/v1/default/banks/{{VERA_USER_BANK}}`), `TENANT_GROUP_MEMORY_URL` the group's fixed one, and `TENANT_MEMORY_API_KEY` the key, both rendered by `render-env` from the
  tenant's memory server (`src/render/render-env.mjs`: the personal memory server's origin and its
  `identity`, the group server's fixed bank, the key being that server's own header credential under a fixed name). Nothing is rendered when
  `features.memory` is off. `GET /api/memory-browser/items` takes `type`, `q`, `offset`, `limit`, `archive`, `tags` (a memory is listed when it carries every one of them: Hindsight's `all_strict`, since the other modes also let every untagged memory through),
  `from` and `to` (a window of days, `YYYY-MM-DD`, both included, UTC: Hindsight's `start_date` and `end_date` on `time_field=mentioned_at`, the axis the
  list is ordered by; the page's Period select offers Always, the last 30 days, the last 90 days and this year), and refuses any other, so a `bank_id` or `bank` answers 400 `INVALID_MEMORY_QUERY` like a typo would
  (arrays and objects too). The page's request names no bank. The key leaves the process only in an
  `Authorization` header to that URL: not in a response, a log line, an error body or `/api/config`, and a redirect
  from the bank is refused rather than followed with it. Errors are codes (`MEMORY_NOT_CONFIGURED` 404,
  `INVALID_MEMORY_QUERY` 400, `MEMORY_UNAVAILABLE` 502), never text, and the answer is `no-store`.
- **What the route registers.** `GET /items` and `GET /tags` (the reads), `POST /items/:id/remove` and `POST /items/:id/restore` (the one
  write of a memory, below), `GET` and `POST /cleanup` (a run of the memory cleanup, `routes/memoryBrowser.js`) and the pause's two verbs (`GET`, `PUT /pause`). Anything else on `/api/memory-browser` is the app's own 404, and a spec lists the registered verbs.
  Reading stays read only as a property of the code: the one function of `services/memoryBrowser.js` that reaches Hindsight (`get`) sends `GET`, a spec fails if a
  verb appears in that module's source, and the page's browsing sends only the request client's `get`.
- **Removing a memory.** Rimuovi is in the three-dot menu of a card (`MemoryCards.tsx`, `RowMenu`) and asks first (`MemoryRemoval.tsx`); Annulla stays
  eight seconds. `services/memoryRemoval.js` does it as the memory gate's invalidation, the one the cleanup uses (`PATCH /memories/<id>` with `state: invalidated`
  and the reason `removed by <user id> from the memory page`; `state: valid` puts it back, docs/servers/hindsight.md, "Cleaning an archive"), never a delete. The
  The gate takes that `PATCH` from the head's key, the only key it has. The
  bank is the session's (`memoryTarget`), so an id of another person's bank is a 404 `MEMORY_NOT_FOUND`; the team archive (`?archive=group`) is refused with 403
  `MEMORY_REMOVAL_FORBIDDEN` unless the person is the owner or in an admin role (`mayRemoveFrom`); a memory Hindsight will not curate (an observation is derived)
  is 409 `MEMORY_NOT_REMOVABLE`. The list marks each card `removable` (a world or experience memory, still valid, in an archive the person may remove from), so the
  page draws the menu from the server's answer. Who and when are the invalidation reason, Hindsight's `invalidated_at`, and an info line of the head's log
  (`memory <id> of the <archive> archive removed by <user id> at <time>`). The map's popup (the sheet under 1024 px) offers the same removal.
- **Who can open it.** Any signed-in person of the head, with no capability gate. The memory server is mounted on
  the `chat` voice for everyone who can talk to it, so a person who could ask for what is remembered can read it
  here. A head with memory and several unrelated people would need a gate on the route, in front of `listMemoryItems`.
- **What it reads (Hindsight, GET only).** `memories/list` with `type` (the item's `fact_type`: `world`,
  `experience`, `observation`), `q`, `limit`, `offset`; one more with `limit=0`, only when a kind is chosen, for the
  count of every kind under the same search; `GET /tags` for the tags and their counts; `stats` for `pending_operations`, which draws the "still retaining" note; and
  `memories/<id>` for the sources of the observations on the page (identifier-shaped ids only, at most 60, eight at a
  time, kept by id, one 15 second deadline for the whole page). A search is `q`, a case-insensitive substring over
  the text and the context, a SQL `LIKE` in which `%`, `_` and `\` mean more: the route escapes them with a backslash
  (checked on the real bank: `q=a%` matched all 33 items, `q=a\%` none). It is not a semantic recall: `recall` is
  a POST, and this page sends none.
- `metadata` is `{}` on all 33 and no item names a conversation, a title or a URL. So a fact names the note it was retained from (the first eight characters of the document id, in monospace), its context and when; an observation says how many memories it was built from, which notes those came from (up to three, then `+n`) and when; an item with neither says no origin is recorded, and nothing is invented. The time is `mentioned_at` alone: `date` is not labelled "retained".
- **A card.** The text first, as retained and never translated, with control, bidi, zero-width format and tag
  characters replaced by a space (the joiner and non-joiner stay, since Persian, Indic scripts and emoji need
  them) and put on the page as React text only, so markup in a memory is inert; the tags in monospace; the kind as
  an outlined chip and the provenance beside it; then the flags, in amber for a value the bank's own defence
  redacted (it redacts before it stores, so the mark is `[REDACTED:<label>]` in the text), and neutral for
  edited. An invalidated memory is not listed by Hindsight's `memories/list` unless `state` is passed, and the
  route does not pass it, so the invalidated chip in the client has no item to show today (the review of this
  change found it; the chip stays for a bank that does return one). One column of cards at every width, 24 a page, loading more as the end comes into view.
- **States.** Skeleton, guided empty bank, search with no hit (with "clear filters"), error with a retry (a 404 or
  400 is not retried), "not configured", and a note while the bank still has operations running (the page then
  re-reads every 15 seconds). One always-present status region says what is loading or shown.
- **Strings and dates.** Every string is a `com_memory_*` key in `en` and `it` (identical key sets, plural families
  `_one`/`_other`), dates go through `Intl` in the viewer's language, and the title is "Memoria di <the deployment's
  title>" (`appTitle`, the persona's name).
- **Tests** (fork, all new): `services/__tests__/memoryBrowser.spec.js` over a fake Hindsight that records every
  request (only GET, only the bound bank, the key sent; a fact, an observation with its sources, an item with no
  origin; ids that are not identifiers never looked up; counts; escaping; paging; retaining; a redirect refused;
  errors carrying no body), `routes/__tests__/memoryBrowser.spec.js` (the allowlist, codes, 404, 401, no verb but
  GET), the startup flag in `config.spec.js`, and `MemoryBrowser/__tests__` (both languages, no key name on the
  page, provenance in all three shapes, redaction, hostile text, states, and the real hook over every verb of the
  request client). Independent review found 16 things; all were fixed except two left on purpose: the locale
  keys are appended at the end of the file, where the ledger's are, and a failed "show more" shows the same
  banner as a failed first load.
- **A merge of upstream must keep** the mount lines in `api/server/index.js` and `routes/index.js`, the `memory` route in
  `client/src/routes/index.tsx`, the menu item in `AccountSettings.tsx`, `memoryBrowserEnabled` in
  `routes/config.js` and in `TStartupConfig`: a dropped one shows as a page that does not open, a menu without
  the entry, or an entry that never appears.
- `GET` and `POST /api/memory-browser/cleanup`, behind the same `requireSection('memory')`, call the memory gate (`services/memoryCleanup.js`), never Hindsight: `TENANT_MEMORY_CLEANUP_URL` with the bank filled from the session user by `fillBank`, and `MEMORY_GATE_KEY` as the bearer. The verbs live in that file so the reader (`services/memoryBrowser.js`) still holds no verb but `GET`, which its spec keeps checking. Unconfigured is 404 `MEMORY_CLEANUP_NOT_CONFIGURED` and the panel is not drawn; a gate that fails is 502 `MEMORY_UNAVAILABLE` and a start that fails says so; the gate's 409 is passed through, and the panel says "cleaned a few minutes ago" when no run is going (the gate refuses a start by hand for ten minutes after the last run). While a run is going the panel reads the status every 3 s, announces the change in a `role="status"` region, and refreshes the list when it ends. The group tab has no button: the group archive is cleaned by the schedule only. What a run does is `docs/servers/hindsight.md`, "Cleaning an archive".

## The page

One header row (`MemoryBrowserView.tsx`): the title; the views Map, List and Maintenance (with the number of open questions) as text tabs, which under 1024 px sit under the title; the memory switch as a small state (`MemoryPause.tsx`); and, where there is a group archive, a select for whose archive it is. Under it the page is edge to edge. From 1024 px a 300 px column (`MemoryColumn.tsx`) stands at the left of the map and of the list, the same for both: the search (on the map it suggests themes and memories and flies to them, on the list it filters), Type and Period as two selects, the projects ("All projects" first, then each with its colour on the map and its number of memories), "Other labels" (client, machine, role and the rest, folded; `OtherLabels.tsx`) and a footer with the totals and Hide. Hidden, a control on the view brings it back with the number of filters on; the choice is kept on the device. Under 1024 px the column is a Filters sheet opened beside the search.

- **Filters** narrow together and stay when the view changes. A project is a `project:` tag: on the map the others dim and the camera flies to it, on the list it is one of the tags asked for. The map holds no other tags, so choosing a label while on the map opens the list. A second client, machine or role takes the first's place, since a memory has one and the list asks for every chosen label; the labels of no kind add up.
- **Projects and counts** come from the map's layout when there is one, else from the `project:` tags `GET /tags` counts (the group archive has no map, so no colours). A number the server did not give is not shown. Memories of no project are named in the list of the map's projects but cannot be picked, since no tag lists them.
- **The group archive** opens on the list with the same column.

## The map

The Map view (`components/MemoryMap/`) draws the whole archive on one canvas (docs/decisions.md): `MemoryMapView.tsx` (the popup from 1024 px and the bottom sheet under it, the zoom and help controls, the search's flights), `MapCanvas.tsx` (pan, wheel, pinch, keys, taps, names on a 2D canvas), `renderer.ts` (WebGL: the lines first, then every point, one draw call each), `camera.ts` and `payload.ts` (pure: the camera, what is under a finger, the download's bytes). Arrow keys pan, `+` and `-` zoom, `0` shows everything, Enter opens what is in the middle, and a status line says which project and theme are there; a help control on the map says the same to the eye. Where WebGL is missing the page offers the list.

**The popup.** A chosen memory opens beside its point (`MemoryPopup.tsx`, `placePopup.ts`): to the right, else to the left, else under or over the point, inside the map, never over the point, with a pointer to it, its height capped to the map's and scrolling inside. The canvas calls back after every frame with the point's place on screen and the popup is moved by a transform, with no React render. While the point is out of sight the popup is hidden, not pinned to an edge, so it never covers the part of the map being looked for; at rest it also leaves the tab order and the accessibility tree, and a focus it held goes back to the map. The memory model ends many texts with `| When: … | Where: … | Involving: … | why`; wherever a memory is shown the text is taken apart (`splitMemoryText` in `MemoryBrowser/text.ts`, only when one of the three labels is there) and the sentence stands alone, with those facts as rows of the detail and on the list's and Maintenance's cards (all but "When" where it only repeats the date; every one wraps). The unfinished end of a text the server cut inside that tail is dropped. Nothing stored or searched changes. It holds the memory's words, then project, theme and labels, then when it happened, when it was saved and from where, any flag, and the closest memories, each of which flies to and opens its own point (`MemoryDetailBody.tsx`, also the phone's sheet). Escape closes it and gives the keyboard back to the map (unless it is pressed in a field, such as the search, which keeps it), a click on empty map closes it, and it takes the focus when it was opened with the keyboard.

`GET /api/memory-browser/map/memories/:id` is one memory in full for the popup, `GET /api/memory-browser/map/search?q=` themes and memories (`services/memoryMap.js`), `GET /api/memory-browser/map/layout/snippets?v=&i=` the first words of up to 30 points and `GET /api/memory-browser/map/layout/locate?id=` where a memory is. All of the signed-in person's bank only.

## The whole map in one download

The map's layout is kept by the map service and served by the memory gate (`docs/servers/hindsight.md`, "The map layout"); `services/memoryLayout.js` passes it to the page, for the signed-in person's own bank only, and no request names a bank.

- `GET /api/memory-browser/map/layout` answers the whole archive in one gzipped binary download (`src/services/memory-map/payload.mjs` says its bytes): every point's position, day, type and disc, with the names of the projects and themes and the links between themes. No memory id and no memory text. Its `ETag` is the layout's version and it is `Cache-Control: private, no-cache`, so the browser keeps it and a second visit is a `304`. 74,878 memories are 354 KB.
- `GET /api/memory-browser/map/layout/points/<index>?v=<version>` turns a point into `{ memory, neighbours }`, each with its index, the first words of its text, its type and date. A layout made since answers `409 MEMORY_MAP_STALE`; a memory removed since is left out of the neighbours.

## The Maintenance tab and the memory switch

- **The tab.** The page's third tab (`MaintenanceTab.tsx`, `?view=maintenance`, the address that opens it directly) carries the number of open questions. It shows, in this order: the questions (`QuestionCard`), what was settled without the person this week with an undo per item (`SettledRow`: the cleanup's own settlements and the corrections a voice recorded, told apart by `source`, and the questions the cleanup's re-check closed as not a contradiction, `source` `recheck`, shown with both texts and the badge "Not a contradiction"; their Undo reopens the question and no memory changes, and the heading counts them apart from the changes), and the cleanup (`CleanupPanel`: last and next run, the schedule read only with where an administrator sets it, Clean now). The person's cleanup panel no longer sits in Settings, Memory. The group archive has the tab for administrators only and no Clean now (the schedule cleans it). A question about a memory against a rule or a skill (`kind` `rule` or `skill`, `LibraryQuestion`) shows the memory and the passage it contradicts with the date each was written, what the answer would leave in its place and what each answer does: `Change the rule` or `Update the skill` (the gate approves the proposal or edits the skill through the skills service), `The memory is wrong` (the proposal is refused or the skill kept, and the memory put away with an undo in the list below) and, for a skill, `Both hold`; a team skill's question is on the group archive's tab. When the rule or skill is newer than the memory (`sourceNewer`) the card says so, shows no rewrite and offers `The memory is out of date` first, then `Both hold` and `Later`. The head refuses the two that change a rule or a skill (403 `CAPABILITY_NOT_GRANTED`) to a role without `skills.create` (a team skill: `settings.write`), and says so on the card; a refusal by the skills service's lint, or a skill edited since the question, is a 422 the card words as nothing changed.
- **The questions.** `GET /api/memory-browser/questions?archive=mine|group&offset&limit` (25 a page, 50 at most) answers `{ open, openCount, nextOffset, settled, settledCount, dismissedCount, since }` from the memory gate (`/conflicts/<bank>`, `docs/servers/hindsight.md`, "The conflict records"): each question has both memories (`a` recorded first, with text, date and tags), its class, the model's reason, its priority (0 changes how voices act, 1 money and dates, 2 the rest, the order of the list) and `proposedRewrite` when the step proposed one. `POST /questions/:id/answer` takes `{ answer: { kind: keep_a | keep_b | both | own | later, text?, applyRewrite? } }` (a rewrite is applied only with `applyRewrite: true`, which the page sends only on the person's yes), `POST /questions/:id/undo` puts back what the cleanup invalidated by itself. The answer invalidates the memory that lost (never deletes it) and stores the confirmed one. Who answers is the session's user (`by`, the head sets it) and the bank is the session's, or, for `archive=group`, the group archive's, which only an administrator (`mayRemoveFrom`, the rule that decides who may remove from it) may reach: anyone else gets 403 `MEMORY_QUESTIONS_FORBIDDEN` and no call to the gate. Codes, never the gate's words: `INVALID_MEMORY_QUESTION` 400, `INVALID_MEMORY_ANSWER` 400, `QUESTION_NOT_FOUND` 404, `QUESTION_CLOSED` 409, `MEMORY_QUESTIONS_NOT_CONFIGURED` 404 (no gate, so no tab), `MEMORY_UNAVAILABLE` 502.
- **The memory switch.** `GET` and `PUT /api/memory-browser/pause` (`{ paused: boolean }`) read and set the person's own switch at the gate (`/pause/<bank>`). Off, the gate answers every call of that person's archive, from a head voice or a machine, with a "memory is paused" result and forwards nothing: an MCP tool call gets a normal result (`{"status":"paused","message":...}`) a voice can relay, a REST call a 423. It needs no restart and no administrator page and is not the installation's `features.memory`. `MemoryPause.tsx` draws it in the page's header, on every view, as a dot and "Active" or a warning "Paused" that opens the choice with its sentence, and not at all where there is no gate.
- **Tests.** `services/__tests__/memoryQuestions.spec.js` (a fake gate: the bank and the person are the session's, the group is an administrator's, a malformed answer never reaches the gate), the new describe of `routes/__tests__/memoryBrowser.spec.js`, and `MemoryBrowser/__tests__` (the tab and its count in both languages, both memories with dates and tags, every answer, a rewrite only on a yes, the undo, the switch).

## How a person's own tools reach memory

The agents on a person's own machines (Claude Code, Codex, omp or another), on this machine or another, reach that person's own Hindsight archive through the machine relay with the machine's key (`vm_`), The head checks the key, then relays to the gate as itself with the person's bank and a `machine:<id>` tag (`docs/head/machines.md`, "Machines: pairing and the relay"). The gate has one kind of caller, the head's key, and no key store: the per-person `mk_` keys, their routes (`/api/memory-browser/keys`, `/api/memory/remote`) and their panel were removed (LOR-1452), and a spec lists the verbs `/api/memory-browser` registers.
