# Brief: the Settings area (LOR-636)

The service behind it and the rules it enforces are in `docs/servers/settings.md`. This is the head's side: what an
administrator sees, how it is drawn from the schema, and the files it adds to the fork.

## Subject and audience

An administrator of an installation who is **not technical**: the owner of a one-person installation, or the person a team
trusts to run theirs. They know what they want ("she should be shorter", "turn the browser panel off", "add our CRM") and do not
know what a render, a sync or a YAML file is. They must never need to.

**The job.** Change what the assistant is, can do and looks like, see exactly what they changed and by whom, undo it, and know
whether it took effect. Nothing else. The operator's matters (domain, sign-in, models, hosts) are not here.

## Where it lives

LOR-680 (2026-10-20): the left sidebar has two groups. The first is what every signed-in person has (chats, artifacts, memory,
approvals). Below it, under a hairline and the label **Amministrazione / Administration** (on the narrow icon rail the short
label "Admin" over the icons, in the phone's menu a heading), come the entries only an administrator is given: **Settings** and
**Insights**. An entry is drawn only when the server answered for this person: the Settings service's `/state` (they hold
`settings.read`) and `/api/config`'s `settingsAccess`, the insights access route for insights. A member's sidebar has no second
group, and `/settings` for a member is the head's own not-found.

## Areas

