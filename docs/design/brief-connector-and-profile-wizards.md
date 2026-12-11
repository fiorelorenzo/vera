# Brief: the connector and browser profile wizards (LOR-771)

**Approved by the owner on 2026-10-30** (the six questions of artifact `assistant-connector-profile-wizards` and the request for
logos, LOR-785). Drafted the same day for LOR-771, before any markup. It covers three wizards (a supported connector from a catalog, LOR-772; a
custom MCP connector by URL, LOR-773; a signed-in browser profile, LOR-774), the review of the two areas they live in
(Connectors, Browsers), and where the pairing of WhatsApp and Telegram sits (LOR-782, whose look follows this brief). LOR-770 (a
capability for each addition) decides who sees which door; this brief only says what each person sees behind it.

The owner asked for wizards "il più intuitivi e automatizzati possibili" and for the UX of both areas to be reviewed (2026-10-30).
The taste axes in the owner's taste profile apply and are not repeated. `brief-settings-area.md` (no drop-down, dense forms, step
flows, staged edits, the job status), `brief-models-accounts-usage.md` (the strip, gridded tables that become cards on a phone,
one Add) and `brief.md` apply as written. Lines marked *inferred* were filled from the repo and the profile; "Decisions taken"
lists what the owner decided.

```
Subject      Three guided flows that take a person from "I want the assistant to use X" to "X works, and these voices and
             roles have it", in the Settings area: add a connector from the product's list, add one by its address, add a
             signed-in browser profile; plus the same flow's shape for linking a WhatsApp or Telegram account. Settings,
             areas Connectors and Browsers. (inferred)
Audience     an administrator who is not technical: the owner of a one-person installation, or the person a team trusts. They
             know "connect our Linear" and "let her see the shared inbox"; they do not know what a transport, a dynamic
             client registration, a readTools list or a debugging port is, and must not need to. Mostly a phone in the hand,
             sometimes a laptop. After LOR-770, also a person given only one of the doors (the list, or the address). (inferred)
The job      Reach a working connection, or a profile that is signed in, with the fewest decisions the person must make, and
             say in words what was found and what was done for them at every step. The wizard does the detecting, the testing,
             the signing-in plumbing and the first sorting of tools; the person decides who gets it and what may run unasked.
Palette      No new value. The head's tokens only: `surface-primary` page, `surface-secondary` a block on it,
             `surface-tertiary` a progress track, `border-light` hairlines, `border-medium` the rule under a table header,
             `text-primary` / `text-secondary`. Hue only on a state, pale surface plus saturated text (`status-success`,
             `status-warning`, `status-error`, `status-info`, `status-neutral` and their `-subtle` and `-border`). The primary
             button is the head's neutral default; the last button of a flow ("Add it", "Finish") and any "yes" are
             `surface-submit`; Remove and "No" are outlined `text-destructive` (2026-10-14). A connector's or a site's mark is its
             logo (LOR-785); when it has none, a neutral `surface-tertiary` square with its first letter (the voice avatar's
             fallback), never a vendor colour. No raw hex,
             no new accent. (inferred)
Type         Inter only. Step heading `text-base` semibold, the sentence under it `text-sm` `text-secondary`, a row's name
             `text-sm` semibold over a `text-xs` second line. A figure ("23 tools") is `tabular-nums`. A tool's machine name
             and an address are the only text allowed to wrap at any character (`break-all`), never a monospace face.
Density      Airy to read, dense to fill (profile). The list rows (connectors, browsers, linked accounts) are two lines, about
             68px on a desktop, as every Settings list; a form field is 44px; the catalog is two columns of cards on a
             desktop and one on a phone; the tool ledger's rows are 44px.
Signature    The live checklist: every step that can find something out starts by itself when it opens and shows, line by line,
             what it did and what it found ("Address is public. The server asks for a sign-in with your Linear account. 23 tools
             answered, 9 of them can change things"), each line a tick or a cross with words. The person never presses a "Test"
             button to learn something the wizard could have learned; they press Next once they have read it. Same element in
             all three wizards and in the pairing.
States       In scope, each drawn in the artifact or specified below: catalog loading, catalog empty or unavailable, detecting,
             detected, detection failed (per cause), key refused, sign-in waiting / done / cancelled / expired, the apply job
             (applying, the head restarting, failed with retry and undo), the real call passing and failing, an unfinished
             connector, an unfinished profile, a profile busy or off, a site that could not be verified, a QR that expired, a
             code that was refused, a wait Telegram imposes, denied (a sentence, never a blank page), long content (a 40-character
             email, a tool named at length, Italian 20 percent longer).
Constraints  Every string a locale key, `en` and `it` identical (`com_tenant_settings_*`), real Italian. Light and dark from
             tokens. 390px: one column, 44px controls, a sticky foot, axe 0 violations in both themes. Motion about 200ms
             ease behind `motion-safe`; under reduced motion the checklist lines simply appear. A state is colour, icon and
             words, never one alone. No emoji, no illustration, no mascot. A key, a client secret, an API hash, a code, a
             password and a cookie file are typed or chosen once, held only by the component that needs them, sent once, cleared
             the moment the call settles, never put in the address, never in a summary, a log or an answer (the rule of the
             existing add dialog and cookie import). The flow's state lives in the address's search parameters, so a reload, the
             head's restart or a tab opened later lands on the same step. A step's own work is announced (`aria-live`
             polite) and focus moves to the step heading when the step changes.
Non-goals    Which vendors the catalog lists and how each is classified (LOR-772 owns the content; this brief owns how it is
             shown). The logo component and where each logo is fetched (LOR-785; this brief only says it is drawn). The role
             capabilities and the roles area (LOR-770). The connector editor under "Manage" (who uses it, which
             actions ask, its key, remove): unchanged apart from what the new row needs. The browser panel and `ScreenView`
             (LOR-756, LOR-757): the wizard opens them, it does not draw them. Linking an account per person: WhatsApp and
             Telegram are one account per person since LOR-937 (docs/design/DECISIONS.md, 2026-11-21). Removing a browser profile (no API exists; see "Findings outside the
             cards"). Changing what asks for approval or how (`gateUnclassified`, the card).
```

