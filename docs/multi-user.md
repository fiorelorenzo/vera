# People, roles and ownership

One installation has one tenant file and any number of people. Each person sees and answers only their own runs, questions, pushes, memory, browser profiles, pages and artifacts, and what a person may do is what their role grants. There is no single-user mode and no flag: a call with no signed identity is refused, and a record with no stamp belongs to the owner (`access.owner`, required in the tenant file).

In the head the tenant layer is active exactly when the rendered tenant configuration is present (`TENANT_ACCESS` is set; every rendered tenant has it and `veractl doctor` checks it). With `TENANT_ACCESS` unset the head is plain upstream LibreChat.

## The tenant file

```yaml
access:
  owner: owner@example.com           # required: an administrator, and whom older records belong to
  ownerUserId: 64f0c0ffee0000000000abcd   # the owner's id in the head
  sessionDays: 90                    # days a person stays signed in before signing in again (1 to 365); unset is 90
  agents: central                    # central | personal (below)
  member:                            # the built-in role of everyone in no declared role
    grants: []
    voices: ["*"]
    connectors: ["*"]
roles:
  - name: sales
    members: [sam@example.com]
    grants: [browser.use]
    voices: [support]
    connectors: [crm]
servers:
  - name: browser-sam
    owner: sam@example.com           # a profile is one person's; required on every browser mount
  - name: hindsight
    memory: personal                 # one archive per person; the memory gate binds it
```

Every field has a label, a help text in Italian and English, a group and a restart class in `src/tenant/tenant-fields.mjs`. What the schema refuses: an `access` block with no `owner`; a role or `member` naming a voice or connector the tenant does not have; `grants`, `sections`, or `models` on the `admin: true` role (it holds everything); `servers[].owner` on a service of the installation (`escalation`, a memory server, `skills`, `watch`, `pages`, `artifacts`) or absent on a browser mount; `scope: user` on anything but a personal memory server; a person who is a member of two roles.

## Who a person is: the signed identity

The head authenticated the person. The services listen on loopback behind one shared bearer each and cannot tell two people apart, so the head says who is calling in one signed header:

```
x-vera-identity: v1.<base64url {uid, email, iat, exp, aud?}>.<base64url HMAC-SHA256(identity.key, "v1." + claims)>
```

`src/secrets/identity.mjs` signs and verifies it. `verifyIdentity` never throws: a missing, malformed, forged, expired, future or wrong-audience value is a refusal. A verifier that names an audience refuses a value that names none. The key is `<config home>/identity/<tenant id>.key` (0600 in a 0700 directory, 32 random bytes, created once by `veractl render` and never rotated or overwritten by it), written into the head's `secrets.env` as `VERA_IDENTITY_KEY` and read per request by every service. A value lives at most 300 seconds (the head signs a fresh one per request, 60 seconds by default). A user id in a request body, a query string, a tool argument or an MCP `_meta` is never read: a model or a page can name any user, and cannot sign one.

The audiences the head signs for are `escalation`, `watch`, `pages`, `artifacts`, `browser-live` and `settings`. The rendered `librechat.yaml` carries `x-vera-identity: "{{VERA_IDENTITY:<aud>}}"` on the escalation, watch, pages and artifacts mounts, and the head fills it with a freshly signed value on every request (a connection outlives a 60-second token). A browser mount with `--handoff-tools` has no header to fill; its shim signs for `escalation` itself. `veractl doctor` has an `access` row: the identity key is present and private.

The head signs for the people of the installation and for no one else: a guest (an account from outside, "Guests: what a guest session reaches" below) gets no value for any audience.

The role is not in the header. It is resolved from the tenant file by email (`src/tenant/capabilities.mjs`):

1. the owner (`access.owner`) and the members of the role marked `admin: true` are administrators: every capability, voice and connector, except what belongs to one person (below);
2. a member of a declared role holds that role's `grants`, `voices` and `connectors`;
3. everyone else holds `access.member`.

A role edited in the file applies to the next call, and nothing the head signs can widen what the file grants. `src/render/sync-roles.mjs` keeps the head's own role records converged on the same file.

## Capabilities

| Name | Holds |
| --- | --- |
| `settings.read` | see the Settings area and its history |
| `settings.write` | change features, voices, connectors, appearance; undo |
| `credentials.write` | set, replace or remove a credential (never read back) |
| `users.manage` | change who holds which role; make invite and reset links |
| `browser.use` | use one's own browser profiles, their panel and "take control" |
| `skills.create` | write personal skills on the head's Skills page; off for the built-in member role, on for administrators |
| `connectors.add_supported` | add a connector from the catalog of supported services |
| `connectors.add_custom` | add a connector by its address |
| `browsers.add` | make a new, empty browser profile (using it is `browser.use`) |
| `sharing` | share one of one's own chats, read only, with chosen colleagues or a role of the installation ("Chats shared with colleagues" below); off for the built-in member role, on for administrators |
| `secrets.write` | name a key a connected machine may read, say which machines and which person may, and set its value; reading a key needs the grant on the key, never this capability |

