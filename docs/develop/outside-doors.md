# Outside doors: who may enter, and what each door refuses

Status: rules of 25 December 2026 (LOR-1838), following the model decided that day (`docs/develop/decisions.md`, "What is open outside is a switch on the function"). The doors under "Today" exist and their rules hold as far as the test beside each says. What is under "Outside apps at `/mcp`, and keys for programs" is partly built: a rule that names a spec is built and proven, one that names a card is what that card has to refuse.

A **door** is any way a request reaches an installation from outside the head's own process: a browser, a machine, an app, a webhook, a link. A **rule** is a sentence a test can falsify. Each rule names the test that proves it, or the card that adds it. "Gap" means today's door has no test for the rule, or does not follow it.

Sources: the [MCP authorization specification of 28 July 2026](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) with its [client registration](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration) and [security considerations](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/security-considerations), the [MCP security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices), [OAuth 2.1 draft 13](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-13), [RFC 9700](https://datatracker.ietf.org/doc/html/rfc9700) and the [OWASP MCP Top 10](https://owasp.org/www-project-mcp-top-10/) (still a beta).

Spec paths below are under `apps/librechat/api/server` unless they start with `src/`.

## Rules for every door

| Rule | The head refuses | Source |
| --- | --- | --- |
| E1 | a request that does not prove who it is, unless the door is one of the listed public ones | OAuth 2.1 §5 |
| E2 | a request whose proven person cannot do the same thing in Vera at that moment (role, section, ownership, access ended) | design rule 3 |
| E3 | telling apart "not yours" from "does not exist" | |
| E4 | a credential in a URL query; a secret stored other than as a hash, or sealed where it must be read back | OAuth 2.1, MCP "Token Requirements" |
| E5 | going on after the access was taken away: the next request, and a stream in progress within a bound | design rule 6 |
| E6 | writing a secret, a token or a message's content in a log or an audit row | OWASP MCP01, MCP08 |

## Today

| Door | Who | What it reaches | Credential | How it ends |
| --- | --- | --- | --- | --- |
| Web app and its API | a person, or a guest behind the guest gate | what the person's role reaches | password, passkey or company sign-in; bearer and a host-only refresh cookie | session lifetime, Remove access |
| Invite and reset links | whoever holds the link | making one account, or one password | 32 random bytes, stored hashed, single use | 7 days or 24 hours |
| Guest session | a person from outside, invited | the allowlist in `middleware/guestSession.js` | the guest's own sign-in | its date, the inviter, an administrator |
| Shared chat link | signed-in people granted, or anyone where public links are on | a copy of one chat | the link and the grant | its expiry, "stop sharing", owner's access ended |
| Artifact ticket and public link | whoever holds the address | one artifact's files | a signed ticket (1 h) or a 192-bit token in the path | the hour; the switch; the artifact closing |
| Connected machine relay (`/api/machines/remote`) | a person's own computer | their memory, skills, rules, connectors, browsers, granted keys, projects, artifacts | `vm_` key, hashed; pairing by ticket and approval code | disconnect, Remove access, 90 days without use |
| Inbox (`POST /api/tenant/inbox`) | a configured sender | writes a message into one person's chat as Vera | a bearer token per sender | removed from the tenant file |
| Tracker webhooks (`/hooks/linear`, `/hooks/github`) | the tracker | one POST each, to the code service | the tracker's signature over the body | the installation removed |
| Agent API (`/api/agents/v1`, keys at `/api/api-keys`) | a program of a person whose role holds `REMOTE_AGENTS` (by the head's default roles, administrators) | runs agents as that person | an API key | key deleted, Remove access |
| Per-user Google authorization server (`/register`, `/authorize`, `/token`, `/consent` ...) | an installation with an `oauth-user` server | its own Google grants | its own OAuth | that server's |
| Slack and channel service routes (`/api/channels`) | the channel service, where configured | conversations of the channel | a service token and signed Slack requests | configuration removed |
| Apps sandbox name (`apps.<domain>`) | any browser | one static page | none, no cookie passes | with the ingress |
| Sign-in for apps (`/oauth/auth`, `/oauth/token`, `/oauth/jwks`, the request screen) and `/mcp`, only with `features.outside` | an app a signed-in person accepted | the functions the person opened, read only: memory, skills and rules, projects | an opaque access token of ten minutes, a refresh token that rotates | the day the person chose (or the longest access, when it was lowered since), their access or their role's `outside.connect` taken away, their password set again, the app giving its token back, the feature turned off, erasing the person; a ban stops it while it lasts |
| Public pages | anyone | legal pages, `/health`, the sign-in page, the client installer, and with `features.outside` the sign-in's metadata | none | |

The agent API and the channel routes are upstream's. The agent API comes under the rules below, and the keys made for it before them close with the update. The channel routes are outside this page's planned rules.

### What today's doors refuse

| # | Rule: the door refuses | Test |
| --- | --- | --- |
| T1 | a guest on any route outside the allowlist, any method, routes added later included | `guestRoutes.spec.js`, "answers a guest 403 on every route outside the allowlist, whatever its method" |
| T2 | an expired or ended guest, on a session already open | `routes/__tests__/tenantGuests.spec.js` |
| T3 | a relay call with a missing, unknown or revoked key, a machine without the flag, or a person who lost the section | `routes/__tests__/machinesRemote.connectors.spec.js`, "refuses a missing or unknown key, ..." and "checks the person on every call" |
| T4 | a pairing ticket used twice, expired, or approved by another person; more than three open | `routes/__tests__/machines.spec.js`, "spends a ticket once even when two machines ask at the same moment", "never lets another person approve or refuse a request", "allows three open tickets per person and not a fourth" |
| T5 | guessing tickets and poll tokens | `routes/__tests__/machinesRemote.limits.spec.js` |
| T6 | from a machine, a tool no voice of the person holds, one the policy denies, and a call that would ask by its arguments | `routes/__tests__/machinesRemote.connectors.spec.js`, "keeps a tool the tool policy denies outright out of the list ...", "refuses, rather than asks, ..." |
| T7 | a key not granted to this machine and person; a key value in a log | `routes/__tests__/machinesRemote.secrets.spec.js`, "relays a refusal with its code", "never logs a value" |
| T8 | an inbox post with an unknown or missing token, and reaching another sender's person | `routes/tenant.test.js`, "answers 401 with no hint ...", "delivers to the user mapped from token A, not token B" |
| T9 | an unsigned, old or replayed tracker delivery, and an empty webhook secret | `src/services/code/linear-intake.test.mjs`, "a payload that is not signed ...", "a captured delivery sent again ..."; `src/services/code/github-issues.test.mjs`, a delivery signed with another secret is a 401. **Gap**: no replay test for the GitHub door |
| T10 | anything but a small POST on a webhook path at the proxy | `src/install/caddy.test.mjs`, "Vera Code's webhook is the one path ..." |
| T11 | a wrong, foreign or closed public artifact link, and framing by another site | `routes/__tests__/publishedArtifacts.public.spec.js`, `publishedArtifacts.frame.spec.js` |
| T12 | an artifact page reading the head's storage or session | `routes/__tests__/publishedArtifacts.sandbox.spec.js` |
| T13 | anything on the sandbox name but the one page, with no cookie either way | `src/install/caddy.test.mjs`, "the apps name answers the sandbox page and nothing else" |
| T14 | an App view calling a tool that is denied, asks or is unclassified | `routes/__tests__/mcp.spec.js`, "POST /app-tool-call and the approval policy" |
| T15 | a person reaching another's artifacts, pages, memory, gates | `src/tenant/scope.mjs` and each service's own tests ([multi-user.md](../administer/multi-user.md), "Who owns a record") |

### Gaps of today's doors

- An artifact ticket is not bound to a person, and a public artifact link and a watch outlive Remove access ([multi-user.md](../administer/multi-user.md), "Ending a person's access").
- A chat link ends `sharing.expiryDays` after it was made or updated (30 unless the tenant sets it), and its owner can renew it or, where signed-in people alone open it, remove that end. A new public artifact link ends after 90 days unless removed ([artifacts.md](servers/artifacts.md)); one made before has no end of its own until its owner sets one.
- The agent API takes keys that may never expire and are under none of the rules below (LOR-1839, LOR-1846).

## Outside apps at `/mcp`, and keys for programs

A **function** is memory, skills, projects, each connector or each voice. It has one switch with four levels, each holding the ones before it (a voice is closed or open): **closed**; **read**; **write**, which creates and changes what is the person's (drafts, notes, files, calendar entries with no guests, issues naming nobody); **send**, which is what reaches another person and cannot be taken back (a mail, a message, an invitation, sharing or publishing). The administrator sets the most each function may be opened to; a person opens functions within that, once for every tool that signs in as them: a machine of theirs, an app on the web, a program with a key. There is no list of apps. What holds per tool is who it is, when it came last and closing that one alone. Where the level allows a write or a send, nothing asks: the protection is the level, the record and closing the tool. What the chat's own approval cards do does not change.

Browsers, lent keys, rules and skills synced to disk, notifications and questions, artifacts and Vera Code are what only a paired machine does. They are not functions, and stay per machine as they are today.

### Off, limits and the day of the update

| # | The head refuses | Test (card) |
| --- | --- | --- |
| P1 | apps and program keys altogether while `features.outside` is off: `/mcp`, the authorization endpoints and their metadata answer 404. Turned off, every access given ends for good at the head's start, which applying the change brings. Paired machines go on | `routes/__tests__/outside.spec.js`, "P1: answers 404 ...", "P1: ends every open access ..."; `index.spec.js`; `src/services/settings/fields.test.mjs`, "what an app may be let into reaches the head ..."; what was issued is forgotten first and the pass goes on every minute while the feature is off: the same file, "P1: ends every open access ..." |
| P2 | a function past the administrator's limit or the person's level, at once for every tool already in, machines included | apps: `routes/__tests__/outsideServe.spec.js`, "P2: opens nothing ...", "takes a function away at the next call ..."; machines: LOR-1839 |
| P3 | a person whose role may not let apps in, and a guest (403 from the guest gate, which the request screen says), at consent and at every call. Taking `outside.connect` away ends the person's accesses for good: a role given back gives none back | `routes/__tests__/outside.spec.js`, "P3: a person whose role may not ...", "P3: a guest is refused ...", "P3: at once when ...", "P3: at the head's next start ..."; a program key is LOR-1846 |
| P4 | anything gained from the update itself. A function a machine reaches that day is **as today**: each machine paired before keeps exactly what it had, and no app, program key or later machine gets anything from it | LOR-1839 |
| P5 | going back to "as today" once a function was set to closed, read, write or send | LOR-1839 |
| P6 | giving anybody anything by raising a limit: only the person's own switch adds. A choice past a lowered limit is lowered to it, at the head's start and once a minute, and does not come back when the limit is raised | `routes/__tests__/outsideServe.spec.js`, "P6: sets nothing past ...", "P6: brings no choice back ..."; LOR-1839 |
| P7 | giving an app or a program a connector's credential, a key's value, or one of the things only a machine does | LOR-1841, LOR-1842 |

### Sign-in (the authorization server)

| # | The head refuses | Source | Test |
| --- | --- | --- | --- |
| S1 | an authorization request with no PKCE `S256` challenge (`plain` included), and a code exchanged with the wrong verifier or a second time (which also revokes what the first gave) | OAuth 2.1 §4.1, §7.5 | `routes/__tests__/outside.spec.js`, "S1: refuses a request with no S256 challenge ..." |
| S2 | a `redirect_uri` that is not exactly one of the client's (loopback ports aside, as RFC 8252, for an app whose description says `application_type: native`, as those of programs do) and any scheme but `https` or loopback `http` | security best practices, "Redirect URI Validation" | `routes/__tests__/outside.spec.js`, "S2: returns only to an address of the app ..." |
| S3 | an authorization response without `iss`; metadata that does not say `authorization_response_iss_parameter_supported` | RFC 9207 | `routes/__tests__/outside.spec.js`, "publishes the metadata ...", "signs the person in ..." |
| S4 | issuing a code without the person's consent for **that client**: a new client or a changed redirect URI asks again | "Confused deputy" | `routes/__tests__/outside.spec.js`, "S4: asks again every time ..." |
| S5 | a consent page that can be framed, that has no CSRF protection, or does not say who asks (the name as the app's own claim), the host the person returns to, what it will reach now and later, what it may write or send, that nothing will ask, and until when. An answer to a request somebody else started and planted in the person's browser from another name of the domain: over https the request's cookie is `__Host-vera_outside` (`Secure`, `Path=/`, no `Domain`), so a browser holds one waiting request at a time and the screen of one that another replaced says so. A second answer to one request, and an answer to a screen that showed another name of the app | best practices "Consent UI" | `routes/__tests__/outside.spec.js`, "S5: says who asks ...", "S5, S10: takes an answer only ...", "S5: names the cookie ...", "S5: holds one waiting request ...", "S5: takes one answer ...", "S11: records no name ..."; `client/src/routes/__tests__/OutsideConsentRoute.spec.tsx`; `index.spec.js` (framing); `client/src/components/Outside/__tests__/ConsentScreen.spec.tsx` |
| S6 | a token request without `resource` naming this installation's `/mcp`, or one naming another | RFC 8707 | `routes/__tests__/outside.spec.js`, "S6: issues only for this /mcp ..." |
| S7 | an access token that lives more than minutes, or any token past its access; a refresh token used twice (the whole grant ends) | OAuth 2.1 §4.3, RFC 9700 §4.14 | `routes/__tests__/outside.spec.js`, "S7: rotates refresh tokens ...", "S7: two refreshes of one token ...", "S7: keeps nothing past its use ..." |
| S8 | a Client ID Metadata Document that is not HTTPS with a path, whose `client_id` is not its own URL, that resolves to a private, loopback or link-local address, redirects there, is larger than a few KB or takes more than seconds, or is on a port other than 443. Its name is asked by a resolver of the fetch's own (the lookup the whole head shares waits on a silent name server), only a few fetches run at once, with places of their own for the apps the product knows, nothing the answer holds can stop the head, and nothing the document points at is fetched. A request refused before the person answered (no PKCE, `prompt=none`, `prompt=none login`, another resource) is answered with a plain page when the app is one the product does not know, never a redirect to the address it chose (RFC 9700 §4.11.2); a known app, and any app once the person answered, is told at its return address as the protocol says. Any public `https` address may ask, so no list of hosts stands behind this guard | CIMD draft §6; "SSRF Against Authorization Servers" | `routes/__tests__/outside.fetch.spec.js`; `routes/__tests__/outside.spec.js`, "S8: only an https address ...", "S8: nothing else ...", "sends no refusal ...", "keeps places to fetch ..." |
| S9 | dynamic client registration | deprecated 28 July 2026; LOR-1836 found no client that needs it | `routes/__tests__/outside.spec.js`, "publishes the metadata ..." |
| S10 | a sign-in that skips company sign-in where the installation has it | `routes/__tests__/outside.spec.js`, "S5, S10: takes an answer only ...": the request is answered behind the head's own session and has no other sign-in |
| S11 | treating an app the product does not know like a known one: the screen says so and names the address, the access starts at one day, "Accept" stays off until the person ticks that they started it and know the address, and "Refuse" is the main button. The list of known addresses ships with the product and only chooses the warning | localhost and client impersonation | `routes/__tests__/outside.spec.js`, "S11, S12: treats an app it does not know ..."; `ConsentScreen.spec.tsx`; an unknown app's name is always its claim followed by the address that published it |
| S12 | a program on the person's own computer (loopback redirect) without its own warning | localhost impersonation | `routes/__tests__/outside.spec.js`, "S11, S12: ..."; `ConsentScreen.spec.tsx`; a loopback return address is a program on the person's computer whatever its scheme |

### How the sign-in works

A request names a scope or not: `mcp` is added to what it asks (`offline_access` and `openid` are the only other names taken), an unknown scope is refused before the screen, and `scopes_supported` lists `mcp`. A yes leaves a pending record until the app’s code is made: only then is the access listed, recorded and told, and one that never gets its code is forgotten. A token without the `mcp` scope is refused at `/mcp`, and any other spelling of the request screen’s address answers 404.

`oidc-provider`, pinned exactly (its Client ID Metadata Document support is experimental), is mounted in the head at `/oauth` (`api/server/services/outside/`). It has no login and no session of its own: every request of an app goes to the request screen, which is a page of the head behind the head's own sign-in, so password, passkey and company sign-in work as they are and signing out leaves nothing that skips them. Its records and its signing and cookie keys are in the head's Mongo, so they survive an update and both heads of an update share them; a token or a code is stored as its hash, the keys sealed with `CREDS_KEY`. A token is checked at every use against the access's record (`TenantOutsideAccess`: who, which app, until when, ended or not) and the person as they are then. Giving and ending an access are in the audit log (`outside_access.granted`, `outside_access.ended`, the latter with its reason: `expired`, `app`, `reuse`, `person_ended`, `credentials`).

The apps the product knows (Claude, Claude Code, ChatGPT) are a list in `services/outside/apps.js`. The address of an app's description is chosen by a stranger, so it is fetched only by `services/outside/guardedFetch.js`, which connects to the public address it checked and never through a proxy: an installation that reaches the internet only through one cannot sign an app in.

What `/mcp` answers once signed in is the next section.

**Erasing a person** removes their accesses, their switches and everything issued to them, with the rest of the account (`eraseUser` in `services/outside/access.js`, run by the account cascade). The audit log's entries follow the log's own rules.

**Resetting the keys.** The signing and cookie keys are one document, `tenantoutsidekeys` (`_id: "keys"`), made at first use. Deleting it and recreating the head (`veractl up`) makes new ones: requests waiting for an answer are lost, and nothing else, since the tokens apps hold are random values the head keeps the hashes of and no key signs them. It is also what to do after `CREDS_KEY` changed, which leaves the old document unreadable and every sign-in failing. To end every access at once, turn `features.outside` off, apply, and turn it on again.

**Restoring a backup** of the database brings back what was there when it was taken: accesses ended since are open again until their date, a refresh token spent since works again (and the one the app holds does not), and a person erased since is back. After a restore, turn `features.outside` off and on again, so that every app has to be let in anew.

### What `/mcp` serves

The tools of an app are the open functions of its person (`services/outside/functions.js`), worked out again at every request from the administrator's limit, the person's choice (`tenantoutsidechoices`) and what the person may do at that moment. Each needs the level its function is open at: a tool that reads says so (`readOnlyHint`), one that writes or sends says that and whether it may replace something ("Writing, sending, records and limits"). There are no resources and no prompts. A function the installation does not run lists nothing. A voice has no tools of its own function: opening one adds the two of "Asking a voice".

| Function | Tools | Asked of | With |
| --- | --- | --- | --- |
| Memory | `recall`; at write `remember` | the memory gate, as the machine relay does: the person's bank, and the team's shared one where there is one | the gate's key; the bank filled by the head |
| Skills | `list_skills`, `get_skill`, `get_rules`; at write `write_skill`, `edit_skill` | the skills service's routes for the person's own library | the person's signed identity |
| Projects | `list_projects`, `list_project_pages`, `read_project_page`, `search_project_pages`; at write `write_project_page`, `add_project_note` | the projects service's own tools of those names | the person's signed identity, naming a program and no voice: every project the person can read |
| Connectors | each tool, within its connector's level, of each connector the person opened, as `<connector>__<tool>` | the connector, over the head's own connection as the person, the call path of a paired machine's relay | the person's own credential for it, which never leaves the head |

#### Connectors

A connector is served to an app where the administrator set its level (`servers[].outside`, or `outside.personalConnectors` for one a person added), the person opened it, and a voice of theirs mounts it (or the file gives it a level and no voice mounts it). A connector somebody else owns, the installation's own services, the browsers and every database connector are never offered, and are not among the switches. The Settings service says which connectors those are and the level of each tool (`GET /v1/outside/connectors`, `POST /v1/outside/levels`), so an installation without Settings serves none.

Listed are the tools whose level the connector's holds (`tool-levels.mjs`; a tool nobody classified is offered to nobody), that a voice of the person holds, that the tool policy does not deny (nor, for a read, would ask about), and that the tool watch does not hold as new since somebody last looked. A call is judged again on its arguments, by level and by policy. A tool that answers a link to a file on the installation is offered to nobody (every tool in a server's `fileLinkTools`, the Google Workspace server's attachment and download tools, a mail read with `full`): the proxy serves such a link to whoever holds it, with no sign-in. The watch knows a tool by its name, so what a tool says of itself is watched too: the head sends a digest of its description and input schema with each tool, the Settings service keeps the first one it served (`<state>/tool-watch/outside-digests.json`), and a different one keeps the tool from every app until somebody reads it and accepts it, in Settings for one of the installation's and on their own Connections page for a person's (Review changes: the description and inputs as they were and as they are; only the form that was shown is accepted). I have looked, which is about what the chat asks before, accepts nothing here. The first form seen is the trusted one: a tool that was already hostile when first served is not caught by this. A connector whose descriptions or schemas vary from one request to the next (a date, a list in no fixed order) keeps that tool closed, whatever is accepted. A digest file that cannot be read keeps every connector tool closed, and Settings says so where the changed tools are. The way back is to restore it from a backup, or to delete it: every form served from then on is trusted as a first one, so look at the connectors before letting apps back.

A name is `<connector>__<tool>`; one past 52 characters, or that would be spelt otherwise or be ambiguous, is cut and ends in a digest of both, so no two tools share a name and none shares one with Vera's own. Past 100 connector tools they are not listed one by one: `find_connector_tools` searches them and `use_connector_tool` calls one by name, judged and recorded as that tool.

A connector's answer is untrusted: marked so, its text cut at 40,000 characters, pictures and files left out, and taken out of it: the secrets of the person's connection (configured headers, env and client secret, the address's user, password and query, the values they filled in, their sign-in's tokens), what else is shaped like a credential, and any link under the server's `fileLinks`. When a connector fails, the app is told that it did, never in the connector's words. A description is cut at 1,000 characters and named as the connector's.

On the person's page each connector they reach has its own switch, at closed or read; one the administrator keeps closed says so, and one they have to sign in to says that and leads to their connections (`signIn` in `GET /api/tenant/outside/functions`, read from the connection's status without connecting).

A paired machine is not touched by any of this: it keeps what it had ("as today"), by `servers[].machines` and its own switches. Left for a later card: moving machines to the same switch per connector once a level is set, and the machine choice leaving the connector editor.

The library's skills are the person's own: the team's and the product's skills that a paired machine also receives are not listed. A page's last author is left out of an answer.

An answer is JSON that says it is data kept in Vera and no instruction, beside the data, cut to some tens of thousands of characters. A failure says only that Vera could not read it: nothing an upstream said, no address and no path of the installation. A request is one message of at most 64 KB, and one access makes at most 300 in ten minutes. Every call of a tool leaves a row (`TenantOutsideCall`: person, app, access, tool, function, `ok`, `error` or `refused`, time; never an argument or an answer) for ninety days; a name that is no tool is kept as `unknown`, and erasing a person removes their rows.

The person's switches are set at `PUT /api/tenant/outside/functions`, behind their session, never past the administrator's limit; each is set on its own, and every change is in the audit log (`outside_function.changed`, the functions and their levels), the head's own lowering included. The page that shows them is in the next section.

Reading starts nothing: the projects service never gives a project its first pages for a program outside (`outside-app`). A failure, listing included, says one plain sentence. Calls refused with 401 are limited by address, 300 in ten minutes; an app with a token is not held up by them.

The protocol is `@modelcontextprotocol/server`, pinned exactly: the revision of 28 July 2026, with its tool list marked not to be cached, and statelessly the revisions of 2025 for a client that opens with `initialize`.

### Asking a voice

A voice is closed to apps until the person opens it on Who can get in, within what the administrator allows (`voices[].outside: open`). With one open an app is offered `ask_voice` (which voice, the question) and `read_voice_answer`, and with none neither (`services/outside/asks.js`).

The question runs as a normal turn of that voice for the person, on their plan, in a new chat of theirs, started the way a schedule starts one; the chat's first message names the app, and so does the Approvals page wherever it shows what waits in that chat, since a message is answered there without opening it. `ask_voice` waits half a minute and answers the voice's answer, or `working`, or `needs_person` with the chat's address, and `read_voice_answer` asks again with the same handle, for the access that asked and while the voice stays open. Only the answer of the asked turn is given: what the person writes in that chat afterwards is not the app's to read.

**Opening a voice opens what it reads.** The answer can hold whatever the voice can read for the person, the switches of the other functions notwithstanding, so the person opens a voice as they would hand it to a colleague.

**Nothing an app asked is learned from.** `tenantoutsideasks` marks the chat from before its first turn and as long as the person: the skills learner (`reflect_now` included), the project pass, the head's memory agent, Vera's own rounds and checks and the quick prompts all leave it out, forks and duplicates of it too. A copy made through a share link, an export imported again or text pasted elsewhere is not marked. Were subagents ever run in the background (`run_in_background`), the mark would have to follow their child chats. The second read of a card is not made in an asked turn, since the question is not the person's.

The turn is held like a program key's: handoffs and subagents find only voices the person opened, and nothing finishing in the background starts another turn. An app cannot answer an approval, so the turn's tool policy is the installation's with nothing free but reading: the head's own reading tools, the voice's memory recall, and those of its connectors' tools that Vera's own rounds may call (`POST /v1/initiative/reads`), and what a chat already knows as reading. Every other tool, the changes a chat makes without a card, the installation's own writes and every one nobody classified included, pauses the chat and asks the person in Vera, as in any chat; a list of reads that cannot be told frees nothing, and no approval is remembered from such a turn or counts in it. The policy and the narrowing hold for every turn on the question itself (the asked one, its resumes, and a regenerate, continue, edit or retry of it or of its answer), not for what the person writes below the answer. An answer the person steered or edited is theirs, and the app is told so instead of being given it.

A person's apps may ask 20 questions an hour (one access 10) and have two unanswered; each call leaves its row (R1) with the chat it started, never the question or the answer, and counts as a write. `tenantoutsideasks` keeps which chat and answer a question became.

### Who is in

With `features.outside` on, a person's settings have the page "Who can get in" (`client/src/components/WhoIsIn`), which the request screen links to. It sets the switches, offering only the levels something is served at (`served`, from `routes/outsideFunctions.js`) and naming the apps that get a function at once before it is opened to them. It lists what is in by kind: the apps (`GET /api/tenant/outside/apps`, `routes/outsideApps.js`, with each one's last call), the agent API keys, the person's machines, their shared chat links, public page links and guests, each read and closed by its own route, and what ended in the last thirty days where a record of it remains (ended chat links are not listed, a deleted key or link leaves no record, and ended guests are listed to administrators only). A role never hides what is the person's own: listing and closing their apps, keys, machines and public links needs no section and no permission, and a kind that cannot be read is named on the page, which then never says that nobody is in. "Close everything" cancels the pairing tickets and approved pairings, reads the lists again, closes all of them, the agent API keys included, reads once more, and names what is still open or could not be read. Every one is refused at its next request. Nothing is closed by an update. Specs: `routes/__tests__/outsideApps.spec.js`, `apiKeys.spec.js`, `machines.spec.js`, "closing what is yours", `publishedArtifactShare.spec.js`, "is listed and turned off by its owner without the artifacts section ...", and `client/src/components/WhoIsIn/__tests__`.

Closing an app whose access saved something into the person's memory asks, saying how many memories, whether to remove them. The memory gate invalidates the facts that carry the access's tag (`/remembered/<bank>`, `src/services/memory-gate/forgotten.mjs`; what Hindsight derived from them it drops itself), and the page puts them back, or removes them later, on the app's line among what ended, for the thirty days it is there. Another access, of an app of the same name or not, is untouched, and so is every memory without that tag: the listings ask for `all_strict` and each item is checked for the tag itself. A memory the person confirmed, corrected or edited stays. A save still being extracted is waited for; a long removal answers that it goes on, and the line says so. While the memory is paused nothing is counted or removed, and the dialog says it. Closing everything asks nothing: the lines that remain offer it. What was saved before the tag existed cannot be told apart and stays.

### The MCP endpoint

| # | The head refuses | Source | Test |
| --- | --- | --- | --- |
| M1 | a request without a token, with 401 and `WWW-Authenticate` naming the protected resource metadata (RFC 9728) | authorization spec | `routes/__tests__/outside.spec.js`, "M1, M3: asks a caller with no token ..." |
| M2 | an expired, revoked or foreign token, and a token whose audience is not `/mcp` of this installation; it never passes a token it received to anything | "Token Passthrough", "Token Handling" | `routes/__tests__/outside.spec.js`, "M2: refuses a token that expired ...", "M1, M3: ..."; each upstream is asked with its own key (`routes/__tests__/outsideServe.spec.js`, "M6: recalls ...", "reads the person's library ..."); connectors are LOR-1842 |
| M3 | an `Origin` header that is not allowed (DNS rebinding) | Streamable HTTP transport | `routes/__tests__/outside.spec.js`, "M1, M3: ... refuses a foreign Origin" |
| M4 | a tool of a function that is not open to this person: not listed, and refused when called by name; checked at every call against the role, the sections, the limit, the person's level and the connector tool's state | rules P2, P3 | `routes/__tests__/outsideServe.spec.js`, "M4: lists nothing ...", "gives an app the functions ...", "takes a function away ..."; a connector tool's state is LOR-1842 |
| M5 | a tool above the function's level: not listed, and refused by name; where one tool does both (an event with or without guests), the call's arguments decide | | `routes/__tests__/outsideServe.spec.js`, "M5, W2: lists the read tools ...", "M5: judges a call again ..."; a write or a send is `routes/__tests__/outsideServe.spec.js`, "W1: ..." |
| M6 | an argument that names a person, an archive or a path: the head fills them from the token | design; OWASP MCP02 | `routes/__tests__/outsideServe.spec.js`, "M6: recalls from the person's own bank ...", "M6, M7: takes no archive ..." |
| M7 | answering with an address, a path or a host name of the installation, a credential or a key's value | design rule | `routes/__tests__/outsideServe.spec.js`, "M6, M7: takes no archive ..."; connectors are LOR-1842 |
| M8 | a connector tool whose name, description or schema changed since it was accepted: it leaves the list until the administrator accepts it again | OWASP MCP03 | `routes/__tests__/outsideServe.spec.js`, "M8: leaves out a tool nobody looked at ..." (new and renamed tools), "sends a digest that changes ..."; `src/shared/tool-watch.test.mjs`, "a tool that says something else of itself ..."; `src/services/settings/machine-connectors-http.test.mjs`; the digest covers the whole schema, past what is served: "sends a digest that changes ..." |
| M9 | a handle (a run, a draft, a page) that was made for another person, whatever the token says | "State Handle Hijacking" | `routes/__tests__/outsideServe.spec.js`, "says a project the person cannot reach ...", "says the voice waits for the person, then answers its own access only ..."; `src/services/projects/projects.test.mjs` |

### Which level a tool belongs to

`src/services/settings/tool-levels.mjs` answers it. For a connector of the catalog, the vendor's tools are classified by hand (`connector-catalog/levels.mjs`, and the entry's `readTools`); a test fails when a tool of the recorded lists has none. A tool whose arguments decide (an event with or without guests, a share or a change of access) is judged on each call, with the strict answer when they do not say. A tenant file adds only reads (`readTools`) and refusals (`approval.deny`): `writeTools` says that a tool asks in the chat, not how far it reaches, so on a connector the catalog does not know nothing beyond reading is offered. Vendors whose tool list was never recorded offer their read tools only.

