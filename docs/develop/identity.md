# The signed identity

The head authenticates the person. A host service listens behind one shared bearer and cannot tell two people apart, so the head says who is calling, and in which tenant, in one signed header. A service never reads a user id from a request body, a query string, a tool argument or an MCP `_meta`: a model or a page can name anybody, and cannot sign.

```
x-vera-identity: v2.<base64url claims>.<base64url Ed25519 signature of "v2." + the claims part>
claims: { kid, tid, uid, email, iat, exp, aud, voice?, project?, machine? }
```

`src/secrets/identity.mjs` signs and verifies it (the head's copy is `apps/librechat/api/server/services/tenantIdentity.js`, cross-checked by a spec). `verifyIdentity` never throws. A value that is missing, malformed, signed with a key the service does not know or does not take, expired, from the future (30 seconds of skew are tolerated), for another audience, for another tenant or without one is refused. A value lives 60 seconds by default and at most 300; the code reader's (`code-read`) lives up to 600, because its research uses the identity of its call to its end and cannot sign another. A value can be replayed inside its life by whoever holds it; that is what the audience and the short life bound.

## Somebody outside the installation

An account that is only in a team is in no role of the installation (the head's `PERSON` role). A value signed `v2` for it would be read as a member's, since a service resolves an address the tenant file does not list as a member. So it has a version of its own:

```
x-vera-identity: v3.<base64url claims>.<base64url Ed25519 signature of "v3." + the claims part>
claims: { kid, tid, uid, address, iat, exp, aud }
```

- A member's value is `v2`, the bytes it always was: a fixed vector holds it in `identity.test.mjs` and in the head's spec.
- A verifier that does not know `v3` refuses it as malformed, so a service of a release before refuses it too. A claim inside `v2` would have been ignored.
- A verifier refuses `v3` unless its door passes `outsiders: true` (`verifyIdentity`, `callerFromHeaders`). The doors that do are the erasure and the export of a person, the skills service's for the three rules files of a person's own library (`library-http.mjs`), where somebody outside is asked for no capability, the workspace service's Files page (`person-http.mjs`), where they have one folder, `main`, and the Settings service's for a person account's own API keys, the memory service reading the one that pays for their archive among them (`/v1/accounts/own-key`). Every other door of those services refuses them.
- The head signs `v3` only for the audiences of `OUTSIDE_AUDIENCES` (`tenantIdentity.js`), and for an erasure and an export: `skills`, `workspace-files`, `own-keys` (their browser's list, add and remove of their keys) and `own-key` (the model client reading the key). A service that signs for work with nobody at hand passes `outside: true` to `signIdentity`. A guest is signed nothing.
- It names no voice, project or machine, and it never travels inside a value of before.
- The identity carries `address`, never `email`, and `callerOf` answers `{ userId, address, outside: true }`: no roster, `owner:` or grant is matched against it. An empty address holds no role (`capabilities.mjs`), so it holds no capability either. Code asks `outside === true` and infers nothing from `address`.
- Their erasure and export reach their records (work, audit, history) by account id and by their addresses. Where the tenant file names one of those addresses in any slot (`address-slots.mjs`), what the file keys to it is the installation's: the Settings service leaves it (`asFiled`, `route.mjs`), and the erasure says `kept` (`listed_address`).

## Keys

`veractl render` makes them once under `<config home>/identity/` (0600 in a 0700 directory) and never replaces one.

| File | What it is | What it opens |
| --- | --- | --- |
| `<tenant>.head.pem` | the head's Ed25519 private key | every audience, for any person |
| `<tenant>.operator.pem` | the operator's, for `veractl doctor` | the MCP audiences, for the owner alone, only on the read a check makes |
| `<tenant>.skills.pem`, `<tenant>.projects.pem`, `<tenant>.memory.pem` | one service's, for work nobody is waiting for | its own audience, only at the door that names it (the model and accounts of the person, asked of Settings) |
| `<tenant>.keyring/keyring.json` | the public halves with their key ids, and until when the old shared secret is accepted | nothing: it checks, and cannot sign |
| `<tenant>.key` | the shared secret of the releases before (below) | derivations (the opaque id of an erased account, the prefix of a plan account) and, for one release, old identities |

The keys are not in backups. A restore makes new ones at its render, and the only thing lost is the values alive at that moment.

## Who signs, who checks, who is given what

| Process | Signs | Checks (audiences) | Given |
| --- | --- | --- | --- |
| head (`api`, `api-next`) | the signed-in person, any audience; its schedules run in the head and are signed as their owner; an erasure (`aud: erasure`) | nothing | `<tenant>.head.pem`, keyring, shared secret in `secrets.env` |
| `settings` | nothing | `settings`; `own-key` (the head reading a person's own API key); a job's `websearch`, `skills`, `projects`, `memory`; repository lists `code-read`, `planning`, `projects`; `erasure` | the whole install folder (it renders, so it can read every key; it also drives Docker) |
| `skills` | its own jobs (the learner), `aud: skills` | `skills`, `erasure` | `<tenant>.skills.pem`, keyring, shared secret |
| `projects` | its own jobs (ingest), `aud: projects` | `projects`, `erasure` | `<tenant>.projects.pem`, keyring, shared secret |
| `memory-gate` | a person's memory jobs, `aud: memory` | `memory`, `erasure` | `<tenant>.memory.pem`, keyring, shared secret |
| `websearch` | nothing: the research relay forwards the call's own | `websearch`, `code-read` (relay), `erasure` | keyring, shared secret |
| `artifacts`, `pages`, `planning`, `code`, `watch` | nothing | each its own audience, `erasure` | keyring, shared secret |
| `workspace` | nothing | `workspace`, `workspace-files`, `code-read` (checks), `erasure` | keyring, shared secret |
| `escalation` | nothing | `escalation`, `erasure` | keyring, shared secret |
| `browser-live` | nothing | `browser-live` | keyring, shared secret |
| `browser-broker` (runs the browsers) | nothing | `browser-broker` (the raw door a person's machine drives a browser through, which opens nothing else) | keyring alone |
| `code-reader` (runs `git` on repositories) | nothing: it forwards the call's own to Settings and the relay | `code-read`, `planning`, `erasure` | keyring alone |
| the browser guard's shim and hooks, in the head | nothing: they forward the value the head signed for the call (`vera/identity`, `vera/handoff-identity`, the hook context) | nothing | no key |
| `doctor`, `self-monitor` | `doctor` signs as operator from the config home; the monitor only lists tools | nothing | the config home (`doctor`) |
| the [connect service](servers/connect.md) of a hosted Vera, one for every tenant | nothing | `connect`, from the head of the tenant the value names, with that tenant's keys alone (its own test holds the door); the head fills no header placeholder with it | each tenant's keyring |
| the runner and the `connect` kit, on a person's machine | nothing | nothing | the machine's own key, never an identity |
| the outside doors (LOR-1843, being built) | they run in the head's process: signed as the head, naming the machine `outside-app` | nothing | what the head has |

No other container has the old secret: `meilisearch` and `gws`, third parties' containers, are each given a file with only the variables they read.

`src/secrets/identity-doors.test.mjs` holds every door in this table to the same list of refusals, and tries everything the code reader and the browsers' broker are given as a signing key.

A service that calls another on a person's behalf forwards what the head signed for that audience (`code-reader` to Settings and the research relay). Work with no person at hand has its own key, narrow in audience, and the Settings request log records which key asked (`key`).

## The tenant

`tid` is the account's membership (`user.tenantId`, set when the account is made), else the installation's one (`VERA_TENANT_ID`, from the tenant file). It is never a header, an address or an argument. Every service serves one tenant, the id of the tenant file it loads, and refuses an identity of any other or of none, so every record it answers with is that tenant's. A route that takes a bearer and no identity (the Settings GitHub callbacks, the artifacts operator key, the memory gate's relays) carries no tenant.

One process serving two tenants, or a person belonging to two, is not built. It needs:

- a membership record in the head (account to tenants), the chosen tenant held by the session, and a way to choose and switch it;
- MCP connections and their headers keyed by person and tenant, so a switch cannot reuse a connection of the other;
- services that resolve their tenant file, state and roles from `tid` per request, with every stored record keyed by tenant;
- a decision on whether job keys are per installation or per tenant.

## Keeping tenants apart

The head runs with tenant isolation strict (`TENANT_ISOLATION_STRICT=true` in `deploy/compose/compose.yml`): every query of its database names a tenant or is refused. LibreChat's own isolation plugin does it for the models, `tenantCollection` for the head's native collections, and `src/shared/tenant-db.mjs` for what the services read and write there.

Which tenant a query is in:

| Work | Tenant |
| --- | --- |
| a signed-in request | the account's membership (`user.tenantId`); an account without one is refused |
| a request with no head session (sign-in, a machine's key, an app let in from outside, a websocket upgrade) | the installation's, `VERA_TENANT_ID` |
| startup seeding, the timed jobs, operator scripts in `config/` | the installation's |
| a service | the id of the tenant file it loads |

The collections are listed one by one in `apps/librechat/config/tenant-stamp.js`: those whose records carry the tenant, and those that do not, each with its reason. A spec fails when a model is in neither list. Three of them are worth knowing:

- **The search index holds no tenant.** Every search filters on the signed-in person's id, and what it finds is read again from the database in their tenant.
- **The audit log is scoped by its chain, and the installation's tenant is the platform's.** Its history from before isolation is on the platform chain and cannot move, since a tenant cannot be written into an entry without breaking its hash, so the installation's tenant is written and read there for good. Another tenant has a chain of its own.
- **System grants** carry the tenant except the `ADMIN` role's platform grants, which apply to every tenant.

**Records written before** get the installation's tenant, by adding the field and nothing else: as the head starts, before it writes anything, and in an update's `migrate` step inside the head that is still running (`src/install/update/migrations.mjs`). Running it again changes nothing. A release from before reads the same records as it did, so `veractl rollback` needs nothing. A restored backup of before is stamped the same way.

**The same record written both ways.** While an older head still runs beside the stamped records, what it writes has no tenant, and a unique index that holds the tenant no longer sees the stamped record as the same one, so it can write a second. Every such index is judged in `config/tenant-stamp.js`: where Vera makes the record again (`REMADE`: the claim of the check for something new, a server name's reservation, a system grant, a default category) the start removes the bare one; where a person wrote it or it is history (`KEPT`) both stay, the start's log names the collection and how many, and `doctor` warns (`unstamped-records`). An erasure stamps again before it asks any store, and matches what is under an address in the job's tenant or in none, so a record left bare is erased too.

While the update runs, the older head still writes without a tenant where no signed-in account is involved (an account made by an invitation or a sign-up), so that person may only be able to sign in to the new head once it has started again in the older one's place.

While an installation is rolled back, two things are less than they were. A record its timed jobs create (what Vera's rounds note, for one) has no tenant, so a signed-in request, which the older head already filters by the account's tenant, does not see it until a head of this release starts again. And a file it had uploaded to S3 before the update cannot be deleted there: the older head compares the record's tenant with one in the object's key, which such a key does not have. Both work again after the next update.

On a database with 100,000 messages the first pass took 7 s and a later one, with nothing to do, 0.5 s. The filter costs nothing where an index already holds the tenant or the query picks its records by a person's or a chat's id (the plans and the documents examined are the same). Counting one person's messages now reads the documents instead of the index alone (28 ms against 7 ms for 10,000 messages); no request path counts them.

## Whose a record is

Beside the tenant lists, `apps/librechat/config/record-owners.js` puts every one of those collections in one of four kinds by who owns its records, each with its reason:

- **person**: one person's, with the field that names them and what it holds (an account id, an address, a hash of the account, or an encrypted value);
- **shared**: one person's, read by others through a grant (an access list entry, a shared link), with the field and the grant; the grants themselves are here, since they are read with what they open;
- **team**: what a group of the installation's people owns (roles, groups, their settings), with no owner field yet;
- **installation**: the installation's own, nobody's.

A spec fails when a collection is in no kind or in two, or names a field its model does not have. The fields no schema can prove, of a collection with no model or inside a free-form value, are written out in the spec. Nothing filters by these kinds yet: they change no query and no record.

## One door to another person's record

What somebody else owns is read one way (`data-schemas/src/tenant/door.ts`): the grant is checked first, then a **pass** is made for that record alone, with what the record brings with it, named in `SHARED_KINDS`:

| Shared | It brings |
| --- | --- |
| a chat (its shared link) | the chat, its messages and the files they hold |
| a project | nothing: a member's chats and files in it are their own |
| an agent | its actions and attached files (its avatar is a field of the record) |
| a skill | its files |
| a prompt group | its prompts |
| a file, a connector, a code environment | nothing |

A narrow read runs through the pass (`readThrough`): a query of a model for anything else, another record of the same owner included, is refused there, and so is any write but an update of the record's own bookkeeping (who opened a shared chat, the files its link lists), never one that would insert. A refused read is a fault, never an answer that the thing is not there. The guard sits where the tenant rule does, so a model's own `bulkWrite` and the database driver are outside it. A route or a run that also reads the person's own records keeps the record open for the request instead (`leaveOpen`), and the rule that filters by owner asks `isOpened` about each query: a record is open to the person the grant was checked for and nobody else, and only a check that asked to edit or delete excuses a change to it: removing the record takes one that asked to delete, and of what the record brings only an agent's or an assistant's actions, a skill's files and a group's prompts are ever changed through it. Nothing filters by owner yet, so outside `readThrough` no query is refused. A check that first reads the record by its own id names that read (`grant-check`) and opens what it said yes to. An assistant is shared by the endpoint's configuration rather than a grant: where the endpoint keeps them private nothing opens another's, and elsewhere the request that asks for one opens it. An artifact's door is its service's own (`src/services/artifacts/store.mjs`), which answers "not found" for every artifact the person has no grant on.

The installation's own work over people's records names why, from the closed list `INSTALLATION_REASONS`: `installationWork` within the tenant, `runAsSystem` across tenants. It is named around the query that needs it, not around what runs next: a sign-in names its lookups by address, token or credential and the one write that uses up what it found, the guest register and the invitations each of theirs. Work done for one person runs as that person (`runAsPerson`: building their export, taking away what an ended guest made), so whatever else it reaches is judged as their query would be. Erasure is still named as a whole, a list of names and addresses that a people picker or a member list reads is `directory`, and an administrator's work on accounts, behind its capability check, is `administration`. A query by a record's own key names its owner too: by the owner the caller has in hand, or `...askingOwner()` where the method has none, which adds the signed-in person and is empty in the installation's own work and where nobody is signed in. Every file that uses `runAsSystem` or the database driver past the models is listed with its reason in `apps/librechat/config/system-calls.js`, and a spec fails on a new use.

## Several roles on the head

A person's account has one head role in `role` and their others in `extraRoles` ([Several roles](../administer/multi-user.md#several-roles)). An ACL entry, a capability or a configuration override reaches them through `getUserPrincipals`, which reads `extraRoles` from the account and adds a principal for each. A permission of a role is asked through `packages/api/src/tenant/roleSum.ts`, which adds up the documents of every role they hold. `extraRoles` counts only while the account holds the `role` it was written beside (`extraRolesFor`), never for a guest, is written by the admin routes alone (`/api/admin/extra-roles`, which the role sync calls, and the role members' removal), and is dropped by any other write through the model that changes `role`. Where configuration layers of two of their roles disagree, the layer of `role` wins. Every other read of `role`, and every read of a role document, is listed with why one role is enough there in `apps/librechat/config/role-reads.js`, and a spec fails on a new one.

## Teams

`verateams` holds a team and `veramemberships` who is in it (`packages/data-schemas/src/models/team.ts`). The installation's own team is one record, made at the head's start, and nothing more: its name, roles and people are the tenant file's and the accounts, so it has no memberships and a release before loses nothing. Erasing a person removes their memberships and takes their name off what they made and whom they asked in; their export lists their teams.

### Teams as a principal

A grant can name a team (`principalType: team`, `principalModel: VeraTeam`, the team's id), where `features.teams` is on. `getUserPrincipals` adds one `team` principal for each team the account is in now, read on every call and never cached (`tenant/teamsHeld.ts`), so leaving and joining count at the next request:

| Account | Teams it is in |
| --- | --- |
| Of the installation, an administrator included | the installation's own, and each open team it has a membership of |
| Person account | each open team it has a membership of; never the installation's own |
| Guest | the same, never the installation's own |
| Access ended, or a guest's days run out | none |

A closed team gives nothing, closing one deletes its grants, and another tenant's team or membership is not seen. With the feature off nothing is read; with it on the call costs two more indexed reads (memberships, then teams). A person account gets the principal like anybody, and has no page or route that uses it yet (`personRoutes.js`).

A team may stand only on a **project** and on a **shared chat**: the access list refuses it on every other kind, in the write itself (`guardTeamGrants`, on the model: a removal is always allowed), and configuration overrides and capabilities never name one.

**One writer** gives and takes back (`grantToTeam` and `removeFromTeam`, `packages/api/src/tenant/teamShares.ts`): the same guard refuses a team's grant written any other way, and lets the writer write only the one grant it names. It is reached through the permissions routes (`PUT /api/permissions/{project|sharedLink}/:id`, a principal of type `team` in `updated` or `removed`), and every other door to come calls it too.

| | Who may |
| --- | --- |
| Give to a made team | the thing's owner who holds `sharing`, in an open team where one of their roles has `content.add` |
| Give to the installation's own team | the thing's owner who holds `sharing`, if their account is of the installation |
| Take back from a made team | the thing's owner, or a member whose role there has `content.take` |
| Take back from the installation's own team | the thing's owner |

Membership is read at the write, not taken from the page that offered the team. A request that gives a project to several teams writes every grant first and then hands it over once, to the first made team newly given it. A project is given to read or to edit, a chat to read. A request that names several changes is asked about all its teams before any of it is written, and one that only takes back from teams passes no owner's gate, so a member with `content.take` is answered there. With `features.teams` off giving and a member's take-out are refused; the list of who may see a thing still names a team left from before, and its owner may still take the thing back, since that grant would open again with the feature. Both are recorded (`acl.granted`, `acl.revoked`).

In the web app a person's teams are rows of the panel that says who sees a project or a chat, each with its level, and of the sheet that creates a project; a save that takes a thing from a team asks first. A member does not see that panel, so a project's menu offers the take-out: `GET /api/permissions/project/:id/teams` names the made teams that hold it and let that person take it out, and nothing else. A chat's take-out is on its row under "Shared with you". A team's page lists what it was given, to its members alone (`GET /api/tenant/teams/:teamId/things`, `tenant/teamThings.ts`): the projects and open shared chats that open now, each with whose it is and whether the asker may take it out, which is the same permissions write as everywhere else. The projects lists show each project once, under the team of the asker's it was given to first, and are grouped as soon as the server finds one, loaded or not; artifacts are not grouped, since nothing gives one to a team yet. A project that any team holds is a team's project. Whoever is now in a team holding it with edit (never a grant by name or role) may change its instructions (`PUT /api/projects/:id/instructions`, against the revision read), and the last ten changes are kept in `veraprojectversions`, one record each, never in the project's own, read at `.../instructions/history` by those who may change them and emptied there by the owner. Erasing a person empties who made their changes and keeps the text.

A project given to a made team **stays the person's**: the team holds a grant and nothing else, so the record, who manages it, erasure and ended access follow its owner as for any shared project. Making it the team's own comes later (LOR-2067, step 10).

What reads it: the access list's own checks and lists (projects, shared chats, their files and copies); the two hand-built readers of projects (`methods/chatProjectSharing.ts`, `src/services/projects/records.mjs`, which the planning and Settings services use too), by the same rule; "shared" for a project, which any grant counts, so a voice's write in it stops on the approval card and no first brief is offered above a sub-project a team reads; and the list of who may see a thing, which names the team to whoever may read that list. An artifact keeps its teams in its manifest (`share.teams`), which the head reads for who opens it. The artifacts service reads it too, against the teams of the caller's identity, which carries none yet: its tools and routes answer a member as before, so a member's opening of a team's artifact is not recorded yet.

**Whose a project is.** `projectRoleOf` (`tenant/projectRole.ts`, kept by the projects service in `records.mjs`) is the one rule: `owner`, `manager`, `editor` or `viewer`. A project is its `user`'s until a team owns it (`teamId`, written when a project is given to a made team, after the grant; `methods/teamProjects.ts`). Then nobody owns it by name, the person it came from included: whoever is in the team with a role that has `settings` manages it, as an owner would, and everybody else has what the grants give them. The owning team's grant goes only together with `teamId`: taking it out makes the project private to whom it came from where they are still in the team and their account can own it, else to who takes it (never a guest's or a person account); closing gives it to who closes, moving it once more after the team is closed and asked again where it stopped. When its `user` leaves or is erased it passes to whoever runs the team, in the order ownership passes, never to the installation's owner. Leaving passes it on before the membership goes, so that a leave that stops is asked again by the same person; only an erasure ever removes a project, and a leave with nobody to pass it to leaves it the team's. A team whose other people only had their access ended waits for them with what it owns; a team that dies with its last person takes its projects with it, their pages too (`records.diesWith`). Every such step writes last what the next run finds it by, a give reads the team, the giver and the grant again and takes itself out where one went, and a give that stopped after its grant is finished at the owner's next read of the permissions. With `features.teams` off no team runs anything, and the project is its `user`'s as before it was given, still named as the team's to the panel, whose take-out stays a step of its own; with teams on again it is the team's, with whatever they did. Files stay their uploader's, in their folder and their index: they are not handed on, and go with them. It is kept when its `user`'s account or projects are erased, and `projectOwnership.spec.js` holds every query of projects to a judgement of what it does with such a record.

**Rollback.** A release before this one never computes the principal, so a grant to a team opens nothing on it: access closes and nothing is lost. An artifact is different. Its rewrite of a share drops `teams`, and its erasure of a person **deletes** an artifact shared only with a team. A release that knows says `team-shares` in `x-vera-knows` of its compose file, and `features.teams` asks it of the release a rollback goes back to (`src/install/update/teams.mjs`). The owner of an artifact can list its teams and take one away; nothing gives an artifact to a team until the release after the one that added the word, so no rollback meets a team it cannot see. A release from before the dot on shared projects has no rule against reading a project's openings: rolled back to it, a project's record carries `seenBy`, the members' account ids and when each last opened it, to its owner and members. The earlier instructions of a team's project, their texts and who changed them, are in `veraprojectversions`, which such a release neither reads nor sends; an erasure it runs leaves them there, the texts and who made each change.

### What a team is given

An administrator of the installation can give a team a connector of the tenant file, and take it back: `GET /api/tenant/teams/:teamId/connectors`, `PUT` and `DELETE` of `…/connectors/:name`. Nobody else may, a team's own owner included, so making a team never widens what anybody reaches. `verateamgives` holds one record a team and connector; its one writer (`packages/api/src/tenant/teamGives.ts`) records `team.given` and `team.taken`, closing a team removes its records, and erasing the administrator replaces their id. There is no page yet.

Some connectors cannot be given (`notGivableReason`, `src/tenant/service-servers.mjs`; the head reads it from `teams.notGivable` of `TENANT_ACCESS`): one with an `owner`, one that hosts an account of its own (`servers[].hosted`), and a service of the installation, memory and browser mounts included.

A gift does not outlive its connector. Each time the head loads its configuration, at its start and at a live reload, what was given of a connector the configuration no longer has, or that can no longer be given, is taken back and recorded as `team.taken` by the system, so a later connector of the same name reaches no team until an administrator gives it. Nothing is judged on a configuration that did not load or that has no connectors, or with `features.teams` off. The head an update checks beside the serving one takes nothing back, since what it loaded may never serve: it is told by `SCHEDULES_DISABLED`, which only `api-next` is started with, so a serving head run with its schedules off takes nothing back either. The serving head does when it is recreated, after the switch.

**The head decides, at each request.** What a person's teams give them is read from the live memberships where the request is authenticated or the person is loaded to act for them (`api/server/services/teamConnectors.js`), and `canReachConnector` adds it to what their role lists. A scheduled run, an event's turn, a queued or resumed turn is a request like any other, and a subagent is judged on its parent's request. Somebody who left a team, or whose team closed, loses it at the next one. With `features.teams` off nothing is read, and a person account and a guest get nothing.

**The Settings service is told in the identity**, since it judges reach itself (the tools a person's own agent may have, the sources of a round, the connectors a machine or an outside app receives). The identity signed for the audience `settings`, and for no other, carries an optional claim `connectors`: the names the person's teams give them. It only adds, after the owner check, a connector the file still has and a team may still be given; no capability changes. A verifier at another audience ignores it. The claim is at most 1024 bytes of JSON: the head refuses a give that would take the names given to all teams together past that, so a list is never cut.

A connector added to a team is not added to any agent a person made. Their agent holds the connectors its record lists, as before, until its author adds one. An agent of the installation that already mounts the connector offers it to the team's members, the first agent included.

A release before this one never reads `verateamgives`: rolled back to it, what a team was given gives nothing, and an erasure it runs leaves the administrator's id in those records.

## Queries that name no owner

Before anything is refused, the head can say what would be. It is off unless `VERA_OWNER_REPORT` is set: `true` logs one warning a place (`[owner] would refuse ...`), an absolute path appends one JSON line a place to that file. A report holds the collection, the operation, the calling file and the one it was called from, why (no person named, or another one) and who asked (a signed-in person or nobody). It never holds a filter or a record, and the query runs exactly as before.

An installation turns it on with `VERA_OWNER_REPORT=true` in `install.env` ([running](../operate/running.md#finding-queries-that-name-no-owner)); the head is then given the file's path. A hand edit of the head's env file does not last over a render. Prefer a path to `true`: the log is rotated away. Neither a line nor its fallback to the log carries a person's id, a request id or a request path.

It covers the person and shared collections kept by a model or by `tenantCollection`, `tenantSafeBulkWrite` included, and what an upsert would insert. What it does not say, so that an empty report is not read as proof:

- **Only the head is covered.** The services that read the database with their own drivers (skills, planning, projects, routine notify, Settings, the spend ledger) report nothing.
- **Silence means nothing ran.** A path nobody used while it was on is never listed.
- **Another person** is only told apart where the owner is an account id and somebody is signed in. Another person's email or owner hash goes unsaid, and so do the encrypted collections.
- **Named work and open records are not said.** The installation's own work (`installationWork`, `runAsSystem`) and a query that asks only for records a grant opened to the person asking (see below) are left out; a change to an open record only where the grant was to change it.
- **Exceptions are wide.** `OWNER_EXCEPTIONS` (`packages/data-schemas/src/tenant/owner.ts`) skips all of `aclentries`.
- A native query written without the wrapper, a model's own `bulkWrite`, a `$lookup` or `$unionWith` into another collection, an owner an update or a replacement removes, and an upsert written as a pipeline are not judged. A team's records (`verateams`, `veramemberships`) name their team, or the person a membership is about; which teams the asking person is in is not known where the query runs, so another team's id is not told apart. The query a `populate` makes may name no file.

### Refusing them

`VERA_OWNER_REFUSE=true` in `install.env` ([running](../operate/running.md#refusing-queries-that-name-no-owner)) refuses what the report lists. It is off unless set, and turns the report on too, so every refused place is also a line there, marked `refused`.

- **What is refused** is exactly what the report says: the same judge, the same exceptions; work named as the installation's and records a grant opened still pass. It applies wherever the query is in a tenant, which on an installation is every query that runs. A refused query throws `OwnerRefusedError` (the collection, the operation, the place) before it runs, so nothing is half written by it; what the same request wrote before it stays.
- **What a person sees** on a request still being answered is an error: a request in which anything was refused is answered `500` with the code `OWNER_UNNAMED`, whatever its handler made of the error (`middleware/ownerRefusal.ts`), and the app shows: "Vera stopped this to keep each person's data apart. Nothing of yours was lost. Tell whoever runs Vera."
- **It is not always seen.** Work that goes on after its request was answered, a chat's reply among it, only logs what it caught: the reply can miss history or memory, or not be saved. A redirect or an empty `204` is not rewritten either. The log and the report line are then the only signs.
- **What can be left half done**: an operation of several writes stops at the refused one, and what it wrote before stays. A schedule's run, an export and a trigger's delivery that are refused do not use up their attempts, so none is disabled or given up for it: they wait, and go on once the query is fixed or refusing is off.
- **What the administrator sees** is the line in `owner-report.jsonl`, an error in the head's log each time with the collection and the calling file, never a filter or a record, and `veractl doctor` warning that queries were refused.
- **How it is turned back**: remove the line, or set it to `false`, and run `veractl up`. No migration ran and nothing is stored differently, so `veractl rollback` works as for any other release. It does not finish what a refusal stopped: check the places in the report, the chats with a question and no saved answer, failed exports and erasures (an erasure is asked again from the People page), and, once the places are fixed, move `owner-report.jsonl` aside so `veractl doctor` stops warning.

`packages/data-schemas/src/tenant/ownerRefusal.spec.ts` asks every collection that has an owner for another person's record with the owner taken out of the query. What the report does not see (above) is not refused either.

It becomes the default only after the report has stayed empty, apart from the places with a written reason, in the full suites and for some days on a real installation.

## Updating from the shared secret

Releases before this one signed and checked with one shared secret (`v1.<claims>.<HMAC-SHA256>`), so any service could sign for anyone. `veractl update` needs no stop:

1. **Render** makes the key pairs and, since the installation signed with the secret, notes in the keyring that services holding it still accept it: until a newer release is rendered, or 30 days.
2. **Services** restart. They take the old head's values and the new ones.
3. **Head** restarts. On an installation updated this way it wraps the new value inside one of before, so a service of before still reads it.

Between steps 2 and 3, `code-reader` and `browser-broker`, which are never given the secret, refuse the old head and say that an update is running and to try again. The next release's render closes the window: from then no service of this release or later takes the secret.

**Rollback.** The releases before read `<tenant>.key` and `VERA_IDENTITY_KEY`, both unchanged. An installation that was updated from them keeps sending, around the new value, one of the old format for as long as it runs releases that have this entry in the keyring: after the services stopped accepting the secret, and after a newer release that failed its own update was rendered. So `veractl rollback`, which puts the services back first, finds them reading what the head sends (for the browsers' raw door the old-format value names the audience they know, `escalation`). A head rolled back before them is taken by the services of this release while they accept the secret, and refused by them after. Updating again after a rollback opens the window again. A later release can stop sending the old format once no release without key pairs is a rollback away.

A fresh installation never accepts the shared secret.

## Cost

Measured on one core of a small server: a signature takes about 50 µs (70 µs through the head's signer) and a check about 160 µs, against 4 µs for the HMAC of before. A call of a tool on a service costs one of each: a turn with 20 such calls spends about 5 ms of processor time on identities.