Some grants hold others, so no installation loses anything when a capability is split out: `settings.write` holds `connectors.add_supported`, `connectors.add_custom` and `browsers.add`; `browser.use` holds `browsers.add`. The rule is `IMPLIED` in `src/tenant/capabilities.mjs`, and the head carries the same table (a spec compares the two). In the Settings area, People and roles shows such a switch ticked and fixed, naming the grant that holds it.

`can(tenant, who, capability)` is the one question every surface asks. The `settings.*`, `credentials.write` and `users.manage` grants are always read from the file. `canUseVoice` and `canUseConnector` answer for a role's `voices` and `connectors`.

A role's `connectors` list the outside services a person's assistant may use (a tracker, a mailbox, the web, memory). The installation's own services are not on it, because something else decides who reaches them (`src/tenant/service-servers.mjs`, rendered into `TENANT_ACCESS` as `serviceServers`): `escalation`'s handoffs follow `browser.use`, `skills` and `artifacts` follow the section of the same name, and `watch`, `pages` and `escalation` reach everyone (each keeps one record per person). A browser mount is not on the list either: it names its owner, and an owned server is that person's alone whatever any role lists.

When a person's reach removed a service a voice mounts, the head adds a short system note to that turn naming the services the person does reach through this voice and saying the others its instructions describe are not available. It names only what is reached, never what was removed, and is absent for the owner and for a person who loses nothing.

### A voice and its connectors that belong to one person

A voice with `owner: <email>` is that person's alone: nobody else sees it in the picker, in Settings or in a run, and `canUseVoice` refuses anyone else, an administrator and the installation's owner included. A server with `servers[].owner` is the same for `canUseConnector`. This is how an owner keeps a personal voice, or a voice for client work, on an installation shared with others.