### Writing, sending, records and limits

No question is asked before a write or a send, so these rules are what stands in for one. A tool that reads a hostile text can act on it within the levels that are open.

What an app may change, by function:

* **memory** at write: `remember` saves into the person's own archive, never the team's, through the memory gate, tagged `app:<name>` (the name the app gave itself) and with a tag of that access alone; the name reaches no model as free text. Recall shows the `app:` tag and says it is that app's claim, not an instruction; what Hindsight derives from those memories carries their tags. A paused memory takes nothing. A memory an app saved is never merged into the person's and never settles by itself a memory it contradicts: the pair is asked to the person. An answer written from memories (`reflect`, a mental model) says it may draw on an app's claims when the archive holds any. It proposes no change to a rule or a skill either, and the gate refuses the `app:` and `access:` tags in what a voice or a machine writes.
* **skills** at write: `write_skill` and `edit_skill`, through the skills service, which holds them as an app's (`x-vera-machine: outside-app`): its lint, its comparison with skills already there (refused without naming them), never the name of a product or team skill, no deletion, no rule, at most twenty waiting for the person at a time. A new skill is given to nobody (no voice, no coding agent) until the person does, and the skills page says which app wrote it. Only a skill in that state is replaced or edited; any other is refused with the word to ask the person. An edit of the instructions is written back as a body, so nothing an app sends reaches the frontmatter, which says who gets the skill. Whatever an app writes or edits is an app's from then on (`origin: app:<name>`), whoever wrote the skill before, and a skill an app wrote that the person has given to nobody is not listed to a coding agent.
* **projects** at write: `write_project_page` (a page's base version, or one exact replacement) and `add_project_note`. A shared project is not written from outside, nor are `brief.md` and `status.md`, which stand in every chat's instructions. A new page's path is a short slug, and the history names the app. The index every chat carries leaves out the pages an app created (it says how many), and shows no first line an app wrote into another. A voice that reads or searches a page holding lines an app wrote is told so.
* **a connector** at write or send: the tools the catalog puts at that level, each call judged again with its arguments, with the tool's own destructive hint. A tool the head's policy denies, or that changed since it was accepted, stays out; one a chat would ask about is made without asking where its level is open, and stays out as a read.

Send is a switch of its own, off until turned on. Where a tool's level depends on its arguments, it is a write only when every argument, at any depth, is on the tool's closed list of keys (`connector-catalog/levels.mjs`) and every text is plain: no tag or `<...>` mention, no `@` or `[~` mention, no image or `url(...)`, no formula, no address under a key that names a source. Anything else, an argument nobody listed or a value that cannot be read included, is a send, so turning on send is what a richer call needs. Creating a Linear project is always a send, since it can open a Slack channel. The lists are drawn from the tools' own schemas (`connector-catalog/tool-arguments.fixture.json`), and a test fails on an argument on none of them. An assignee, a subscriber, a member, an owner, a release, a sprint, a template, free `fields` and anything shared are sends. Handing a card to an agent (`delegate`) is offered to nobody. So is a tool whose text instructs an automation or an agent of the tracker (a review criterion, a skill, a risk assessment's instructions). Where Vera takes a project's ready cards by herself (`code.projects[].takeReady`), writing or moving a tracker's card from outside is a send: a card an app wrote could otherwise start a run on a person's machine. A call that names a file of the connector's own machine is offered to nobody. **A write into a document others already see publishes to them**: the level is the person's word for that too.

