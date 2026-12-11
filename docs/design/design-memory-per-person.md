# Design: one memory archive per person, plus a group archive (LOR-638)

Written 2026-10-27 from a conversation with the owner. Lines marked *my call* were not discussed and are the
author's; everything else is the owner's answer.

## Why

Memory today is split along lines nobody chose on purpose: 21 Hindsight banks on the box, most of them named
after a repository or a client by the coding agent that happened to write them, and a client voice of the chat
holds no memory at all because the only memory mount is multi-bank by argument and would let it read the
owner's bank. The owner wants the opposite: **what the assistant knows about him is one archive, and every
agent that works for him reads all of it**. Telling clients, projects and roles apart is a matter of metadata,
not of walls. Next to each person's archive there is one archive the people of an installation share, and
nothing reaches it without a person saying yes.

## Goals

1. **One archive per person.** Each person of an installation has exactly one private archive. The owner's is
   the existing bank `lorenzo` (the memory server's `identity`), anyone else's is `<identity>-<user key>`
   (`packages/core/memory-bank.mjs`, unchanged).
2. **Every agent working for a person reads all of that person's archive**: the chat voice, every client voice
   (Seaview, Vortex and the others, which today have no memory), and every coding agent, whether dispatched by
   the assistant or started on the box by hand.
3. **One group archive per installation**, readable by every person and every voice of that installation
   (dispatched coding agents do not mount it; see "Coding agents").
4. **Nothing enters the group archive without the person's explicit yes, every time.** An agent may propose
   sharing a memory when it looks like something the group should know; the person always accepts or refuses.
5. **No agent can confuse the two.** Personal and group are two banks behind two differently named tools; a
   memory read back always says which archive it came from.
6. **Metadata, not walls.** A memory carries generic tags (`client:<x>`, `project:<x>`, `role:<x>`), set from
   where it was made, usable to filter a recall ("what do I know about Seaview") and in the memory page, never
   used to hide anything from an agent of the same person.
7. **The existing banks are migrated** into the owner's archive with their tags, with nothing lost, and the old
   banks are deleted only after the owner confirms.

## Non-goals and anti-goals

- No per-client walls inside a person's archive (the owner's answer: a client voice reads everything).
- No automatic writes to the group archive, and no "probably fine" heuristic that skips the yes.
- No sharing across installations: the Seaview installation's group archive is not the devbox's.
- No new memory engine: Hindsight stays; this is how banks are mounted, written and migrated.
- **Failure even if it works:** a personal fact that lands in the group archive without a yes, or an agent that
  reports a group memory as the person's own (or the reverse).

## Accepted risk (the owner's call, 2026-10-27)

