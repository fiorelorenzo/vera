# The memory page

The head's page for what Vera remembers (a list, a map, the Maintenance tab with the questions about contradicting memories and the cleanup, a switch to pause memory, and the keys a person makes for their own tools on other machines): a person's own archive and, when the installation has one, the group archive, read from Hindsight through a route bound by the deployment to the signed-in person's bank. LibreChat's own memory feature is off on purpose: the one memory is Hindsight's, reached through the memory gate (`docs/servers/hindsight.md`). The decisions are in `docs/decisions.md`.


- **Where it lives.** `/memory`, opened from the account menu (`AccountSettings.tsx`, `data-testid="nav-memory"`), for
  the reason the ledger is: a sidebar entry would have copied Insights' special case across the sidebar and the
  mobile drawer. The entry shows only where `/api/config` (the post-login payload, never the anonymous one) says
  `memoryBrowserEnabled`, which is true only when both variables below are set, so a client tenant never sees a menu
  item that dead-ends. A person who types `/memory` anyway gets a page that says the deployment has no memory.
- **Bound to two banks by the deployment, never by the browser.** `TENANT_MEMORY_URL` is the person's own bank URL
  (`<origin>/v1/default/banks/{{VERA_USER_BANK}}`), `TENANT_GROUP_MEMORY_URL` the group's fixed one, and `TENANT_MEMORY_API_KEY` the key, both rendered by `render-env` from the
  tenant's memory server (`src/render/render-env.mjs`: the personal memory server's origin and its
  `identity`, the group server's fixed bank, the key being that server's own header credential under a fixed name). Nothing is rendered when
  `features.memory` is off. `GET /api/memory-browser/items` takes `type`, `q`, `offset`, `limit`, `archive`, `tags` and,,
  `from` and `to` (a window of days, `YYYY-MM-DD`, both included, UTC: Hindsight's `start_date` and `end_date` on `time_field=mentioned_at`, the axis the
  list is ordered by; the page's period chips are Sempre, the last 30 days, the last 90 days and this year), and refuses any other, so a `bank_id` or `bank` answers 400 `INVALID_MEMORY_QUERY` like a typo would
  (arrays and objects too). The page's request names no bank. The key leaves the process only in an
  `Authorization` header to that URL: not in a response, a log line, an error body or `/api/config`, and a redirect
  from the bank is refused rather than followed with it. Errors are codes (`MEMORY_NOT_CONFIGURED` 404,
  `INVALID_MEMORY_QUERY` 400, `MEMORY_UNAVAILABLE` 502), never text, and the answer is `no-store`.
- **What the route registers.** `GET /items` and `GET /tags` (the reads), `POST /items/:id/remove` and `POST /items/:id/restore` (the one
  write of a memory, below), `GET` and `POST /cleanup` (a run of the memory cleanup, `routes/memoryBrowser.js`) and the keys' three verbs (`GET`, `POST`,
  `DELETE /keys/:id`, still served for `/api/memory/remote`). Anything else on `/api/memory-browser` is the app's own 404, and a spec lists the registered verbs.
  Reading stays read only as a property of the code: the one function of `services/memoryBrowser.js` that reaches Hindsight (`get`) sends `GET`, a spec fails if a
  verb appears in that module's source, and the page's browsing sends only the request client's `get`.
- **Removing a memory.** Rimuovi is in the three-dot menu of a card (`MemoryCards.tsx`, `RowMenu`) and asks first (`MemoryRemoval.tsx`); Annulla stays
  eight seconds. `services/memoryRemoval.js` does it as the memory gate's invalidation, the one the cleanup uses (`PATCH /memories/<id>` with `state: invalidated`
  and the reason `removed by <user id> from the memory page`; `state: valid` puts it back, docs/servers/hindsight.md, "Cleaning an archive"), never a delete. The
  The gate takes that `PATCH` from the head's key only: a memory key is 403, as is any id in a bank other than the key's (`gate.test.mjs`). The
  bank is the session's (`memoryTarget`), so an id of another person's bank is a 404 `MEMORY_NOT_FOUND`; the team archive (`?archive=group`) is refused with 403
  `MEMORY_REMOVAL_FORBIDDEN` unless the person is the owner or in an admin role (`mayRemoveFrom`); a memory Hindsight will not curate (an observation is derived)
  is 409 `MEMORY_NOT_REMOVABLE`. The list marks each card `removable` (a world or experience memory, still valid, in an archive the person may remove from), so the
  page draws the menu from the server's answer. Who and when are the invalidation reason, Hindsight's `invalidated_at`, and an info line of the head's log
  (`memory <id> of the <archive> archive removed by <user id> at <time>`). The map's detail panel offers the same removal when the map exists.