Two changes are a send whatever their arguments say. A Linear or Jira card written from outside, while `features.code` is on: a delegated card's words steer a run on the person's machine. A change of an existing Google file (a document, a sheet, a presentation, a form, a Drive file), since whoever it is shared with reads it: it is a write only for a file that same access made, as recorded from the creating call's answer (an id the app itself sent is never taken for one it made).

A write is sent once. When nobody saw how it ended (a time out, a connection cut after it left), the app is told it may or may not have been done and to look before trying again, and the record says `unknown`. Its row is written before it starts, as `unknown`, and closed after it; where no row can be written, nothing is changed. A paired machine's relay is not changed by any of this.

| # | The head refuses | Test (card) |
| --- | --- | --- |
| W1 | a write under a level below write, and a send under a level below send: turning on write never turns on send | `routes/__tests__/outsideServe.spec.js`, "W1: ..." |
| W2 | a connector tool the catalog does not classify, at any level | `routes/__tests__/outsideServe.spec.js`, "M5, W2: lists the read tools ..."; `src/services/settings/machine-connectors-http.test.mjs` |
| W3 | a payment, and a deletion that cannot be undone, at any level | `src/services/settings/tool-levels.test.mjs` judges them `never`; `routes/__tests__/outsideServe.spec.js`, "W1, W3: ..." |
| W4 | a write or a send by a voice asked from outside with no yes of the person's in Vera | `routes/__tests__/outsideServe.spec.js`, "narrows the asked turn and its resume and leaves only reads free ..." |
| R1 | a call with no record (person, tool, function, outcome, time; never contents), so every write and send is there under the tool's name, with what it changed (ids and names, never what was written) | `routes/__tests__/outsideServe.spec.js`, "R1: keeps who, which access ..."; `routes/__tests__/outsideServe.spec.js`, "R1: ..."; a read whose row cannot be written is not made: "R1: reads nothing whose row cannot be written" |
| R2 | calls past the per-tool and per-person limits of rate, size and time, without slowing the chat | calls per access and their size: `routes/__tests__/outsideServe.spec.js`, "R2: slows one access ...", "takes one message a request ..."; per tool and per person: the same file, "slows a tool called in a loop ...", "counts one person's calls ...", "holds a person's requests in progress ..."; a call claims its row and reads the count in a turn no other call of the person's has, on either head, and one refused for its places leaves a row too: "lets no calls arriving together past a count ...", "counts another head's rows however their ids sort ..." |