Client voices and coding agents read the whole personal archive. Both read untrusted text (mail, web pages,
other people's code), so a prompt injection can make one of them repeat or send out what it recalls. The
owner accepted this in exchange for every agent having the full context. A Vortex voice can likewise recall a
Seaview fact; since every voice talks only to the owner, that is the same exposure. Write this down in
`docs/servers/memory.md` (or the doc that describes the memory mounts) and in the tenant's comments where the
old isolation was argued, so nobody "fixes" it back without asking.

## How it is mounted

Two memory servers in a tenant, replacing today's single multi-bank `hindsight` mount:

| Server | Bank | URL shape | Who mounts it |
|---|---|---|---|
| `hindsight` (name kept, *my call*: `memory-bank.mjs`, `checkAccess` and the `/memory` page already key on it) | the signed-in person's own | single bank, `scope: user` (`/mcp/<bank>/`, the head fills the bank per user) | every voice |
| `team-memory` | the installation's group bank (`<tenant id>-team`, *my call* on the name) | single bank, fixed | every voice |

- **Memory is part of the installation, not a connector a role toggles** (*my call*). Today a role may leave the
  memory connector out, and no role but the owner's names it because of the `bank_id` hole; once both mounts
  are single-bank, every person gets their own archive and the group's. `checkAccess`, `memory-bank.mjs` and
  the memory page learn the second server by its role (a new `kind: group` on the server, or an equivalent the
  builder picks), never by position in the list.

- **The multi-bank `/mcp/` mount goes away.** It is what took `bank_id` as an argument; without it no tool can
  name another bank, which is also what makes the memory grantable to roles other than the owner's (today the
  tenant forbids that, and LOR-638's own comments say why).
- **Writing to the group** is a separate tool on `team-memory` (its `retain`, and its edit and invalidate
  tools). Those tools are in the head's `approval.ask` through `writeTools`, so every call shows LibreChat's
  approval card with the text that would be stored, and runs only on the person's tap. Writing in the chat
  ("sì, condividilo") never approves; only the card does, the same rule as the browser gate.
- **Reading** uses `memory`'s `recall`/`reflect` and `team-memory`'s; the tool name already says the source,
  and the product skill that teaches memory use (`skills/shared`) says to present a group memory as the
  group's and a personal one as the person's. *My call:* each voice's eager set keeps the personal `recall` and
  `retain`; the group tools sit behind `tool_search` unless a ceiling allows them.
- **When to propose sharing** is taught in the same skill: a fact about the group's shared work (a convention,
  a decision, a contact everyone needs) is proposed with the card; a fact about the person (preferences,
  personal accounts, clients' private material) is never proposed.

## Coding agents

Today a dispatched worker has no memory mount of its own: an omp worker inherits the box's `~/.omp/agent/config.yml`
(`packages/harness-local/agent-sandbox.mjs`, `stageOmpHome`), memory key included, and Claude Code, Codex and Gemini
workers have no memory at all. That key reaches every bank, so with several people a worker dispatched by one of
them could read another's archive. So (*my call*, needed for goal 1 to hold with more than one person):

- **The Hindsight key never enters a worker's sandbox.** A worker reaches memory through a loopback endpoint
  the dispatch service serves, bound to the run: it forwards only to the bank of the person who dispatched the
  run, with a per-run token, and holds the real key itself (the head's pattern for the memory page). omp's
  staged `config.yml` gets that endpoint and token in place of the real ones and `hindsight.bankId` of that
  person's bank; the other harnesses get the same endpoint as an MCP server. Whether that endpoint is a
  new small proxy or the dispatch MCP server growing a route is the builder's call.
- **A worker reads and writes the person's archive and does not touch the group's** (*my call*: a worker
  runs with nobody in front of an approval card, and omp's backend holds one bank). A fact it thinks the group
  should know goes in its final message, and the chat voice proposes it with the card when the person reads it.
- **Started on the box by hand** (omp, the owner's own sessions): omp's Hindsight backend points at the same
  bank `lorenzo` (`hindsight.bankId: lorenzo`). This is the owner's harness configuration, outside the product;
  see the open question below on its scoping mode. The same-uid limit stays as everywhere on this box: a
  process running as the owner's user can read the real key.
- **Tags from the repo**: a coding agent's memories carry `project:<repo>` (omp already does this in
  `per-project-tagged` mode; the run-bound endpoint adds it for a dispatched worker of any harness).
- **Group writes by anyone** go through the card, and every person of the installation may propose one and
  edit or invalidate a group memory the same way (*my call*); an administrator sees who wrote each one on the
  memory page.

## Metadata

- Tag keys are generic and few: `client:<slug>`, `project:<slug>`, `role:<slug>`. Free-form tags the agents
  already write (`preference`, `lesson`, `tracker:jira`) stay as they are; the migration also folds the one
  Italian key already in use, `cliente:`, into `client:`.
- **Set from where the memory was made, in code, not by asking the model**: a client voice's writes carry that
  voice's `client:` tag, a dispatched worker's carry `project:<repo>`, an omp session's carry
  `project:<repo>`. The model may add tags; it cannot remove the automatic one. Where the head sits in the call
  path (the fork's MCP call) is where the voice's tag is added (*my call* on the place; the builder may find
  a better one, but it must not be a prompt instruction).
- **Recall reads everything**: no tag filter by default. A filter is applied only when the agent asks for one
  (a recall "about Seaview"), and with `tags_match: any` so untagged memories are never silently dropped
  from a filtered answer unless the agent asked for a strict match.

## The memory page

The existing read-only page (`/memory`, LOR-575, `brief-memory-browser.md`) gains the group archive and the
tags. *My call, to confirm on a render before it ships:* two tabs, "Mia" and "Del gruppo", each the same list of
cards as today, plus a row of tag chips (client, project, role) to filter. A card from the group archive says
so in its provenance line. The page stays read-only; deleting or moving a memory stays a chat action. This is
a structural change to an existing surface, so its brief section is updated and shown to the owner before
markup (`ui-brief-first`).

## Migration

What exists (measured 2026-10-27, `memory_units` per bank): `seaview-gruppo-seaview` 7,955,
`harbor-group` 5,981, `omp-brainstorm` 5,515, `omp-assistant` 4,108, `omp-sazio` 2,800,
`omp-initech-automation` 2,021, `omp-pitchbox` 1,570, `omp-harbor` 739, `omp-mastro` 146,
`omp-harbor-old` 105, `omp-crmapp` 87, `lorenzo` 37, and nine empty `omp-*` banks. About 31,000 memories, all
of them the owner's own work.

Tag mapping, confirmed by the owner on 2026-10-27 (Initech is a client; Harbor is a client that was renamed
and its old name no longer exists, so every bank of either name becomes Harbor; the personal projects share the one
archive, told apart by their `project:` tag):

| Old bank | Tags added in `lorenzo` |
|---|---|
| `seaview-gruppo-seaview` | `client:seaview`, `project:seaview` |
| `harbor-group` | `client:harbor` (keeps its existing `project:harbor`) |
| `omp-harbor-old`, `omp-harbor` | `client:harbor`, `project:harbor` |
| `omp-initech-automation` | `client:initech`, `project:initech-automation` |
| `omp-assistant`, `omp-brainstorm`, `omp-sazio`, `omp-pitchbox`, `omp-mastro`, `omp-crmapp` | `project:<name>` |
| `lorenzo` | unchanged, `cliente:seaview` becomes `client:seaview` |
| the nine empty `omp-*` banks | none, deleted with the others |

Every migrated memory keeps a `project:` tag because an omp session started by hand in `per-project-tagged`
mode recalls only its own `project:<label>` plus untagged memories: a memory tagged `client:seaview` alone would
vanish from every omp session. The label is what omp derives from the checkout the old bank was written from
(the primary checkout root's basename, lowercased); the builder checks each against `~/.omp/agent/sessions` and
corrects the table where the folder was not what the bank name suggests. A memory written from a group folder
(`~/projects/Seaview`) is recalled by an omp session in that folder, not by one inside a single repo under it:
that is the limit of the mode the owner chose, and a voice or a dispatched worker still reads it.

How:

1. Pin the Hindsight image to the version running now (0.9.2, `packages/memory/docker-compose.yml` says
   `latest`), since the script is written against that schema. Stop every writer (the memory mounts' services,
   omp sessions' auto-retain) for the duration.
2. Dump Hindsight's Postgres (`pg_dump` of the bundled instance) and restore it into a throwaway instance.
3. On the copy, copy each old bank's rows into `lorenzo` (memory units, documents, chunks, entities, links,
   observations), adding the tags above. Hindsight has no bank-to-bank copy and its `/export`/`/import` skip
   memories, and `POST /memories` re-extracts (lossy), so this is SQL on the schema; entities with the same
   name in two banks are merged, and every foreign key (`memory_links`, `source_memory_ids`, `chunk_id`,
   `document_id`) is remapped. The old banks stay intact.
4. Verify on the copy: row counts per table equal the sum of the sources; every link resolves; ten recalls
   chosen beforehand (two per big bank) return the same top results from `lorenzo` with the tag filter as
   from the old bank; Hindsight starts and its consolidation runs without errors.
5. Apply the same script to the live instance, switch the mounts and omp's `bankId`, run the same recalls.
6. The old banks stay, unmounted, until the owner confirms; then they are deleted.

The installation's group bank starts empty. The Seaview installation (not deployed) gets the same shape when it
is.

## Rules outside this repository that change

The always-on rules and the memory skill say "a client's facts stay in that client's bank" and describe one bank
per repo. Those lines change to "one archive per person, tags for clients and projects, the group archive only
with a yes". The always-on file changes through `bin/agent-rule-apply.sh`, the skill
(`using-long-term-memory`, in this repo's `skills/shared`) through its lint, both after this design is approved.

## The owner's answers on omp (2026-10-27)

omp's Hindsight backend has three modes: `global` reads everything but writes untagged, `per-project-tagged`
writes `project:<repo>` but recalls only that project's memories plus untagged ones, and `per-project` is
today's bank per repo. **omp sessions started by hand use `per-project-tagged` with `hindsight.bankId: lorenzo`**
(the owner's choice). A dispatched worker's staged config uses `global` on its person's bank instead, and the
run-bound endpoint adds the `project:<repo>` tag to its writes, so a worker both reads everything and tags what
it writes.

## Left to the builder

The exact SQL and its order, how the fork adds a voice's tag to a write, the eager budget of the group tools per
voice, the test plan (two people, two archives, one group, a refused card), and the page's markup once its brief
is approved.