## What exists today (read from the tree on main, ad7ffd8de)

### Connectors (`areas/Connectors.tsx`, `connectors/`)

- One list of "your connectors" (rows: name, address, a key chip, who uses it, **Test the connection** and **Edit**), an
  **Add a connector** button (in the header once there is one connector, in the empty state before), and two closed folds:
  the installation's own connectors (names only) and the keys the installation uses.
- Adding is a four-step dialog (`AddConnectorDialog`): what kind (a key, or no sign-in), details (a name, an https address, the
  key), **who uses it plus the test**, a summary. The save is one change and a `render`-class job (the head restarts, about a
  minute, `docs/servers/settings.md`).
- The test (`POST /v1/connectors/test`) does one MCP `initialize` and one `tools/list` against a public https address, with an
  optional bearer key, and counts the tools. It refuses a connector whose `auth.kind` is `oauth` or `oauth-user`.
- A connector's actions that ask first are a tick list in the Edit fold (`servers[].approval.ask`), built from a tool catalog the
  head holds; the other mechanism, `gateUnclassified` with `readTools` (LOR-510), is the operator's file, not reachable here.

### Browsers (`areas/Browsers.tsx`, `browsers/`)

- A list of profiles (name, owner, state Idle / In use / Someone is signing in, "used by the assistant", the sites known to be
  signed in, the last cookie import) with **Sign in** and **Import cookies**, and **Add a browser** in the header only.
- Adding is two steps (a name and a purpose, then a summary) that makes an empty, never-started profile, then offers "Sign in
  now". Signing in is a second dialog of two steps that explains the live screen and then **navigates away** to
  `?browser=<profile>&control=1`, the browser panel in control mode. Cookie import is a third dialog of four steps.
- The sites shown as signed in are the profile registry's `services` list: a note somebody keeps, "not a check this service
  makes" (`browser-accounts.mjs`). Nothing the sign-in or the import does writes to it.