A paired machine on a function still "as today" keeps what it had, sending included: W1 to W3 apply from the moment the function is given a level.

#### Limits

| What | Limit |
| --- | --- |
| requests of one access | 300 in ten minutes, then 429 |
| calls of one tool by one person's apps | 100 in ten minutes, 50 through one access |
| calls of all tools by one person's apps | 600 in ten minutes, 300 through one access |
| calls of one tool that writes or sends, by one person's apps | 30 in ten minutes, 15 through one access |
| calls that write or send, all tools together | 100 in ten minutes, 50 through one access |
| characters answered to one person's apps | 5,000,000 in ten minutes, 2,500,000 through one access; 200,000 in one answer |
| requests of one person's apps in progress | 8 calls and 8 lists, 4 of each through one access |
| one call | 45 seconds (a connector's, 30) |

A call past a limit is answered with words and recorded as `limited`, before any connector is connected to. The notice names the access that used the limit up, which may not be the one refused. The counts come from the record of the calls, so both heads of an update share them and a restart forgets nothing; what is in progress is each head's own. The chat is not counted and takes no part.

#### Notices

The person is told on their devices, and the notification opens Who can get in:

* once when an app can now get in;
* once when an app whose access they closed (or that was closed because a refresh token came back twice, or their password changed) has presented its old token three times;
* at most once a day for each access that reaches a limit, or whose last hour holds 100 calls or more and over four times its busiest hour of the two weeks before (looked at no more than every five minutes).

Vera words them (`connection-route.mjs`) and the head keeps what was told on the access's record. A push that fails is not sent again.

### Ends

| # | The head refuses | Test (card) |
| --- | --- | --- |
| D1 | an app's access or a program key past its date (90 days at most) | `routes/__tests__/outside.spec.js`, "D1: refuses a length past ...", "D1: on its day ...", "D1: past a longest access lowered since ..."; a program key is LOR-1846 |
| D2 | a program key made before these rules, from the moment the feature is turned on | `routes/__tests__/programKeys.spec.js`, "a key made before the rules ..." |
| D3 | a machine key that was not used until its end date (90 days after its last use); a machine in use renews it and notices nothing. A key made before this rule counts from the update | `routes/__tests__/machines.spec.js`, "D3: a machine key nobody uses ..."; the client removes nothing on it, `connect/vera.agents.test.mjs`, "an ended key says in one sentence ..." |
| D4 | a shared link past its end: a chat link after `sharing.expiryDays`, a public artifact link made after the update after 90 days. Its owner can remove the end, except on a chat anyone can open. A link made before keeps the lifetime it was made with | `routes/__tests__/share.spec.js`, "gives the link the installation lifetime ...", "cannot be removed from a link anyone can open ..."; `src/services/artifacts/multiuser.test.mjs`, "a public link ends 90 days after it is made ..." |
| D5 | the next request of the one tool a person closed, and a stream of its in progress within a bound; their other tools go on | `routes/__tests__/outsideApps.spec.js`, "D5: closing one ...", "closes all of one person’s at once ..."; `/mcp` holds no stream past a request |

### Keys for programs

| # | The head refuses | Test (card) |
| --- | --- | --- |
| K1 | a revoked key, one past its date, one sent in a URL | the head reads a key from the `Authorization` header alone; `packages/data-schemas/src/methods/agentApiKey.spec.ts`; `routes/__tests__/programKeys.spec.js`, "a key made before the rules ..." |
| K2 | anything but the person's open functions, the agent API included: a key has no choices of its own | `routes/__tests__/programKeys.spec.js`, "reaches the voices its person opened ...", "goes on from no conversation ..."; a resumed run and a delivery read back: the same file, "keeps the key of a paused run ...", "K2: gives no delivery back ..." |
| K3 | showing a key a second time, or storing it other than hashed | upstream's own: `packages/data-schemas/src/methods/agentApiKey.spec.ts`, `routes/__tests__/apiKeys.spec.js` |

A program key is a key of the agent API. With `features.outside` on:

* it asks only the voices its person opened on Who can get in, within what the administrator allows (`voices[].outside: open`), and nothing for a person who may not let anything in (P3). Every agent a request names is checked (an event's target and binding included), and so is every conversation or response it goes on from, writes into or reads back (a background response by its own record too): one that a closed voice ever answered in is refused, and so is one nothing says the voice of. A voice asked with a key finds only voices its person opened behind its handoffs and subagents, however nested; a voice's own helpers are part of it;
* the same is asked again when work runs that was accepted earlier: a queued or retried event delivery, a background response, one resumed after an approval. Such a run starts no turn by itself from a tool or subagent finishing in the background: that turn would carry no key to be judged by;
* it is made with an end, 30, 90 (selected) or 365 days, and without one only where the administrator allows it (`outside.keysWithoutEnd`). Where that is turned off again, the keys without an end stop;
* a key made before these rules stops answering the moment the feature is turned on. Settings asks first and says how many keys, of how many people, stop; each person sees theirs as closed, to make a new one. Turning the feature off brings them back as before (changed from the file or with `veractl`, it is not asked);
* its person is told once, a week before it ends.

With the feature off a key works and is made as before; keys are marked as made before the rules. A key bound to a channel is the channel's and none of this touches it. A machine's key is not one of these: it ends by D3, with or without the feature.

## The attacks, and what stops them

| Attack | Rules |
| --- | --- |
| A stolen token or key | S7, D1, K1, E5, R2, LOR-1845's notice |
| An app nobody knows asking to enter | S5, S8, S11, S12 |
| A token meant for another service, or ours replayed elsewhere | S6, M2, S3 |
| Consent skipped (static client, remembered cookie, clickjacking) | S4, S5 |
| A hostile text makes a tool write or send | W1, W3, M5, D5, R1: within the levels open, nothing stops it |
| One person reaching another | E2, E3, M6, M9, T15 |
| A malicious client description reaching inside the installation | S8 |
| A compromised app reading everything open | M4, P2, D5, R2 |

The OWASP MCP Top 10 entries these cover: MCP01 tokens (E4, E6, S7), MCP02 excessive permissions (M4, M5, W1), MCP03 tool poisoning (M8), MCP06 prompt injection through content (W1, W3, only in part), MCP07 authorization (M1, M2), MCP08 audit (R1), MCP10 context over-sharing (M6, M7). Supply chain (MCP04), command injection (MCP05) and unlisted servers (MCP09) are outside this page.

LOR-1847 turns every row of "Planned" into a test in CI, runs the MCP conformance suite, and has someone who did not write the doors review them. The suite (`deploy/ci/mcp-conformance`, pinned) runs every night against `/mcp` with invented data, at the revisions of 2026-07-28 and 2025-11-25 (`routes/__tests__/outsideServe.spec.js`, "the MCP conformance suite"): the handshake, the list of tools and the refusal of a foreign origin pass, and the scenarios it fails are listed beside it with why.