- **Who can open it.** Any signed-in person of the head, with no capability gate. The memory server is mounted on
  the `chat` voice for everyone who can talk to it, so a person who could ask for what is remembered can read it
  here. A head with memory and several unrelated people would need a gate on the route, in front of `listMemoryItems`.
- **What it reads (Hindsight, GET only).** `memories/list` with `type` (the item's `fact_type`: `world`,
  `experience`, `observation`), `q`, `limit`, `offset`; four more with `limit=0` for the counts of the filter
  chips under the same search; `stats` for `pending_operations`, which draws the "still retaining" note; and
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
  change found it; the chip stays for a bank that does return one). One column at every width, 24 a page, a "show more" button.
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

## The Maintenance tab and the memory switch

- **The tab.** The page's third tab (`MaintenanceTab.tsx`, `?view=maintenance`, the address that opens it directly) carries the number of open questions. It shows, in this order: the questions (`QuestionCard`), what was settled without the person this week with an undo per item (`SettledRow`: the cleanup's own settlements and the corrections a voice recorded, told apart by `source`), and the cleanup (`CleanupPanel`: last and next run, the schedule read only with where an administrator sets it, Clean now). The person's cleanup panel no longer sits in Settings, Memory. The group archive has the tab for administrators only and no Clean now (the schedule cleans it).
- **The questions.** `GET /api/memory-browser/questions?archive=mine|group&offset&limit` (25 a page, 50 at most) answers `{ open, openCount, nextOffset, settled, settledCount, since }` from the memory gate (`/conflicts/<bank>`, `docs/servers/hindsight.md`, "The conflict records"): each question has both memories (`a` recorded first, with text, date and tags), its class, the model's reason, its priority (0 changes how voices act, 1 money and dates, 2 the rest, the order of the list) and `proposedRewrite` when the step proposed one. `POST /questions/:id/answer` takes `{ answer: { kind: keep_a | keep_b | both | own | later, text?, applyRewrite? } }` (a rewrite is applied only with `applyRewrite: true`, which the page sends only on the person's yes), `POST /questions/:id/undo` puts back what the cleanup invalidated by itself. The answer invalidates the memory that lost (never deletes it) and stores the confirmed one. Who answers is the session's user (`by`, the head sets it) and the bank is the session's, or, for `archive=group`, the group archive's, which only an administrator (`mayRemoveFrom`, the rule that decides who may remove from it) may reach: anyone else gets 403 `MEMORY_QUESTIONS_FORBIDDEN` and no call to the gate. Codes, never the gate's words: `INVALID_MEMORY_QUESTION` 400, `INVALID_MEMORY_ANSWER` 400, `QUESTION_NOT_FOUND` 404, `QUESTION_CLOSED` 409, `MEMORY_QUESTIONS_NOT_CONFIGURED` 404 (no gate, so no tab), `MEMORY_UNAVAILABLE` 502.
- **The memory switch.** `GET` and `PUT /api/memory-browser/pause` (`{ paused: boolean }`) read and set the person's own switch at the gate (`/pause/<bank>`). Off, the gate answers every call of that person's archive, from a head voice or a memory key, with a "memory is paused" result and forwards nothing: an MCP tool call gets a normal result (`{"status":"paused","message":...}`) a voice can relay, a REST call a 423. It needs no restart and no administrator page and is not the installation's `features.memory`. `MemoryPause.tsx` draws it above the tabs, on every tab, and not at all where there is no gate.
- **Tests.** `services/__tests__/memoryQuestions.spec.js` (a fake gate: the bank and the person are the session's, the group is an administrator's, a malformed answer never reaches the gate), the new describe of `routes/__tests__/memoryBrowser.spec.js`, and `MemoryBrowser/__tests__` (the tab and its count in both languages, both memories with dates and tags, every answer, a rewrite only on a yes, the undo, the switch).

