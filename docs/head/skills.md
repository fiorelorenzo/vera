# Skills in the head

How the head loads and shows skills. A skill is a directory with a `SKILL.md`; the head reads the product's skills, the team's, each person's own library and the learned ones, hot-reloads them when files change, and shows everything that reaches the signed-in person on the Skills page. What skills are, who writes them and how they reach a person's machines is in `docs/skills.md`; this page is the head's side, with the lines an upstream merge must keep.

## The deployment-skills hot reload

LibreChat loads "deployment skills" (a directory of `<name>/SKILL.md`, `DEPLOYMENT_SKILLS_DIR`) once
at startup. The self-learning loop (`docs/skills.md`) rewrites that directory all day, and a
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
never freeze the catalog or shadow a product skill (`docs/skills.md`, "The product's own skills").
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

### Each person's library

The head reads each person's library (`docs/skills.md`, "Each person's library") for that person only. `DEPLOYMENT_SKILLS_PEOPLE_DIR`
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

The head's Skills page lists everything that reaches the signed-in person (the product's skills, the team's, their own, their agents', the ones learned from chats, external ones), says where each comes from and where it arrives, and holds the always-on rules and the agents' proposals as a pinned entry at the top (`docs/skills.md`, "Each person's library"). Everything below is `TENANT-ONLY`, under `client/src/components/Skills/library/` and `api/server/routes/tenantLibrary.js`.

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
