# Several users on one installation

LOR-637 (runs, questions and pushes belong to the user who started them), LOR-638 (memory and browser profiles
belong to a user), LOR-639 (roles and capabilities), and pages and artifacts (their documents belong to the person whose
conversation made them). One installation, one tenant file, many people: each sees and
answers only their own, and what a person may do is what their role grants.

Several people use one installation, always: there is no single-user mode and no flag. A call with no signed identity is refused,
and a record with no stamp is the owner's (`access.owner`, required in the tenant file).

In the head the tenant layer is active exactly when the rendered tenant configuration is present (`TENANT_ACCESS` set; every rendered tenant has it and `assistant doctor` checks it): every person is then checked against roles, and with `TENANT_ACCESS` unset the head is plain upstream LibreChat, which is how the fork's own and upstream specs run it.

## The tenant file

```yaml
access:
  owner: owner@example.com          # required: an administrator, and who old records belong to
  ownerUserId: 64f0c0ffee0000000000abcd   # the owner's head user id
  member:                           # the built-in role of everyone in no declared role
    grants: []                      # settings.read settings.write credentials.write users.manage dispatch.use browser.use skills.create
                                    # connectors.add_supported connectors.add_custom browsers.add repositories.add secrets.write
    voices: ["*"]
    connectors: ["*"]
roles:                              # the head's roles (sync-roles) now also carry the product's own grants
  - name: sales
    members: [sam@example.com]
    grants: [dispatch.use]
    voices: [support]
    connectors: [crm]
servers:
  - name: browser-sam
    owner: sam@example.com          # a profile is one person's; required on every browser mount
  - name: hindsight
    memory: personal                # one memory archive per person, the gate binds it
```

Every field has metadata in `packages/core/tenant-fields.mjs` (label, help in Italian and English, group, restart
class). What the schema refuses: an `access` block with no `owner`; a role or `member` naming a voice or connector the
tenant does not have; `grants` on the `admin: true` role (it holds everything); `servers[].owner`
on a service of the installation (`dispatch`, `escalation`, a memory server, `skills`, `watch`, `pages`, `artifacts`), or
absent on a browser mount; `scope: user` on anything but a personal memory server (`memory: personal`).

## Who a person is: the signed identity

The head authenticated the person; the host services are on loopback behind one shared bearer each and cannot tell
two people apart. So the head says who is calling, in one header, signed:

```
x-assistant-identity: v1.<base64url {uid, email, iat, exp, aud?}>.<base64url HMAC-SHA256(identity.key, "v1." + claims)>
```

`packages/core/identity.mjs` signs and verifies it (`verifyIdentity` never throws; a missing, malformed, forged,
expired, future or wrong-audience value is a refusal). The key is `<config home>/identity/<tenant id>.key` (0600 in a 0700 directory, 32 random bytes, beside the credentials and not in the
state directory, because the worker permission policy treats the config home as a credential store; created by `assistant render` through a temp file and a link so a race never leaves an empty key, never rotated or overwritten by it, `packages/core/identity-key.mjs`), written into the head's
`secrets.env` as `ASSISTANT_IDENTITY_KEY` and read per request by every host service. A lifetime is at most 300
seconds (the head signs a fresh value per request, 60 s by default). A user id in a request body, a query string, a
tool argument or an MCP `_meta` is never read: the model and a page can name any user, and cannot sign one.

The role is **not** in the header. It is resolved from the tenant file by email (`packages/core/capabilities.mjs`):

1. the owner (`access.owner`) and the members of the role marked `admin: true` are administrators: every capability,
   voice and connector, except the ones that belong to one person (below);
2. a member of a declared role (`roles[].members`) holds that role's `grants`, `voices`, `connectors`;
3. everyone else holds `access.member`.

So a role edited in the file applies to the next call, and nothing the head signs can widen what the file grants.
`sync-roles` keeps the head's own role records converged on the same file.

### A voice and its connectors that belong to one person (LOR-1122)

A voice with `owner: <email>` (`voices[].owner`) is that person's alone: nobody else sees it in the picker, in Settings or in a run, and
`canUseVoice` refuses anyone but the owner, the installation's owner and every administrator included. A server with `servers[].owner` is
the same for `canUseConnector`; a browser profile, a mailbox or a person's own connector already carried it. This is how the owner keeps a
personal voice, or a voice for his own client work, on an installation he shares with others.

- A voice with an owner mounts only servers owned by the same person and the installation's own services (memory, dispatch, escalation,
  skills, watch, pages, artifacts); the load refuses a shared server or someone else's, naming both. A shared voice cannot list an owned
  voice among its `subagents`.