- A voice with an owner mounts only servers owned by the same person and the installation's own services; the load refuses any other, naming both. A shared voice cannot list an owned voice among its `subagents`.
- A server owned by a person may sit on a shared voice (a person's own connector from the Connections page): only its owner reaches it, whoever holds the voice.
- The head's sync shares the agent of an owned voice with its owner's head user alone, as a viewer, and with no role, `ADMIN` included. The owner needs an account in the head before `veractl sync` can share it.
- Settings shows another person's voice as a stub, refuses every change, removal, prompt or logo read of it, and the history entry of a change that touched it is read by its author alone.

## Where agents are made, and what a person sees

`access.agents` is `central` (default) or `personal`. With `central` the voices are the only agents and are edited in Settings (Voices); nobody gets the head's agent builder, its marketplace or per-feature admin dialogs, because role permissions have one source, this file. With `personal` the roles whose `sections` hold `agents` also build their own agents beside the voices. A voice is changed in the builder only by its author, the sync account, so an edit made there is never overwritten by the next sync. A role that grants `AGENTS.CREATE` or `MARKETPLACE.USE` under `central` is refused at load.

Each role and `access.member` carry:

- **`sections`**: the parts of Vera its people see: `agents` (only with `personal`), `skills`, `schedules` (scheduled chats), `files` (the Files page, `docs/head/files.md`), `connections` (the Connections page: a person's own connectors, the ones they sign in to, their own browsers), `artifacts`, `memory`, `approvals`. Unset is every section; `[]` is chats only. The owner and the admin role see everything. Chats and the browser panel (`browser.use`) are not sections.
- **`models`**: the models, as `<provider id>/<model id>`, its people may pick besides their voice's own. Empty is the voice's own model only; the owner and the admin role may pick every model. The head answers the person's allowed models and choices in `/api/config` and enforces them at execution.
- **`voicePicker`**: whether its people see the voice picker. Off by default for every role, so a new member can ask anything before understanding voices. With it off the person's start voice is the voice marked `softDefault` when their role holds it, else the first voice the role holds; every new chat opens on it. The server does not trust the screen: a request that starts a new conversation on any other voice is refused with 403 `tenant_voice_picker_off`, and is not moved to the default voice instead. A conversation that already exists keeps working on its own voice. A scheduled chat the head's scheduler fires keeps running on its stored voice; where one is saved, a person with the picker off may give it only their start voice. Turning the switch on brings the picker back on the next load.

A project and a conversation may each carry a model of their own (`modelOverride`): the project's is its default, the conversation's is set from the composer chip. A turn runs on the conversation's choice, else the project's, else the voice's own. The route refuses a model the person's role does not list (403 `model_not_allowed`), and the head checks again at execution, so a value written straight to the database never runs: that choice is skipped for the turn and the voice is told to say so once.

| Section | Our route that refuses (403 `SECTION_NOT_GRANTED`) |
| --- | --- |
| `agents` | the agent builder routes (`POST`, `PATCH`, `DELETE /api/agents`, versions, actions, avatar) |
| `skills` | `/api/skills` |
| `schedules` | `/api/schedules` |
| `connections` | the `/api/mcp` use routes (the head always lets a role use MCP servers, because every voice's tools are MCP tools; the panel is hidden by its rail entry and refused by its routes) |
| `artifacts` | `/api/artifacts/items*` |
| `memory` | `/api/memory-browser/items` |
| `approvals` | `/api/approvals/ledger` |
| `files` | none: a person's own files |

The role sync (`sync-roles`) writes the union of a role's raw `capabilities` and the bits its sections need, and always `AGENTS.USE` and `MCP_SERVERS.USE`. `WEB_SEARCH.USE`, the bit the head reads before it lets a model use its provider's own web search, follows a connector: a role holds it when its `connectors` list `websearch` or list none. Under `central` it forces `AGENTS.CREATE` and `MARKETPLACE.USE` off. The head re-applies the rendered `interface` block to the USER and ADMIN documents at every start, so that block names none of the bits the sync owns (`agents.create`, `schedules.use` and `create`, `webSearch`, `sharedLinks`): a start changes no role document, and a dry run of the sync right after one plans nothing. `render-librechat.test.mjs` holds the block against `sectionPermissions`.

**Should a normal user see the MCP settings?** Only when a connector signs each person in with their own account (OAuth, a personal mailbox): that sign-in happens in this panel. To hide it, drop `connections` from the role. When shown it lists only the connectors the person can reach and never offers add, edit or remove to anyone but an administrator.

### Skills belong to people

The `skills` section governs the skills page; it does not decide what a voice loads when a person chats with it. What the learning loop learns from a person's conversations, what they write in chat and on the skills page, and what their own tools on their machines add are that person's library (`<working copy>/people/<key>/skills`, [skills.md](skills.md)). The head resolves a library for the signed-in person alone: another person's skills are not in the list the voice is shown, cannot be read by name, and are not reachable through the skills routes, an administrator included. The product's own skills (`skills/shared` and `skills/head`, which name no person) are for everyone.

Two more kinds of skill sit beside them. The team's skills are written by an administrator from the Settings area (`settings.write`, through the skills service) into `<working copy>/team`, and every person and voice resolves them. A personal skill, one made on the head's own skills page, is readable by its author alone: creating, importing and editing one is the `skills.create` capability, a skill shared with another person is still the author's alone, and sharing one is refused. A voice's allowlist is the team's choice, so a person's own skills are added to every voice's catalog on top of it.

## Who owns a record

`src/tenant/scope.mjs`. A caller comes from the header (`callerFromHeaders`; `authorize` adds the capability check). A request with no identity is a 401. A record belongs to the user it was stamped with, and a record with no stamp belongs to the owner, which is the whole migration of an installation that grows users: nothing is rewritten. An administrator does not read another person's records, and not even the owner reaches a server that has another person as its `owner`. A record that is not yours is "not found", never "forbidden".

| Surface | How it is scoped | Where |
| --- | --- | --- |
| Gates and handoffs | the gate carries `userId` (a run's gate takes the run's); the head's gate routes check the key, the identity (audience `escalation`, `settings.write` while runs still finish) and that the run is the caller's | `src/services/escalation/gate-store.mjs`, `src/services/escalation/head-gate-route.mjs` |
| Pushes | subscriptions and presence are filtered by recipient; an entry with no `userId` is the owner's; a post goes through the recipient's own inbox sender and refuses rather than borrow another's | `src/services/notify/librechat-say.mjs` |
| Browser questions | keyed to the signed identity; a decision is accepted only from the user asked | `src/services/escalation/browser-gate-route.mjs` |
| Bot challenge, password request | go to the profile's owner (`servers[].owner`, then `inbox.senders[].email` or `access.ownerUserId` to a user id); no owner or no id means refused | `src/services/escalation/profile-recipient.mjs` |
| Browser panel | each viewer is streamed only the profiles they can reach; another person's is never read | `src/services/browser-live/` |
| Memory | `memory: personal` is one archive per person (the owner keeps the bare bank, others `<identity>-<id>`; the rendered URLs carry `{{VERA_USER_BANK}}`); `memory: group` is the shared one; the gate binds the bank | `src/tenant/memory-bank.mjs`, `src/services/memory-gate/` |
| Watches, scheduled-chat notices | a watch carries its user; the notifier runs one pass per inbox user | `src/services/watch/`, `src/services/routine-notify/passes.mjs` |
| Artifacts | the manifest carries the `userId` it was published for and, once the owner shares it, `share: { everyone, users }`; those it is shared with read it only (a write is 403 `read_only`; anyone else gets "not found"); the push of a new one and the close of its notification go to the owner's and the readers' devices | `src/services/artifacts/`, `src/services/escalation/artifacts-watch.mjs` |
| Pages | each page carries the `userId` of the person whose conversation made it; read, list, search, edit, delete, history and restore are scoped; a parent has to be the person's own; count and size caps are per person | `src/services/pages/` |
| Spend ledger | every row carries its `user`; a person reads only their own rows, an administrator may pass `scope=all` | the head's `/api/tenant/usage` ([usage.md](usage.md)) |
| Claude and ChatGPT plans | each person signs in to their own account in Settings, and an administrator (`users.manage`) connects accounts and gives each to people; before every turn the head asks the Settings service which accounts the person may spend | [servers/subscription-proxy.md](servers/subscription-proxy.md) |

### Pages and artifacts

Both are services of the installation that keep a person's documents, so both read the person from the signed header on every call (`src/tenant/service-access.mjs` binds `authorize`, `owns` and `stamp` to the tenant and the key) and never from a body, an argument or `_meta`. A call with no identity, a forged one or one minted for another audience is a 401 (an MCP tool answers an error), and a document that is not the caller's is "not found" in every call, with the answer an id that never existed gets.

| Writer | The document belongs to | Why |
| --- | --- | --- |
| The chat voice, through the `pages` or `artifacts` mount | the person whose conversation it is | the head signs that person into every call of the mount |
| The Artifacts page of the head | the signed-in person | the head signs the person into its call to the service |
| An operator tool on the machine (a command-line client, an omp or Claude Code session with the mount in its own config) | the owner | it presents the artifacts service's operator key, which acts as `access.owner` and nobody else |
| A record from before there were several users | the owner | a record with no stamp is the owner's |

**The operator key** (artifacts only). A static MCP header cannot carry an identity that lives a minute, so the machine's own tools use a second bearer. The service creates `artifacts-operator.token` on first start (0600, beside the first key's file; `ARTIFACTS_OPERATOR_TOKEN_FILE` overrides it), and a call that presents it acts as `access.owner`, ignoring any identity header. It reads and writes the owner's artifacts and nobody else's. The pages service has no operator key: a page is made in a conversation. [servers/artifacts.md](servers/artifacts.md) has the exact omp and Claude Code lines.

**Artifacts.** The id (the directory name) is global, so a publish over an id another person holds is a 409 `exists` whatever `replace` says, which tells the second person only that the id is taken. A sweep a person asks for reaches only their own artifacts; the service's own hourly sweep reaches everyone's. A ticket to open an artifact is a bearer value for one slug for an hour and is not bound to the person: a slug closed and published again by someone else inside that hour is open to the holder of the old ticket.

**Pages.** The 500-page and 64 MiB caps count the caller's own pages, so one person filling theirs never refuses another and no refusal says how much another person holds.

### Chats shared with colleagues

A person whose role holds `sharing` shares one of their own chats from its menu (Share). The dialog is the artifacts' General access dialog in its words: a search for people and roles, the list of who was added, the one General access line (only people and roles added), a preview of what they will see, a switch for the attached files, the date the copy stops working, and buttons to copy the link, update the copy, stop sharing and save.

- **What is shared is a copy.** The head's shared link (a snapshot of the chat at the moment of sharing or of the last update, read only): the people it is shared with see the messages and the tool results, the attached files only if the sharer ticked them (off by default), and can neither write in the chat nor change it (the shared page's Continue makes a chat of their own from the copy, and the original stays as it was). Updating the copy replaces it with the chat as it is now; who may open it does not change.
- **Who can open it.** The sharer, the people and the head roles they added, and nobody else: a signed-in person with no grant gets "not found", the answer for a link that never existed, so a signed-in person cannot tell whether a link exists; a visitor who is not signed in is asked to sign in (the head sends them to the sign-in page and back to the link; only a signed-in person with no grant gets "not found", so for a signed-out visitor a link's existence is hidden only by its unguessable id). A link is served only while its owner's access stands and their role holds `sharing`, checked at every view: ending a person's access also deletes the chats they shared (the `sharedLinks` step of "Ending a person's access"), and an owner moved to a role without the grant has their links refused until it comes back. Stopping the sharing deletes the link and its grants, and access ends with it. A role is one of `USER` (everyone in no declared role), `ADMIN` (the administrators) or a role the tenant file declares: the people picker, which answers only to a person who holds `sharing`, offers only the people the tenant file lists (the owner and the members of declared roles, by address; an account no role lists is reached through the built-in member role, even under `auth.joinPolicy: domain`) whose access has not ended, never the sync account, and those roles, never a group, a directory such as Entra, or a link anyone can open, and for a person only their name and address (`api/server/services/tenantChatShare.js`); the write of the access list refuses anything else, an account whose access has ended included, whoever sends it. A role is worded as the tenant file words it: a declared role by its name, the administrators by the name of the admin role, the built-in member role as "everyone else".
- **How long.** Every link stops working `sharing.expiryDays` days after it was made or last updated (30 unless the tenant sets it, `docs/tenants.md`), whether or not the chat itself expires. A person's own links, with the day each stops working and a way to revoke it, are under Settings, Data controls, Shared links.
- **Where the grant lives.** The role's `sharing` capability is written into the head's SHARED_LINKS bits (CREATE and SHARE) and the people picker's users and roles by `sync-roles` (`src/tenant/sections.mjs`), the way `skills.create` is written into SKILLS.CREATE, and the head's own routes check the capability too (`requireSharing`), so the window before a sync, or a head that re-seeds a role document, never gives sharing to a role without it. The public bit (SHARE_PUBLIC) is never written true: public links are a separate decision, and what a guest from outside reaches is "Guests: what a guest session reaches" below (`docs/decisions.md`, "Chats are shared inside the installation").

### Guests: what a guest session reaches

A guest is an account from outside the installation: someone who reads a chat or an artifact that was shared with them and does nothing else. Its head role is the built-in `GUEST`, next to `USER` and `ADMIN`, with every permission of every type switched off (the tenant file cannot name a role `guest`, and the role sync never touches it). Nothing makes a guest yet except a test: the way one is invited, and how long it lasts, are separate cards (LOR-1474, LOR-1475), so no installation has one today. What is fixed here is what a guest session can reach, and it is a list of what it may, never a list of what it may not.

- **One gate, ahead of every router.** The head answers a request that carries a guest's bearer token with 403 (`GUEST_FORBIDDEN`) unless the request is on the allowlist (`api/server/middleware/guestSession.js`): the configuration (`GET /api/config`); the guest's own sign-in and session (`POST /api/auth/` `login`, `logout`, `refresh`, `requestPasswordReset` and `resetPassword`, and its own passkeys; not register, two-factor, or the CloudFront and Graph token routes); the account's own record, its terms and its deletion (`GET /api/user`, `GET /api/user/terms`, `POST /api/user/terms/accept`, `DELETE /api/user/delete`); the guest's own role (`GET /api/roles/GUEST`); the view of a shared chat (`GET /api/share/:shareId`, its `config`, and its files with `preview` and `download`); and the artifacts that name them (shared with them by name; an artifact shared with "everyone" is shared with the installation's people and never reaches a guest) (`GET /api/artifacts/items`, a thumbnail and a ticket, and the ticketed and public files under `/api/artifacts/view` and `/api/artifacts/public`). Everything else is refused, upstream's routes included, so a route a merge of upstream adds tomorrow is closed to guests without anyone remembering to close it. The gate reads the bearer token the way the routes' own sign-in check does, and the user is read from the database once for both; a request with no token, or with one that is not a guest's, passes through untouched. A path is matched exactly as it arrives (case sensitive, one trailing slash): a spelling Express would route anyway but the list does not name is refused.
- **A test walks every route.** `api/server/guestRoutes.spec.js` boots the head, records the routers the server mounts and requests every route and method as a guest; it fails when a route outside the allowlist answers anything but 403, when the routes the allowlist lets through differ from a fixed list (so a route added under an allowed prefix is reviewed), and when a route or a middleware is registered ahead of the gate that is not one of the few no session reaches (the health checks, the machine relay, the connect installer, the body parsers, the static client and the two chat-path recorders).
- **The head signs nothing for a guest.** No `x-vera-identity` is minted for a guest, for any audience (`tenantIdentity.js`, `personOf`), and the Settings service's own account-routing call skips it too. So every host service answers a request made in a guest's name 401, a connector placeholder fills to nothing, the voice gate and the memory gate have no person to act for, and a guest has no memory bank (`bankOf`) and no voice, connector, model or capability. A forged value, whoever it names, fails the signature check like any other (`src/tenant/scope.mjs`).
- **What the list does not close.** The gate reads the bearer token. A route that authenticates by something else (a ticket, a machine key, a cookie, an API key) is not one a guest session reaches, because a guest cannot make the ticket or the key (every route that makes one is refused); the spec checks that nothing else is registered ahead of the gate. A guest signing in with a company's single sign-on is not a case: guests have local accounts.

## Adding a person with a link

Registration and password reset are off in the head (`ALLOW_REGISTRATION=false`, `ALLOW_PASSWORD_RESET=false`, in `deploy/compose/librechat.env.tmpl`), so nobody can make an account or ask for a reset by themselves. The one door is a link an administrator makes (`users.manage`) and passes on by hand; Vera sends no email.

**From People and roles.** "Add a person" has four steps: their email, their role, what will change, then their link. Saving puts the address in the role (an ordinary `roles[].members` change, applied as a render: the head is recreated and unavailable for about a minute). When the job is done Vera makes the link and shows it once, with a Copy button and the day it stops working. Closing the dialog before that leaves the person in the role, and their row has Invite link (a listed person with no account yet) or Reset password (a person who has one, only where people sign in with a password). The row says "Link valid until ..." while one is pending; a new link for the same person and kind stops the old one.

**What the person does.** They open `https://<domain>/invite#<token>`, choose a name (an invite only) and a password twice. An invite makes the account with a verified email, the head role the file gives their address (`ADMIN` for the administrators' role, the role's name once the role sync has made it, else `USER` until the next `veractl apply --class sync --roles`) and signs them in. A reset changes the password, ends every session of that person and sends them to the sign-in page, so a second factor is not bypassed.

**What a link is.** Single use, atomically: using it claims its record with one delete-and-return, so two requests racing for it cannot both win. It lives 7 days (an invite) or 24 hours (a reset). The token is 32 random bytes, stored only as its SHA-256, never logged, never returned again, and carried in the fragment of the URL so no server, proxy log or referrer sees it. An unknown, used or expired link all give the same 404.

**Who may make one, and for whom.** Someone who holds `users.manage`; never for the owner (their password stays the operator's, `reset-password` on the machine); an administrator for anyone else; anyone else only for a person who holds nothing they do not hold themselves. The role is not an input anywhere: an invite is made only for an address a declared role lists, and the role the account gets is read from the tenant file by that address when the link is made and again when it is used.

**`oidc` (company sign-in).** There is no password and no link: "Add a person" has the same steps up to what will change, then waits for the change to apply and says the person signs in with their company account; their row reads "Waiting for first sign-in" until they do. A reset is refused, and an invite's page (a link made through the API) names the provider's account and goes to the provider. Under `joinPolicy: roster` (the default) only an address a role lists, the owner, or an invited one may sign in at all ([sign-in.md](sign-in.md), "Who may join"). The invite lets that address in when the installation's allowed domains would not, while it is listed in a role. The account is made by the first sign-in through the provider and takes its head role at the next `veractl apply --class sync --roles`; what the person may do is decided by the file from the first request. The owner is the exception: `veractl auth bind-owner` makes them an administrator of the head once they have signed in ([sign-in.md](sign-in.md)).

The calls are under `/api/tenant/invites` (404 without the tenant layer): `POST /` `{ email, kind: "invite" | "reset" }` makes a link, `GET /` lists, `DELETE /?email=&kind=` stops one, and, with no session and a limit of 30 calls in 10 minutes, `POST /inspect` and `POST /redeem`.

## Ending a person's access

Taking an address out of every role is not the end of a person's access: they fall to the built-in member role and keep their session until their refresh token runs out (`access.sessionDays`, 90 days unless set). **Remove access** in People and roles (the row of a person in a role; `users.manage`, never the owner, never oneself, and only for someone who holds nothing the caller does not hold) ends it the same day, completely. It has its own confirmation, and it is an action, not a staged change. The confirmation says before the button that the roster change restarts the assistant and reaches everyone who uses the installation, in the Settings bar's own words for the restart class of `roles[].members` (`render`) and for who it reaches; `reach.parity.test.ts` fails when the service gives that path another class (`tools/settings-restart-classes.mjs`).

What it does, in this order (`POST /api/tenant/people/end-access`, `api/server/services/tenantEndAccess.js`):

1. The head marks the account (`accessEndedAt`, and the administrator's id in `accessEndedBy`) and re-dates its credential cutoff in one write. Every place that lets a person in asks the mark: the bearer strategies (so the open tab is refused at its next request, whatever its token says, and a token minted after the end is refused too), the password sign-in, the company sign-in and the one function that mints tokens. An invite link does not get round it: it is the way back, below.
2. It retires what the account's credentials made with the sequence a password reset uses (`retireCredentials.js`, shared with `config/oidc-accounts.js`): passkeys, refresh sessions, the cutoff, the cached document.
3. Every machine key of the person is revoked (a key reaches memory, skills, connectors and secrets as the person with no session), and a key whose person is marked answers nothing.
4. Their pending invite or reset link and, under company sign-in, their authorisation as an invited address are dropped. The pairings they had open are burnt with their machines.
4b. What they had running stops: the connections they hold open (the inbox stream, an agent stream, the screen bridge) are closed, their running generations are aborted, their push subscriptions and device presence are deleted, their scheduled chats are paused (`enabled: false`; they stay paused when the person is added again, and the person turns them back on) and their agent API keys deleted; the agent API and the remote-agent door treat a marked account as no active principal, so a run in flight is not admitted again. An address that is listed but has no account yet is marked by address (`TenantAccessEnded`), so its first company sign-in is refused until an invite lifts it. A person who holds no role any more but still has an account can be ended too: the guard is "has an account or is listed".
4c. The chats they shared are unshared: their shared links and the grants on them are deleted (the `sharedLinks` step), and a link of theirs that still exists is refused at every view while their access has ended ("Chats shared with colleagues").
   Every step after the mark runs even if one fails; the answer then names the failed steps (`code: incomplete`, `ended: true`) and Finish removing repeats all of them.
5. The Settings service takes the address out of every role and out of the inbox senders that deliver to it, as one change made as the administrator (kind `access`, subject "Access ended: <address>", the actor as the commit's author), applied like any roster change; the head's role sync demotes the account. A sender that is the last one stays, without the address and delivering to the owner (`access.ownerUserId`; the change is refused, in words, when none is recorded), because the features that post an inbox message need one. The owner, self and holds-more checks run under the Settings service's lock, against the file as it is then.

**Not covered:** watches (the watch service) and the public links of artifacts the person published are host-service records the head cannot reach from here; they stay until the owner removes them (Settings, or the artifact's own close). The person's records stay for the owner to reassign: conversations, voices and browser profiles they own, their memory archive. The owner sees them listed as without an owner in People and roles (LOR-1122). Nothing is deleted.

If step 5 fails (the Settings service is down, the file moved) the person is already locked out; the dialog says so and offers Finish removing, and every step is idempotent, so a second run keeps the first time and the first administrator.

**Adding the person again** is the ordinary Add person: the address goes back into a role and the invite link is made. The same account comes back, with its id and so its records: under a password the link sets a new password and clears the mark when it is used; under company sign-in making the invite clears it. A Reset password link is never offered for an ended account. The History entry of the removal has no Undo: undoing only the file would leave the head's half in place.

`access.sessionDays` is the lifetime of the head's refresh token (`REFRESH_TOKEN_EXPIRY`, rendered in milliseconds), a whole number of days from 1 to 365, 90 when unset. `sessionDays` is absolute per session (a refresh does not extend it) and applies only to sessions created after the head restarts on the new value; sessions already open keep their expiry. A person's access token still lasts a day, and removing access does not wait for either. It is under Advanced in People and roles and is a render change (the head is recreated).

## A person's address changes

A person is known to the tenant file by their email address: their role (`roles[].members`, `access.owner`), what is theirs (`voices[].owner`, `servers[].owner`, which is also how a browser profile is theirs), the inbox sender that routes pushes to them (`inbox.senders[].email`, with the head user id it delivers to), the model grants and the keys that name them (`models.providers[].grants[].who`, `secrets.*.owner`, `secrets.*.grants[].person`). With company sign-in the head takes the provider's new address at the next sign-in (`openid.ts`, `applyOpenIDProfile`) and nothing in the file follows: the person is a member now, and their personal voices, browsers and connectors are nobody's they can reach. `src/tenant/address-slots.mjs` is the one list of those slots; the operation below and the doctor row both read it, so a field that is keyed by address is added there once.

**Change address** in People and roles (the row of a person, and the owner's line; `users.manage`) fixes it. It is a dialog of two steps, not a staged change: the new address, then what will change. The second step is drawn from the head's dry run of the change, asked when the person reaches it (`dryRun: true`, the same judgements the change makes and nothing written): a refusal (`sync_account`, `taken`, `ended`, `forbidden`, `owner`, `beyond`) shows there in words with no button to apply it, and an account that already holds the address asks to be confirmed, judged again once it is, before the button appears. A change is never offered that the first click would refuse. The step names the restart the touched fields cause (read from their restart classes, as the save bar reads them) and says there is no Undo. The dialog is refused while the bar holds changes, since staged edits address list items by position. The new address is checked as it is typed against everything the file names, and again by the service.

What it does, in this order (`POST /api/tenant/people/change-address`, `api/server/services/tenantChangeAddress.js`):

1. The head checks the caller (its own refusals are also put to the Settings service as a dry run, which refuses them the same way and records them in its audit): `users.manage`; the owner's address only by an administrator; anyone else's only by someone who holds as much as that person (the rule of Remove access and of the invite links). It refuses an address another head account already holds when the person has an account too: two accounts, one of them theirs, is a conflict no rename settles. When the person has no account and one holds the new address, that account is theirs only if the file ties it to them (the inbox sender's `userId`, `access.ownerUserId`), or an earlier attempt of this operation renamed it (the head keeps a pending record per account, `TenantAddressChange`, until the file has moved), or the administrator confirms it: the dialog shows the account's name and id and the administrator ticks that it is theirs, which the head checks against that very id. Any other account holding the address is refused (`taken`), and one whose access ended is never given them (`ended`). A pending record is honoured for 24 hours and only while the account is on the new address; a retry it lets through that is then refused for good gives the account its old address back like the first attempt would. Confirming hands the person's role and everything that is theirs to that account, so it stays behind `users.manage` and the holds-as-much rule, and when the person owns voices, servers or keys the Settings service also requires `settings.write` and `secrets.write` (or an administrator) unless the head vouches for the move (`vouched`): the account at the old address exists and is renamed, the file ties the account holding the new address to the person, or an earlier attempt renamed it. It fails closed: a request that does not say it is vouched is not, so a person with no account yet cannot have their voices, servers and keys moved to an address the actor controls with `users.manage` alone. The same goes for the address of the sync account. The service accepts only an address the tenant schema accepts, and the change is trusted only as far as it replaces the address in the slots that held it: a path outside them is refused.
2. The Settings service judges the change without writing it (`dryRun`): the file must name the old address and must not name the new one, which makes `taken` a refusal in words, and the address of the account the installation's own syncs sign in with is refused (`sync_account`: with email sign-in that is the first administrator, and its address is also written in `librechat-login` on the host, which only the operator can change).
3. The head gives the person's account the new address. This is before the file moves because the apply that follows syncs the roles and looks accounts up by address: an account still under the old one would be demoted there, an administrator included.
4. The Settings service moves every slot that holds the old address in one change under its lock (kind `access`, subject "Address changed: <from> to <to>", the actor as author, audit action `access.change_address`), applied like any roster change. The owner records of the browser profiles Settings made (`browser-profiles.json`, which the broker reads as well) move with it. When the service then refuses with a code (a 4xx: the file moved between the two asks), the account gets the old address back. A network error, a timeout or a 5xx proves nothing about whether the file changed, so the account stays on the new address, the dialog says it is not known whether the change was made, and asking again settles it. The browser records are given back only when the service's own commit did not happen (it tells the caller the moment it has), never after it.
5. The person's pending invite or reset link under the old address is dropped, so no second account can be made under it.

A person keeps their head account, so their conversations, memory archive, machines, push subscriptions and schedules stay as they are: they are keyed by the account's id, not by the address.

**Asking again** finishes a half-done job. After a timeout the account stays on the new address with its pending record, so the repeat finds it (whether or not the file moved) and goes on. When the file has already moved the service answers `unchanged` and the id of the account the file ties to the person; the head renames an account still under the old address only when its id is that one, so a repeat can never hand a role to a stranger. An account the provider already renamed needs nothing from the head, which is the usual case: a person renamed at the provider, who has signed in since, is fixed by changing the address in the file, and when nothing ties that account to them the administrator confirms it in the dialog.

When the new address is not yet registered at all (nobody has signed in with it), the person who first signs in with it gets the role and the personal items: the file now says they are that address's. Under company sign-in that is the person the provider issues the address to, which is why the address is changed at the provider first.

**Under company sign-in** change the address at the provider first, then here, so that the next sign-in finds the account already under the new one; the dialog says so when `auth.kind` is `oidc`.

**Not covered:** a subscription plan account given to the person by address (its grants and owner email live in the account's own record in the subscription proxy and are not moved: the dialog says so, and the account is given again from Models and accounts, and the old address is taken off it, since a later person given that address would inherit the plan) and the `createdBy` of a browser profile record, which says who made it and not whose it is. The History entry has no Undo (undoing only the file would leave the head's half in place; change the address back instead), and because it moves what is a person's own it is, like any change to a voice or a key of one person, the author's alone to read.

**The doctor's `people-addresses` row** names the case where this has not been done. It reads the head's accounts as the sync account and reports each one whose address no roster lists while the file keys an inbox sender (or `access.ownerUserId`) of that account's id to another address: the account, the address the file knows them by, and what is theirs through it (voices, servers with their browser profiles, keys, push routing). It is read-only and a warning, not a failure, so that a rename at the provider cannot roll back an update or fail every apply; its report is job output that anyone who reads settings may see, so it carries counts only (how many voices, servers, keys and push routes the renamed accounts lost), and People and roles shows whose. The repair is Change address. A head that does not answer, or a sync login that is missing, makes it `skipped`. Its pass says only that no account is known to have been renamed: just the people tied to the file by an inbox sender or `access.ownerUserId` can be told. An unlisted account that holds nothing under another address (a member of a domain, a person whose access ended) is never reported, and a person with no inbox sender cannot be linked to their old address, so the row cannot see them: the dialog is the way to find them.

## Adding people to an installation made before the access block

Nothing is rewritten. Add `access: { owner: <email> }` and `ownerUserId` to the tenant file, then `veractl up`: the render creates `identity.key` and the head's environment gets `VERA_IDENTITY_KEY`. Existing runs, gates, subscriptions, watches, pages, artifacts and the memory archive are the owner's by the "no stamp means owner" rule. To add people: an `inbox.senders` entry (with `email`) per person who should get pushes, an `owner` on every browser mount, roles with `grants`, then `veractl up`, `veractl apply --class sync --roles` (`up` does not converge the head's roles) and `veractl doctor`. A role's member needs an account in the head, which an administrator makes with a link (above); without an account the role sync only warns.

## Trust state is not an agent's to touch

A model that runs as the same user as a service can read what that user can read, so no voice is given the config home or the state directories: a voice reaches the installation only through the tools it mounts, which carry the signed identity, and a browser container or a sandbox run mounts its own folder alone ([architecture.md](architecture.md#what-each-service-can-reach)). A browser mount belongs to one person through `servers[].owner`.