## Memory keys and the remote memory path

A person's own coding tools (Claude Code, Codex or another), on this machine or another, reach that person's own Hindsight archive through the head's origin with a per-person **memory key** (`mk_` and 64 lowercase hex), with no new port. The memory gate (`src/services/memory-gate/gate.mjs`, outside the fork) is the only thing that holds and checks keys; the head manages them on the person's behalf and relays bytes.

- Five `GET` routes under `/api/memory-browser/map` (`services/memoryMap.js`), each on the signed-in person's own bank (never a parameter, an allowlisted query): `themes` (the memory gate's catalogue, `TENANT_MEMORY_GATE_URL` and `MEMORY_GATE_KEY`, `/themes/<bank>`), `themes/:id/entities` (the theme's entities from Hindsight's `/entities`, its links from `/entities/graph`, the theme of each from the gate's `/members`), `entities/:id/memories` (`/memories/list?entity_id=`), `memories/:id` (the memory, its entities and the memories that share them) and `search`. A level never sends more than 240 nodes and 600 links; an entity named by more memories than the biggest theme holds (the person's own name) is a hub and is left out everywhere. Entities are read whole once (13 pages on the owner's archive) and kept five minutes, the first read starting when the themes are asked for. Time windows cut memories exactly and entities and themes by the days they were first and last named (Hindsight keeps no count per day). The client draws one canvas on demand (`components/MemoryMap`): wheel, pinch, keys and buttons zoom, arrows walk node to node, and every level is also a list (`MapList`), which is the phone's page.
- **Management** (`routes/memoryBrowser.js`, `services/memoryKeys.js`, behind `requireSection('memory')`, `Cache-Control: no-store`): `GET /api/memory-browser/keys` answers `{ keys, bank, remotePath: "/api/memory/remote" }`, `POST` takes `{ name }` and answers 201 `{ key, token, bank, remotePath }` (the only time the token is seen), `DELETE /keys/:id` (id `^[a-f0-9]{8,32}$`, else 400) answers 204. They call the gate's `/keys/<bank>` with `MEMORY_GATE_KEY` at `TENANT_MEMORY_GATE_URL`; the bank is the session's (`bankFor`), never a parameter. Unset variables are 404 `MEMORY_KEYS_NOT_CONFIGURED`, a failing gate 502 `MEMORY_UNAVAILABLE`, the gate's 400, 404 and 409 (20 keys per bank) pass through. Nothing in the head's client calls them: the panel "Connect coding agents" (`MemoryBrowser/KeysPanel.tsx`, next to the cleanup panel, `com_memory_keys_*`) is a link to Connections, Machines, and the keys are listed there as memory-only machines (see "Machines: pairing and the relay").
- **The proxy** (`routes/memoryRemote.js`, mounted at `/api/memory/remote` in `index.js`): relays only `/mcp/<seg>[/]` (normalised to the slash) and `/v1/default/banks/<seg>[/...]`; any other path is 404 and anything but `Authorization: Bearer mk_<64 hex>` is 401, both without contacting the gate, so neither a session nor the head's own gate key can be relayed. No JWT and no session: the key is the credential and the gate checks it, including that the bank is the key's own. Method, query and body pass unchanged; request headers lose hop-by-hop ones, `host`, `cookie`, `x-vera-identity`, `x-memory-tags` and `x-forwarded-*`; the answer's status, headers (minus hop-by-hop) and body are piped, with 300 s to wait for the gate and 502 `MEMORY_UNAVAILABLE` when it does not answer. It uses `node:http`/`node:https`, not `fetch`, so a stream is real.
- **Why before the body parsers**: `express.json` would consume or reject the raw bodies the proxy must pipe, and the compression middleware would buffer an event stream (the MCP transport's SSE) that has to flow event by event. It is mounted ahead of both.
- **Tests**: `routes/__tests__/memoryKeys.spec.js`, `memoryRemote.spec.js` (a real gate on a loopback port, including an SSE answer),