## The review: what a person runs into today

**Connectors**

1. **The first question is about machinery.** "Does it need a key or no sign-in?" asks the person to know how a service
   authenticates. There is nothing to choose from: no list of what can be connected, no hint where a key lives.
2. **The services people want cannot be added at all.** Google, Jira and Linear sign each person in with OAuth; the dialog has no
   such kind and the test refuses it, so each is an operator task (LOR-772's observed line).
3. **The test is hidden and optional.** It sits inside "who uses it", a failing test still lets the person save (an amber line on
   the summary), and its result vanishes when the dialog closes. The proof of the whole flow is the least prominent thing in it.
4. **A row says how it is keyed, not whether it works.** "Key saved" and "Each person signs in" are facts about setup. No last
   result, no tool count, no "you have not signed in yet". Test is a button the person must remember to press.
5. **Nobody classifies the tools.** The person adding a server never sees what it can do, which of it changes data, or that
   a tool added later is a write nobody approved; the ask list is a late, optional tick list inside Edit.
6. **"Who uses it" is voices only.** Which roles reach the connector is another area; the person is not told that a role set to
   "Everything" has just been given it.
7. **Staged edits block adding.** Any unsaved edit elsewhere on the page turns Add into a callout asking to save or discard first.
8. **A restart in the middle has nowhere to continue.** The dialog closes onto the foot bar's job status; there is no place to
   sign in or test after the head is back.
9. **WhatsApp and Telegram are names in a closed fold.** No state, no way to see that a login expired (LOR-782).

**Browsers**

1. **Two dialogs and a trip away to get one signed-in profile.** Add, then "Sign in now", then a page change to the panel, then
   back to Settings by hand to see whether it worked. The Settings page cannot show the outcome because it is the registry note.
2. **The first thing asked is a name that must be a slug.** The person types "Work Google", sees a hint `work-google`, and is asked
   a "what is it for" whose answer is shown nowhere. The sites, the one thing the profile exists for, are never asked.
3. **The list cannot say it worked.** "No sites known" right after a successful sign-in; an import says "in place", correctly,
   but nothing then verifies it.
4. **Cookie import leads with an extension tutorial.** It assumes a desktop browser the person is signed in to, in a product
   whose owner is on a phone most of the time. The screen sign-in works everywhere and is what Google and other device-bound
   sessions require; import is a shortcut that often fails on them (`docs/servers/settings.md`).
5. **Empty and denied states are inconsistent.** Connectors puts Add in the empty state; Browsers has it only in the header and a
   disabled Add without a sentence when the person may not create.

## The two areas after this brief

Both lists become what the Models area already is: a **strip** over a **gridded list** that is a card on a phone, with one Add.
A list whose job is "does it work, did it happen" is a gridded ledger and a phone-first list is cards (2026-10-06).

**Connectors** (top to bottom): the area sentence and one **Add a connector**; the **strip** (worst first, each item names its row
and a way to it: "WhatsApp: the link expired, scan the code again", "Linear: nobody has signed in yet", "Notion: the key was
refused at the last check"; absent when nothing needs the person); **Linked accounts** (WhatsApp, Telegram: state and Link /
Link again; only on an installation that has those servers); **Your connectors**, a gridded list whose **Name** cell is the connector's logo, its name and its
host), **State** (Working, Sign-in missing, Key missing, Failing, Not checked: colour, icon and words), **Tools** ("23 tools, 9 ask
first"), **Used by** (voice chips) and **Check** / **Manage**. The state is the last real check, kept by the Settings service and
refreshed when the area opens and by **Check now**, so the page answers "does it work" without a click. The two closed folds stay.
A phone shows each row as a card with the same cells. The `settings.write` callout and the "save your edits first" callout go:
the wizard works on its own copy of the configuration and sends one change with the revision it loaded (a 409 reloads and
resumes), so staged edits elsewhere never block it.

**Browsers**: the sentence and **Add a browser** (also in the empty state, one sentence and the one action); the strip ("Work Google:
the sign-in to Google is gone, sign in again"); a gridded list with **Name** (and owner on a team), **State** (Idle, In use, Someone is signing in, Off),
**Signed in to** (one chip per account, each with the site's logo: green with a tick when the wizard or **Check accounts** verified it, neutral when it is a
note somebody keeps, amber when the last check could not read it; each with its date), **Used by the assistant** and the actions
**Sign in** (opens step 2 of the wizard on this profile), **Check accounts**, and **More** (Import cookies). A person who may not
create sees Add disabled with the sentence that says why.

## The frame all wizards share

**An in-area page, not a dialog** (decided 2026-10-30). The Add button replaces the list with the wizard inside the same
`PageShell` and the same reading column; on a desktop a narrow numbered stepper sits at the left of the step, on a phone the
header carries a back arrow and the area's name, and under it "Step 2 of 5: Sign in" with the thin progress track the step dialog
draws today. The state is in the search parameters (`?area=connectors&add=supported&step=sign-in&id=<draft>`), so the page
survives a reload and the head's restart, and a tab opened later resumes. The foot is a sticky bar: Cancel at the left, Back, then
Next, and on the last step the green button. Cancel before anything was applied leaves nothing behind.

Why not the dialog: the browser sign-in needs the right panel (the live screen) beside the wizard and a modal covers it; the tool
ledger of a custom connector is 20 or 30 rows; and a flow that spans a head restart cannot live in component state of a dialog.
The cost: it supersedes the "a dialog is a short step-by-step flow" line of the 2026-10-20 Settings row for these flows, and a
person loses the "small, over what I was doing" feel. The step dialog stays for everything else.

**A step is a sentence, a live checklist, a decision.** The sentence says what this step is for. The checklist runs by itself on
entry and ticks line by line. The decision, if any, is below it. A failure is a box under the checklist that says what happened and
the remedy in the interface's voice, with **Try again** and, where there is one, the way around. **Next** is disabled while the
step's own work is running and enabled when it has a result the person can act on; a step never advances on its own past a result.

**Naming and the Add door.** One **Add a connector** button. Its first step is the catalog's cards and, when the person holds
that capability, one more card, "Another service, by address". A person who holds only the address capability starts on the
address step; one who holds only the list never sees the card. A person who holds neither sees Add disabled with its sentence.

## Logos (LOR-785)

Decided 2026-10-30: every connector and every site shows its logo wherever it is listed or managed, in the wizards below, the
Connectors and Browsers rows, a voice's mounts and the browser panel. One component draws it (LOR-785 builds it; the wizards of
LOR-772 to LOR-774 use it). Where a logo comes from, in order: a catalog connector carries its logo in the product; a custom
connector uses the icon its server declares (`serverInfo.icons`), else its host's favicon; a site uses its own favicon, read from the
profile's open page or fetched by the install from the site itself, cached by host. **No third-party favicon service is called**
(it would learn which sites a person uses), **an SVG is only ever shown through an `<img>`**, and a connector or site with no logo
gets a **letter mark** in the palette (the neutral tile of the Palette line), so a row never shows a broken image. A logo is
decoration with the name beside it (`alt=""`); at 36px in a list row and a catalog card, 20px in a chip. While a favicon loads the
letter mark is shown, so nothing jumps.

## Wizard 1: a connector from the list (LOR-772)

Steps: **Choose, Connect, Who uses it, Add, Check.**

| Step | What the person sees | What it does on its own |
| --- | --- | --- |
| 1 Choose | Search, then cards: the service's logo, name, one line of what it lets the assistant do, and how it signs in in words ("You sign in with your account", "Needs a key", "Needs an app you register"); an added one reads "Added" and is not pickable; the last card is "Another service, by address" (custom capability only). | Nothing: the catalog ships with the product, each entry with its logo. A catalog that cannot load is an error with a retry, never an empty page. |
| 2 Connect | By auth kind. **Sign-in:** what the person will be asked, scopes read out as "it can read your issues, it can create and edit them", nothing to type. **Key:** a link to where the key lives and three lines of how, one field, the check. **App to register** (decided 2026-10-30): numbered mini-guide, the redirect address with a copy button, two fields. | Key: the check runs as the key is pasted (after the paste, or a second after typing stops): it reaches the address and asks for the tool list: "The address answers and accepts this key. 23 tools." A refused key says so; a blocked address says why. Sign-in: nothing yet (see the note below). |
| 3 Who uses it | Voices as a tick list, the catalog's default pre-ticked (the chat voice; a client voice is never pre-ticked, it holds a different client's tools). Roles as the table described below. A closed line "14 tools run freely, 9 ask first" that opens the two lists. | Reads the roles' reach from the configuration and says in words which already have it and which are given it by a tick. Refuses a step with no voice (the service refuses such a connector). |
| 4 Add | The sentences of what will change (the connector, the voices, the roles, that the head restarts for about a minute) and **Add it**. Then the job's status, which survives the restart: "Applying, about a minute. This page comes back by itself." | Sends one change (the server, the voices' `servers`, the roles' `connectors`, the catalog's classification as `gateUnclassified` plus `readTools`, a key as a `CONN_` credential) and polls the job. A failed step says which and offers Retry or Undo; the change stays saved. |
| 5 Check | **Sign-in kinds:** "Sign in with Linear" opens the vendor's page in a new tab or window; the step waits, then reads "Signed in as name@example.com". **All kinds:** the catalog's one read call is made as the person: "It works: your Linear has 3 projects." Then "Try it in a chat" with one suggested sentence. | Detects the finished sign-in by polling the head's own connection state, not by asking the person to paste anything. Makes the catalog's read call and words its answer from a template (a count or a name, never the tool's raw output). |

**Why sign-in comes after Add.** The head reads its MCP servers at start, so the sign-in cannot begin before the connector is
applied. The order is Add, then sign in, then a real call. For a key connector the check in step 2 already proved the key and
step 5 repeats it as the real call. Each person signs in to an OAuth connector themselves the first time they use it; the
administrator's sign-in here is the proof it works, and the done screen says so ("Everyone else signs in the first time they use
it"). If LOR-772 finds a way to register a server without a restart, steps 4 and 5 merge.

**The role table in step 3.** One row per role, derived from the configuration: a role whose `connectors` is everything reads
"Has access to everything" with no tick; a role with a list reads "Only what you tick" with a tick; the administrators read the
same as everything. A person who may not change roles (`users.manage`) sees the table read-only with "Ask an administrator to give
it to other roles". Decided 2026-10-30: adding a connector mounts it on voices only, for everyone who adds one.

**An unfinished connector.** A person who closes the tab after Add and before signing in leaves a connector that is applied,
mounted and unusable. It is not rolled back: its row reads "Sign-in missing" in amber, the strip names it, and **Finish** reopens
step 5. The tools of an unsigned OAuth connector are absent from the voices already, so nothing runs unauthenticated.

## Wizard 2: a custom connector by URL (LOR-773)

Steps: **Address, Access, Tools, Who uses it, Add, Check.** For an OAuth server whose tools cannot be listed before a sign-in the
order is **Address, Access, Who uses it, Add, Sign in, Tools** (two applies; the last step is the second).

| Step | What the person sees | What it does on its own |
| --- | --- | --- |
| 1 Address | One field, https. Under it the live checklist, and the server's logo as soon as it is known (the icon it declares in `serverInfo.icons`, else its host's favicon, else the letter mark). | On paste or blur it probes: (1) the address is public https (the public-address guard stays: not `http`, not a private or local name, not an IP outside global unicast, no user name in it, the name resolves to public addresses only); (2) it speaks MCP (`initialize`); (3) what it wants, from its answer: nothing, a key, OAuth with dynamic client registration (an authorization server that advertises a registration endpoint), or OAuth that needs an app registered with it; (4) the tools, when it lists them without a sign-in. Each line is a tick or a cross; the name is proposed from the host ("Example Tracker"), editable. |
| 2 Access | **Nothing:** "No sign-in is needed." **Key:** the field and the check as in wizard 1. **OAuth, dynamic registration:** "You will sign in after adding it; each person signs in themselves." **OAuth, app to register:** the guided step of wizard 1's step 2 (the redirect address to copy, two fields), decided 2026-10-30. | The key check lists the tools with the typed key, so step 3 has them. |
| 3 Tools | A ledger of the server's tools in two groups, "Look like reads" and "Change things or unknown", each tool with a segmented control **Runs freely / Asks first**, a counter ("11 run freely, 11 ask first") and the sentence "A tool the server adds later asks first until you allow it." | Pre-sets the tools that look like reads to **Runs freely** (the server's read-only hint and the usual verbs: get, list, search, read) and every other tool to **Asks first** (the rule that an unclassified tool asks, `gateUnclassified`). The step is never skipped: the person reads the ledger and presses Next to confirm it. The owner chose this on 2026-10-30 over a start where everything asks; its cost is that a server that mislabels a write as a read has it run unasked until the person catches it, which is why an unknown tool is never pre-set and a tool added later asks. |
| 4 Who uses it | As wizard 1, without a default: the soft default voice is pre-ticked, as today. | As wizard 1. |
| 5 Add | The sentences of what will change, **Add it**, the job's status. | One change: the server, the voices, the roles, `gateUnclassified: true` and `readTools` with exactly the names the person set to run freely, the key as a `CONN_` credential. |
| 6 Check | As wizard 1's step 5; for OAuth the sign-in, then (when the tools were not listable before) the **Tools** step as step 6, ending in a second apply. The done line states the result of the card: "Its tools that change things ask for your approval the first time." | `initialize` and `tools/list` with the person's own connection, and a count in words. A custom server has no known harmless read call, so the wizard never makes a tool call of its own; the first real call is the person's, in a chat, and it asks if it is a write. |