LOR-681 (2026-10-20), replacing the section bar of LOR-636. The page is `/settings`: a **list of areas** on the left (a desktop,
from 768 px) and the chosen area on the right; on a phone the list is the first page and each area a page of its own (the area is
the `?area=` search parameter, so the browser's back button works). The page is drawn by the head's one **page shell**
(`components/PageShell`, LOR-692): the title has no icon and sits where every other page's title sits; on a phone the header is
the sidebar's button and "Impostazioni" on the list, and a back arrow and **the area's name** on an area (the area does not say
its name a second time under the header, only its sentence). Seven areas, each opening on a title (a desktop) and one
sentence of what it is for: **Generale / General** (the assistant's name and description, what people see, colour, language, the
privacy pages), **Voci / Voices** (a list of cards; one opens an editor: name and picture, instructions, the connectors it may use as
a checklist, its tools, which other voices it may ask; under the list, **where agents are made**, `access.agents`: only the voices, or also personal agents), **Connessioni / Connections** (LOR-943, below), **Modelli / Models** (LOR-699, below), **Persone e ruoli / People and roles**,
**Funzioni / Features** (switches grouped by what they do, named in plain words, a switch
whose prerequisite is off shows "Turn on X first") and **Cronologia / History** (the versions with their undo, and the activity
trail with its actions in words).

Rules for every area: no common task needs a typed code. A value that comes from a known set is **picked**: voices, connectors,
capabilities, people, languages, credentials by what they are for, never by environment-variable name. The words are the
administrator's, never the machinery's (no "harness", "transport", "token", "YAML"). A dialog is a short **step-by-step** flow (a
progress bar, "Step 2 of 3", Back and Next) whose last step says in words what will change and how long applying takes, then Save;
it saves at once through the same change request and shows the job's status. Edits made on a form are staged as before and
reviewed in the foot bar, which now names each change as "Vera: Name" with Off/On and lists, never `voices[0].label`. What a
specialist may need stays one click away under an **Advanced** fold in the area (raw palette, model, ceiling, the schema-drawn
leftovers); nothing in it is required.

**Connessioni / Connections (LOR-943, 2026-11-22; replaces the four areas Connectors, Browsers, Machines and Repositories, the owner's pick of 2026-11-22).** One area, one title and the person's own Connections page's tabs in
the same order: **Connectors**, **Browsers**, **Machines**, **Repositories**, then **Accessi / Access** (LOR-1150, 2026-12-06: who held which key, from where, when and how it ended over the last 30 days, as a lens per key or per person, rows opening to the leases behind them; a person's own Connections page has the same tab as **I miei accessi**, their own rows flat) (`ConnectionsTabs`, drawn by the page and by the area, the tab in `?tab=`, each with its count). It shows what everyone connected: each table has an **Owner**
column with the person's avatar or initials mark, and a **filter by person** (the segmented control of the browsers' table, offered when two or more people have rows) where the thing can belong to a person. The installation's own parts
stay in their tab: the installation's connectors and keys on Connectors, the GitHub app and its installations on Repositories. Machines are for whoever manages people (the tab is not offered to anyone else) and stay read only.
A repository is either the installation's (the Owner column says "The installation", Offered to names the roles) or a person's (their owners, "Its owners only"). Another person's personal repository is a row of its name and its
owners, read only, with the sentence that only its owners see more of it: no address, state, access or action. An administrator removes only their own personal repositories, and changes who is offered a shared one.
The old addresses `?area=connectors|browsers|machines|repositories` open the matching tab and keep every other parameter they carried (`add`, `step`, `server`, GitHub's `github`), so a wizard and a return from GitHub land where they
did. A wizard replaces the tab, in place, as it always did, and the tabs are not drawn over it. The hooks of a machine (LOR-944, LOR-945) are in its details row on the person's Machines tab, not here.

**Connettori (the Connectors tab).** The connectors the administrator added (name, host, key set or not, who uses it) and **Add a connector**, a
four-step dialog: what kind (needs a key or no sign-in), details (a friendly name, the https address, the key, whose credential
name is generated and never shown), who uses it plus a **test** of the connection (the service reaches the address once and says
how many tools answered, "Collegato: 23 strumenti rispondono"), the summary. The installation's own connectors are listed read-only in a closed fold; the keys the
installation uses are in another.

**Modelli e account (LOR-725; folds the Models area of LOR-699, the Accounts area of LOR-722, the Usage area of LOR-705 and LOR-706 and the Coding agents area of LOR-730).**
`?area=models`, after Connections; one page, the structure the owner chose on 2026-10-26 (option A of `brief-models-accounts-usage.md`). From the top: the
**strip** (everything that needs the administrator, worst first, each naming its row and a way to it: a proxy that does not answer, an account that signed
out, is at or near a limit, or is given to nobody, a key that is missing or failed its last test, a retired model something still uses, a list that could not
be read, an agent people are given that the machine cannot run; never a percentage or a cost), one **Add** button, four jump chips, then four gridded tables
(a row is two lines on a desktop and a card on a phone, the same cells; plain `div`s with the table roles, `models/Grid.tsx`). **Accounts and keys**:
each plan account (its plan, name and email, who connected it, its state in words, its 5-hour and weekly bars with their reset, **Given to**) and each key
(kind, "Key saved / missing / No key needed", the last test, the gateway's windows the guard reads), with **Manage** (an account opens the people to give it
to, saved at once; a key opens its editor: name, address or region, replacing the key, hand-typed models, removing it), **Test** and **Remove**; a plan the
installation offers models of with no account yet is a row that says so and offers to connect one; the proxy off or down are callouts, a failing accounts read
never blanks the keys. **Models**: one row per model of every provider (the provider is a line of the row), state **Offered / Off / New / Retired / Hidden**,
**Given to** (the roles whose list holds it), **Default for** (read from `voices[].model` and `models.routing.*`, never typed twice), filter chips with counts,
**Read all now** with when the lists were read and which could not be; **Turn on** and, under **Manage**, the roles' tick list (staged as
`roles[].models` and `access.member.models`), "Make it the default for" (a voice or a use), turning it off, and, for a retired model something uses, a
picker for each thing that uses it. **Coding agents**: one row per agent (state read from the box, Given to, a Default mark) with the roles' tick list and
"Starts from it for". **Spend**: the ledger (period, grouping by person, voice, model, provider, project, conversation or day; a conversation's row says its
agents' share) and the alert thresholds. The **Given to** column is one gesture: the same chips (roles, then people; "Nobody yet" in amber, "Everyone"),
opened in the same panel, on an account, a model and an agent. Each figure has one home: a window's percentage in the account's row, a cost in the spend table.
**Add** is one dialog of three steps: what (the two plans, then the keys as cards), sign in (open the page and paste the address it ends on, on one step) or
the key (typed once, never rendered back, with a Test), then done, which gives it to people (nobody by default, amber) or turns models on and gives them to
roles; a repeated sign-in to an account someone else holds asks "keep it, or give it to me instead". `?area=accounts`, `?area=usage` (the alert push) and
`?area=agents` open this area, the last three scrolled to their part. The files are `areas/Models.tsx`, `models/` (`AccountsTable`, `ModelsTable`, `AgentsTable`,
`Strip`, `GivenTo`, `PeoplePicker`, `Grid`, `AddDialog`, `AddKeySteps`, `AddPlanDone`, `ProviderEditor`, `pool.ts` for the rules, `kinds.ts`, the facts of each kind
copied from `packages/core/model-providers.mjs`, `ops.ts`), `accounts/` and `usage/` (the same components as the person's own Account settings) and
`useAgents.ts`.

**Persone e ruoli.** The owner, each role as a card (members, what they can do as a checklist of ten capabilities in words (`skills.create` lets a role write personal skills, LOR-708; the last three, LOR-770, are adding a supported connector, adding a connector by its address and adding a browser profile, ticked and fixed with the grant that holds them when the role has `settings.write` or `browser.use`), which
voices and connectors they reach as Everything or Only these; the connectors are the outside services, never the installation's own: dispatch, the handoffs, watch, pages, skills and artifacts follow capabilities and sections, a browser follows its owner; and which parts of Vera they see, each named as the rail names it), everyone else, the "several people" switch with what it changes, and
dialogs to add a person and to add a role. **A person is added with a link (LOR-780, 2026-11-01):** *Add a person* has a fourth step, their link: once the role change is applied Vera makes a single-use link (7 days) and shows it once, in a field to copy from with the day it stops working and a line saying that it is not shown again and that no email is sent. A member's row says "No account yet" and offers **Invite link**, or, for a person with an account (where people sign in with a password), **Reset password** (a link of 24 hours that also signs them out everywhere); "Link valid until ..." shows while one is pending. The page the person opens (`/invite#<token>`) is the sign-in layout's own: their name (an invite), a password twice, one button; for Google, the account's name and a button to Google. Controls are 44px, every colour a token, one column on a phone; English and Italian through the fork's strings.

**Skills (LOR-707).** The area exists only where the skills service is configured (`teamSkillsEnabled` in the startup config); elsewhere it is not listed. It holds the procedures an administrator writes for the whole team: a list of rows (name, one line of when to use it, size, last change) with Edit and Remove, **Write a skill** (disabled at the service's limit), and a fold with the history (what, by whom, when, why) and an Undo per commit. The editor is one dialog: a name (lowercase words joined by hyphens, locked once saved), one line starting with "Use when" with a live counter, the body in a monospace Markdown field with a character and line counter, and an optional "why" for the history; the service's lint stays the judge, and a refusal lists its problems in words while keeping every typed character. A person without `settings.write` reads the list and sees no write control; a person without `settings.read` gets a sentence, never a blank. Every save, removal and undo reaches every voice within seconds, and the dialogs and notices say so.

*Proposed 2026-10-26 (LOR-727): the area widens from the team's skills to every skill, with who uses it and where it comes from, drawn in `brief-skills-area.md`. Until the owner chooses its grouping and it ships, it stays as built.*

**Browser (LOR-682).** The tenant's Chrome profiles as rows: name, owner, state (Idle, In use, Someone is signing in), the sites
known to be signed in, whether the assistant uses it. **Add a browser** (a name and what it is for), **Sign in** (opens the browser
panel in control mode on it, `?browser=<profile>&control=1`, so the person signs in to their sites inside Vera), **Import cookies**
(a four-step dialog: how to export a file with a browser extension, choose the file, see which sites it carries and what importing
means, import and read which sites now have cookies; the file is held in memory until the call returns, is never shown and the
answer carries domains only). The page never claims a site is signed in because cookies landed: it says "in place" and offers to
open the browser to check.


**Repositories and GitHub (LOR-813, 2026-11-03; replaces the token form of LOR-781 and the per-repository keys of LOR-794; now the Repositories tab of Connections, LOR-943).** `?area=connections&tab=repositories` (`?area=repositories` still opens it), three blocks under the tab's one
sentence. **GitHub app**: the installation's one app, in an icon and words. *No GitHub app yet* offers an administrator **Create the GitHub app**, an optional
organisation (a text field, no drop-down) and the sentence that GitHub asks for a confirmation and sends them back (the manifest is posted to GitHub by a form the page
submits itself); anyone else reads that an administrator has to create it. *The app answers* names the app (a link to it), its owner and when it was made, then
**Installed on**, a gridded table (`models/Grid.tsx`, a card on a phone) with one row per account, its kind (user or organisation, each with its icon), all or
selected repositories and **Manage** (a link to GitHub); under it **Install it on another account** with the line that an organisation's owner has to approve it
there. *The app does not answer* says why in words (the app's key refused, GitHub unreachable, other) with **Check again**; **Remove the app** is a confirmation that
says it only makes the assistant forget the app, which stays on GitHub and can be deleted there, and that every person has to connect again if a new one is made.
**Your GitHub**: the signed-in person's own connection, *Not connected* with **Connect GitHub**, *Connected as @login* with **Disconnect**, or *Connection expired*
with **Connect again**; connecting leaves for GitHub and comes back with a one-line notice (`?github=app|connected|installed|error&reason=`, worded and then taken out of the
address). **Repositories**: per repository its state, who it is offered to, whether the app is installed on it (*Installed / Not installed / Not known / No app yet*)
and what **you** can do on it (*You can use it*, or *You cannot use it* with the service's own reason and, when the reason is that you are not connected or the
connection expired, a **Connect GitHub** button on the row). Adding a repository is three steps (its address, who may use it, the summary); there is nothing secret to
type. State is always icon plus words, never colour alone; every control is at least 44 px at 390; no drop-down.

**The person's own GitHub, on their Connections page (LOR-942).** Settings is for administrators and `/settings` is the head's own not-found for a member, yet a member who asks the
assistant for an assignment has to connect their own GitHub (their pull request is theirs). So the same **Your GitHub** row is the top of the **Repositories** tab of every
person's own Connections page (`Connections/repos/RepositoriesTab.tsx`), offered to whoever holds `dispatch.use`; where there is no GitHub app yet the row is a line saying an administrator has to create it.
Under it: **Your repositories** (the ones the person added, each with Remove), **Shared with you** (the administrator's, with no Remove), and **Add repositories**, which opens the picker. The Account tab of the settings dialog has
no GitHub section. A return from GitHub started on the person's page opens that tab (`/settings?area=my-connections&tab=repositories`; the old `/connections` address redirects there), one started in the administrator's Connections area opens its Repositories tab (LOR-943), and the notice shows once.

## How a change is made

Edits are staged on the page. A bar at the foot says how many settings changed and offers **Rivedi / Review** and **Salva /
Save**; review lists the changes as in History, with an optional line "perché" that becomes the commit's note. **Save** sends one
change with the revision the page loaded (`expectedRevision`); a 409 says "qualcuno ha cambiato le impostazioni, ricarica" and
keeps the staged edits where they still apply.

After a save the bar becomes a **status of the job**, polled until it ends, in words, from the restart class:

| Class | What the administrator reads |
| --- | --- |
| `live` | "Fatto." (Done) |
| `sync` | "Applico... un momento." then "Applicato." (about half a minute; the head restarts its agents) |
| `render` | "Riavvio l'assistente... un minuto." (the head is unavailable for about a minute) then "Applicato." |
| `service` | as `render` |
| `rebuild` | "Salvato. Questa modifica fa parte dell'immagine della testa: un operatore deve ricostruirla (alcuni minuti)." |
| failed | "Non è stato possibile applicarla: <step>. La modifica è salvata." with **Riprova** and **Annulla la modifica** |

The head restarts during a `render`: the status survives it (the page keeps polling, tolerating a few failed requests) and says
so rather than showing an error.

## Look

The same tokens, type and states as the rest of the head (`docs/design/brief.md`): Inter, the tenant's palette, light and dark.
**Save and any "yes" are solid green; "No", Remove and Undo are red outlined, in both themes** (dark uses `--red-400`); neutral
actions are neutral. At 390 px every section is one column, controls are at least 44 px, the foot bar is a sheet that does not
cover the field being edited. A switch, a field and a button each have a visible label and a focus ring; the staged count is
announced (`aria-live`). Accessibility target as everywhere: axe 0 violations at 390 px, light and dark.

States drawn for each section: loading (skeleton of the real layout), error with a retry, empty ("Nessuna credenziale
dichiarata"), denied (a clear sentence, never a blank page), and the conflict above.

## Not here

The operator's fields (`editable: false`); a raw YAML editor; the tool-cost measuring screen; deleting or banning accounts
(the head's own account administration, outside this area; making an account is the link above); the browser panel's own
settings beyond the switch.

## The head side: files the fork gains

Built (LOR-636), reshaped by LOR-680 to LOR-682 (2026-10-20). The page is `client/src/components/TenantSettings/`: `SettingsView` (the list of areas, the phone's first page, the foot bar and the job status, drawn inside the head's `PageShell`), one file per area in `areas/` (`General`, `Voices`, `Connectors`, `Models`, `People`, `Browsers`, `Features`, `History`), the shared shapes in `ui.tsx` (`StepDialog`, `Checklist`, `Callout`, `Disclosure` for "Advanced", `AreaSkeleton`, built on the shared `Loading`), the words for things the configuration names by a code in `labels.ts` (`describePath`, the capability names) and the per-area folders `connectors/`, `models/`, `people/` and `browsers/`. A prompt is read through the read-only `GET /v1/file` of the service (prompts and legal markdown only); a dialog saves at once and is not staged (the key goes with the connector in one change). Kept from LOR-636: the avatar picker (png, jpeg, webp or svg, at most 1 MB, checked in the page and again by the service by the file's first bytes, stored as `brand/avatars/<voice>.<ext>` and drawn by the existing avatar pipeline), the palette editor (now under General's "Advanced"; ink, surface and ring for light and dark with the 4.5:1 ratio shown live, Save blocked below it and refused by the service), the per-voice, per-server tool editor with the eager budget gauge against the voice's `ceiling`, the privacy and terms text editors, and the review's before and after.

| File | What |
| --- | --- |
| `api/server/routes/tenantSettings.js` (+ `api/server/services/tenantIdentity.js`, LOR-637's, which signs the identity) | The proxy. Mounted at `/api/tenant/settings`; behind `requireJwtAuth`; `404` unless `TENANT_SETTINGS_URL` is set (read per request). Forwards **only** the routes of `docs/servers/settings.md` (a table, not a pattern), with the method and a body of at most 4 MB, as JSON; sends the service's key (`TENANT_SETTINGS_API_KEY`) as a bearer and `x-assistant-identity` signed for the signed-in person (audience `settings`, `uid`, `email`, sixty-second life); **never forwards the person's own `Authorization` or cookies**; passes the status and body through, drops other response headers, and adds `no-store`. A network failure is a 502 with a fixed message. No capability logic of its own: the service decides, the route only says who is asking. |
| `api/server/routes/index.js`, `api/server/index.js` | register the router, in the tenant-only block. |
| `api/server/routes/config.js` | `/api/config` carries `settingsEnabled` (the variable is set); the menu entry additionally waits for `GET /api/tenant/settings/state` to answer 200. |
| `client/src/components/TenantSettings/` | `SettingsView` and `areas/*`, `ui.tsx`, `labels.ts`, `TextRow` (a text, or one per language), `Fields` (the schema-drawn leaf, used under "Advanced"), `ChangeSummary` (each change named by the schema's label and the voice, connector or role it belongs to, with On/Off and lists in words), `CredentialRow`, `connectors/`, `people/`, `browsers/` (the cookie file's checks and the dialogs), hooks in `useTenantSettings.ts` and `useBrowsers.ts`. Pure op builders are unit tested without React. |
| `client/src/hooks/Nav/useUnifiedSidebarLinks.ts`, `components/UnifiedSidebar/` (`groupLinks.ts`, `ExpandedPanel.tsx`, `mobile/Switcher.tsx`) | the sidebar's two groups (LOR-680): an entry carries `group: 'admin'` and is drawn under the labelled "Administration" group; the hook adds Settings and Insights only on the server's answers. A spec covers a member's and an administrator's list. |
| `client/src/routes/` | the `/settings` route (`?area=` picks the area). |
| `client/src/locales/it/` and `en/` | the strings above (`com_tenant_settings_*`), Italian and English with the repo's parity check. |
| Tests | `tenantSettings.spec.js` (404 when unset; 401 without a session; forwards bearer and identity; drops the person's `Authorization`; only the table's routes; size limit; error passthrough; a member's 403 reaches the client), component tests for `SchemaForm`, the credential row (the value is cleared after submit and never rendered), the staged bar and the status messages, a test that a member session renders no entry, and the axe run at 390 px in both themes. |

The head makes no write to any host file, holds no capability logic and never sees a credential value after typing it: the only
thing it keeps is the key to the service, which is already in its environment like every declared credential.

## Polish pass (LOR-687 to LOR-691, 2026-10-21)

- **No drop-down.** A value from a known set is always visible: the language is a two-segment control; a voice's picture kind is three
  cards that each preview what they give (logo or image, drawn mark, initial); the colour is a row of swatches named in words from
  `brand.palette` ("Seaview", never `seaview`); a service's tools mode is a two-segment control ("All except the unticked ones" / "Only
  the ticked ones"). `Choices.tsx` holds them: native radios under flat, hairline, 8 px, 44 px controls.
- **Every voice shows its own picture**, in the list and in the editor, drawn from the configuration (`VoiceAvatar.tsx`: the palette's
  surface, ring and ink for the theme in use, a drawn check, the first letter, or a logo through an `<img>`; a stored logo is read through
  `GET /v1/image`, a staged one from the page), so a change that is not saved yet previews. Setting a picture: choose "Logo or image",
  pick a PNG, JPEG, WebP or SVG (at most 1 MB; 64 to 4096 pixels a side; an SVG needs its own size), see it at once, Save. It is applied
  as a `sync`: drawn, uploaded to the voice, the head restarts (about half a minute).
- **Connectors.** A key the installation keeps in another folder reads "Key saved" and says it is managed by the installation; a connector
  each person signs in to reads "Each person signs in", never "no key needed". Every connector the page lists has **Test the
  connection**, which says how many tools answered or what failed in words (it changes nothing); the installation's keys are named by
  what they open ("Linear Seaview: key"), never by their variable name.
- **History is a ledger**: a gridded table on a desktop (when, what changed, who, a small red-outlined **Undo** at the row's end), rows of
  44 px, two-line rows on a phone; the activity trail the same way. A change made by hand reads "Edited by hand" in the reader's
  language. Undo keeps its confirmation.
- **A voice's editor** names connectors and services by their title (else a readable form of the name), shows no file path, and folds the
  services with no listed actions into one line.
