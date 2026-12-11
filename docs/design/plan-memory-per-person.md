# Memory per person: implementation plan (LOR-638)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** every person has one private memory archive that all their agents read, the installation has one group
archive written only through an approval card, and the 31,000 existing memories move into the owner's archive.

**Architecture:** a small loopback service, the memory gate (`packages/memory/gate.mjs`), stands between every
agent and Hindsight. It holds the real Hindsight key, binds each caller to one bank (the head by its key and the
URL's bank, a dispatched worker by a per-run token), adds the tags the caller's mount declares to every write, and
refuses the destructive tools. The tenant file says which servers are memory (`memory: personal | group`) and which
tags a mount writes (`tags:`), replacing every check keyed on the name `hindsight`. The fork is changed only for the
memory page.

**Tech stack:** Node 22 ESM (`.mjs`, `node:test`), zod (tenant schema), Hindsight 0.9.2 (REST and MCP), the
LibreChat fork (React, TypeScript), Postgres SQL for the migration.

**Spec:** `docs/design/design-memory-per-person.md`. Read it first; this plan does not repeat its reasons.

## Global constraints

- English in code, docs and commits, no em dashes, Conventional Commits with an `area:*` scope (`memory`,
  `tenant`, `dispatch`, `surface`, `docs`), explicit pathspecs.
- The product names no person, box or client: fixtures use the invented tenants (`homebase`, `acme`,
  `examples/tenants/example`).
- The real Hindsight key never reaches the head's model, a worker sandbox, a log or a tool result.
- Nothing writes the group bank without the head's approval card; a worker never mounts the group bank.
- `packages/browser-guard` is untouched (it imports only relative paths).
- Hindsight is pinned to the running image: `ghcr.io/vectorize-io/hindsight:0.9.2` by digest.
- Old banks are never deleted by any task; deleting them is the owner's call after the live migration.

## Review focus

1. A tool call that names another bank, or a worker token used on a bank that is not its run's: refused (403),
   never forwarded. Test in Task 2.
2. A batch JSON-RPC body or `sync_retain` (not only `retain`) still gets the mount's tags. Test in Task 2.
3. A run token after its run ended or expired: refused. Test in Task 2 and Task 5.
4. A `memory: group` server without `gateUnclassified`, or with a write tool in its `readTools`: the tenant fails
   to load. Test in Task 1.
5. The migration run twice, or interrupted: the second run neither duplicates rows nor touches the old banks.
   Test in Task 7.

---

### Task 1: Tenant schema knows memory servers by field, not by name

**Files:**
- Modify: `packages/core/tenant.mjs` (`ServerSchema` ~L467-587, `SERVER_FEATURE` L736-743, `SHARED_SERVICES`
  L1200, `checkAccess` L1201-1226, dispatch `memoryBank` option L1450-1452)
- Modify: `packages/core/memory-bank.mjs`, `packages/core/service-servers.mjs`
- Modify: fixtures `packages/core/tenant.homebase.fixture.yaml` (hindsight L146-149, chat keep L474-484)
- Test: `packages/core/tenant.test.mjs`, `packages/core/memory-bank.test.mjs`, `packages/core/service-servers.test.mjs`

**Interfaces (produces):**
- `ServerSchema` gains `memory: z.enum(["personal","group"]).optional()` and `tags: z.array(TagSchema).default([])`
  where a tag is `^[a-z][a-z0-9-]*:[a-z0-9][a-z0-9._-]*$` (`client:seaview`, `project:initech-automation`).
- `memory-bank.mjs` exports `personalServers(tenant)`, `primaryPersonalServer(tenant)` (the personal server with no
  tags; exactly one when `features.memory`), `groupServer(tenant)` (or null), `groupBank(tenant)`
  (`server.identity`), and keeps `bankFor`, `bankTemplate`, `BANK_PLACEHOLDER`, `userKeyOf` with the same
  signatures, now resolving through `primaryPersonalServer`.
- `isMemoryServer(server)` in `service-servers.mjs`; `serviceGate(server)` returns `{}` for every memory server
  (part of the installation, every role).

- [ ] **Step 1: failing tests** in `tenant.test.mjs`:
  - `a personal memory server must be scope user and mount one bank` (multi-bank `/mcp/` URL refused);
  - `a group memory server is install scope with a fixed bank and asks for every tool it does not list as a read`
    (it must set `gateUnclassified: true` with a `readTools` list; the list may name only Hindsight's read tools:
    `recall`, `reflect`, `list_memories`, `get_memory`, `list_tags`, `list_mental_models`, `get_mental_model`,
    `list_documents`, `get_document`, `list_directives`, `get_bank`, `search_knowledge_base`,
    `get_knowledge_base_tree`, `get_knowledge_page`, `list_operations`, `get_operation`; anything else in
    `readTools` fails the load naming the tool). An unknown future write tool then asks by construction;
  - `tags are allowed only on a memory server`; `at most one group server`; `exactly one untagged personal server`;
  - `scope user is accepted on any personal memory server whatever its name` (replaces the name check);
  - `a memory server is gated by features.memory` (replaces `SERVER_FEATURE.hindsight`).
  - In `service-servers.test.mjs`, replace the assertion "memory stays a connector a role may leave out" with
    `every memory server is part of the installation`: `serviceGate({ memory: "personal" })` deep-equals `{}`.
- [ ] **Step 2:** run `node --test packages/core/tenant.test.mjs packages/core/service-servers.test.mjs`; the new
  cases fail.
- [ ] **Step 3:** implement. Remove the dispatch `memoryBank` option (a worker's bank is its person's now) and every
  `name === "hindsight"` check in `packages/core`. Update the homebase fixture: `hindsight` becomes
  `memory: personal`, `scope: user`, URL `http://127.0.0.1:8333/mcp/homebase/` (the gate, Task 2), plus a
  `team-memory` group server (`/mcp/team-homebase/`) with `gateUnclassified` and `readTools`, mounted by `chat`. Its keep lists drop
  `list_banks`. Grep the whole repo (`packages`, `deploy`, `docs`) for `"hindsight"` used as an identifier and
  move each to the field.
- [ ] **Step 4:** `pnpm run check` passes (syntax plus the unit suite).
- [ ] **Step 5:** commit `feat(tenant): memory servers are declared by role, with the tags their writes carry`.

### Task 2: The memory gate

**Files:**
- Create: `packages/memory/gate.mjs`, `packages/memory/gate.test.mjs`, `packages/memory/run-tokens.mjs`
- Create: `deploy/systemd/assistant-memory-gate.service.tmpl`
- Modify: `packages/install/service-spec.mjs` (+ its test's table), `packages/cli/lib/render.mjs` (unit and
  credential), `packages/memory/docker-compose.yml` (pin), `packages/memory/package.json`

**Interfaces (produces):**
- `startGate({ port, hindsightUrl, hindsightKey, headKey, runsDir, now? }) -> Promise<{ close(), port }>`.
- `run-tokens.mjs`: `issueRunToken({ runsDir, runId, bank, tags, ttlMs }) -> string` (writes
  `<runsDir>/<sha256(token)>.json` mode 0600 with `{ runId, bank, tags, expiresAt }`),
  `revokeRunTokens({ runsDir, runId })`, `lookupRunToken({ runsDir, token, now }) -> { bank, tags } | null`.
- Head mounts call `POST /mcp/<bank>/` with `Authorization: Bearer <headKey>` and `X-Memory-Tags: a,b`.
- Workers call `/mcp/<bank>/` (MCP) or `/v1/default/banks/<bank>/...` (REST, for omp) with a run token.
- Port 8333 (8331 is the subscription proxy; add 8333 to whatever list of loopback ports the tenant check keeps).

- [ ] **Step 1: failing tests** in `gate.test.mjs` against a fake Hindsight on an ephemeral port:
  - `the head key reaches the bank in the URL and the forwarded request carries the real key, never the head key`;
  - `a retain call gets the X-Memory-Tags tags unioned into its tags` (also `sync_retain`, and inside a JSON-RPC
    batch);
  - `a run token reaches only its own bank` (other bank: 403, nothing forwarded) and `its tags come from the
    token, an X-Memory-Tags header is ignored`;
  - `delete_bank, clear_memories and update_bank are refused` (MCP), `DELETE /v1/default/banks/<bank>` refused
    (REST);
  - `REST retain (POST .../memories) gets the run's tags on every item`;
  - `an expired or revoked run token is 401`; `no key at all is 401`;
  - `an SSE response streams through unchanged` (the fake answers `text/event-stream`).
- [ ] **Step 2:** run `node --test packages/memory/gate.test.mjs`; fails.
- [ ] **Step 3:** implement with `node:http` only (no new dependency). Forward headers except `authorization`,
  `x-memory-tags`, `host`; pipe the response body. Parse only request bodies of `POST`.
- [ ] **Step 4:** unit and compose service: the unit template and `service-spec.mjs` entry agree (the existing
  test fails otherwise); the real key comes from the tenant credential `hindsight.token` (file, never argv), the
  head key from a new credential `memory-gate.key` the render creates if missing, written into `secrets.env` as
  `MEMORY_GATE_KEY`. Pin `packages/memory/docker-compose.yml` to the digest of the running image
  (`docker inspect hindsight --format '{{index .RepoDigests 0}}'`).
- [ ] **Step 5:** tests pass; `pnpm run check` passes.
- [ ] **Step 6:** commit `feat(memory): a gate that binds each caller to one bank and tags its writes`.

### Task 3: Render the memory mounts through the gate

**Files:**
- Modify: `packages/core/render-librechat.mjs` (`buildServerEntry` L151-241, `perUserBankUrl` L137-148),
  `packages/core/render-env.mjs` (`memoryBank` ~L54-77, `renderSecrets` ~L470-485)
- Test: `packages/core/render-librechat.test.mjs`, `packages/core/render-env.test.mjs`

**Interfaces:**
- Consumes Task 1's `personalServers`, `groupServer`, `groupBank`; Task 2's `MEMORY_GATE_KEY`.
- Produces env `TENANT_MEMORY_URL` (personal, with the placeholder) and `TENANT_GROUP_MEMORY_URL` (fixed), both
  REST bank URLs on Hindsight itself for the page, key `TENANT_MEMORY_API_KEY` unchanged.

- [ ] **Step 1: failing tests:** a memory server renders `Authorization: Bearer ${MEMORY_GATE_KEY}` and, when
  it has tags, `X-Memory-Tags: client:acme`; a personal server's URL carries the bank placeholder; the group
  server renders through the unclassified gate (`buildUnclassifiedGate`): its reads in the allow list, every other
  tool asking with a reason that says the memory is shared with everyone;
  `TENANT_GROUP_MEMORY_URL` is written only when a group server exists.
- [ ] **Step 2-4:** fail, implement, pass (`node --test packages/core/render-*.test.mjs`).
- [ ] **Step 5:** commit `feat(memory): mount personal and group memory through the gate`.

### Task 4: The memory page shows both archives (UI gate first)

**Files:**
- Modify: `docs/design/brief-memory-browser.md` (a dated section for the group archive and tags)
- Modify: `apps/librechat/api/server/services/memoryBrowser.js` (`memoryTarget` L39-48, `listMemoryItems` L226),
  `apps/librechat/api/server/routes/memoryBrowser.js` (L62), `apps/librechat/client/src/components/MemoryBrowser/*`,
  the fork's `en` and `it` locale files (keys next to `com_memory_navigation`)
- Test: the existing memoryBrowser service spec and a client spec beside `MemoryBrowserView.tsx`

- [ ] **Step 1:** update the brief and publish a mockup artifact (two tabs "Mia"/"Del gruppo", tag chips,
  provenance line saying "del gruppo"); **stop until the owner approves it**.
- [ ] **Step 2: failing tests:** `GET /items?archive=group` reads `TENANT_GROUP_MEMORY_URL` and 404s
  `MEMORY_NOT_CONFIGURED` without it; `archive` other than `mine|group` is 400; `tags=client:seaview` is passed as
  Hindsight's tag filter with `tags_match=any`; the service still issues only `GET`.
- [ ] **Step 3:** implement route, service, view; every string a locale key in `en` and `it`.
- [ ] **Step 4:** fork specs pass (`node deploy/fork/gate.mjs pr`); render the page at 390 px light and dark with
  `uishot` and attach the sheet.
- [ ] **Step 5:** commit `feat(surface): the memory page shows my archive and the group's, filtered by tag`.

### Task 5: A dispatched worker reaches its person's archive through the gate

**Files:**
- Modify: `packages/dispatch-mcp/dispatch.mjs` (MCP composition L1214-1233, `memorySection` L1054, reap path),
  `packages/dispatch-mcp/memory-section.mjs`, `packages/harness-local/agent-sandbox.mjs` (`stageOmpHome` L100,
  call at L359), `packages/dispatch-mcp/reap.mjs`
- Test: `packages/dispatch-mcp/dispatch.test.mjs` (or the closest existing file), `packages/harness-local/agent-sandbox.test.mjs`

**Interfaces:**
- Consumes Task 2's `issueRunToken`, `revokeRunTokens`; Task 1's `bankFor(tenant, { userId, isOwner })`.
- `stageOmpHome({ scratchHome, env, home, memory })` where `memory = { url, token, bank } | null`: the staged
  `config.yml` gets `hindsight.apiUrl = url`, `hindsight.apiToken = token`, `hindsight.bankId = bank`,
  `hindsight.scoping = "global"`, and no other key of the box's `hindsight` block survives.

- [ ] **Step 1: failing tests:** a run's worker gets a `memory` MCP entry pointing at the gate with a run token and
  never the real key (non-omp harness); an omp run's staged config holds the run token and the person's bank and
  does not contain the box's `apiToken`; the run token carries `project:<repo>` for issue and repo runs and no
  project tag for a research run; reaping a run revokes its tokens; a run dispatched by a non-owner gets
  `<identity>-<user key>`.
- [ ] **Step 2-4:** fail, implement, pass. The memory section of the worker prompt says the archive is the
  person's and that a fact for the group goes in the final message, never written.
- [ ] **Step 5:** commit `feat(dispatch): a worker remembers in its person's archive through a run token`.

### Task 6: Teach the agents the two archives

**Files:**
- Modify: `skills/shared/using-long-term-memory/SKILL.md`, `skills/worker/` memory notes if any,
  `examples/tenants/example/prompts/memory.md`, `docs/servers/hindsight.md`, `docs/servers/dispatch.md`
  (memory key paragraph L264-267), `docs/architecture.md` (couplings), `AGENTS.md` ("The memory bank rule"),
  `docs/design/DECISIONS.md` (one row, with the accepted risk)
- Test: `pnpm run check` (runs `packages/skills/lint-trees.mjs`)

- [ ] **Step 1:** the skill says: your archive is one bank and needs no `bank_id`; the group archive is the
  `team-memory` tools; propose a group memory only for shared work, never for a fact about the person, and the
  card is the only yes; present a recalled group memory as the group's.
- [ ] **Step 2:** the docs say what the design says, including the accepted risk in its own paragraph.
- [ ] **Step 3:** `pnpm run check` passes; commit `docs(memory): one archive per person, a group archive behind a card`.

### Task 7: The migration script, proved on a copy

**Files:**
- Create: `packages/memory/merge-banks.mjs`, `packages/memory/merge-banks.sql` (or SQL built in the script),
  `packages/memory/merge-banks.test.mjs`, `packages/memory/merge-map.example.json`

**Interfaces:**
- `node packages/memory/merge-banks.mjs --db <postgres url> --map <map.json> --target lorenzo [--dry-run]`
  where the map is `{ "<old bank>": ["client:seaview", "project:seaview"], ... }` plus `"renameTags":
  { "cliente:seaview": "client:seaview" }`. It copies, never moves: new ids, foreign keys remapped, entities merged
  by `(target bank, canonical name)`, in one transaction, and records each source bank it finished in a
  `merge_banks_log` table so a second run skips it.

- [ ] **Step 1:** read the live schema (`\d` of every table with `bank_id`, constraints and indexes) from the
  running 0.9.2 into `packages/memory/schema-0.9.2.txt` so the script is written against facts.
- [ ] **Step 2: failing test** against a throwaway Postgres with that schema and a seeded pair of banks (needs
  `pgvector`; use the Hindsight image itself as the database, started by the test and removed after): counts per
  table equal the sums; every `memory_links`, `source_memory_ids`, `chunk_id`, `document_id` resolves inside the
  target; source banks unchanged; a second run changes nothing.
- [ ] **Step 3:** implement; pass.
- [ ] **Step 4:** on a restored copy of the live dump (`pg_dump` from the running container into a throwaway
  Hindsight container on another port), run with the confirmed map (design, "Migration"), then run ten recalls
  chosen beforehand (two per big bank) against old and new and compare the top five; save the comparison under
  `~/.cache/tmp/memory-migration/`.
- [ ] **Step 5:** commit `feat(memory): merge banks into one archive with their tags, copy-only and resumable`.

### Task 8: Tenants, deploy and the live migration (operator steps)

Not code in this repository: the tenants repo, the box and omp's own settings.

- [ ] fiorelorenzo `tenant.yaml`: `hindsight` → `memory: personal`, `scope: user`, gate URL; one tagged personal
  server per client voice (`client:seaview`, `client:vortex`, `client:initech`, `client:harbor` as the voices
  exist), mounted by that voice only; `team-memory` group server mounted by every voice; keep and eager lists;
  `assistant sync --tenant fiorelorenzo` (no `--write`) under every ceiling first. seaview `tenant.yaml` the same
  shape, not deployed.
- [ ] PR with Tasks 1-7, CI green, merge; `deploy/fork/base-image.mjs` (Task 4 touches the fork), overlay build,
  `assistant up --tenant fiorelorenzo`, restart the host services, doctor all green.
- [ ] Live migration: stop writers, dump, run Task 7 on the live database, compare the ten recalls, switch omp's
  own setting (`hindsight.bankId: lorenzo`, `hindsight.scoping: per-project-tagged`; the owner approved it), turn
  writers on.
- [ ] Live checks: a client voice recalls a Seaview fact and a personal one; a group write shows the card and a
  decline stores nothing; a dispatched research run's worker recalls from `lorenzo` and its config has no real key;
  the memory page shows both archives on desktop and on the phone.
- [ ] The always-on rule ("a client's facts stay in that client's bank") changes through
  the owner's rule-apply script.
- [ ] Linear: LOR-638 body updated to the new "Done when", comment with the evidence. Old banks stay until the
  owner confirms.