**What can stop the person, in words.** The address is not public; it does not answer; it answers but is not an MCP
server; it redirects (the test follows none); its certificate is not valid; it wants OAuth that this installation cannot offer; the
key is refused. Each is a locale key that exists today (`TEST_CODES` in `connectors/TestResult.tsx`) or is added next to them.

## Wizard 3: a signed-in browser profile (LOR-774)

Steps: **Name and sites, Sign in, Check accounts, Done.** It needs the container harness's profiles (LOR-765); on the local
harness it works as written.

| Step | What the person sees | What it does on its own |
| --- | --- | --- |
| 1 Name and sites | A name in the person's words ("Work Google"), chips for the usual sites, each with its logo (Google, GitHub, Linear, LinkedIn, X, Microsoft; the product's short list with each one's sign-in address) and **Another site** (an address; once it is typed the chip takes that site's own favicon). At least one site, or the low-emphasis "Just create it, I will sign in later". | The name is checked for being taken as it is typed (today only at save). The slug is made from it and never shown as a rule to obey, only under the field as "Created as work-google". Nothing is created yet: Cancel here leaves nothing. |
| 2 Sign in | One row per site: **Waiting**, **Signing in**, **Signed in**, **Needs attention**, and one action, **Sign in**. The right panel opens beside the page (a bottom sheet on a phone) with the live screen on the first site's sign-in page. "Done" in the panel returns to the wizard. Under each row, low emphasis: "I have a cookie file" (the existing preview and import, per site). | On entering the step it creates the profile and starts it ("Starting the browser", a screen-shaped skeleton), then opens the handoff on the site's address through the panel (`?browser=<profile>&control=1`, the screen is `ScreenView`, not drawn by the wizard). When the person presses Done it moves the next site's page into the same window. A profile somebody else is in is a warning, not a crash. |
| 3 Check accounts | One row per site, each with the site's logo: **Signed in as name@example.com** (green, a tick), **Looks signed in, I could not read the account** (amber), **Not signed in** (red, "Sign in again"). Each has "That is me" to confirm, or a field to name the account when it could not be read. | After each Done it looks at the profile on its own (cookies present for the site, a page that is not a login wall, and where the product has a probe for the site, the account's name or address) and reports one of the three. It never says "signed in" from cookies alone (the rule of the cookie import: "in place", not "signed in"). A site it could not verify is confirmed by hand and kept as a note (decided 2026-10-30): the person is never blocked, and the list draws a note differently from a verified account. Confirmed accounts are written to the profile's list so the area's chips show them. |
| 4 Done | "Work Google is signed in to Google and GitHub." The accounts as chips, "Check accounts again any time from the list", and **Finish**. | Nothing. The row in the list is already there with its chips. |

