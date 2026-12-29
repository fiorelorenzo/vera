# The start of a chat

## The voices' faces

All `TENANT-ONLY`. A voice may wear a face: a flat cartoon character drawn and moved in code (27 women, 12 men, 24 creatures and things), in one drawing style for the installation (`flat`, `ink`, `mini`, `line`, `duo`), with a colour, an accessory and glasses of its own.

**What the head is told.** The tenant file renders one variable, `TENANT_FACE` (`{ default, palette, words?, style?, looks? }`, `features.face`, on by default; `docs/self-host/tenants.md`). `looks` is `{ <voice id>: { character, color?, accessory?, glasses? } }`, the voice id being the `name` of its model spec; `words` are the tenant's lines for the working row. `api/server/services/tenantFace.js` parses it once per value and `/api/config` carries it as `face` to a signed-in person only, `looks` cut to the voices that person may use (a guest's holds the main voice alone); without it there is no face. A style or a look that is not well formed is left out and the rest kept. The head draws only the ids of `client/src/components/Face/ids.js`: an unknown character leaves the voice its picture, and the root voice (the one a new chat opens on, or a tenant's only one) always has a face, the bob unless its own look names a woman. An installation that renders no `looks` and no `style` gives the root voice the bob, drawn `flat`. The person's switch (`store.showFace`, per device) turns every face back into the pictures.

Where the installation runs a Settings service, `style` and `looks` in the startup config are the ones that service reads from the configuration now (`GET /v1/face`, asked at most every 5 seconds and again after a change through the head), so a face chosen in Settings shows without a restart. When the service does not answer, the last answer is served; `TENANT_FACE` is the fallback when there is no such service or it has not answered yet. The page does not wait for the answer to a Save that changes a face or the style: every surface draws it from the press (`Face/pending.ts`, `TenantSettings/voices/pendingFace.ts`), over whatever it reads from the head meanwhile; once accepted it is written into what the page holds, and a refusal takes it away. The first agent keeps the parts the person chose over it (`face.own`). `looks` holds the voices the signed-in person may use and no other (a guest's holds the main voice alone). A picture that change drew again reaches the picker and new messages the same way: the config answer and the request that starts a message take each voice agent's current avatar as its `iconURL` ([servers/settings.md](../servers/settings.md), "A voice's face").

**Where it is drawn.** `VoiceAvatar` stands wherever a voice's avatar is drawn (the picker, the header, the sidebar rows, messages, favorites, agent chips, the new chat) and is the face when the voice has a look, else what the surface drew before. A voice is recognised by its spec's name, its agent or its avatar's address. An answer of a voice with a face is indented beside it, the newest and the older ones alike so nothing shifts: the face is 54 px in its own column, 44 px on a phone (`MessageRow`). Only two faces move: the empty page's (160 px, 128 on a phone, 80 there while rows wait) and the newest answer's in the open chat, and the answer's only once something happened in front of it (a chat just opened is still). Every other face is still; a running chat's row is still in the pose of waiting or of work.

**The turn.** On the empty page the face greets once (`hello`, 2.6 s), then keeps the device's hours (`morning` from 5 to 11, `night` from 23 to 5, else `idle`), reads while the person writes and reacts to a tap. On the first send it flies from the page to the answer's face: the flight is an overlay canvas that carries the same springs, starts from the composer's send without waiting for anything, lands where the answer's face is at that moment, and is skipped under reduced motion. The answer then follows the run (`hooks/Activity`): `Face/faceModel.ts` is the pure rule (thinking thinks, writing the answer talks, a tool makes its gesture, a browser browses, waiting for the person waits, a failed turn is sorry until the next turn starts, `done` shows for 2.2 s when work ends, `listening` while the composer holds a draft; an expression stays at least 900 ms, thinking or plain work hums after 20 s, a rest of 5 minutes falls asleep), and `useFaceExpression` owns its one timer. A working answer with nothing to show yet, for the root voice, says in words what is being done (`Face/LiveFace`'s `WorkingRow`, after `LOADING_LATE_MS`).

**Which tool shows which gesture** (`Face/gesture.ts`, decided in code and never by the model). The head's own tools go by `getToolIconType`, the send tools by `messageKindForTool`, a connector's by its tool's name, then by the connector's name; the first rule that matches wins.

| Gesture | Tools |
| --- | --- |
| `secret` (one eye shut) | `request_secret`, `fill_secret`, and the browser's password request while it waits |
| `asking` (the other voice's face beside it) | `subagent`, `lc_transfer_to_*` |
| `reminder` | schedules, reminders, `watch_*` |
| `sending` | the send, reply and forward tools, once approved and running |
| `writing` | drafts, creating or editing a file, document, issue, comment, page or artifact |
| `remembering` | the memory server's tools, `set_memory`, `delete_memory` |
| `drawing` | image generation and editing |
| `coding` | code execution, the sandbox (`workspace_run`), code searches |
| `travelling` | places, maps, directions, flights, hotels |
| `browsing` | web search and fetch, a browser being driven |
| `calendar` | events, calendars, free and busy |
| `mail` | Gmail and other mail |
| `messages` | Telegram, WhatsApp, Slack and other chats |
| `numbers` | sheets, Stripe, databases, analytics |
| `documents` | Drive, documents, files, pages, issues, contacts, file search |
| `working` | everything else |

A voice the work is handed to shows its face only when it is one of the picker's voices and has a look.

**The rig** (`Face/rig`, a chunk of its own, loaded when the first face mounts; until then a face is a plain disc of the same size). Characters are data (`characters.js`), every pose is a set of numbers on springs, and blinks, gaze, small gestures at rest and the hair's swing go on by themselves. `rig/index.ts` holds the one clock: one `requestAnimationFrame` for every face, none when no face on screen moves or the tab is hidden; a face off screen does no work and is not prepared, and six are prepared per frame; a still face, and every face under `prefers-reduced-motion`, is drawn once per change and not again when it scrolls back into view, and when many are due at once (a grid of them) each frame draws what fits in a few milliseconds and leaves the rest for the next; the theme is the app's own `dark` class; a change of size or pixel ratio is drawn again. Under 34 px the eyes are simpler. The PWA icon and the favicon are not drawn here.

## The first minutes

`TENANT-ONLY`. A new account walks four screens before its first chat (`client/src/components/FirstMinutes`, the route `/welcome/:step?`, outside the app's frame).

**Who.** The account-creation methods (`createUser` and `createUserIfAbsent`, which every sign-up path goes through) write `personalization.firstMinutes: "look"` and `personalization.initiative: false` on an account made while the tenant layer is on. A guest (`guestExpiresAt`) gets neither, and an account made before has no `firstMinutes` and is never touched: there is no migration, so an update shows the screens to nobody. `TENANT_FIRST_MINUTES=false` makes accounts as before (the mock browser suite). The field is on the user document, so a person's export carries it and their erasure removes it.

**State** is the screen the person is at (`look`, `answer`, `tools`, `notify`), absent once they finish or leave. `/api/tenant/first-minutes` (`routes/tenantFirstMinutes.js`): `GET` answers `{ step, ready, admin }`; `PUT { step }` refuses another value (400) and an account that is not in them (409), so nothing opens them again; `DELETE` ends them.

**Where they open.** The app (`routes/Root.tsx`, `useFirstMinutesDue`) sends an account that is still in them from the new chat to `/welcome`, after any terms are accepted. Another address is left alone, so a link to an artifact still opens, and so is a new chat opened with a query (`?prompt=`, `?agent_id=`), which opens as asked. The address names the screen, so a reload stays; without one the record does, so a second device goes on from there. Screens finished on another device end in this tab as soon as it asks: the page clears its own record and lets the person into the chat. Only the first load waits behind a spinner.

**The screens** reuse the person's own settings, saved as they are made: the look and the answers are the sections of `/agents` (`useVeraSave`), without its way back to how she was set up. Leaving or finishing waits, at most four seconds, for what is still being saved and for her face to be read again, so the first chat has both. A screen with nothing to offer is not shown and the count follows: the look with faces off, both her screens where the person may not use the first agent, the accounts where nothing can be connected.

- **Accounts** (`help.ts`, `useHelp.ts`): a row for mail and calendar, messages, work and code, holding only what this person has connected or may connect now, read as the Connections page reads it: the catalog (which the Settings service cuts to their permissions), whether a key is theirs to set, whether the installation hosts Google accounts, what a WhatsApp or Telegram account still needs, and the shared connectors they sign in to. A press opens the wizard of the Connections page on this route (`components/Connections/door.tsx`), which keeps its place in the address.
- **Notifications** are the browser's own answer (`useDeviceReach`); an iPhone or iPad that runs Vera in Safari gets the Home screen steps. Where the installation has the rounds on, the person's switch ("Initiative" below) is offered there.
- **No model.** `canAnswer` (`services/firstMinutes.js`) asks what their first turn would: on a plan, whether an account of theirs works; on a key, whether the endpoint builds with it. Whoever holds `settings.write` gets a screen before the first that leads to Models and accounts, which shows a way back while they are in the first minutes: it has no Skip, and can be left like the others. Anyone else is told in one line.

**Then** the new chat opens at `/c/new?prompt=…` with one of four fixed questions in the composer, not sent (`question.ts`): with a Google account, what arrived today before noon and what is on tomorrow from noon; with work, messages or code connected, what is waiting; else one that needs no account. No model is called.

The first chat after the screens greets by the time of day and the first name (`useFirstChatGreeting`), not with a line that supposes a history.

**Under the first chat** (`Chat/StillMissing.tsx`), a person with no conversations sees only what is missing of an account they may connect and notifications, until they hide it (per device).

## Each person's Vera

`TENANT-ONLY`. The first agent (the spec marked `softDefault`, or the only one) is one for the installation; each person has their own version of it (`api/server/services/tenantVera.js`). Nothing of a person's choice is written into the agent.

**Stored** on the person, `personalization.vera`: `look` (`character`, `color`, `accessory`, `glasses`), `answer` (`length`: `brief` or `full`; `tone`: `warm` or `direct`; `address`: `informal` or `formal`) and `off` (server names). Every part is optional and absent means the installation's. The head writes only ids it knows, and of the characters only the women's. It is part of the user document, so a person's export carries it and their erasure removes it.

**Routes** (`/api/tenant/vera`, the signed-in person alone, refused to a guest; 404 for a person who may not use the first agent): `GET` answers `{ agentId, look: { own, starting } | null, answer, off, services }`, each service `{ name, title, mine }`; `PUT /look` and `PUT /answer` take one field (`null` puts it back), `PUT /tools` takes `{ server, on }`; `DELETE /look` and `DELETE /answer` put a whole part back.

**Effect, from the next message.**

- *Look*: merged over the voice's in the `face` of `/api/config`, for that person alone. Everyone else, a guest and a reader of a shared chat see their own config.
- *How to answer*: `addAnswerNote` appends a fixed instruction built from the three values to the turn's `additional_instructions`, next to the reach note and outside the cached prompt. It says that a request in the chat wins and that it is not about what she writes to others.
- *Services off*: `loadAgentTools` leaves their tools out and `loadToolsForExecution` refuses a call naming one, for the first agent and for her own helpers (the agents of category `helper` in its `subagents.agent_ids`, resolved once a request), so an added conversation or a handoff back to her is narrowed the same way. Any other agent keeps its own tools, on purpose: agents are separate. So a turn of hers that delegates or hands off to an agent holding an off service can still bring what that agent finds into the chat. That agent is not advertised for the off service, though: those servers are dropped from the "other voices" lines of a turn of hers. The reach note names the services turned off, and nothing her role leaves out.
  Also narrowed: a schedule's MCP preflight does not check an off service; `/api/tenant/plan-tracker` refuses one for a plan made in her voice; her own rounds and daily visits read none, and a round that waits drops what came from one at the next check.
  Not narrowed: an MCP App card already shown in a chat can still call its server's tools, since the card's requests name the server and not the agent that showed it.
- The answer note also reaches her in a chat that hands off to her or adds her as a second agent.

The installation's own services (`serviceServers` of `TENANT_ACCESS`: memory, escalation, the workspace, skills, artifacts and the rest) cannot be turned off and are not listed.

**The page** is `/agents` (`client/src/components/MyAgents`), in the rail for everyone but a guest: at the left the agents the person can start a chat with, the first one first under the installation's label for it, at the right her sheet or another agent, each with a button that starts a chat. With the voice picker off only the start voice is listed. On a phone the list is a page and each agent another, and focus goes to the agent's heading and back to its row. A press saves at once; a choice the arrow keys are walking over is saved after half a second of rest, on leaving the group, or as the page is left. A refused change is put back.

## Agents of a person's own

`TENANT-ONLY`. A person's own agents are records of the `personagents` collection: a name, a description, a look (any character, not only the first agent's women), how it answers, instructions, a model and the connectors it may use, each at `read`, `prepare` or `write`. At most one record is a draft, the sheet being filled in; only saved agents are listed. A record is its owner's alone: it is erased and exported with them.

**On.** The render writes `VERA_OWN_AGENTS=true` for the head, with no key of `tenant.yaml`, where going back is safe ([switching it off](#switching-it-off-again)): on a new installation, and where `veractl rollback` would return to 1.0.0-rc.110 or later (`<state>/update/previous/release.json`, `src/install/update/way-back.mjs`). On an installation that came from an older release, or whose record names no version, the line is left out, `veractl doctor` says so (`own-agents`), and the next update turns it on. Without it the routes answer 404; `/api/config` says `ownAgents: true` to a signed-in person who is neither a guest nor only in a team, and without it the pages offer nothing of these agents and ask for none. Of the decision "An agent starts from one sentence said to Vera" ([decisions](../decisions.md)), the sentence, the sheet filled by hand, its [trial](#trying-an-agent), [one builder](#one-builder) and [what becomes of the old one's agents](#agents-made-with-the-old-builder) are built: sharing is not.

**The pages** (`client/src/components/MyAgents`). `/agents` lists the first agent, then the person's own, then the others; an agent that lost a service says so on its row. `/agents/new` asks for [one sentence](#from-one-sentence), `/agents/new?sheet=1` is the new sheet and `/agents/own-<record id>` the sheet of one of theirs: look, name, how it answers, model (the first agent's unless they pick one of theirs), instructions, and one row for each service they reach, off until given a level. A level `GET /options` does not offer is listed in the row's menu, disabled, with why from one table of its reason codes; a code with no words reads as plain "not available". A service whose sign-in expired says it is to be connected again, with the way to Connessioni, and is not called unavailable. The sheet lives in the browser (`sessionStorage`, one entry for each sheet of the tab) until saved: a save writes the draft and publishes it (`POST /draft`, `PUT /draft`, `POST /draft/save`), and each refusal is said by its field; signing out clears it, and words typed for an agent deleted elsewhere go to a new sheet, saved as a new agent. Deleting asks first; duplicating opens a sheet with the copy `POST /draft { from }` names. The composer's picker and mentions list their agents right after the first one, also for a role with the voice picker off, which then offers those and the start voice alone; the picker waits for a second choice; a new chat still starts on the first agent. A chat of a deleted agent has, in the composer's place, the sentence a new turn would be refused with and a new chat with the first agent, and its messages offer only reading, copying, forking and sharing.

### From one sentence

`/agents/new` is Vera's question and one box (`NewAgentStart.tsx`), with a copy of one of their own agents and the sheet by hand a press away. Sending opens the sheet filled, unsaved: nothing is created, and the page keeps it as any new sheet. The words are kept for the tab until the sheet opens, through a refusal and a reload, and leaving the page stops the preparing. The sheet says Vera prepared it, and beside each connector she turned on the person's words that asked for it, until they change it. Where the model asked for "Reads and writes" and code gave less, or left the connector off, for want of a verb that asks to act, the row also says that doing it by itself takes "Reads and writes"; never where the sentence denies a verb that acts. A connector that offers only "Reads and writes" says it too, denial or not, and where reading was all that was asked the line says that reading it takes that level, which includes sending; the model is told to list it all the same, and to write instructions that hold while it is off.

**The call** (`POST /api/tenant/agents/draft { sentence }`, `api/server/services/ownAgentDraft.js`). One completion through `completeForPerson`, with no conversation and never a second, on the person's model for the `agentDraft` job (`models.services.agentDraft`; unset, the strongest model of the chat's provider). The usage ledger reads it as `agent-draft`, "Preparing agents". 30 seconds, 20 a person an hour, one at a time, a sentence of at most 2,000 characters, and none for who already has as many agents as they may. The one at a time and, with no Redis, the hourly count are each head process's own: two heads allow two at once.

**What the model is told**: the sentence; the connectors the person reaches now that offer a level, each by id and name, with its levels and the product's own line on what it is (the catalog's, answered by Settings with the levels; a connector the catalog does not know has no line, and a server's own description is never passed on); the looks and ways of answering by id; the names other agents have. No mail, memory, files, tool names or connector content.

**What code decides** of the JSON it answers: an id the head does not know is dropped; the name is one line of at most 40 characters and no other agent's; instructions are cut at 8,000 and hold nothing invisible or reordering; no model is chosen; a level a connector does not offer is the nearest one below, or off.

**What a sentence asks for** is the model's to judge. Code is a second lock on it, a short list of words in Italian and English, which gives less where it is in doubt:

- a connector is on only when the answer quotes words that are in the sentence, as whole words, and nothing denies them: a negation (not, never, don't, avoid, stop, non, mai, senza, evita, nessun, neither) or "except", "tranne", "eccetto", "salvo" before them, anywhere back to a full stop, ";", "!", "?" or "ma/but", commas or not; or, within the three words after them and before any punctuation or "and", an order not to ("non la devi toccare", "you must never touch", "don't open it") or a "nothing" right after. A participle a negation only describes with denies nothing ("le mail non lette", "issues not assigned", "the mail I haven't read");
- "Reads and writes" needs a verb that acts where others see it (send, reply, publish, delete, create) among the quoted words, before any "and": not denied, not after "che, chi, se, quando, cosa, what, who, when, if, whether", not between quotation marks, not "to me" or "a me", not about a draft;
- a "write" refused is "Reads and prepares" where the sentence asks to prepare or draft, else "Reads".

It does not read meaning. Code still lets through what the sentence does not ask when the model quotes it: a connector for words that concern no service ("Keep my garden alive"), and "write" for a reminder to the person ("Ricordami di pagare l'F24") and for a noun that reads as a verb ("una bozza di post", "the latest updates", "the file share"). It also leaves off, one press away, some services that are asked for: where a negation earlier in the same sentence is about something else ("se non è urgente, leggi la posta", "Evita di inviare mail: preparale soltanto"). And it leaves some plain requests below "write": verbs it does not know ("avvisa", "comunica", "email Anna"), a verb aimed at the person and others ("send me and the team"), and one after "che" ("voglio che tu risponda"). A sentence in another language turns nothing on to write. An approval card still asks before what needs one.

With no model for the person, no account of a plan given to them, no answer in time or an answer that cannot be read, the sheet opens with the sentence as the instructions and one line saying so.

`node tools/evals/agent-draft/run.mjs` puts some forty sentences to a real model and checks the sheets by code, too much apart from too little; it is run by hand, with the credentials of whoever runs it. The same file holds, for each, the worst answer a model could give and what code makes of it (`ownAgentDraftRules.spec.js`).

**Who reaches one.** The person, and nobody else: no administrator, not the sync account, no program. Two rules hold it.

- The documents are closed at the model (`packages/data-schemas/src/tenant/ownAgentDoor.ts`), so a reader or a route added later is closed without knowing of it. An `agent_own_` document is found only by its author asking as themselves (the user of the request's async context): work with no user finds none, and the installation's erasure, export and maintenance find all. Besides that installation work, it is written only inside `writingOwnAgents`, which `ownAgents.js` alone calls. It is closed to the rest of a request a program makes: a program key, a channel key, a run one of them or an outside app started, and a machine of the management API, whoever it is bound to. To anybody else it is an id that does not exist, and a door answers it so.
- `api/server/services/ownAgentDoors.js` covers what an id alone decides. The person's records, the draft included, are read once a request (`configMiddleware` and `/api/config`, one indexed query) and listed as specs on a copy of the configuration (`own-<record id>`; the draft is never offered to the client). `canUseVoice` allows an `own-` id only from that list, whatever a role lists. Such a voice is never where a new chat starts, and does not count where the installation's voices are meant. With the voice picker off it is still listed on the Agents page, and its link, favourite and schedule work. If the records cannot be read, the person's own agents are refused and the rest of the request goes on. A chat turn, an added conversation, an edit, a regeneration or a resume that names one the asker does not have is refused with 404 `own_agent_gone` and one sentence (en, it), so a chat whose agent is gone stays readable and goes no further. The builder's, the channels', the upload and the permission routes change none, their author's included; a favourite of one the person does not have is dropped. A project takes an own voice only from its person, and only of a saved agent; deleting the agent unbinds its projects.

With `VERA_OWN_AGENTS` off no record is read and nobody has a voice of their own. `routes/__tests__/ownAgentDoors.spec.js` walks every door as the person, a stranger, an administrator, the sync account and a program key.

**The document.** Saving writes an ordinary LibreChat agent for the record (`api/server/services/ownAgents.js`): id `agent_own_<record id>`, author the person, one grant (their view), the name, the description, their text as its instructions, one whole-server entry per connector, all deferred, and their model or the first agent's. A draft has none. Changing the agent rewrites it and deleting removes it, as does erasing the account. The record is written first and deleted last, so a write that fails half way leaves a record whose document is missing or behind: the next save of that agent or the next `GET /api/tenant/agents` writes it, and removes a document no record stands behind.

**The base.** `veractl sync --write` also writes one agent of category `own-base` (`renderBasePrompt`, `src/render/render-prompt.mjs`): the rules, the profile and the memory every voice gets, the surfaces of the installation's own services the first agent mounts, and no voice's file. A `prompts/surfaces.md` section marked for named voices is left out, and its rule for sends names no tool. The first agent is that of the voice marked default, else of the first voice in the tenant file that no other delegates to: the sync decides it, names it on the base among its subagents, switched off, and the head reads it there. The base is shared with nobody, is in no agent list or model list, and nothing runs it. The sync writes it whether or not `VERA_OWN_AGENTS` is on, which it cannot see. The head takes it only from a document an administrator authored. A release from before this one does not know the category: after a rollback the base is a harmless prompt without tools that administrators can see among the agents.

**Somebody who is only in a team** (`PERSON`, LOR-2099) is a stranger to the installation, and the base above is made of the tenant's text. Their agent has another one, `renderOutsiderBase`: product text alone (the name Vera, the product's neutral rules, what it can reach), with the marked blocks their own rules and profile go into. With `features.teams` a render hands it to the head as `TENANT_OUTSIDER_BASE`. `outsiderAgent` (`api/server/services/ownAgents.js`) compiles the agent for each turn from it, on a vendor and model the person holds a key for, with the question to ask them, the tools of their own memory where the installation keeps one, and no connector, skill or subagent; no document stands behind it. Their bank is `<identity>-<user id>` (`bankOf`, `bankFor`), their memory server is the one server they reach (`canReachConnector`), and the memory gate writes what that agent retains with no client tag. Its turn runs through the chat's own routes: `outsiderTurn` (`api/server/services/outsiderTurn.js`) rebuilds the request from the words, the place in the conversation, their own files and the model asked for, so an agent, endpoint, tool, spec, prompt, added conversation or parameter named in the body is not there, and the permission, stored-agent and voice gates, which judge those, are skipped. The model is one of a vendor they hold a key of, else that vendor's middle one; with no key the turn is refused (`own_key_needed`). Their conversations, messages and files are the routes of `personRoutes.js`, each read by their id alone; steering and queued turns are closed. On the answer to a paused turn the request also keeps the run's own fields that the head put back from the pause, which the resumed run is compared with. Its title is written with the turn's own model.

**Their app** is the chat's own app with what is not theirs left out, so it asks the head for nothing the head refuses them.

- What the head says (`api/server/services/personApp.js`, on `/api/config`): their Vera as the one voice, the product's face with their own choices, `modelChoices` of the vendors they hold a key of, their files and memory pages, and the product's name. `/api/endpoints` names the agents endpoint alone, and `/api/tenant/vera` answers their look and way of answering with no service.
- The picker is the composer's model chip. A choice is kept with the chat (`modelOverride`, through `PUT /api/convos/:id/model-override`, or in the first message of a new chat), checked against their keys, and `outsiderTurn` puts that model in the turn.
- With no key the composer's place says so and leads to the key form of their settings (`components/Person/KeyNeeded.tsx`).
- In the client the signed-in role is read from one atom (`utils/person.ts`, `useIsPerson`): the query hooks of what is not theirs are off, the menus, shortcuts and settings show their own entries alone, and `routes/Root.tsx` answers any other page with their new chat. A new read the app makes for everybody must be off for them or be on `personRoutes.js`: the mock spec `e2e/specs/mock/person-account.spec.ts` walks their pages and fails on a request off that list, on any request the head answers with a 4xx or 5xx, and on a name of the installation on screen or in the tab's title.

**A turn** of such an agent is built from the record when it is loaded (chat, resume, added chat, scheduled chat, the OpenAI and Responses APIs), and nothing of it is written back:

- Instructions: the base first, then the person's text with every line quoted and labelled as their wishes, which cannot change what is above.
- Tools: the first agent's installation services and its asking tool, loaded or deferred as there, and the chosen connectors, all behind `tool_search`. What loads at once is never more than the first agent's.
- Skills: the first agent's allowlist. Model: theirs if they may still pick it, else the first agent's, chosen as for the first voice.
- No subagents, and it is never another agent's subagent or handoff target.
- Answers: as the record's `answer` says, in the words the first agent's own choice uses (`addAnswerNote`). Look: `face.looks[own-<record id>]` of `/api/config`, the draft's included, when the record names a character.
- Before the sync has written the base, the turn is refused in words. Any other agent's turn is unchanged.

**To the host services an agent is a voice**, `own-<record id>`, for its person alone. The head signs it only for a person whose turn of that agent it has compiled from their record (`tenantIdentity.js`, `noteOwnTurn`); for anybody else nothing is signed, and a service that gets no identity refuses. A service has no record to look up, so it trusts the signed voice for what is the person's own and gives it nothing more than the person could do without it. The voice that lends the base (`lendingVoice`, `src/tenant/own-voice.mjs`: the default, else the first that no voice delegates to) stands for it wherever something is the tenant file's:

| Service | What it does for `own-<record id>` |
| --- | --- |
| Workspace | Its own folder, sandbox home, trash and desktop, `own-<record id>`. A file from the chat, a browser mount or a hosted Google link is saved where the lending voice mounts the workspace; the browser or Google account is any the person reaches, since no file says which the agent holds. The Files page lists the folder once something is in it, and takes uploads there. |
| Projects, repositories | A voice that is not `chat`: the projects bound to it, and the chat's project when that one is bound to none. |
| Planning | Signed like projects, and a plan records it as the voice it is made through. What the person turned off for the first agent is not held against it. |
| Code reader | Signed like projects. Its research runs on the lending voice's model. |
| Web search, model choices, library skills | Asked as the lending voice: the search is signed with its id, the model is what the person may run for it, and its library skills are the agent's. Usage rows carry the agent's id. |
| Skills service | No voice of the installation: a conversation of the agent is never learned from, `write_skill` refuses a new skill there, and no skill's audience can name it. |
| Memory gate | A write carries no client tag, into the person's one archive. Any other agent the tenant does not know is still refused when a voice works for a client. An agent that holds a client's connector therefore writes what it reads there untagged, and so does every own agent where the lending voice works for a client: the quick prompts' digest and the rounds, which skip `client:` memories, read these. |
| Rounds, outside apps, program keys | None. |

**Levels of a connector** (`api/server/services/ownAgentLevels.js`). The record names a level for each connector. The same rule is applied to the definitions the model receives, whole-server entries expanded, and again where a call runs (direct, parallel, found by `tool_search`, after an approval, in a resumed or scheduled turn), with the record read at that moment: a lowered level holds for the next call of a turn already running, and a connector taken off the agent is off.

| Level | What it lets through |
| --- | --- |
| `write` | Every tool of the connector. What asks today still asks. |
| `prepare` | Of what runs with no approval card: what only reads, and the changes the catalog classifies that delete, archive, restore, send, publish, share and pay nothing. A call that would ask is refused, never asked, and so is one whose arguments do any of those, or cannot be judged surely (below). |
| `read` | What runs with no card and is known to only read, except a call whose arguments make it more than a read (`get_gmail_message_content` with `full`, which leaves a link anybody holding it opens). |

What a call may not do at `prepare`, told by its arguments (`beyond` in `connector-catalog/levels.mjs`):

- **Delete**: rows or columns of a sheet deleted, a mail moved to the trash, spam or out of the inbox, a file trashed, an item taken off a list, a relation cut, a resource unpinned from a home, an issue archived or brought back.
- **Empty**: a content replaced by nothing (a Drive file, a document, its header or footer, a slide's text, a sheet's cells, a field of a tracker's card set to nothing), and a batch with an operation that is not known to keep what is there (in Linear, a text changed by `patch`).
- **Show to more people**: a Linear view under a team or the workspace rather than its maker, a Linear document moved or made at the top of the workspace, an event made `public`, a comment or a guest added.

A tool nobody classified counts as a write on every server, one that asks for nothing included: it is in neither `read` nor `prepare`. A tool every voice that mounts the connector denies (`deny`, `keep`) comes back at no level; a connector no voice mounts has its own rules alone. A browser mount offers `write` alone, because what a call of it does is known only as it runs.

What a tool and a call do is the Settings service's to say (`src/services/settings/agent-connectors.mjs`):

- **What only reads** (`POST /v1/agents/tools`): what the tenant file (`readTools`, never `writeTools` or `approval`) and the catalog say, plus a `readOnlyHint` somebody accepted when the connector was, as for [Vera's rounds](#initiative-veras-own-rounds); the product's own web search reads. A server the file does not declare has no known read.
- **What prepares**: the catalog's levels (`connector-catalog/levels.mjs`: `read` and `write`, never `send` or `never`), less the tools it lists as `unprepared`. A server the catalog does not know prepares only what reads.
- **A call whose arguments decide**, a read's included, is judged as it runs (`POST /v1/agents/call`, from the run's `PreToolUse` hook, the model's `intent` label left out of what is judged). Any other call was judged with its tool and is not asked about again. A call of a tool the catalog does not classify that the head's own rules show to be a read (`readCalls`, and the chat's) runs without asking.
- When the service cannot be asked, nothing of a connector is offered or run, since neither what reads nor what is denied can be told: the model is told which services were not looked at, and the answer carries `<service> could not be checked just now. <agent> goes on without it.` A single call that cannot be asked about during a turn is refused as such, the run does not wait for the service again, and the answer carries `<service> could not be checked just now, so <agent> did not make one of its calls.`

A new tool or argument of the catalog whose name says delete, remove, clear, trash, send, share, publish or public fails `agent-connectors.test.mjs` until somebody says what it does at `prepare`.

The refusals are registered with `registerToolRefusal` (`packages/api/src/agents/hitl/hooks.ts`): they can only deny, so no run becomes one that could pause because of them.

**A view of an MCP App** an own agent made calls at the same level. Its server binding names the agent and is signed with it (`mcp/apps/binding.ts`, `v1a`), so `/api/mcp/app-tool-call` learns it from what the head signed when the view was made, not from the browser: what would ask is refused as for any view, and then the agent's level and denied tools apply, the record read at that moment (`mayAppCall`).

The installation's own services (memory, the workspace and its sandbox, escalation, planning, artifacts and the rest of the list in `src/tenant/service-servers.mjs`) are not connectors: an agent holds the ones the first agent mounts, with their own approval rules, and no level applies. An agent has no code environment. The product's web search and the projects service are connectors, chosen and levelled like any other.

`GET /options` says for each connector the person reaches which levels it can offer (`levels`) and why each other one is missing (`missing`): `nothing_read_only`, `everything_asks`, `nothing_prepares` (nothing it runs unasked is classified), `same_as_read`, `same_as_write` (`prepare` is left out only where it is the same as another level, and never `same_as_write` where some call's arguments decide), `browser`, `all_denied`, `drafts_untold` (`same_as_read` for a connector the product does not know, which says nothing of which actions only make drafts), `not_listed` (its tools could not be listed), `not_classified` (Settings did not answer), `unavailable` (lost).

**A lost connector** is one the person's role no longer reaches, the installation no longer has, or whose account or sign-in waits for them (`needs_configuration` or `needs_authorization`; a connection being made again, or one that failed, is left to the usual reconnect). Its turn is built without it, a call of it is refused, the model is told once which services are missing (a gone one as something nobody can connect again from here, so it never asks the person to; a signed-out one with the Connections page to sign in on), and the answer carries one line for the person (`metadata.lostConnectors`, shown under the answer), in their language: `<service> is no longer available. <agent> goes on without it.` where it is gone, `<service> needs signing in again. <agent> goes on without it.` where they still reach it and only their account or sign-in waits for them (the record's `lost` entry then has `signIn`). It is not repeated while the thread's previous answer already went without it. `GET /api/tenant/agents` lists it on the agent's record (`lost`, with the same line). A scheduled chat is not stopped for it. No sign-in is offered in the chat: it is restored where connectors are, and then works again with no edit.

**What the person changed between two turns** (a level lowered or raised, a connector added or taken off on the agent's page) is told to the model at the next turn, once: which service, what it could do, what it can do now, that the person changed it, and not to retry a tool it no longer has or send them to an administrator or to connect anything. No line is shown to the person. Each answer keeps what its turn ran with (`metadata.ownConnectors`, by agent; on the job too, so a stopped answer keeps it, while an error row does not; a service the turn went without keeps what the answer before ran with, so a change made meanwhile is told once it is back), and the next turn compares the record with the last one before it in its branch, so a regenerated answer and a resumed approval are told the same. A trial is not.

**An agent that is not there** (somebody else's, or gone), by its address: `/agents/own-<record id>` says this agent is not here, with the way to the list, and `/c/new?spec=own-<record id>` reads the config once more, then opens a new chat with the first agent, takes `spec` out of the address and says so in one line.

### Trying an agent

The sheet has a small chat of its own (`client/src/components/MyAgents/trial`), beside it from 1200px and as a second tab below, so that a person talks to the agent before saving it. It is the head's own composer, list and stream in a pane of its own; the chat's code is read only once the panel is shown.

**A trial is a turn of the draft.** Sending saves the sheet in the draft first (`PUT /api/tenant/agents/trial`, which makes the draft when the sheet has none, and an edit's draft for a saved agent) and then asks `agent_own_<draft id>`, so the next message uses what is on the sheet. A saved agent does not change until Save. A draft now has a document and a view grant like a saved agent, under category `own-draft`, which no list, picker, schedule or favourite offers; a turn on it is the trial and nothing else is: the gate (`ownAgentDoors.js`, `trialTurn`) marks the request (`req.ownTrial`) and no other request can compile a draft.

**It writes nothing**, decided by the head from the draft, never by the browser. The rule is one predicate (`api/server/services/ownAgentTrial.js`), applied to the definitions the model is given and again where a call runs:

| Held by an own agent | In a trial |
| --- | --- |
| A connector at `read`, `prepare` or `write` | Read, whatever the sheet says; off stays off |
| Memory | `recall` only |
| Workspace | List, read, view an image, search, stat |
| Skills, artifacts, pages, projects, planning, watch, escalation, code | What lists and reads |
| Dispatch, sandbox runs, repository research | Nothing |
| `tool_search`, `read_file`, `skill` | Allowed |
| Writing files and skills, code, memory writes, subagents, background tasks, asking the person | Refused |
| Any tool not named above | Refused |

A trial of a saved agent's draft reads that agent's workspace folder: the head signs its voice to the workspace in place of the draft's (`tenantIdentity.js`).

No question is asked and none reaches the phone: the asking tool is not given, and a call that would raise an approval card is refused. The model is told it is a trial and to show in the chat what it would have written. No plan, watch, schedule or browser mount is started, the skills learner does not see it, and the head's own memory writers do not run on it.

**It leaves no chat behind.** The conversation is temporary, so it is in no list, search, recent or usage by conversation; it cannot be forked or shared, takes no turn but the draft's, and is left out of the chats' export and of reply notices. A draft has one trial conversation at a time (`trial` on the record): the next one, Save, discarding the draft, deleting the agent, a new draft and **Start again** (`DELETE /api/tenant/agents/trial`) delete it, a running turn stopped first; otherwise it expires like any temporary chat. A person has one trial turn at a time.

**Its cost is theirs** and counts against their allowance. Every usage row of a trial carries `context: 'trial'`: the job `trial` ("Agent trial"), with no agent and no conversation id in the ledger's groups. A model job a service runs for a call of it (a memory recall) is billed as that job.

**Deleting an agent** removes its document and its record, unbinds its projects and turns its scheduled chats off with the reason "agent deleted" (the old editor's delete does the same). Nothing of the person's is removed: the folder `own-<record id>`, its trash and its sandbox home stay in their workspace. The Files page shows the folder under that id, and they can move or delete the files in it; the emptied folder, like any voice's, is not deleted there, and it and the sandbox home, which no page shows, stay until the person is erased. Its chats stay readable; its plans stay. A draft saved in its desktop and not copied back expires like any other, after 24 hours. No later agent gets the same id, so none inherits the folder. Erasing the person removes all of it.

**Routes** (`/api/tenant/agents`, the signed-in person alone, never a guest; another person's agent is not found, for an administrator too): `GET /` and `/options`; `POST /draft` with `{ empty: true }`, `{ from: <id> }` (a new agent starting as that one, without its description) or `{ edit: <id>, version: <updatedAt> }` or `{ sentence }` (a [sheet prepared from it](#from-one-sentence), which writes nothing); `PUT /draft` and `POST /draft/save` with `draft`, the id the `POST /draft` answered; `DELETE /draft`; `PUT /trial` (`draft` when the sheet has one, `edit` for a saved agent, and the sheet's fields) and `DELETE /trial` with `draft`; `DELETE /:id`. A refusal is `{ error, code }`, with `field` where it is about one field of the sheet. A draft another request replaced is `draft_changed`; an edit of a version that is no longer the saved one, or a save over an agent saved since its draft was made, is `agent_changed`; both carry the record as it is (`current`). The sheet then keeps the person's words and offers the newer version or to save over it. An agent that lost a connector says which (`lost`, with `signIn` where connecting again brings it back).

**Rules** (`api/server/services/tenantOwnAgents.js`): only ids the head knows are kept; a connector the person does not reach now is dropped and named in the answer, at a change and again at the save, but one a saved agent already has stays with it until the person takes it off, giving nothing while lost; names are trimmed, one line, and equal to the name of no agent the person can talk to (their own, the installation's in any language, one shared with them), ignoring case and spaces (checked for a new agent or a changed name: one it already has stays its own). A person has at most 20 agents, each at most 30 connectors, 40 characters of name, 160 of description and 8000 of instructions.

### Switching it off again

With `VERA_OWN_AGENTS` off, or on a release from before it, nothing of a person's own agents is changed or shown to anybody else, and no turn runs on one: their chats are read and not continued (`own_agent_gone`), their pins are not drawn and projects bound to one have no agent. Their scheduled chats are skipped, each occurrence, without a run or a failure, and their row says so; switched on again, each goes on from its next occurrence, with none caught up. A pin survives a save of the other pins, and the agent is listed to its author only marked `notOffered`. Switched on again, all of it is as it was.

A release from before the switch that knows these records (`v1.0.0-rc.109`) refuses the same turns, but does not skip: a scheduled chat on one fails each time it is due and is switched off after repeated failures, to be switched on again by hand, and a pin is dropped when the person pins or reorders anything else.

### One builder

With `VERA_OWN_AGENTS` on, the Agents page is the only place an agent is made. LibreChat's builder stays in the tree, hidden, so that an upstream merge stays a merge (`api/server/services/tenantBuilder.js`):

- `POST`, `PATCH`, `DELETE /api/agents`, `GET /api/agents/:id/expanded`, the avatar upload and `PUT /api/permissions/agent/:id` answer the installation's **agent sync** alone. That is all it needs of the builder: it also lists (`GET /api/agents`), reads (`GET /api/agents/:id`, `GET /api/permissions/agent/:id`) and nothing else. A request is the sync's when it carries `x-vera-sync` (every script of the installation that reads or writes agents sends it, `src/shared/head-agents.mjs`), its account is an administrator, and that account holds the installation's voices (before the first sync made one, any administrator). The header is what tells the sync's run from the owner's browser where a password installation's sync signs in as the owner.
- Duplicate, revert, the version history, actions, categories (the marketplace), `GET /api/agents/tools`, every write of the management API (`/api/agents/v1/agents`) and a permanent file upload or removal on an agent are closed to everybody, the sync included for the first group. The calls a chat makes on its tools (`/api/agents/tools/...`) are untouched.
- Nobody is offered, for a new chat, an agent that is neither the installation's (its voices and their helpers) nor their own from the Agents page. `GET /api/agents` still lists it, marked `notOffered`, so the client names it and draws its face wherever it is already used (a chat, a scheduled chat and its form). `useListAgentsQuery` leaves it out of every picker and mention; a pin of it is not drawn (the favourite stays), "Make this recurring" does not carry it, a link to it leads to the Agents page, a new chat that would start on it starts on the default agent, and "open the agent" on a stopped schedule leads to Connections. Presets of it are left out by the head. A chat already on one goes on as before.
- The pages drop the builder's rail entry and links, the "Open agents" shortcut opens `/agents`, and Settings drops **Where agents are made** and the own-agents row of a role.
- `access.agents` loads and decides nothing; `veractl doctor` (`access-agents`) and Settings' "Is everything working?" say to remove the line (`src/shared/own-agents.mjs`, which reads the switch in the head's rendered environment).

### Agents made with the old builder

Nothing moves by itself. An agent of the old builder stays as it is and keeps running where it already does, its files, actions and approvals included. The Agents page lists it for its author under **Made with the old editor** (`api/server/services/ownAgentOld.js`), only where it is positively theirs: they are its author, it is none the installation ever synced (`TENANT_SYNCED_AGENTS`, every id of the sync's `agents.json`, removed voices included), no helper and no base, and it was made before the head started. A head told of no synced agent lists nothing. One shared with a role is listed as such and cannot be deleted: an administrator removes the share first.

One moment is not covered. A voice with an owner is that person's document by author: where a sync created it and stopped before writing `agents.json`, and the head was then restarted, or where `agents.json` was lost in a restore, it is listed as theirs until the next sync writes its id.

**Bring it here** fills the new sheet, unsaved (`POST /api/tenant/agents/draft { from: <agent id> }`): name, instructions, model where the person may use it, and each connector they reach at the smallest level that covers the tools it held, those every voice denies aside (all reads `read`, a read that asks for a card included; all within `prepare`'s rule `prepare`; else `write`). A read that asks does not run below `write`, which its row says. A connector with no tool left is off and named as not copied; one the service did not answer for is off, and said on its row. The sheet names what does not come: files, actions, code, subagents, memory of its own, its picture, web search and other built-in tools, chosen skills, conversation starters, artifacts, a model the person may not use and the services they do not reach. After saving, the page offers to delete the old one; its menu deletes it at any time (`DELETE /api/tenant/agents/old/:id`, its author only). Its chats stay readable, its scheduled chats stop, its files stay among the person's, and the dialog says how many other people use it.

Switching `VERA_OWN_AGENTS` off, or going back to an earlier release, needs nothing done first: no old agent, chat or schedule was changed.

## Quick prompts: suggested first messages under the greeting

For a person whose rounds are on ("Initiative" below: the installation's switch and their own) the job computes no set and calls no model, and a set it wrote before is not shown; the tenant's fixed prompts still show to a person with no history.

The tenant file renders one variable, `TENANT_QUICK_PROMPTS` (`{ max, model, fallback }`); without it the route answers 404, `/api/config` says `quickPromptsEnabled: false`, no job is armed and the screen draws nothing.

**The screen.** `client/src/components/Chat/Landing.tsx` no longer draws the voice's description (`entity.description`, a model spec's description, the
conversation's `greeting`) or the voice's contact line (`AgentContact`) on the new chat screen; only the temporary chat keeps its own line. `Chat/Input/ConversationStarters.tsx` is now the
quick prompts, mounted by `Landing` under the greeting (it used to sit above the composer in `ChatView` and read the agent's, the model spec's or the
Vera's fixed `conversation_starters`: those are no longer read). It draws a grid of cards, two columns from the `sm` width and one below it (one
card alone is a single narrow column, an odd last card spans both), each with up to two lines of text and a meta line: an icon and the kind (`Follow-up`, `Related`,
`Waiting`) and the conversation, run or schedule it comes from (`origin`); a tenant's fixed prompt has no meta line. **A tap never sends**: `useSubmitMessage` is not
imported. A follow-up with a `conversationId` writes its words into that conversation's draft (`setDraft`, after any draft already there) and navigates to `/c/<id>`,
whose composer restores the draft; any other card sets the form's `text` and focuses `#prompt-textarea`. The set is read with `useQuickPromptsQuery`
(`data-provider/QuickPrompts`), one request that never waits the screen: no answer yet draws nothing, a failed read draws nothing. The device's copy of the first screen (`components/Boot/bootCopy.ts`) keeps a set only when every prompt in it is the tenant's fixed one: a prompt written from the person's chats is made of their words and names a conversation, so it is never stored.

**What is stored.** One document per person in the native collection `quickprompts` (`api/server/services/quickPrompts/store.js`): `user`, `prompts[]`
(`text`, `source`, `kind`, `ref`, `origin`, `matter`: the key of its matter, below), `computedAt`, `attemptedAt`, `coveredUntil`, `inputsHash`, `model`, `cleared`. No mongoose model of `data-schemas` is
added, so nothing shared is rebuilt. It is deleted with the person (`UserController.deleteUserController`) and never backed up: it is rebuilt.

**Reading** (`GET /api/tenant/quick-prompts`, `services/quickPrompts/read.js`). One document read. A set is shown unmarked up to 7 days after `computedAt` and dropped
after; a prompt about a schedule that is gone is
left out, and so is a follow-up whose conversation is gone or was updated after `computedAt` (the person already took it further); a prompt of a source this version does
not draw (`recent` and `again`, written by an earlier version) is left out until the job writes the next set; never more than `max`. A follow-up carries `origin` (the conversation's
title) and `conversationId`. A person with no conversation at all gets the tenant's `fallback`; a person with history and no set gets none.
`DELETE /api/tenant/quick-prompts` is "Clear suggestions" (Account settings, `SettingsTabs/Account/ClearSuggestions.tsx`): the set and the person's matters are deleted, `cleared: true`
stays so the job skips the person. There is no way back in this version (a later off switch needs no migration).

**The job** (`services/quickPrompts/job.js`, armed by `index.js` after the schedule engine, a 5 minute tick, at most 5 people per tick). A person is looked at only with a
conversation in the last 7 days. Their last conversation must have been quiet for 30 minutes, there must be activity the last attempt had not seen
(`coveredUntil`), and the last attempt (a failed one too) must be an hour old: `attemptedAt` is written first, as the claim, so two processes cannot both compute
a person inside the hour and a failure is retried at the next slot. With no model (`models.services.quickPrompts`, by default the title model) the job does not arm
and logs it.

**The digest** (`digest.js`), bounded and built before any model call: the titles of the last 30 days of conversations with the person's **root voice**
(`startVoice`, so a client voice's conversations and schedules are never read), grouped, newest first, at most 15, each with the newest conversation of its title and
when it last moved (`ref` and `at`, which the model is not shown). The newest 8 of the last 14 days also carry where they stand : the
person's first request in that conversation (`asked`, 240 characters) and the end of Vera's last reply that is not an error (`ended`, its last 400
characters, the text parts of an agent's `content` only, never its thinking or tool calls), two indexed reads of `messages` per conversation, each with the person's
id; no other message is read, and a text carrying `[REDACTED:...]` is left out whole. At most 5 schedules that failed, stopped or are due within a day; at most 20 items of the person's own memory bank (`memoryBrowser.listMemoryForDigest`: the same
read-only bank reader as the memory page; an item tagged `client:<x>`, an invalidated one and one carrying `[REDACTED:...]` are skipped). Every query carries the
person's id. The digest is never logged (the log keeps the id, the model, the token counts and the outcome). Its hash includes `max`, the model and each topic's
last activity and where it stands, so a changed setting or new activity in a conversation recomputes and an unchanged digest stops before the model (`inputsHash`).

**The model** (`model.js`): one short completion, `{"prompts":[{"item","text"}]}`, through the LibreChat endpoint the model reference names (`TENANT_MODEL_PROVIDERS`, `tenantModel.resolveRef`) with `getProviderConfig(...).getOptions` and a request that carries the person and the app configuration, the way a conversation's title is made. A model on a `subscription` provider is called as the person's own turn is: `model.js` first asks the Settings service for the accounts given to that person (`accountPrefixes`, their signed identity) and skips the person (`no_account`, logged, nothing shown) when there is none; the endpoint's own fetch then routes through the proxy with the person's prefix. Each prompt must name an item of the digest, fit in 120 characters on one line, carry no redaction mark and not repeat another; at most `max` are kept, and none is padded. The source word comes from the item (a run or a schedule is `Waiting`, a conversation `Follow-up`, a memory `Related`), never from the model. The call is metered under `context: 'quick-prompts'` with no conversation.

**Notes.** A message the system posted into a conversation (a closed handoff, a schedule's notice, a watch alert, an artifact's answers: all through `routes/tenant.js`) carries `metadata.note`, and the digest's "where it stands" is the last reply that is no note (`services/tenantNotes.js`). Notes stored before the mark are told by their shape: an empty `text`, no `tokenCount` and no `metadata`.

## Rows of what waits

Where the quick prompts are, `Landing` mounts `Chat/Initiative/Initiative.tsx`. It draws the rows of `useInitiativeRows`
(`data-provider/Initiative/rows.ts`) and, while there is none, the quick prompts it was given as they are. A row is an `InitiativeRow`
(`Chat/Initiative/types.ts`): kind, voice, icon, title, note, state (`blocking`, `waiting`, `done`), summary, facts, links, items, a
switch, draft fields, actions (each with what follows from it, and the words it takes) and how it opens (in place, or at an address).
The list (`RowList.tsx`, `Row.tsx`) knows nothing of any source: what has such things maps them to rows.

A third source is the matters of Vera's rounds (`Chat/Initiative/matterRows.ts`, "What the screen shows" below). Two others fill it too: every question that belongs to no chat (`Chat/Asks/questionRows.ts`), of Vera Code, a connected machine
or a key, and the cards Vera Code filed without asking (`Chat/Code/filedRow.ts`, one `done` row). No question is a card above the
composer. A password request is no row here: it is typed where its browser is, and only where the deployment has no browser panel it
stays a card above the composer (`Chat/Asks/ChatQuestions.tsx`).

A question that carries `about` (`docs/develop/servers/code.md`, "What a question carries") is drawn from it. One that does not is titled with
its first sentence with no bare address (a GitHub pull request's reads `#<n>`, any other is left out); open, it holds the question
whole and a link to each pull request it names (https only). Its second line says who asks: Vera Code (the list's `code` flag), the
machine's name, else Vera.

- On the new chat the rows are two groups, each with its name and count: "Waiting for you" (the questions, which a person's answer
  unblocks) and "Found for you" (the matters of the rounds). A group with nothing is not drawn. `done` rows are quiet lines under
  them, never counted, and by themselves leave the quick prompts in place.
- What stops something is first: a stopped run, a password, and a key's lease or a machine's question, which run against a clock.
  On a wide screen rows open in place, the first of them from the start where it stops something or is a matter.
- A phone (`PHONE_QUERY`) shows two rows of each group, then "Show all (n)", which draws the rest in place. A row there is a title
  of at most two lines and one short line, and a press opens it in a sheet from the bottom (`RowSheet.tsx`, the client's dialog):
  who and when, the whole title and text, facts, links, draft fields, the answers as full-width buttons at the bottom, "3 of 5" and
  "Next" (through every row that waits, those behind "Show all" too). The person's own answer is said for two seconds and the next
  row takes the sheet, its buttons taking no press for 400 ms; with none left it closes. A row ended elsewhere says so and stays.
  An answer on its way, or refused, is kept by row (`sends.ts`): the line says it, and no second answer goes meanwhile. A press
  that leaves for an address closes the sheet and takes its history entry, and a window grown wide closes it too. The cross, the scrim, Escape, the back button (the sheet has its own history entry) and a swipe
  down close it, the focus goes in and comes back to the row's line, words half typed are kept, and it stays above the keyboard
  (`--app-height`, `useKeyboardInset`). A notification's question opens the sheet on it. A row that is answered at an address stays
  a link.
- While something waits the composer band is sticky (`ChatView`, on the list's `data-initiative`).
- Nothing moves under the person (`RowList.tsx`): order and the open row are fixed when rows first arrive, later rows come last and
  closed, and the limit hides no row already shown. An ended row (answered here or elsewhere, withdrawn, or gone from its
  source) says so for two seconds, at its height, and folds, on touch and with a mouse; under the keyboard's focus it waits until
  the focus moves on. One row folds at a time and none while anything is pressed; a focus that was on it goes to the next row, and
  the next one behind the limit takes its place. One never drawn leaves at once, and a folded id its source dropped is new if it
  comes back. The line for the rest says when one of them stops a job. What was typed on a row and not sent is kept in memory
  by question id.
- Vera's opening line, where it has one (`OpeningLine.tsx`), is body-large text of at most three lines: a longer one ends at a word
  with an ellipsis, and a press shows all of it. Nothing is written under it: the matters it speaks of are rows, the first of the
  matters.
- "New chat screen" is what the pane says it is (`getChatPaneView`), decided once in `ChatView` for the line and for the right panel:
  the router stays at `/c/new` for a chat started there. The browser panel does not open over the questions on a computer.
- A notification's `?ask=<id>` opens and focuses its row (on a phone's new chat, the sheet) (`store.askFocus`, set by `RightPanelHost`); one already answered or withdrawn
  is drawn closed, saying so.
- A hidden status line in the new chat list says how many wait each time the number grows.
- The same rows are in the right panel of a chat that has begun, opened from one line above the composer (`WaitingLine.tsx`,
  `QuestionsPanel.tsx`), and at the top of the Approvals page (`docs/develop/head/approval-ledger.md`).

**Specs.** `Chat/Initiative/__tests__/` (the order, the groups, the phone, the sheet, the suggestions; open, answer, a refusal, words
and another button, keyboard, the opening line), `Chat/Asks/__tests__/WaitingLine.spec.tsx`, `Chat/Code/__tests__/CodeCards.spec.tsx` (the filed row).

## Initiative: Vera's own rounds

Vera checks for something new by herself, and a round **records matters and prepares drafts** in the person's files; the new chat screen shows them. The settings are read live, so a change applies to the next check with no restart.

| Setting | Who | Where |
| --- | --- | --- |
| on or off (`features.initiative`, off by default) | administrator | Settings, Features; off here is off for everyone |
| how often (`initiative.every`: `30m`, `1h` the default, `3h`, `1d`) | administrator | under the switch |
| model (`models.services.initiative.model`; unset, the middle one each person has) | administrator | Settings, Models and accounts, the Initiative row; no person chooses it |
| on or off for themselves (on by default; off for an account made with [the first minutes](#the-first-minutes) until they turn it on) | each person | their last screen there, or Settings, Your models, under the Initiative row; drawn only while the installation has it on |
| the notification of what cannot wait (on by default) | each person | Settings, This device, Notifications; drawn only while their rounds are on; holds on every device |

`initiativeFor(person)` (`api/server/services/initiative`) is the one answer: `{ runs: true, ref, everyMinutes }`, or `{ runs: false, reason }` with `unavailable` (no Settings service to ask), `off`, `person_off`, or why no model of theirs runs it. The installation's part comes from the Settings service (`GET /v1/initiative`), the model from the resolver (`GET /v1/accounts/model?job=initiative`, a job nobody may choose), the person's switch from their user record (`personalization.initiative`), set by `PUT /api/tenant/initiative`. The quick prompts job reads only whether they are on for a person, and then leaves that person alone.

While the plan that would pay is above 80% of a window the answer is `runs: false, reason: "window"`, with `resetsAt` when the reset is known: the model is asked as background work, and a plan account with it.

### The check for something new

Every five minutes the head (`api/server/services/initiative`, `check.js`) takes the people who had a chat in the last 30 days and, for each one whose last check is older than the installation's frequency and whose rounds run, looks at what each of their voices holds. No model is called.

| source | what is asked | what is new |
| --- | --- | --- |
| mail (Google) | the inbox of the last three days | a message not seen before |
| calendar (Google) | the next seven days | an event not seen before, or one that changed |
| Linear | the inbox notifications | a notification not seen before (the person's own changes make none) |
| Jira | the issues updated in the last two days | an issue with a new time of change, whoever made it (or, where the answer says only when it was made, one that was not there before) |
| chats with the voice | the person's messages of the last two days | a message not seen before |

- The Settings service names the calls (`GET /v1/initiative/sources`, `src/services/settings/initiative-sources.mjs`): per voice the person may use, the connectors it mounts, by their kind in the catalog, never by a server's name, only with tools that only read and that the voice's `deny` and `keep` leave. The head calls them over the person's own connections and skips one the tool policy would ask about or refuse.
- What was seen is kept as hashes in `initiativechecks`, one record a person, with a cursor per voice and source: no subject, title or message. The first look at a source is its baseline, not news.
- When the frequency is once a day, the check is the first one after 6 in the morning, local time.
- A round is asked for each voice with something new. At the first check after 6 in the morning in the person's time zone, one is also asked for a voice with a matter still to check, or one put off that is due that day; a voice with nothing calls no model. The time zone is the person's (their browser's at their last message, else `locale.timezone`, else UTC).
- GitHub is not checked: the catalog's server serves no notifications.
- A source that fails or needs a sign-in is skipped and keeps its cursor; it is tried again at the next check, so a sleeping hosted account is started at most that often.
- While the rounds do not run for a person, nothing is read and no cursor moves, so what arrived meanwhile is news afterwards.
- A round (`round.js`) is recorded as asked (the last 50 a person) and runs the reader.

### The daily visit

A service with no connector that lives only in a signed-in browser profile is read once a day, whatever `initiative.every` says (`visits.js`). There is no list to keep: the Settings service works it out (`visits` of `GET /v1/initiative/sources`). A voice gets a visit for a service when a browser profile it mounts is signed in there (the sign-ins Settings detects), the table has the service (`src/services/settings/known-pages.mjs`: the start address, its further hosts, what the page is for) and the voice has no connector of it. A profile and service go to one voice, the first in the file that mounts the profile. The head never chooses an address.

The table holds a service only where opening its start marks nothing as read and acts on nothing: Buffer, the home of Meta Business, Outlook's list of mails. Slack, Teams, an inbox that opens its first conversation and the notifications of LinkedIn and X are left out, each with its reason in the file.

- A visit is made at the first check of the person's local day from 6 in the morning, after every other source, one page at a time, through the guard's [read mode](../servers/browser.md#a-mode-that-can-only-read) in a process of its own. One check spends at most 3 minutes on visits; the rest are made at the next.
- The first visit is the baseline. After it, a line not seen before is news: hashes of the lines that carry words or numbers are kept, with the times taken out (`3 min ago`, `10:30`, `tomorrow`), never the text. News starts a round of the voice (`page`), which is told which pages changed and reads them with its page tools; what a page shows is data, and only the reader sees it.
- A failed visit is that day's visit. One refused because a person holds the profile, or is being asked for a password on it, is tried at the next check.
- A page that asks to sign in, or a sign-in the detector no longer sees, becomes one matter asking the person to take control of the profile and sign in. The page is left alone until the sign-in is back: the detector sees it again or sees a new session, or the person marks the matter done.

The person's own Connections page lists their pages on the Browsers tab, with the last visit of each (`GET /api/tenant/initiative/visits`). What the checks use of each connector is on the same page's Connectors tab for their own connectors (`toolUse` of `GET /v1/connections`) and in Settings, Connectors for the shared ones: the Settings service decides which each reads.

### One new item, one voice

**Messaging.** WhatsApp, Telegram and Slack are looked at chat by chat (`messaging.js`), with reads that send nothing back: no read receipt, no typing, no presence (`SessionGetChats` and `MessageHistory` of OpenWA, `list_chats` and `get_history` of telegram-mcp, whose `mark_as_read` is not registered, the search and the reads of Slack's MCP server). What waits is decided before any model: a direct chat whose last message is the other person's, or a group or channel where the person is mentioned, replied to or asked by name since they last wrote there, in the last three days. A direct chat waits once half an hour has passed since that message. Muted and archived chats, bots, broadcasts, Telegram's service account, the person's own messages and, on WhatsApp, a login code from a number that is no contact start nothing.

An item is one chat, new again, and a matter on it open again, only when a newer message waits. It is looked at once the round opens it. A chat found with nothing waiting is dropped from what waits for a round. A look reads twenty chats within a minute an account, the least recently read first, once for all the voices that read the account; a chat whose thread cannot be read is not looked at. Messaging is read after the other sources. Slack's answers say nothing of a muted conversation, so a mention or a direct message in one counts; it is asked for no name, only for mentions. On Telegram a reply to a message of theirs further back than the last twenty, naming nobody, is not seen.

Where several voices read one inbox or tracker through the same account, each new item goes to one of them before any round (`triage.js`). The account is told by the Settings service from the file, never by a server's name: its address (or command), hosted account, `identity` and credential, hashed. One call with no tools per box, on the sender and subject of each new item (mail; a calendar line or an issue's summary otherwise) and on what each voice is for (its label and description); the general voice, the one the person's new chats start on, takes what is unsure, what the answer gives to no voice listed, and everything when the call fails or nothing is known of an item. A round of a voice that shares a box is told its own items of it by id, and no round is asked for a voice left with nothing; a voice with no shared box is told nothing new. A matter claims no item given to another voice (the item is left out of its sources, and a matter with none left is dropped), and so is one on an item of a shared box that another voice of the box already has a matter on and this one has not: one thing is never two matters. Voices are compared on a kind of source only where all each reads of it is that one box. A matter already recorded under one voice stays there: no later round moves it.

The sender and subject are written by others. The call has nothing to call, and whatever it answers an item goes to exactly one of the voices that already read it, so a hostile subject can choose among those, its own item's or another's, and can neither make one disappear nor reach anything more. A voice given a wrong item sees what it could already read.

A round of a voice that shares a box reads it whole, so what it cites and was never given is sorted the same way before anything is kept: what is another voice's is left out and handed to that voice's round, this check's or the next. A round is asked once to open a mail it records without having opened it, or to look at its only new item when it never did (a mail: open it). A tool that answers a link to a file (`fileLinkTools`, an attachment, a Drive download) is no round's. The reading tools of the connectors its news came from (for a mailbox a search, one mail, several and a thread; for a calendar or a tracker a list and a read) are its own from the first call, not behind `open_tools`. A line that names a day no matter it speaks of has, or says to act by a day that is not their deadline, is replaced by the first one's title.

Every round counts, on its record, which of its own new items it never looked at (`unseen`, 0 when none), from every source and whether or not it was told them: it is told only those of a box other voices read too. Looked at is, by source: a mail asked for by its id, since a listing gives a subject and no content; a calendar event or a tracker item asked for, or named by an answer the model saw, since its line says what it is; a chat named by an answer the model saw (`my_chats`), a new message being counted and given back by its chat; and any of them a matter rests on. A tracker's notification is looked at, and named, by the key of the card its address holds. The round that gets items back is told which. A part cut out of a long answer counts once read. What a round at its limit never looked at is given back once at the next check, never again (50 at most).

### The reader

A round's model looks around for one person in one voice and hands over a record. It can only call what the code builds for it (`toolbox.js`): there is no tool that writes, no sandbox in the list, and no browser beyond the guard's [read mode](../servers/browser.md#a-mode-that-can-only-read), offered only where code hands the round a start address: the pages of [the daily visit](#the-daily-visit) that changed. Every call is made as the voice's own agent, since the workspace refuses a call that names no voice and the web search picks its model by it. `__tests__/hostile.spec.js` runs a whole round with instructions planted in a mail, an event and a web page and a model that obeys them: no write outside the matter's folder, no request to the planted address, nothing of another voice.

| tool | what it is |
| --- | --- |
| the voice's connectors (through `open_tools` and `use_tool`) | the tools the Settings service says only read (`POST /v1/initiative/reads`): classified as reads by the catalog or the tenant file, or declaring `readOnlyHint` when the connector was accepted (one that declares it later is listed in Settings until somebody looks; what each server declares is kept from the lists a round asks for, so a connector a person signs in to is known too, and Settings, Connectors says per connector how many tools are used and why the others are skipped); never one listed in `writeTools`, `approval.ask` or `approval.deny`, held back by the voice's `deny` or `keep`, or that the tool policy would ask about. A public search or fetch service (marked in the catalog, or a remote server with no sign-in) is left out |
| `<mount>__open_page`, `__take_snapshot`, `__wait_for`, `__scroll_page`, `__close_page` | the pages of one site in a signed-in browser profile, through the guard's [read mode](../servers/browser.md#a-mode-that-can-only-read); only where code hands the round a start address for that mount, and only an address code gave or a snapshot showed is opened. The maker never has them |
| `recall` | the voice's memory, with the voice's own tags added by the head, whatever the model asks; a voice with no client gets nothing tagged `client:*` |
| `my_chats` | what the person wrote to the voice in the last seven days |
| `web_search`, `web_fetch` | where the voice mounts `websearch`; `web_fetch` opens only a page the search provider cited, compared whole, taken from the answer's data and never from its words |

- **Addresses.** A search query may carry no host, address or IP, and no long random-looking run found in what the round has read. A connector's arguments are held to the same (a mail address is a search term, and an argument that names one item, such as an id or a path, may hold its code but never a URL). What a model rewrites in its own words is not caught: it can still reach a search engine as a query.
- **The record.** `hand_over` takes up to 20 matters in a fixed shape (title, why, open or settled, sources, deadline, the work worth preparing), checked by a schema; a web source must be a page the search listed, and text is kept as plain text, without codes where it is about signing in. A matter is settled only when the round read one of its sources, with the time each source last changed where the connector says it, so a later change reopens it. They are written with `services/matters`; one the person used, refused or put off stays so. The recorded matters are given to the next round as data, apart from its instructions: up to 30 open ones and up to 30 marked `closed` (what the person answered, those on one of the round's new items first and then the latest, and what was settled on a visited page), which the round is told never to report again, nor the same thing from another source. The code holds it too (`unansweredFindings`): a matter that shares a source with an answered one is dropped, unless it says in `unlikeClosed` what makes it another thing or is already open. With exactly the sources of the answered one it also needs one of them to have changed, and one put off waits for its return time whatever it says.
- **What a call carries.** A connector's tool is one line, its name and first sentence, in the instructions; the model reads the schemas it needs (15 at a time) and calls them with `use_tool`, so the list of tools is the same at every call and a voice with many costs a line each (up to 300 tools). Of an answer over 5,000 characters the first 3,000 and the last 2,000 are shown, with how much is missing and `read_more` to read it (a part never shown settles nothing), and an opened schema keeps only the start of each description. On an Anthropic model the instructions, and with them the tools, and the latest message (a tool's answer included) carry cache marks, so each call reads what the one before sent from the cache; the last call of a run is given other tools and is paid in full. Other providers cache on their own.
- **Limits.** 24 model calls, 60 tool calls of which 10 web searches, 100,000 tokens and 5 minutes a round, connecting included. When one is near, the last call is given `hand_over` alone and keeps the matters that hold. A round that still hands nothing over writes nothing and is asked once more, as is one that failed; one that handed over is not. Before each round of a pass and before writing, the person and their switch are asked again.
- **What a round cost.** How it ended, the limit that brought it to its last call, its model calls, its prompt tokens (and how many were read from the cache) and completion tokens (reading and making) are on the person's check record (`initiativechecks.rounds`) and in one log line.
- **What already asks the person** (a Vera Code question's card and pull request, a chat paused on an approval, an artifact with a question unanswered) is no matter: a round's answer that names one says so, and a matter resting on such a ref, with nothing else but the same tracker item's opaque id, is dropped, and one already recorded is not shown beside the question (`asked.js`). A card or a pull request is matched whole (`LOR-1` is not `LOR-12`), an artifact by its id or its own address, never by its slug as a word. No ref is told to a round that did not read it, so one voice's work reaches no other.
- **A source the check cannot read** is logged with why, in words of ours: the tool and the kind of its error, never its text.
- **One person's share of a pass.** A person's rounds take at most 10 minutes of a pass (`check.js`); those left are kept and asked first at the next check, as is one the plan's window stopped.
- **Cost.** Every call is booked with `context: "initiative"`, the web search included, on an account background work may spend; the window is asked again at each step, and the model client does not retry by itself, since a retry would not ask as background work.

### The maker

After the reader, up to two of the matters it found worth preparing are made (`maker.js`), within the same five minutes. The maker is another model run that is given one matter's record and nothing else of the reader's: no connector, no browser, no web, no memory.

| tool | what it is |
| --- | --- |
| `write_file`, `read_file` | the folder `Vera/<date>-<matter>` of the voice's [workspace](../servers/workspace.md) |
| `run_code` | a sandbox run that is [offline](../servers/workspace.md#offline-runs): no network, no leased key, and not the voice's folder but a copy of the matter's folder and, read-only, of the files the record names; set by the head and enforced by the service and its container guard |
| `ask_person` | the one thing only the person knows; it ends the making |
| `done` | the files that are the work |

- The files are the person's own: nothing is shared, published or sent. They are on the Files page of the voice, and the matter's record names them (`prepared`), or holds the question.
- A voice that does not mount the workspace, or whose `deny` or `keep` leaves out `workspace_write`, records matters and makes nothing; without `workspace_run` it writes text files only.
- A matter that has its work keeps it when found again, until one of its sources says something else; then it is made again. One that was not finished is tried once more by a later round that finds it still open.

### The last pass

After a person's rounds, one call with **no tools** reads the open matters of every voice (`lastPass.js`), orders them by deadline and consequence, groups those that are one thing or that clash, and writes the opening line in the person's language (the page's at their last message, else the installation's). The answer is reduced to an order and groups of the matters it was given and short plain texts, a group's note of at most 200 characters and the opening line of at most 120, asked for at 90 (a longer one ends at its last whole sentence, else at a word with an ellipsis, an abbreviation such as `sig.` ending none; a matter's title likewise at 120) with no address, IBAN, phone number or long run of digits (such a text is dropped): it cannot make a matter or an action. With nothing open there is no call and no line. The line and the notes name days by their dates and are shown only on the day they were written, where the person is.

It reads the rounds' matters only (those with what a round found), never the records of the quick prompts job. It is the only run that sees more than one voice. What it says is kept with the person's check record (`initiativechecks.brief`), not as matters, and no reader or maker is ever given it.

`GET /api/tenant/initiative/matters` is what a screen reads (`feed.js`): `{ line, rows, checked }`, `line` being `{ text, about }` with the matters it speaks of. A row is `{ id, voice, voiceLabel, title, summary, deadline?, state: "blocking" | "waiting", work, sources, note?, also? }`, in the pass's order, a group as one row with its `note` and the others under `also`; `work` is files of the voice's workspace (`{ kind: "file", path }`) or the one question (`{ kind: "question", text }`, which makes the row blocking). `checked` is what was found settled in the last 48 hours. A matter closed since the pass is gone from the answer. A group's note goes when any of the group is closed or of a voice taken away; the line goes when a matter it speaks of is closed, or any matter the pass read is no longer the person's. "Clear suggestions" removes it too.


### What cannot wait

The last pass may name matters that cannot wait, each private unless it says otherwise (`brief.urgent`). A mark not pushed yet is kept by the passes after it while its matter is open and its deadline ahead. Whether one is pushed is code (`urgent.js`), looked at at the end of every check, with or without rounds, and also while the plan's window holds the rounds, since a push asks no model. It is pushed when its deadline is ahead and within 24 hours (a person waiting for an answer today is recorded with today as its deadline); it does not rest on chats alone, which push by themselves, nor on what already asks the person (a question, a paused chat, an artifact); it is between 06:00 and 22:00 where the person is; fewer than two were pushed to them that day; and it was not pushed that day, nor ever for a deadline on the same day (`pushed` on the check record).

The head asks the escalation service (`POST /initiative/urgent`, `initiative-route.mjs`, a signed person and no capability), which words it and sends it to all their devices at once: the matter's title, when it is due and the start of what was found, within the 90 characters of a notification (left out where that holds a link, a phone number or an account, and for a mark kept from an earlier pass, which was given for what the matter said then). For a voice other than the one the person's new chats start on, for a private matter and for a title with a link, a phone number or an account it says only when it is due and the kind of source it comes from ("from a mail"), with the voice's name where it is another voice. It answers `ok` only when a device took it; otherwise, and when the service cannot be reached, the next check tries again while the matter still holds. To a person who is in Vera at that moment nothing is sent and the next check asks again. A matter is marked `seen`, not sent and counted for none of the day's two only once they have read the new chat's list (`GET /api/tenant/initiative/matters`, `listedAt`) after it was marked and within the 24 hours before its deadline; a deadline moved to another day is marked anew. A push that did not leave is warned of once a day for each person.

A press opens `/c/new?spec=<voice>&matter=<id>`, the screen's own "Open in chat", which finds the matter under a group's row too and reads the list once more when the kept one does not have it.

### What the screen shows

With the installation's switch off the page asks nothing and the screen is as it was: the client asks for matters only where `/api/config` says `initiativeEnabled`, and the head keeps that answer for a minute, so a change shows at the next load after it.

`useMatterRows` (`Chat/Initiative/matterRows.ts`) maps the answer above to rows of the list: one row per matter or group, the first open when no run is stopped, its deadline, prepared files and question as facts, the matters grouped with it as items. They join the list once the questions are known, so a stopped run stays first; a matter stops nothing and is announced in its own words. "Open in chat" is a link to `/c/new?spec=<voice>&matter=<id>`, with no word of the matter in the address: the new chat reads the matters, then puts the title, summaries, files and sources in the composer, not sent. "Done", "Tomorrow" and "Not interested" are `POST /api/tenant/initiative/matters/:id` `{ action: "done" | "put_off" | "not_interested" }`, for every matter of the row; put off returns at 06:00 of the person's next day, and a matter already refused, done or settled stays so. `checked` is one quiet line. The opening line takes the greeting's place on the root voice's new chat, with the titles it speaks of under it; with no line the greeting is as before. A temporary chat shows none of it.

The copy of the first screen kept on the device (`Boot/bootCopy.ts`) holds no word of a matter, only how many rows there were, so their room and the heading's are held while they are read.

## Matters: what Vera noticed, and what became of it

One record per matter in the collection `matters` (`Matter`, `packages/data-schemas`, `createMatterMethods`; the lifecycle is `api/server/services/matters`): `user`,
`voice` (the model spec's name), `title`, `sources[]` (`kind`, `ref`), `fingerprint`, `deadline`, `prepared[]`, `state`, `stateAt`, `returnAt`, `over`, `expiresAt`.

- **Identity.** The voice and the sources' kinds and refs: the same matter found twice is one record (`key`, unique per person). A source may also say what would change the matter (`version`: where a conversation stands, a schedule's state, a memory's words); only a hash of those is kept.
- **States.** `open`, `shown`, `used`, `put_off` (with `returnAt`), `refused`, `settled`. A used, refused or settled matter is not proposed again while its sources say the same, and a different version reopens it (what was prepared is dropped with the old one). In a round, one the person answered (used, refused, put off) also holds off every finding that shares a source with it, a changed source included, unless the finding says what makes it another thing or is a matter already open. One put off comes back at its return time and not before. A matter settled because its occasion ended (`over`: a schedule stopped waiting) is reopened by the next finding.
- **Scope.** Every query carries the person. A voice's read (`getVoiceMatters`) requires the voice, so one client's material is not read by another voice's round.
- **Removal.** 90 days after it was last found or acted on (a TTL index on `expiresAt`), with "Clear suggestions", with the account (`eraseUserData`, so self-deletion, an administrator and the operator's script), and, for one resting on a single chat (a source of kind `topic`), with that chat (`deleteConvos`, and the job removes what it wrote for a chat deleted during its pass; a chat the retention expires is not deleted this way, and its matter goes with the 90 days). The job reads nothing of a person whose deletion has begun, and a pass that was already running removes what it wrote. Nothing of a matter's text is logged.

The quick prompts job is the one writer today. A matter that is closed leaves the digest before the model sees it; each prompt written is recorded as a matter, prepared as that prompt; a schedule that no longer waits settles its matter (only when the schedules were read and all of them fit the digest); and the screen leaves out a prompt whose matter was closed since it was written. Nothing on the screen marks a matter used or refused yet.

**Specs.** `api/server/services/matters/__tests__/matters.spec.js` (the lifecycle), `api/server/services/quickPrompts/__tests__/quickPrompts.spec.js` (a real Mongo in memory: the digest's bounds, the second person's rows never entering it, the
unchanged-hash stop, the idle-person skip, the hourly bound, the count never over `max` and never padded, the messages read and their bounds, the restatement check
on realistic pairs, the follow-up that moved on, the tenant fallback, the stale rule) and `memoryDigest.spec.js`; client
`Chat/Input/__tests__/ConversationStarters.spec.tsx` (a tap never submits; a follow-up opens its conversation with its words in that draft) and
`Chat/__tests__/Landing.spec.tsx` (no description and no contact line).