- A server owned by a person may still sit on a shared voice (a person's own connector on the Connections page, LOR-838): it is reached
  by its owner only, whoever holds the voice.
- The head's sync shares the agent of an owned voice with its owner's head user alone, as a viewer, and with no role, `ADMIN` included. The
  owner needs an account in the head before `assistant sync` can share it.
- Settings shows another person's voice as a stub at its place (`{ id, foreign: true }`), refuses every change, removal, prompt or logo
  read of it, and the history entry of a change that touched it is read by its author alone. An administrator cannot make a voice
  someone else's.
- Memory is per person already (`docs/tenants.md`, "The `servers[].memory` and `voices[].client` fields").

## Capabilities

| name | holds |
| --- | --- |
| `settings.read` | see the Settings area and its history |
| `settings.write` | change features, voices, connectors, appearance; undo |
| `credentials.write` | set, replace or remove a credential (never read back) |
| `users.manage` | change who holds which role |
| `dispatch.use` | start workers, see and answer one's own runs, gates and questions |
| `browser.use` | use one's own browser profiles, their panel and "take control" |
| `skills.create` | write personal skills on the head's Skills page (LOR-708); off for the built-in member role, on for administrators |
| `connectors.add_supported` | add a connector from the catalog of supported services (LOR-770); nothing of what `settings.write` changes besides |
| `connectors.add_custom` | add a connector by its address, one the catalog does not list (LOR-770); nothing besides |
| `browsers.add` | make a new, empty browser profile (LOR-770); using it is `browser.use` |
| `repositories.add` | add a repository of one's own (LOR-940); only its owners are offered it, an administrator included; held by `dispatch.use` |
| `secrets.write` | name a key a connected machine may read, say which machines and which person may, and set its value (LOR-975); reading a key needs the grant on the key, never this capability |

The three additions (LOR-770) are one switch each, per role, in the Settings area (People and roles, "What they can do"). Today's grants already
hold them, so no installation loses anything: `settings.write` holds all three (whoever may change the connectors may add one) and `browser.use`
holds `browsers.add` (a person who uses their own profiles has always made them). A role that has either is shown with those switches ticked and
fixed, naming the grant that holds them; one that has neither ticks them on their own. The rule is `IMPLIED` in `packages/core/capabilities.mjs`
(the head's `tenantAccess.js` carries the same table, and its test compares the two on the same fixture). Taking profile creation from a role
that holds `browser.use` is not possible: `browser.use` still holds it. `dispatch.use` holds `repositories.add` the same way (LOR-940).

`can(tenant, who, capability)` is the one question every surface asks. The `settings.*`, `credentials.write` and
`users.manage` grants are always read from the file (an unnamed caller never holds
them). `canUseVoice` and `canUseConnector` answer for a role's `voices` and `connectors`.

A role's `connectors` list the OUTSIDE services a person's assistant may use (Linear, a mailbox, the web, memory). The installation's own
services are not on it, because something else already decides who reaches them (`packages/core/service-servers.mjs`, rendered into
`TENANT_ACCESS` as `serviceServers`, read by `canUseConnector` and the head's `canReachConnector`): `dispatch` follows `dispatch.use`,
`skills` and `artifacts` follow the section of the same name, `watch`,
`pages` and `escalation` reach everyone (each keeps one record per person). A browser mount is not on the list either: it names its owner
(`servers[].owner`, required with several users) and an owned server is that person's alone whatever any role lists, so the list never
decided it. The Settings pickers (a role's, and "everyone else"'s) therefore show connectors only; a role that still names one of the
services in its list loads as before and the name is simply ignored.

With several users, when the person's reach removed a service a voice mounts, the head adds a short system note to that turn
(`tenantReach.js`, appended to the run's `additional_instructions`, never to the voice's stored instructions) naming the services the
person does reach through this voice and saying the others its instructions describe are not available to them. It names only what is
reached, never what was removed, and is absent for the owner and for a person who loses nothing.
The head reads the same rule from `TENANT_ACCESS`, so a
second account somebody created by hand is shown no Settings area unless the file grants it.

## Where agents are made, and what a person sees (LOR-695, LOR-696)

`access.agents` is `central` (default) or `personal`. With `central` the voices are the only agents and are edited in Settings
(Voices, which also holds "which other voices it may ask" and, under the list, the choice between `central` and `personal`); nobody gets the head's agent builder, its marketplace or a per-feature
"Admin settings" button (the dialog never renders: role permissions have one source, this file). With `personal` the roles whose
`sections` hold `agents` also build their own agents beside the voices; a voice is opened or changed in the builder only by its
author, the sync account, so an edit made there is never overwritten by the next sync. LibreChat's ADMIN role keeps the agent API
(the sync signs in as an administrator and writes the voices through it), so `interface.agents.create` stays on and the builder is
closed by `endpoints.agents.disableBuilder`, the section list and the builder gate in `routes/agents/v1.js`. The `memory` section governs our memory page only.

Each role and `access.member` carry `sections`, the parts of Vera its people see: `agents` (only with `personal`), `skills`,
`schedules` (scheduled chats), `files`, `connections` (the Connections page: a person's own connectors, the ones they sign in to, their own browsers), `artifacts`, `memory`, `approvals`. Unset is every
section, which is what everyone saw before, so a tenant that names none changes nothing; `[]` is chats only. The owner and the
admin role see everything (`sections` on the admin role is refused). Chats, the browser panel (`browser.use`) and the task tray
(`dispatch.use`) are not sections.

Each role and `access.member` also carry `approval` (LOR-1120): `maxMode`, the most permissive approval mode (omp's `always-ask-cached`, `always-ask`, `write`, `yolo`) its people may choose for their own assignments, and `allowPatterns: false` to take away the shell commands they could list as never asking. Unset, nothing is held back; on the admin role it is refused (an administrator holds no bound). A person sets their own from their own settings page and the role only bounds it (`capabilities.mjs`, `accessOf().approval`; `packages/core/approval.mjs`); `docs/servers/settings.md`, "Approval of assignments". `capabilities.mjs` (`sectionsOf`, `canSee`) is the one rule; the head mirrors it
(`tenantAccess.js`, cross-checked by a spec).

Each role and `access.member` also carry `models` (LOR-699): the models, as `<provider id>/<model id>`, that its people may pick besides their
voice's own. Empty (the default) is the voice's own model only; the owner and the admin role may pick every model (`models` on the admin role is
refused). `capabilities.mjs` (`accessOf().models`, `modelsOf`) is the rule.
The head reads it from `TENANT_ACCESS` (`tenantAccess.js`, `modelsOf`, cross-checked by a spec) and `/api/config` answers it as `allowedModels` for
the signed-in person (`["*"]` for every model), with `modelChoices`, the providers and models they may pick under the names the picker shows
(from `TENANT_MODEL_CHOICES`).

Each role and `access.member` also carry `voicePicker` (LOR-761, off by default): whether the people in it see the voice picker. The
owner decided on 2026-10-30 that a member should be able to ask anything before understanding voices, so the switch is off for every role
until someone turns it on, and the owner keeps the picker for themself by having it on for the role that lists them (the `admin: true`
role takes the switch too; its members hold every voice either way, and the switch is all it decides for them). `capabilities.mjs`
(`accessOf().voicePicker`, `canPickVoice`) is the rule: the `voicePicker` of the first declared role that lists the person's email,
else `access.member`'s; an owner listed in no role follows `access.member`. The head reads it from `TENANT_ACCESS` (`tenantAccess.js`,
`canPickVoice`, cross-checked by a spec) and `/api/config` answers it as `voicePicker` for the signed-in person.

With it **off** the person's start voice is the voice marked `softDefault` when their role holds it, else the first voice the role holds
(`startVoice`, `tenantVoices.js`). `/api/config` marks that spec `default`, which the head's `getDefaultModelSpec` returns ahead of the
last conversation's spec, so every new chat opens on it; the header picker, the `@` mention of a voice and a `?spec=` link are gone for
them (the list of voices stays in the config, for the conversations already on another voice). The server does not trust the screen:
`tenantVoiceGate` **refuses** (403 `tenant_voice_picker_off`, it/en by `Accept-Language`) a request that starts a NEW conversation
(`conversationId` absent or `new`) on any voice but the start voice, whether it names it by `spec`, by `agent_id` or as an added
conversation, and it does not move the request to the default voice instead: a stale tab, a scheduled run or an API call that named a
voice gets an answer saying so, never another voice's answers under its name. A conversation that already exists and belongs to the
person keeps working on its own voice (the gate reads the stored conversation, `getConvo`, only when a non-start voice is named, and a
lookup that fails refuses); posting another voice to an existing conversation is refused the same way. The voices the role does not
hold are refused as before (403 `tenant_voice_forbidden`). Client voices are unchanged: they stay reachable as the default voice's
subagents. Turning the switch on brings the picker back on the next load.

A routine (scheduled chat) is not a person starting a chat from the picker. One the head's scheduler fires keeps running on its stored voice
whatever the switch says: the fire carries the signed trigger identity and a schedule occurrence, which the gate reads from the server-side
request flags and never from anything the client sends. Where a routine is saved, a person with the picker off may give it only their start
voice (`tenantScheduleVoiceGate`, 403 `tenant_voice_picker_off`; the schedule form offers just that voice), and a routine that already has
another voice keeps it through edits. A favourite (pinned voice) that points to another voice is not drawn with the picker off; the stored
favourites and their order are untouched, so turning the picker on restores them.

A project and a conversation may each carry a model of their own (LOR-703, `modelOverride`, a `<provider id>/<model id>`): the project's is its
default, set in the project's settings (`PATCH /api/projects/:id`), the conversation's is set from the composer chip (`PUT
/api/convos/:id/model-override`, or the first turn's body for a conversation that is not saved yet). A turn runs on the conversation's choice, else
the project's, else the voice's own. The route refuses a model the person's role does not list (403 `model_not_allowed`), and the head checks again
at execution (`services/tenantModel.js`, called from `initialize.js`), so a value written straight to the database, sent by API or kept after a
role lost it never runs: that choice is skipped for the turn (the next one in the order is tried) and the run's `additional_instructions` carry a
short note, in the person's language, telling the voice to say so once. The voice's stored agent is never changed. Titles, activity labels and
subagents keep their own models.

In the head the conversation's choice is a chip in the composer's control row (`components/Chat/Input/ModelChoice/ModelChip.tsx`): it shows the model
in use and, in its open list (a bottom sheet under 768px), says whether it comes from the conversation, the project or the voice; the list holds only
the models of `modelChoices`, grouped by provider, with a last row that clears the conversation's choice and says what it returns to. It is hidden
when `modelChoices` is empty or the conversation is not an agent's. The project's default is the same list as a radio group in the project's edit
dialog (`ProjectModelField.tsx`), saved with the dialog's Save.

| Section | Rail | Our route that refuses (403 `SECTION_NOT_GRANTED`) | Head role bits `sync-roles` writes |
| --- | --- | --- | --- |
| agents | builder | `POST/PATCH/DELETE /api/agents`, `expanded`, `versions`, `actions/:id`, avatar | AGENTS.CREATE |
| skills | skills | `/api/skills` | SKILLS.USE, CREATE |
| schedules | scheduled chats | `/api/schedules` | SCHEDULES.USE, CREATE |
| files | files | none: a person's own files, no data of anyone else's | none |
| connections | MCP settings | `/api/mcp` use routes | none: MCP_SERVERS.USE is always held (#219), because every voice's tools are MCP tools; the panel is hidden by its rail entry and refused by its routes |
| artifacts | artifacts | `/api/artifacts/items*` | none |
| memory | memory page | `/api/memory-browser/items` | MEMORIES.* only where the head has its own memory |
| approvals | approvals | `/api/approvals/ledger` | none |

**A person's skills are their own (LOR-696, LOR-920).** The `skills` section governs the skills page; it does not decide what a voice
loads when a person chats with it. What the reflection loop learns from a person's conversations, what they write in chat and on the
skills page, and what their coding agents add are that person's **library** (`<working copy>/people/<key>/skills`, `docs/skills.md`), and
the head resolves a library for that person alone, keyed on the signed-in session, never on anything a request or the model sends: another person's
skills are not in the list the voice is shown, cannot be read by name (not found), and are not reachable through `/api/skills` or
`/api/agents/skills`, an administrator included. (Before the libraries, the learned skills were one pool the owner and the `admin` role could
read, `DEPLOYMENT_SKILLS_OWNER_DIRS`; the render no longer sets it, and the skills service moved that pool into the owner's library.) The product's own skills (`skills/shared` and `skills/head`, which name no
person and carry how the assistant behaves: asking, memory, handoffs, artifacts) are for everyone, whatever their sections, so
a member's voice behaves like the owner's.

**Team skills and personal skills (LOR-707, LOR-708).** Two more kinds of skill sit beside the product's and a person's own, and
neither is the owner's. The **team's skills** are written by an administrator from the Settings area (`settings.write`, through the
skills service, `docs/skills.md`) into `<working copy>/team`, which `DEPLOYMENT_SKILLS_DIR` lists: every person and every voice resolves them. A **personal
skill** is a skill of the head's own skills page (which, in a tenant of this product, writes the person's library; the database ones are copied there by the cutover, `docs/skills.md`):

- creating, importing and editing one is the `skills.create` capability of the person's role (`requireSkillCreate`, a 403
  `CAPABILITY_NOT_GRANTED` naming it, and `canCreateSkill` for the agent's own authoring tool). It is off for `access.member` and
  for a role until it is granted, on for the owner and the admin role. `sync-roles` also ties the head's `SKILLS.CREATE` bit to it
  (`sections.mjs`), so the role record and the route agree; the `skills` section alone opens the page (`SKILLS.USE`) and no more;
- a personal skill is resolved and readable by its **author alone** (`ownsPersonalSkill`, `Skills/personal.js`): not in the list, not
  by id, not by name through the `skill` tool and `read_file`, not in an agent's allowlist, not through `/api/skills` or
  `/api/agents/skills`, an administrator included. The ACL still says who MAY be given a skill, and this rule is on top of it: a
  skill shared with a person, or made public, before this rule or by hand, is still the author's alone, and sharing one is refused
  (`PUT /api/permissions/skill/...` answers 403). The author is read from the skill document, never from the request;
- a voice's allowlist is the team's choice and a personal skill is the person's, so the person's own skills are added to every
  voice's catalog on top of the allowlist (`markPersonalSkillIds`, `resolveAgentScopedSkillIds`), and the `$` picker offers them there
  too (`personalSkills` in `/api/config`); an agent that turned skills off keeps them off.

Anyone the role bits allow creates a skill only with `skills.create`. A role that
held `skills` before `skills.create` existed lost the create bit at the next `assistant sync` (add `skills.create` to its `grants`
to keep it).

`sync-roles` writes the union of a role's raw `capabilities` and the bits its sections need, and AGENTS.USE and MCP_SERVERS.USE always
(every voice is an agent and every voice's tools are MCP tools: before this a role made in Settings, with no bits, could not open a chat,
and before #219 one without `connections` held no tools). WEB_SEARCH.USE, the bit the head reads before it lets a model use its provider's
own web search (LOR-721, `docs/servers/websearch.md`), is the one bit that follows a connector: a role holds it when its `connectors` list the
`websearch` connector or list none, the member role likewise. With `central` it forces AGENTS.CREATE and
MARKETPLACE.USE off and the schema refuses a role that names them. The USER document is converged on the member's sections only
on the bits they touch. The head re-seeds `interface.schedules` and `mcpServers` on every start, so the route gates above, not the
bits, are what hold between a start and the next sync.

**Should a normal user see the MCP settings?** Only when a connector signs each person in with their own account (OAuth, a
personal mailbox): that sign-in happens in this panel. The default is every section, so today's tenants keep it; to hide it, drop
`connections` from the role. When shown it lists only the connectors the person can reach (`canReachServer`) and never offers add,
edit or remove to anyone but an administrator.

## Who owns a record

`packages/core/scope.mjs`. A caller comes from the header (`callerFromHeaders`; `authorize` adds the capability
check). A request with no identity is a 401, a record belongs to the user it was stamped with, and **a record with no stamp
belongs to the owner**: that is the whole migration of an installation that grows users (nothing is rewritten). An
administrator does not read another person's records, and not even the owner reaches a server that has another
person as its `owner`. A record that is not yours is "not found", never "forbidden".

## What is scoped, and where

| Surface | How it is scoped | Where |
| --- | --- | --- |
| Runs (`list_runs`, output, answer, send, and the head's per-conversation list, counts and transcript pages) | stamped `userId` on reserve, filtered by `ownsRecord` (the conversation index is filtered the same way); the cap stays global | `dispatch-mcp/dispatch.mjs`, `run-index.mjs`, `server.mjs` (aud `dispatch`) |
| Gates and handoffs | the gate carries `userId` (a run's gate takes the run's); `/head/gate*` check the key, the identity (aud `escalation`, `dispatch.use`) and that the run is the caller's | `harness-local/gate-broker.mjs`, `escalation/head-gate-route.mjs` |
| Pushes | the flat `subscriptions.json` and `presence.json` are filtered by the recipient; an entry with no `userId` is the owner's; `say` posts through the recipient's own inbox sender and refuses rather than borrow another's | `dispatch-mcp/librechat-say.mjs` |
| Browser questions | keyed to the signed identity; `chat-decision` only from the user asked; push and close to that user | `escalation/browser-gate-route.mjs` |
| Bot challenge, password request | go to the profile's owner (`servers[].owner` email, then `inbox.senders[].email` or `access.ownerUserId` to a user id); no owner or no id means refused | `escalation/profile-recipient.mjs` |
| Browser panel | each viewer is streamed only the profiles they can reach; another person's is never even read | `browser-guard/live-server.mjs`, `live-reader.mjs` |
| Memory | `servers[].memory: personal` on the memory server (one archive per person: owner keeps the bare bank, others `<identity>-<id>`; the rendered URLs carry `{{ASSISTANT_USER_BANK}}`) and `memory: group` for the shared one; the gate binds the bank | `core/memory-bank.mjs` |
| Watches, scheduled-run notices | a watch carries its user; the notifier runs one pass per inbox user | `watch-mcp`, `routine-notify/passes.mjs` |
| Artifacts | `artifact.json` carries the `userId` it was published for and, once the owner shares it (LOR-759), `share: { everyone, users }`; list, open, `seen`, close, sweep, thumbnail and files are scoped to the owner and to the people it is shared with, who read it only (a write is a 403 `read_only`, anyone else gets "not found"); the push of a new one and the close of its notification go to the owner's and the readers' devices; a publish over another person's id, or one only readable, is refused as taken | `artifacts/store.mjs`, `http.mjs`, `tools.mjs` (aud `artifacts`), `escalation/artifacts-watch.mjs`, the head's `publishedArtifacts` service and route |
| Spend ledger (`GET /api/tenant/usage`) | every row carries its `user`; a person reads only their own rows, an administrator (`accessOf(user).kind === 'admin'`) may pass `scope=all`, and a member who passes it gets their own rows and `scope: "own"` in the answer; a coding-agent run's rows belong to the person whose run it is | the head's `routes/tenantUsage.js`, `services/tenantRunLedger.js` (`docs/usage.md`) |
| Pages | each page carries the `userId` of the person whose conversation created it; read, list, search, edit, delete, history and restore are scoped, a parent has to be the person's own, the count and size caps are per person | `pages-mcp/pages.mjs`, `tools.mjs` (aud `pages`) |
| Claude and ChatGPT plans | each person may sign in to their own account under Settings, Accounts (`/api/tenant/accounts`, audience `settings`), and an administrator (`users.manage`) connects any number of accounts and gives each to people (LOR-722); each account carries a prefix of its own and a note naming who it is given to, and before every request of a turn the head asks the Settings service which accounts the verified session user may spend and sends `<prefix>/<model>` of one of them (the next when it answers with a limit, unless the person turned that switch off in their Settings: then the one account they chose, LOR-812), so a turn is served only by accounts given to that person: the proxy runs with `force-model-prefix`, which refuses a request with no or another prefix; a person with no account given is not offered the models and a turn that reaches one fails saying to connect one or ask an administrator; a member lists the accounts given to them and the ones they connected, an administrator everyone's with who holds each; signing in again to an account someone else holds asks before moving it | `core/subscription-proxy.mjs`, `settings/accounts.mjs`, the head's `tenantAccounts` route and per-turn prefix, `docs/servers/subscription-proxy.md` |

Audiences the head signs for: `dispatch`, `escalation`, `watch`, `pages`, `artifacts`, `browser-live`, `settings`. The rendered `librechat.yaml` carries
`x-assistant-identity: "{{ASSISTANT_IDENTITY:<aud>}}"` on the dispatch, watch, pages and artifacts mounts (`core/access-export.mjs`); a browser mount with `--handoff-tools` has no header to fill, its shim signs for `dispatch` itself with the head's key and the user the head starts it for (`docs/servers/handoff.md`).
`assistant doctor` has an `access` row: the key is present and private, dispatch answers 401 to a call naming no
one and 200 to the owner's signed identity.

## Pages and artifacts

Both are services of the installation (`servers[].owner` is refused on them) that keep a person's documents, so both read the person
from the signed header (`packages/core/service-access.mjs`: the one place `authorize`, `owns` and `stamp` are bound to the tenant and
the key), on every call, and never from a body, an argument or `_meta`. A call with no identity, a forged one or one
minted for another audience is a 401 (an MCP tool answers an error), and a document that is not the caller's is "not found" in every
call, with the answer an id that never existed gets.

**Who a document belongs to, by writer.**

| Writer | Belongs to | Why |
| --- | --- | --- |
| The chat voice, through the `pages` or `artifacts` MCP mount | the person whose conversation it is | the head signs that person into every call of the mount (`{{ASSISTANT_IDENTITY:pages}}`, `{{ASSISTANT_IDENTITY:artifacts}}`, per request) |
| The Artifacts page of the head (`seen`) | the signed-in person | the head signs the person into its call to the service; its own routes filter the manifests it reads from the mount by the same rule |
| An operator tool on the box (a command-line client of the API, an omp or Claude Code session with the mount in its own config) | the owner | it presents the artifacts service's **operator key** (`ARTIFACTS_OPERATOR_KEY`, file `artifacts-operator.token` beside the bearer key's, not a tenant credential so the head never holds it): a bearer-only call with it acts as `access.owner`, nobody else's. The head's key without an identity stays a 401. `assistant doctor` signs the owner's identity instead |
| A dispatched worker | the same as an operator tool, so the owner's, unless the operator wires the run's person in | a worker holds no identity of its own: a signed value lives at most 5 minutes and a worker's mount is built once at the start of a run, and the service takes no run id or user id from a worker, because a model can name any. Stamping a worker's artifact with the person who started the run needs the dispatch worker channel (`/worker/<run>`, which is bound to the run) to publish on the worker's behalf; it does not yet |
| Anything before there were several users | the owner | a record with no stamp is the owner's: nothing is rewritten |

**The operator key** (artifacts only). A static MCP header cannot carry a signed identity that lives a minute, so the box's own tools use a
second bearer. The service creates `artifacts-operator.token` on first start (0600, beside the first key's file, `ARTIFACTS_OPERATOR_TOKEN_FILE`
overrides), and a call that presents it acts as `access.owner` (with `access.ownerUserId` as its id), ignoring any identity header. It reads
and writes the owner's artifacts and nobody else's. The pages server has no operator key: a page is made in a conversation. See
`docs/servers/artifacts.md`, "The operator key", for the exact omp and Claude Code lines.

**Artifacts.** `artifact.json` carries `userId`; the service stamps it from the caller of `publish_artifact` / `POST /artifacts` (the
stamp is never in an answer). The id (the directory name) is global, so a publish over an id another person holds is a 409 `exists`
whatever `replace` says, which tells the second person the id is taken and nothing else. A sweep a person asks for (`POST
/artifacts/sweep`) reaches only their own artifacts; the service's own hourly sweep reaches every person's. The head reads the
mount directly: its list, thumbnail and ticket routes keep an artifact when the manifest's `userId` is `req.user` (`ownsRecord` in
`tenantAccess.js`, cross-checked by a spec against `scope.mjs`) or its `share` names them or is `everyone`, and a ticket is minted only for an artifact the session may read.
A ticket is a bearer value for one slug for an hour and is not bound to the person: a slug closed and published again by someone
else inside that hour is open to the holder of the old ticket (a window of an hour for a person who closed and re-published the
same id; accepted, as the ticket model already is). An artifact is private to its person until they share it (LOR-759): `artifact.json`
may then carry `share: { everyone, users }`, written only by the service for the owner, and a person named there, or anyone when
`everyone` is set, lists and opens it read only (answering, closing and sharing are a 403 `read_only`, `docs/servers/artifacts.md`,
"Sharing"); anyone else still gets "not found". The push of a new artifact (`artifacts-watch.mjs`) goes to the manifest's
person and to those it is shared with through the chat's own routing (`pushToSubscribers`, `{ userId }`), an artifact with no stamp to
the owner, and its close goes to the same people's devices (the ledger keeps who was pushed, so a close after the directory is gone
still knows whose it was; a person taken off the share has it closed at once).

**Pages.** Each page in `pages.json` carries `userId`. Reading, listing and searching, writing, history and restore see only the
caller's pages; a parent has to be the caller's own; the 500-page and 64 MiB caps count the caller's own pages, so one person filling
theirs never refuses another and no refusal says how much another person holds.

## Adding a person with a link (LOR-780)

Registration and password reset stay off in the head (`ALLOW_REGISTRATION=false`, `ALLOW_PASSWORD_RESET=false`, `deploy/compose/librechat.env.tmpl`),
so nobody can make an account or ask for a reset by themselves. The one door is a **link an administrator makes** (`users.manage`) and passes on
by hand: Vera sends no email. It is the head's own feature (`TENANT-ONLY`, `docs/fork.md`, "Invite and reset links"); the Settings service is not
involved beyond the role change that precedes it.

**From People and roles.** *Add a person* has four steps: their email, their role, what will change, then their link. Saving puts the address in the
role (an ordinary `roles[].members` change, applied like any other: it is a `render`, because the head reads who holds a role from its environment, so the head is recreated and unavailable for about a minute); when the job is done Vera
makes the link and shows it **once**, with a Copy button and the day it stops working. Closing the dialog before that leaves the person in the role, and
their row has **Invite link** (a listed person with no account yet, marked "No account yet") or **Reset password** (a person who has one, only where
people sign in with a password). The row also says "Link valid until ..." while one is pending; a new link for the same person and kind stops the old one.

**What the person does.** They open `https://<domain>/invite#<token>`, choose a name (an invite only) and a password twice, and press the button. An
invite makes the account with `emailVerified: true`, the head's role the file gives their address (`ADMIN` for the administrators' role, the role's name
when `sync-roles` has made it, else `USER` until the next `assistant apply --class sync --roles`) and signs them in, so they land in Vera. A reset
changes the password, ends every session of that person and sends them to the sign-in page (it does not sign them in, so a second factor is not bypassed).

**What a link is.** Single use, atomically: using it claims its record with one delete-and-return, so two requests racing for it cannot both win, and one
that fails after the claim for a reason of the database puts the record back (a reason of the situation, such as the person having left every role, does
not). It lives 7 days (an invite) or 24 hours (a reset). The token is 32 random bytes and is **stored only as its SHA-256** (the head's `Token`
collection, type `tenant_invite` or `tenant_reset`, expired by its TTL index), never logged, never returned again, and carried in the **fragment** of the
URL, so no server, proxy log or referrer sees it: the page reads it and posts it in a body. An unknown, used or expired link all give the same 404 and the
same page.

**Who may make one, and for whom** (`mayManagePerson` in `tenantAccess.js`, from the verified session, never from a request): someone who holds `users.manage`;
never for the owner (their password stays the operator's, `reset-password` on the machine); an administrator for anyone else; anyone else only for a person
who holds nothing they do not hold themselves (the Settings service's "you can only give what you hold", applied to the person's whole role), so a link is not
a way to become, or to act as, someone with more. **The role is not an input anywhere**: an invite is made only for an address a declared role lists, and the
role the account gets is read from the tenant file by that address when the link is made and again when it is used (a person moved to another role in between
gets the new one; one taken out of every role gets no account). Listing the pending links and who has an account is for `users.manage` only.

**`google-sso`.** There is no password: a reset is refused, and an invite's page names the Google account and goes to Google. The invite is what lets that
address in when the installation's allowed domain (`registration.allowedDomains`) would not: the OpenID strategy and the social-login check accept an address
an administrator invited (`isInvitedAddress`) while it is listed in a role, until the link runs out or, once the person has signed in and has an account, for as
long as they stay in a role. Taking them out of every role ends it. The account itself is made by the first Google sign-in and takes its head role at the next
`assistant apply --class sync --roles`; what the person may do is decided by the tenant file by their address from the first request.

The calls (`api/server/routes/tenantInvites.js`, `/api/tenant/invites`, `404` without the tenant layer): `POST /` `{ email, kind: "invite" | "reset" }` makes a link
(`201 { link, kind, email, role, expiresAt }`); `GET /` lists (`{ pending, accounts, lifetimeHours, passwords }`); `DELETE /?email=&kind=` stops one; and, with no
session and a 30-calls-in-10-minutes limit, `POST /inspect` `{ token }` (who it is for) and `POST /redeem` `{ token, password, name? }`.

## Installations that predate the access block

Nothing is rewritten. `access.owner` is required: add `access: { owner: <email> }` and `ownerUserId` (the owner's head id; the
sole inbox sender's id is the fallback) and `assistant up`: the render
creates `identity.key` and the head's env gets `ASSISTANT_IDENTITY_KEY`. Existing runs, gates, subscriptions, watches, pages, artifacts and the memory
bank are the owner's by the "no stamp means owner" rule. A fresh `assistant install` writes `access.owner` (the
administrator's email) and `ownerUserId`. To add people: an `inbox.senders` entry (with `email`) per person who should get pushes, an `owner` on every
browser mount, roles with `grants`, then `assistant up`, `assistant apply --class sync --roles` (`up` does not converge the head's
roles, so a new role and its members reach LibreChat only through this) and `assistant doctor`. A role's member needs an account in
the head: the administrator makes one with a link from People and roles (the section above), and `config/create-user.js` in the container stays
for the first administrator and for an operator at a shell; without an account `sync-roles` only warns.

## Head side (the fork, not changed here; lands with the fork import)

1. `api/server/services/tenantIdentity.js`: `identityHeaders(user, { aud })`, HMAC as `identity.mjs` (uid, email, 60 s), key `ASSISTANT_IDENTITY_KEY`, cross-checked by a spec against `packages/core/identity.mjs`.
2. (**landed**, `docs/fork.md`) `TenantDispatchClient`, `TenantEscalationClient`, `tenantRuns.js`, `tenantBrowser.js` (live stream and pictures, aud `browser-live`; handoffs, aud `dispatch`): take `req.user` and send the header on every call; remove the "runs carry no owner" note.
3. MCP transport: replace `{{ASSISTANT_IDENTITY:<aud>}}` in a server's headers with a freshly signed value per request (custom fetch on the streamable-http transport; a connection outlives a 60 s token); `{{ASSISTANT_USER_BANK}}` in a server URL, in `TENANT_MEMORY_URL` and in the memory page route, from `bankFor`. **Landed for MCP mounts** (`docs/fork.md`, "Several users: identity on MCP calls, roles and the hook context"): both placeholders resolve in `processMCPEnv` for the session's user, and a connection recomputes the identity header on every request (`MCPConnection.tenantHeaders`) instead of keeping the one it was built with. `bankOf` (`tenantAccess.js`) is what `TENANT_MEMORY_URL` and the memory page route call; the page route is wired by the routes change (`tenantBank.js`).
4. (**landed**) The PreToolUse hook context gets `userEmail`; the resume path for `/browser-gate/chat-decision` signs the answering user (aud `escalation`).
5. (**landed**) `notifications/seen` and `handled` write `userId` into the close request and check the conversation belongs to `req.user`.
6. Enforce `TENANT_ACCESS` (**landed** in `tenantAccess.js`, `tenantVoices.js`, `mcpToolHold.js`): the picker lists only the role's voices, a request naming another voice is refused (403), a tool call on a connector the user cannot reach (`canReachServer`: role `connectors`, `servers[].owner`) gets `Tool X not found` and the server's tools are not listed; `/api/config` carries `settingsAccess` from `can()`. Settings routes use `settings.*` grants (`can(user, cap)` is exported for them).

## Decisions taken

Role from the file by email, never from the header; unstamped records are the owner's; an administrator does not read another person's records; shared concurrency cap; one open handoff slot with a "busy" answer to a second person; pages and artifacts scoped like the rest (below) instead of refused; a close with no user is limited to the devices the push ledger names; a browser mount owner is an email and is resolved to a user id through `inbox.senders[].email`.

## Rules added after the security review

- **A verifier that names an audience refuses a value that names none** (`verifyIdentity`); the head always signs for one.
- **The trust state is not a worker's to read or write.** The worker permission policy asks before any read or write under the config home, the state directories (`~/.local/state/assistant`, run records, gates, push state) and the install settings `ASSISTANT_STATE_DIR`, `ASSISTANT_VAULT_KEY_FILE`, `DISPATCH_STATE_DIR`, `ESCALATION_GATES_DIR`, `ASSISTANT_PUSH_STATE`, `ASSISTANT_IDENTITY_KEY_FILE`. A worker is a model running as the same user: this is the policy's claim (it asks), not a sandbox.
- **An administrator does not see members' runs by default** (no `runs.viewAll`); a browser mount belongs to one person through `servers[].owner`. Both are reversible defaults.