**Two sites without leaving the wizard** is the card's done line: step 2 repeats per site and step 3 verifies each, with the profile
and the page the same throughout.

**An unfinished profile.** The profile is created when the person enters step 2, so an abandoned wizard leaves a real profile in
the list with "Sign-in missing" on the sites that never finished; **Sign in** on the row reopens step 2 on it. There is no way to
remove a profile from the head today (see "Findings outside the cards"), so Cancel on step 2 or later says so before it leaves.

**Mounting on a voice stays the operator's.** A browser mount is a `servers` entry of the installation. This brief does not add
"which voices may browse with it" to the wizard. If LOR-765 makes mounts product-managed, a "Which voices browse with it" step
joins step 4 as the voices step of the connector wizards.

## Where the pairing of WhatsApp and Telegram sits (LOR-782)

In **Connectors**, as the **Linked accounts** block under the strip, in the same row grid (each row with the service's logo):
**Name**, **State** (Linked as +39 …,
Not linked, Link expired, Service not running), **What it can do** (the tools the voices keep) and **Link** or **Link again**. An
expired link is an item of the strip. The two servers are the installation's own, so the block replaces them in the closed
"built into the installation" fold, only for the two that pair. The pairing is the fourth wizard, in the same frame, short:

- **WhatsApp** steps: **Before you start** (it will read and send as this number, sends already wait for an approval card), **Link**,
  **Check**. On a desktop the head draws the QR (`--surface-qr`, refreshed about every 20 seconds, a visible countdown and words,
  a text alternative) with the numbered instructions beside it. **On a phone the person's own WhatsApp is on the same device that
  shows the QR, so scanning it is impossible:** the step opens on "Link with a phone number" (the number, then the 8-character code
  to type into WhatsApp under Linked devices), with the QR as the second option. Whether OpenWA exposes the pairing-code request
  is for LOR-782 to confirm; if it does not, the phone's step says to open the page on another screen. The check reads a real
  count ("42 chats found").
- **Telegram** steps: **Key** (only when the installation holds no API id and hash yet: the two values from my.telegram.org with a
  four-line guide, decided 2026-10-30), **Number**, **Code** (the five digits Telegram sends to its own app; one field,
  `inputmode="numeric"`, `autocomplete="one-time-code"`), **Password** (shown only when Telegram says the account has two-step
  verification; never echoed), **Check** (a real count of conversations). Telegram's waits are shown as they are ("Telegram asks you
  to wait 4 minutes", a visible countdown), and a refused code says so and keeps the field.
- Both: the session is stored by the install (a volume the head never reads), the service restarts the server it feeds once, and
  the row's state is read back from the server, never from our record of having linked.
- A person who needs `credentials.write` for it, or the capability LOR-770 gives it, sees a sentence when they do not hold it.

## Failure and empty states, in the interface's voice

One sentence of what happened and the remedy, no apology. The wording is the English below; `it` is written natively, not translated.

| Where | Says |
| --- | --- |
| catalog unavailable | "The list of services could not be loaded. Try again, or add one by its address." (the second half only with the capability) |
| address not public | "That address is not public, so the assistant cannot reach it from here. Private addresses are added by whoever runs the installation." |
| not an MCP server | "That address answers, but not as a connector. Check that it is the connector's address, not its website." |
| key refused | "The service did not accept that key. Paste it again, or make a new one in the service." |
| sign-in cancelled or expired | "The sign-in did not finish. Sign in again." |
| apply failed | "It could not be applied: <step>. The change is saved." with **Try again** and **Undo the change** (the job status of the Settings area) |
| head restarting | "Applying, about a minute. This page comes back by itself." (not an error) |
| real call failed after sign-in | "You are signed in, but the service did not answer the check: <reason>. Try again; if it persists, the connector may be down." |
| browser off or no browsers | the area's own reason (`reason` of `GET /v1/browsers`), with no Add |
| profile busy | "Someone is signed in with this browser right now. Try again when they have finished." |
| screen cannot connect | "The browser's screen could not be reached. Try again." after three quiet reconnects (as `ScreenView`) |
| account not readable | "Looks signed in, but I could not read which account. Check it on the screen, or type the account here." |
| QR expired | refreshes by itself; after three unscanned codes "The code was not scanned. Get a new code." |
| Telegram wait | "Telegram asks you to wait <time> before trying again." with the countdown |
| denied | "You can add connectors from the list, not by address." / "You cannot add browsers. Ask an administrator." |
| logo cannot load | nothing is said: the letter mark stays, the row never shows a broken image |

Empty: Connectors "No connectors yet. Add one so the assistant can use another service." with the Add button; Browsers
"No browsers yet. Add one, then sign in to the sites the assistant should use." with the Add button.

## Desktop and 390px

Desktop (from 768px): the stepper at the left, the step in a reading column (`max-w-3xl`), the live screen in the right panel
for the browser's step 2, the foot bar at the bottom of the column. 390px: no stepper, the header's back arrow and "Step 2 of 5",
the progress track, one column, the foot a sticky bar that does not cover the field being edited, the screen a bottom sheet, the
catalog one column of cards, the tool ledger rows cards with a full-width segmented control, the list rows cards. Every control is
44px, every target on a coarse pointer 44px.

## Decisions taken (owner, 2026-10-30)

The six questions of the artifact, as answered. The options not taken are in the artifact and the decisions file, not here.

1. **Frame:** the in-area page, with the browser screen in the right panel and the state in the address.
2. **A custom connector's tools:** the tools that look like reads arrive set to "runs freely" and the person confirms; writes and
   unknown tools arrive "asks first". (Chosen over a fail-closed start: fewer taps.)
3. **A site the wizard cannot verify:** the person confirms it by hand and it is kept as a note, drawn differently from a verified one.
4. **Roles:** adding a connector mounts it on voices only; roles stay with people management, the role table is read-only here.
5. **Telegram's API id and hash:** the owner pastes their own from my.telegram.org in a guided step.
6. **A vendor that needs an app registered:** a guided step with the redirect address to copy and two fields, in the catalog and by
   address alike.
7. **Logos (asked 2026-10-30, LOR-785):** a logo beside every connector and every site, in the wizards and wherever they are listed.

## Findings outside the cards

- A browser profile made from Settings cannot be removed from the head (`browsers.mjs` has `list`, `create`, `import`), so an
  abandoned wizard leaves one for ever. LOR-774 should add a remove, or accept the orphan.
- A profile's accounts are a note in the box's registry; no code in the product writes it from a sign-in. The verified-account
  chips of step 3 need a write path through the harness (LOR-774).
- Detecting an address's auth kind (nothing, key, OAuth with or without dynamic registration) needs more than the existing
  test, which counts tools and stops: a probe that reads the 401's `WWW-Authenticate` and the well-known metadata (LOR-773).
- A connector's last check is not stored anywhere today; the row's state and the strip need the service to keep one (LOR-772).

## Evidence

The owner's answers to the six questions (artifact `assistant-connector-profile-wizards`, 2026-10-30) and the logos request
(LOR-785) are rows in `docs/design/DECISIONS.md`, dated 2026-10-30. The artifact (mockups of the key steps on the head's own
tokens, at 390px and 1440px) is closed by the orchestrator once this is merged. It drew letter tiles where the logos of LOR-785
now go; the brief, not the picture, is the source.
