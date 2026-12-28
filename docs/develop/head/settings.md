# The Settings area

## One page shell and one loading language for the product's pages

Tenant-only files; upstream's own pages (skills, prompts, the agents marketplace, search) are not drawn by them.

- **`client/src/components/PageShell/`.** `PageShell` draws every full page the product owns: Settings, Artifacts (the list and
  one artifact), Memory, the approval ledger, Insights and Projects. One header (a sticky bar, 56px on a phone and 64px from 768px,
  the title at `text-lg` then `text-xl`, semibold, **no icon**), an optional meta chip after the title, optional actions at the far
  end, and one frame (`PAGE_FRAME`: centred, `max-w-7xl`, `px-4` then `px-6`) that the header and the body share, so the title and the
  body's left edge are at the same x on every page, with the left sidebar collapsed or open. The body is `reading` (`max-w-3xl`,
  left aligned) or `wide` (the whole frame, for a table, a dashboard or Settings' list and area); `bleed` gives a page its own body
  with no padding (one artifact's frame) and `footer` pins a band under the body (Settings' staged changes). On a phone the
  header's leading control is the sidebar's button, or the page's own (Settings' back arrow, an artifact's way back), 44px to hit;
  from 768px a page's way back, if it has one, is an action. The main element keeps `scrollbar-gutter: stable`, so a short page and a
  long one do not move the frame by a scrollbar's width. Projects' list uses it; the project's own page keeps its layout and only
  the frame.
- **`client/src/components/Loading/`.** `Loading` is the one loader of a page, a panel or a card that waits (superseding
  the earlier skeletons): the tenant mark's own open check (`src/render/brand/avatar.mjs`, `drawCheck`) drawn stroke by
  stroke along its path and rubbed out from its start (the `mark-draw` keyframe in `tailwind.config.cjs`, `pathLength` 1, never a
  pulse of the whole mark), 56px, centred in the room it fills, alone (no skeleton, no spinner, no `children`), and one line in
  words that fades in after `LOADING_LATE_MS` (1s). Under `prefers-reduced-motion: reduce` the mark is whole and still and the
  line is the same. `InlineMark` is the same mark, small, for an action pending inside a button. There are no skeleton
  components any more: the stock `Skeleton` of `@librechat/client` is removed and its call sites render `Loading`. The stock
  `Spinner` (`packages/client/src/svgs/Spinner.tsx`) now is `MarkGlyph` (`packages/client/src/components/MarkGlyph.tsx`, the one source of the path;
  the `mark-draw` keyframe is in `packages/client/tailwind.preset.cjs`; `Spinner.css` is gone), with upstream's `tone` prop, so every upstream `<Spinner>` call site follows without an edit; a
  `<Spinner>` or `animate-spin` that stood for a section waiting is a `Loading`. Progress that is not a wait for content (upload
  rings, streaming cursors, an agent's 'working' dots) keeps its own form. A merge of upstream must turn any new `Skeleton`
  or `animate-spin` loader into `Loading`/`InlineMark`. LibreChat's own streaming indicators are untouched.
- **The toggles of a sheet.** Under 768px the right panels are bottom sheets, so the browser toggle's chevron points up instead of
  right. The browser toggle keeps its globe on every layout (not the bottom-sheet icons it replaced).
- **A merge of upstream must keep** the shell in the pages above (`Projects/ProjectsView.tsx` is upstream's file: its
  `ProjectsNavBar` is gone and the page is `PageShell`).

## Invite and reset links: a person is added, and a password reset, with a link

Where mail is configured ([mail.md](../../administer/mail.md)) the head mails them too: `api/server/services/tenantMail.js` (the sender, its limits and `TenantMailSend`, what became of each send), `tenantAccountMail.js` (who gets which mail, and `TenantSignInDevice`), `tenantMailTexts.js`, `tenantMailDns.js`, `routes/tenantMail.js` (the test and the DNS check) and `middleware/tenantMailReset.js` ("Forgot password?"). The head reads the server from `TENANT_MAIL` and its password from `TENANT_MAIL_PASSWORD_B64`. No service sends account mail: one that needs to asks the head. Specs: `tenantMail.spec.js` (against an SMTP server of the spec's own, `api/test/smtpServer.js`) and `routes/__tests__/tenantMail.spec.js`.

No schema of `data-schemas` is added (nothing shared is rebuilt): a link is a record of the existing `Token` collection (types `tenant_invite` and `tenant_reset`, `expiresAt` TTL, the token's SHA-256 in `token`, the role name and the maker in `metadata`), and under company sign-in (`oidc`) the addresses an administrator invited are kept in one small native model, `TenantInvited` (`email`, `expiresAt`, `invitedBy`). Changing a person's address keeps a rename it has begun in another, `TenantAddressChange` (`userId`, `from`, `to`, `by`, `at`; one per account, honoured for 24 hours and only while the account is on `to`, cleared once the file has moved or the old address is restored), so a retry after a timeout finds its own account (`docs/administer/multi-user.md`, "A person's address changes").

| File | What |
| --- | --- |
| `api/server/services/tenantInvites.js` | `createInvites(deps)`: `mint`, `inspect`, `redeem` (claims the record with one `findOneAndDelete`, puts it back when the database fails after the claim), `list`, `revoke`, `isInvitedAddress`; `defaultInvites()` binds the head's models; the spec runs it on an in-memory MongoDB |
| `api/server/services/tenantAccess.js` | `rosterRoleOf(email)` (the declared role that lists an address, read from `TENANT_ACCESS`), `mayManagePerson(actor, email)` (`users.manage`, never the owner, an administrator for anyone else, anyone else only for a person who holds no capability they lack) |
| `api/server/services/tenantEndAccess.js`, `accessEnded.js`, `retireCredentials.js`; `schema/user.ts` (`accessEndedAt`, `accessEndedBy`) | ending a person's access (`docs/administer/multi-user.md`, "Ending a person's access"): the mark on the account that every strategy, `setAuthTokens` and a machine key's lookup ask, the one retirement sequence shared with `config/oidc-accounts.js`, and `POST /api/tenant/people/end-access` in `routes/tenantPeople.js`. Specs: `tenantEndAccess.spec.js`, `strategies/accessEnded.spec.js`, `machines.endAccess.spec.js` |
| `api/server/services/tenantChangeAddress.js`; `POST /api/tenant/people/change-address` in `routes/tenantPeople.js` | changing a person's address (`docs/administer/multi-user.md`, "A person's address changes"): the account takes the new address before the file moves, and gets the old one back when the file then refuses. Specs: `tenantChangeAddress.spec.js`, `tenantPeople.spec.js`; the dialog is `people/ChangeAddressDialog.tsx` (`people.changeAddress.test.tsx`) |
| `api/server/routes/tenantInvites.js`, `middleware/limiters/tenantInviteLimiter.js` | `/api/tenant/invites`, mounted before `/api/tenant` in `server/index.js`: `POST /`, `GET /`, `DELETE /?email=&kind=` behind `requireJwtAuth`; `POST /inspect` and `POST /redeem` with no session and a 30-in-10-minutes limit. `redeem` of an invite calls `setAuthTokens` (the cookies a login sets); of a reset it does not (a second factor stays in force) |
| `api/strategies/openidStrategy.js`, `api/server/middleware/checkDomainAllowed.js` | accept an address `isInvitedAddress` says an administrator invited, besides `isEmailDomainAllowed` (the two domain checks; false with no read where there is no tenant layer) |
| `client/src/components/Auth/AcceptInvite.tsx`, `routes/index.tsx` (`/invite`), `routes/Layouts/Startup.tsx` | the page behind a link, `/invite#<token>`, inside the sign-in layout: the token is in the fragment and is posted in a body; one page for an invite and a reset, and for Google a button |
| `client/src/components/TenantSettings/people/` (`invites.ts`, `LinkPanel.tsx`, `LinkDialog.tsx`, `AddPersonDialog.tsx`, `RoleCard.tsx`), `areas/People.tsx` | Add person ends on the link (made once its change is applied); a row offers Invite link or Reset password and says "No account yet" / "Link valid until" |
| `client/src/locales/{en,it}/translation.json` | `com_tenant_settings_people_link_*`, `..._person_*link*`, `com_tenant_invite_*` |

`ALLOW_REGISTRATION` and `ALLOW_PASSWORD_RESET` stay `false`: upstream's own registration, invite-by-email and reset-by-email routes are not used and stay closed, so this is the only door.

## The Settings area

`/settings`, an entry in the left rail, drawn from the host's Settings service (`docs/develop/servers/settings.md`). The head adds no logic about who may do what:

- `api/server/routes/tenantSettings.js` is a proxy at `/api/tenant/settings`, behind `requireJwtAuth`, 404 unless
  `TENANT_SETTINGS_URL` and `TENANT_SETTINGS_API_KEY` are set (read per request). It forwards only the service's own routes,
  by method and shape, with the key as a bearer and the signed identity of the person
  (`api/server/services/tenantIdentity.js`, audience `settings`); the person's own `Authorization` and cookies are never
  forwarded, response headers are dropped, the answer is `no-store`.
- `/api/config` carries `settingsEnabled` and `settingsAccess`; the sidebar entry additionally waits for `GET /state` to answer
  200, which it does only for a person holding `settings.read`, so a member sees no entry and `/settings` shows "no access".
  The entry sits in the sidebar's administration group: `NavLink.group: 'admin'`, drawn by `ExpandedPanel` (the icon
  rail) and `mobile/Switcher` (the phone's menu) below a hairline and a label; `useUnifiedSidebarLinks` adds the group's
  entries (Settings, Insights) only on the server's answers, so a member's list is the common one.
- `client/src/components/TenantSettings/`: the guided areas: a list of areas, one file per area in
  `areas/`, forms that pick from known sets instead of typing codes, step-by-step dialogs for adding a connector, a person, a
  role or a browser and for importing a cookie export, an "Advanced" fold per area drawn from the served schema (`x-vera`
  label, help, `editable`); edits are staged and saved as one change with the revision the page loaded; a credential's value
  is typed in a password field, sent once and cleared before the request settles; a cookie file is read in the page, sent
  once to the service and dropped when the call settles; a job's status is polled and tolerates the restart a render causes.
  The proxy's table also forwards `/browsers`, `/browsers/:name/cookies[/preview]`, `/connectors/test` and `/image` (a `brand/` picture,
  for a voice's avatar; the `path` query may now start with `brand/`). `Choices.tsx` (segmented control, choice
  cards), `VoiceAvatar.tsx` (the picture composed from the palette and a logo through an `<img>`), `connectors/TestResult.tsx` (the
  connection test shared by the add dialog and every saved connector), and `areas/History.tsx` as a ledger.
  `GET /logos/connector/:name` and `GET /logos/site/:profile/:host` are the proxy's two answers that are pictures, not JSON
  (`services/tenantLogo.js`: six image types, 128 KB, always `nosniff` and a sandboxing policy, else 404), and `components/Logo/` is the one
  component that draws a connector's or a site's logo (a letter mark in one hue of the tenant's palette until it arrives, and for good when there is
  none; One of Vera's own tools is an icon of the lucide set, `Logo/ownTools.ts`, never a letter), used by the Connectors, Browsers, Voices and People areas and the browser panel (`/api/tenant/browser/logo/<profile>/<host>`, `/palette`).
- `areas/Outside.tsx` is Open outside, offered only while the saved file has `features.outside` on: the most each function (memory, skills, projects, each connector of the installation, the connectors people add, each voice) may be opened to, the longest access, and which roles hold `outside.connect` ([outside-doors.md](../outside-doors.md), [tenants.md](../../self-host/tenants.md)). "As today" is offered only where the saved file sets no level, and "send" only on a connector with a tool that sends (`sendConnectors`, `tool-levels.mjs`).
- The People view's own head reads are `api/server/routes/tenantPeople.js` and `tenantMachines.js` (see "The People view reads" and "Machines: everyone's, for the administrators").
- Specs: `api/server/routes/__tests__/tenantSettings.spec.js`, `client/src/components/TenantSettings/__tests__/`, and the
  sidebar specs (`hooks/Nav/__tests__/useUnifiedSidebarLinks.spec.tsx`, `components/UnifiedSidebar/__tests__/ExpandedPanel.spec.tsx`).
- **Connector check.** `api/server/routes/tenantConnectorCheck.js` at `POST /api/tenant/connectors/:server/check`
  (body `{ tool?, arguments? }`), behind `requireJwtAuth` and the neighbouring MCP routes' gate (the `connections` section and the MCP-use
  bit); a server that is not in the person's MCP configuration is 404. As the person, over the head's own logic (`getServerConnectionStatus`,
  `reinitMCPServer`, no connection code of its own), it answers the state (`connected`, `needs_sign_in`, `error`) and `tools/list` (name, title,
  description cut to 240, `readOnly` from `annotations.readOnlyHint` or null, at most 300). A `tool` is called only when the SDK's own policy
  hook (`createToolPolicyHook` over the rendered `endpoints.agents.toolApproval`: deny, ask, allow, then the mode) answers `allow` for
  `<tool>_mcp_<server>`; anything else, or no enabled policy, is a 400 `tool_not_free` and nothing is called. The call takes `arguments` (an
  object, 8 KB at most), times out after 15 seconds and never returns or logs the tool's output: the answer holds only `call: { ok, count? }`
  (`count` is the length of the first text content parsed as JSON when an array, else of its first array-valued property). The outcome
  (`{ ok, tools, asks, code?, reason?, call? }`, `asks` being the tools the policy would not let run freely) is then posted to the Settings
  service's `POST /v1/connectors/<server>/check` with the signed identity (audience `settings`); its 403 is answered as 403, and a service
  that is not configured, unreachable or failing leaves the check standing with `recorded: false`. `code` is one of `needs_sign_in`,
  `not_connected`, `tool_not_free`, `call_failed`, `timeout`; `reason` is a short English sentence the client replaces by wording `code`.
  Spec: `api/server/routes/__tests__/tenantConnectorCheck.spec.js`.
- **PostgreSQL check.** `api/server/routes/tenantPostgresTest.js` at `POST /api/tenant/connectors/postgres/test` (body `{ connection, readOnly? }`, `connection` the base64 JSON
  document the wizard would save as the connector's credential; 48 KB at most), behind `requireJwtAuth` and answering the app's 404 without `TENANT_SETTINGS_URL` and `TENANT_SETTINGS_API_KEY`. The Settings service decides who may: the route asks it
  for `GET /v1/connectors/catalog` with the person's signed identity (audience `settings`, `connectors.add_supported`) and runs nothing unless it answers 200 (its 403 is a 403, anything else a 502). The proof runs here because the database server is
  in this container's image: `services/tenantDatabaseProbe.js` starts the same launcher the saved connector starts (`node /app/mcp/postgres-launch.mjs [--read-only]`, `deploy/overlay/mcp`) with the connection and a `PATH` and nothing else of the
  head's environment, speaks MCP to it over stdio (`initialize`, `tools/list`, one `tools/call` of `search_objects`) and stops it, within 30 seconds. A person has one running at a time (429). The answer is
  `{ ok, tools?, call?: { ok, count? }, code?, reason? }` with `code` one of `not_connection`, `auth`, `host_not_found`, `unreachable`, `tls`, `ssh`, `database_missing`, `not_available`, `call_failed`, `timeout`, `failed`: the launcher's and dbhub's own text is read only to class
  the failure (from dbhub's `Fatal error:` line, never from the connection line it prints first) and is never returned or logged. The connection is in no log, no answer and no process argument. Specs: `api/server/routes/__tests__/tenantPostgresTest.spec.js`,
  `api/server/services/__tests__/tenantDatabaseProbe.spec.js`. The wizard's side is `components/TenantSettings/connectors/wizard/PostgresForm.tsx`, `DatabaseCheck.tsx` and `connectors/postgresOps.ts`.
- **Plan accounts.** `api/server/routes/tenantAccounts.js` is a second proxy, at `/api/tenant/accounts`, to the same service's
  `/v1/accounts` (the Claude and ChatGPT sign-ins of the subscription proxy). Same rules as the settings proxy (404 unless the
  service is configured, bearer plus the signed identity for audience `settings` on every call, no
  cookie or `Authorization` forwarded, `no-store`), but an exact route table with the body rebuilt from the fields the service
  reads (`service`; `state` and `redirectUrl` of at most 4096 characters), the one forwarded query name `state`, and a 401 with
  nothing forwarded for a session that cannot be signed. The head holds no account, token or routing prefix.
  `TenantSettings/accounts/` draws it: `AccountsPanel` (the list with each account's state as colour, icon and words, the 5-hour
  and weekly windows as bars, a confirmed removal, empty and proxy `down`/`off` states), `AddAccountDialog` (four steps: plan as
  cards, open the plan's sign-in page in a new tab, paste the address of the page that does not load, the polled answer; the
  sign-in is cancelled at the proxy when the dialog is left unfinished) and one cached read, `useAccounts`, that the Models
  add dialog (`services` of the caller on each plan card) and the model picker share. It is drawn twice: as the `Accounts` area
  of `/settings` (an administrator sees everyone's, with owners) and as the `planAccounts` section of the person's own Account
  settings (`Nav/SettingsTabs/Account/PlanAccounts.tsx`), both only where a `subscription` provider is set up for the person's
  role (`modelChoices` carries each provider's `service`). The Models add dialog has the `subscription` kind as two cards (Claude
  plan, ChatGPT plan), no key, address or region; the Features list has `subscriptionProxy`. The picker (`useModelGroups` in
  `Chat/Input/ModelChoice/useModelChoice.ts`) drops the models of a plan the person has no account of (a failed read counts as
  none, an unknown one hides nothing) and shows a model in use that needs an account as unavailable, in words. The Usage windows
  draw one reading per plan account (`accountId`, `accountLabel`, `service` of a `kind: subscription` reading). Specs:
  `routes/__tests__/tenantAccounts.spec.js`, `TenantSettings/__tests__/accounts.*.test.*`, `Chat/Input/__tests__/ModelChip.spec.tsx`.
- **What the chat holds follows Settings.** The startup config (the picker's `modelChoices`, the voices, the sections), the
  endpoints, the models and the agents are cached by the client, so without a refresh an account added and given to
  the person would stay out of an open chat's model picker, and the chip would draw its model with no mark, until a reload. `TenantSettings/refreshHead.ts`
  fetches them again, watched or not (`refetchType: 'all'`: the config is read with `refetchOnMount: false`, so one only marked stale while
  the person is on the Settings page would still be the old one in the chat): after every account change (`useRefreshAccounts`: a sign-in
  that ended with an account, a grant, a removal, a switch preference) and every Settings job once it has ended (`useJob`; a failed one too,
  since it may have stopped after the head restarted).
  A change another person or another tab makes reaches this one when the tab comes back: `useGetStartupConfig` is stale after a minute
  and is read again on focus. A merge of upstream must keep those two options in `client/src/data-provider/Endpoints/queries.ts`. Spec:
  `TenantSettings/__tests__/refreshHead.test.tsx`.

## The Connections page, and the MCP builder is gone

The Connections section of Impostazioni (`/settings?area=my-connections`; the old `/connections` address and its `?tab=` links redirect there, keeping `tab`, the wizard parameters and GitHub's return): what a signed-in person has of their own. It is no longer a page of its own in the sidebar, and the stock settings dialog of the account menu is gone: Impostazioni is one page with the person's sections first and, for an administrator, an Amministrazione group below. The head draws it from the Settings service's person-scoped
routes (`docs/develop/servers/settings.md`, "Connectors and browsers of one's own"); it adds no logic about who may do what.

- **Where it is.** `client/src/components/Connections/` (`ConnectionsView` the page in a `PageShell`, `PersonalEditor` the edit of one's own connector, `SignIns`, `useConnections` the one read,
  `ops.ts`), a redirect route `connections` in `routes/index.tsx` to the section, and the section itself in `TenantSettings/person/`, shown for a
  signed-in person when `settingsEnabled` and `sees('connections')`. The same section gates the proxy's `/connections` routes (`tenantSettings.js`, `requireSection('connections')`: a 403
  `SECTION_NOT_GRANTED`) and the connector check route, which now posts to the service's `/v1/connections/checks/<name>`.
- **Three tabs.** The page is Connectors, Browsers and Machines (`ConnectionsTabs.tsx`: underline tabs above the content (`PageTabs`), each tab with its count, arrow keys
  and Home/End to move). The tab is in the address, `?tab=connectors|browsers|machines` (an unknown one, or Browsers where browsers are off, is Connectors; the tab bar offers Browsers only where the
  profile list is drawn). The first two tabs are the page's two sections as they were (the connectors and the installation's sign-ins; the browsers), moved and not changed; the "Add a connector"
  button of the intro shows on the Connectors tab only. The connector, profile and machine wizards replace the page in place as before (`add=`, `connect=`) and leave to the tab they came from.
- **A person's own WhatsApp and Telegram.** The catalog step lists WhatsApp and Telegram (entries of `auth.kind: messaging`, offered on the compose profile); a card of a kind the person already has reads "Added" and cannot be picked. Picking one opens `TenantSettings/connectors/MessagingWizard.tsx` (Choose, Add, Link): Add calls `POST /linked-accounts/accounts` and follows its job (for Telegram with no application saved, an administrator enters the API id and hash there, anyone else is told to ask one), Link opens `linked/LinkAccountDialog.tsx`, the pairing steps unchanged. A linked account is a row of the person's connectors (`isMessagingAccount` in `labels.ts`) with the state read from `GET /linked-accounts`, Link / Link again, and Remove through `linked/RemoveAccountDialog.tsx` (`DELETE /linked-accounts/accounts/:server`, which signs the account out first). Settings, Connectors keeps `linked/LinkedAccounts.tsx` as a read-only overview of everyone's accounts with an Owner column; it has no Link or Remove. The head's proxy forwards the two new routes (`routes/tenantSettings.js`).
- **The wizards are Settings' own.** `TenantSettings/personalScope.tsx` (`PersonalScope`, `usePersonalScope`) is a context the page provides; the shared hooks (`useSaveChange`, `useJob`, `useUndo`,
  `useBrowsers`, the refreshes) read it and call the person's routes (`/connections/changes`, `/jobs/:id`, `/undo`, `/browsers`), and the connector, Google, PostgreSQL and browser wizards, the row and the
  dialogs send no operation on a voice and never ask "who uses it": the service stamps `owner` and mounts the connector on the voices the person may use. Without a provider the scope is off and Settings
  is unchanged. A refusal is worded from the service's codes (`name_taken`, `no_voice`, a 403).
- **Administrators.** Settings > Connectors shows other people's connectors in a read-only block, by name and owner (`connectors/PersonalConnectors.tsx`, from `state.personal`); the service sends a stub
  `{ name, owner, personal: true }` at each one's index, and `isHeadConnector` is false for it, so no Settings area treats it as a connector.
- **The MCP builder is not drawn.** Following the convention for a feature the product replaces (the memories panel, the admin footers), nothing is deleted: `hooks/Nav/useSideNavLinks.ts` no longer pushes
  the `mcp-builder` link, so `components/SidePanel/MCPBuilder/` stays in the tree (a merge of upstream keeps it and must not push the link again). `useKeyboardShortcuts.ts`'s `openMCP` navigates to
  `/settings?area=my-connections` (its label reads "Open connections"); the agent builder's tool picker (`SidePanel/Agents/Tools/MarketplaceSidebar.tsx`, `ToolsMarketplaceDialog.tsx`) no longer offers "MCP server" in its "Create new"
  menu and the tenant wrapper `AddMcpServerDialog.tsx` is deleted. Nothing in the chat input's MCP menus links to the builder, and the api registers no route for it. Specs: `hooks/Nav/__tests__/useSideNavLinks.sections.spec.tsx`, <!-- historic -->
  `hooks/useKeyboardShortcuts.spec.tsx`, `Connections/__tests__/`, `TenantSettings/__tests__/connectors.personal.test.tsx`.
- **Upstream-owned files touched:** `routes/index.tsx` (one route), `hooks/Nav/useSideNavLinks.ts`, `hooks/Nav/useUnifiedSidebarLinks.ts`, `hooks/useKeyboardShortcuts.ts` (one handler),
  `SidePanel/Agents/Tools/MarketplaceSidebar.tsx` and `ToolsMarketplaceDialog.tsx` (the MCP entry), and the locale files.
- **The head's reach rule is unchanged.** `canReachConnector` already honoured `serverOwners` for any server with an owner, not only a browser mount; its spec now carries a personal connector next to the browser
  mounts and cross-checks it against `scope.mjs` (`tenantAccess.spec.js`, `tenantConnectors.spec.js`), at the picker, at execution and in `/api/mcp/*`.

## Sections and the agent builder

`tenantAccess.js` resolves a person's sections from `TENANT_ACCESS` (`sectionsOf`, `canSee`, `requireSection`); `/api/config` carries
`sections`; `routes/approvals.js`, `memoryBrowser.js`, `publishedArtifacts.js`, `schedules.js`, `skills.js` and the MCP use routes
answer 403 `SECTION_NOT_GRANTED`. `routes/agents/v1.js` gates the builder routes (`tenantAgentBuilder`: ADMIN role passes, everyone
else needs the `agents` section) and refuses a voice to anyone but its author (`tenantVoiceReadOnly`). `AdminSettingsDialog` returns
null (`ADMIN_SETTINGS_DIALOGS_ENABLED`), the admin footers of the memory, skills, prompts and MCP panels are removed, and the MCP
panel offered add/edit/remove to the ADMIN role only (it is no longer drawn at all, the Connections page replaces it). The rail hooks read `useTenantSections`.

## The spend ledger, tagged, and the Usage API

`docs/develop/usage.md` is the reference; this is where it lives in the fork.

- **Schema** (`packages/data-schemas`): `schema/transaction.ts` gains `agentId`, `projectId`, `providerId`, `providerKind` and
  `runId` (default `null`), four indexes for period/person/voice/project reads and the unique partial index on `(runId,
  tokenType, context, tenantId)`. `TxData`, `SpendTxData` and `TransactionData` carry the same five, so `spendTokens`,
  `spendStructuredTokens`, `createTransaction` and `bulkInsertTransactions` write them without a change of their own.
  `methods/ledger.ts` (`createLedgerMethods`) adds `aggregateUsage` (one aggregation, tokens and USD per group, totals over all
  groups) and `insertRunTransactions` (one `create` per row, a duplicate key counted as "already there").
- **Tags** (`packages/api/src/agents`): `ledger.ts` reads `TENANT_MODEL_PROVIDERS` once per value and resolves a row's provider
  from its own model (`resolveModelProvider`, `ledgerTags`); `recordCollectedUsage`, `createDetachedSubagentUsageRecorder` and
  `recordFallbackTokenUsage` take a `ledger` context (voice, project, run) and spread the tags into every row, so a chat turn,
  a foreground subagent, a detached subagent, a title and a summary are all tagged. `AgentClient.ledgerContext()` (`api/server/controllers/agents/client.js`) supplies the voice
  (`options.agent.id`) and the project (`options.chatProjectId`); `responses.js`, `openai.js` and `GeminiImageGen.js` tag theirs.
  It also supplies the endpoint, `options.agent.endpoint`, not `options.agent.provider`: `initializeAgent` sets `agent.endpoint` to the
  endpoint name (a custom one's, `claude` for a Claude plan) and then overwrites `agent.provider` with the SDK's wire protocol
  (`anthropic`), which is also the built-in endpoint's name, so an Anthropic key and a Claude plan serving the same model id would
  both have been tagged with the key's provider (TENANT-ONLY lines). A subagent's row carries the SDK's own `provider`, the
  wire protocol, so the head also keeps `endpointByAgentId` (agent id to endpoint name, filled in `Endpoints/agents/initialize.js`
  beside `endpointTokenConfigByAgentId`, carried by `ledgerContext()`), and `ledgerEndpoint` (`usage.ts`) resolves a subagent row by that, then the row's own `provider`.
- **Route** (`api/server/routes/tenantUsage.js`, mounted at `/api/tenant/usage`, TENANT-ONLY): scoping by `tenantAccess`
  (`accessOf(user).kind === 'admin'`). Specs: `routes/__tests__/tenantUsage.spec.js`,
  `packages/api/src/agents/ledger.spec.ts`, `packages/data-schemas/src/methods/ledger.spec.ts`.
- **Conversation cost**: `GET /api/tenant/usage/conversation/:id` is `aggregateUsage` with a `conversationId` and the same
  `shape()` as the grouped route. The composer's chips read `Chat/Input/SpendChip/` (`spendModel.ts`
  the pure rules, `useSpend.ts` the reads, `CostTable.tsx`, `UsageRings.tsx` the concentric rings): the rings in the model chip, the cost in the context gauge's chip. Specs: `Chat/Input/SpendChip/__tests__/*`, `ModelChoice/__tests__/ModelChip.spec.tsx`, `TokenUsage/index.spec.tsx`,
  `TenantSettings/__tests__/usage.panel.test.tsx`.
- **Ledger on**: `src/render/render-librechat.mjs` writes `transactions: { enabled: true }` for every tenant.

## A person's own API key

**Who is asked about.** The head notes on the person's record (`ownKeyProviders`, never selected unless asked) which providers they added a key for: `routes/tenantAccounts.js` writes the note before it forwards an addition, takes it back on a refusal or a removal, and adds what the list answers. At its start the head also asks, under its bearer alone, who keeps a key of which providers (`GET /v1/accounts/own-key-holders`, ids only) and adds the notes it lacks, asking again until the service answers (`syncOwnKeyHolders`), so a database restored from before a key was added spends it again by itself. Somebody with no note is never asked about, so their chats neither wait for the Settings service nor depend on it.

**Within one request** the providers whose key answered are kept on the request's user (`ownKeyRecordOf`, shared by every copy `createSafeUser` makes). A later client build of the same request that finds the key gone throws `own_key_off` instead of taking the installation's key.

**Billing.** The same record marks the ledger rows (`ledgerTags`: `ownKey: true`). A marked row is written with its price and never taken from the person's allowance; the admission check, a scheduled run's balance gate and the Vera Code relay let an own-key call through an exhausted allowance. Usage views report it apart (`ownKeyCostUsd`), and budgets and alerts leave it out. The identity the head signs to read a key has its own audience, `own-key`.

`packages/api/src/utils/ownKey.ts` (TENANT-ONLY). The initializers of the Anthropic, OpenAI, Google and custom endpoints, and the cross-endpoint summaries of `createRun`, call `ownKeyFor({ user, endpoint, model })`: for a model of a key provider in `TENANT_MODEL_PROVIDERS` it asks the Settings service (`GET /v1/accounts/own-key`, the signed identity of the session) every time a client is built, waits for a service that is restarting and refuses one that cannot say. A key of their own is the client's key; a stored one that is off throws `own_key_off`. The client carries a callback that marks a 401, 402, 403 or a spent quota as `own_key_refused` or `own_key_no_credit` and drops the provider's words, which `terminal.ts` turns into the sentence in the person's language. Vertex and Azure take no personal key. The head's routes forward `POST /api/tenant/accounts/keys` and `DELETE /api/tenant/accounts/keys/:provider`, and never `own-key`.

## A person account never spends the installation's money

A person account (`PERSON`: in a team, not in the installation) spends a key of their own or nothing. **One function decides**, `ownKeyFor` (`packages/api/src/utils/ownKey.ts`): for them it answers their key or throws `own_key_needed` ("add your key", `com_error_own_key_needed`), and never the installation's. `keyless: true` is how a caller says no key of a person's can pay there, which refuses: Vertex, Azure, Bedrock, plans, an address or a key typed into the head, assistants, speech in and out, embeddings and document search, code execution (the sandbox), pictures and every tool on a key of the installation's (`handleTools.js`). Somebody with no role on the request is judged by their record, and one with no record, or a role that cannot be read, is refused the same way. Configured OCR is not used for them (the head's own document parser is). Every model client asks through its endpoint initializer, so titles, activity labels, quick prompts, memory, compaction, regenerate, subagents and Vera Code's relay need no check of their own. Summaries on another provider are refused unless a key of theirs was read for it, and so are summary settings that carry an address or a key. Their client asks again before each request, so a key removed in the middle of a turn ends it there.

The services do the same for `{ userId, address, outside: true }` (`src/providers/person-jobs.mjs`): their own key of the model's provider, or a job that waits as `own_key_needed`. The memory gate is told `outside: true` by the head (`routes/tenantMemoryPayer.js`) and their archive's work waits.

`api/server/services/__tests__/personPayer.walk.spec.js` lists from the sources every file that builds a model client, calls a paid service or reads an installation key, fails on one it does not know, and calls each as a person account with no key: the refusal, and no request to the model double. It counts the calls of each file, so a new builder, or one more call in a known file, is added there with its case. `src/providers/person-payer-walk.test.mjs` does the same for the services.

**Their providers are the product's, not the installation's.** A person account brings a key for Anthropic, OpenAI or Google and no other: a short list in the product (`packages/api/src/utils/ownVendors.ts`, the same in `src/providers/own-vendors.mjs`), ids `vendor-*`, which a tenant file may not use. For them the three built-in initializers build the client with `initializeOwnVendor` (`endpoints/ownVendor.ts`): their key at the vendor's own address, and nothing the installation configured (no proxy or base URL, no header, no Vertex or Azure, no second credential from the SDKs' environment). Nothing is rendered for it, so no member sees an endpoint for it: whatever is written in `librechat.yaml` is listed to everybody. They list, add (which tries the key with one small call) and remove their keys on `/api/tenant/accounts` and `/api/tenant/accounts/keys`, signed under the audience `own-keys`; every other account route refuses them. There is no screen for it until a person account can load the app.

## The subscription prefix
`docs/operate/subscription-proxy.md` and `docs/self-host/tenants.md` (kind `subscription`) have the host's half: each person signs in to their
own Claude and ChatGPT (Codex) subscription from Settings, Accounts, the accounts live in the subscription proxy (CLIProxyAPI), and
a turn on a `subscription` provider spends only the accounts of the person whose turn it is. The head's half is TENANT-ONLY (the file
says so in its header comment, nothing goes upstream) and is one module, `packages/api/src/utils/subscriptionPrefix.ts`.

- **What the proxy needs.** It runs with `force-model-prefix`: an account stamped with a prefix is served only for a request whose
  model is `<prefix>/<model>`. An account's prefix is `accountPrefix(identity key, credential name)` (`a` and the first 24 hex
  characters of HMAC-SHA256 of `subscription-account-prefix\0<name>`, computed by the host services only, see "The pool" below). The person is the verified session's (`req.user.id`, the identity claim `uid`).
- **Where it is applied: the last step.** `subscriptionFetch({ endpoint, user, baseFetch })` answers a `fetch` for the model client of
  an endpoint that has a subscription model, `undefined` for any other. At every call it reads the JSON body, replaces `model` with
  `<prefix>/<model>`, drops a stale `content-length` and sends through `baseFetch` (default `globalThis.fetch`, read per call).
  Nothing else in the body changes, so thinking (checked against the real `ChatAnthropic` request), prompt caching, `web_search` and every other parameter are built as before.
  LibreChat's own model name (ledger rows, token limits, the provider-map lookup, the UI, the title and memory settings) is never
  prefixed. No client value, header, body field or model output can choose the prefix; only the session user's id and the key do.
- **Decided by the model's kind, not the endpoint name.** `subscriptionKindOf(endpoint, model)` reads `TENANT_MODEL_PROVIDERS` on
  every call (absent or invalid JSON: no subscription endpoint): `subscription` when that endpoint's entry for the model has
  `providerKind: 'subscription'` (and for any model of an endpoint whose every listed model is one: a provider's own custom endpoint),
  `other` for a model of another kind under the same endpoint name (a direct key on `anthropic`), which is sent
  as it is with its errors untouched. A call with no body (a model list) passes through and spends no account.
- **Its wirings.** (1) `initializeAnthropic` (`endpoints/anthropic/initialize.ts`) sets `llmConfig.clientOptions.fetch` (the Anthropic
  SDK's own option; `ChatAnthropic` spreads `clientOptions` into the client) for the built-in endpoint when its models are subscription ones (an install
  from before then; a Claude plan is a custom endpoint now). (2) `initializeCustom` (`endpoints/custom/initialize.ts`) sets `options.configOptions.fetch` for a custom
  endpoint (ChatGPT, `endpoints.custom[]` named by the provider id), over the `fetch` `directEndpoint` may have set, and, for a Claude plan (`provider: anthropic`
  in the entry), `llmConfig.clientOptions.fetch` the way (1) does, over the one the Anthropic client set. Every path that
  builds those clients goes through them: the agent, titles (`titleConvo`), the activity labels and the memory agent, all inside
  the person's request. (3) The cross-endpoint summarization branch of `resolveSummarizationProvider` (`agents/run.ts`) calls
  `getOpenAIConfig` itself, or the Anthropic client for a `provider: anthropic` endpoint, and does the same with `headerContext.user`; a summarizer on the agent's own endpoint reuses the agent's
  client options, `fetch` included, and a different model there is decided per request. Background jobs with no person cannot use a
  subscription provider (validation refuses it), so none is wired.
- **The error text.** One text, `SUBSCRIPTION_ACCOUNT_MESSAGE`: "This model runs on a Claude or ChatGPT subscription, and no usable
  account is given to you for it. Open Settings, Models and accounts, to connect or reconnect your own account, or ask an administrator to give
  you one, then send the message again." It replaces: a missing session user (or an id the head does not sign identities for), no key or tenant to sign an
  identity with, a body of a subscription-only endpoint whose model cannot be read (all three **before** anything is sent), and the proxy's
  `unknown provider for model` (the person has no account for the service) and `auth_unavailable` (their account is expired, revoked or
  cooling down). It is returned as a `400` in both providers' error shapes (`{ type: 'error', message, error: { type, code:
  'subscription_account_missing', message } }`, the top-level `message` so the Anthropic SDK shows the text alone), a status no client
  retries. It says nothing about any other person, and it is never an unprefixed request: there is no fallback. Any other error
  from the proxy keeps its status and text with the person's prefix removed from it. That text is what the model client's error carries,
  and it is **not** what the chat shows: the terminal run error observer (`agents/failures/terminal.ts`, `getUserFacingError`) recognises
  the refusal (`isSubscriptionAccountRefusal`: the code `subscription_account_missing` on the SDK error, in either provider's shape, or
  the text) and stores `{"type":"subscription_account_missing"}` after an English sentence instead of the generic
  `{"type":"upstream_model_error","status":400}`; the client's `errorCopy` (`Error/registry.ts`) maps the code to
  `com_error_subscription_account_missing` (en and it, the text above, pointing at Settings, Models and accounts). Without it, the
  person would read "the model provider could not complete this request (status 400)". Spec: `agents/failures/subscriptionRefusal.spec.ts`
  (a real `ChatAnthropic` and a real OpenAI client through `subscriptionFetch`, stored text), `Messages/Content/__tests__/Error.spec.tsx`.
- **What is never sent or shown.** The prefix is computed in the head and appears only in the `model` field of the HTTP body to the
  proxy: not in a log, a header, a ledger row, a response to the browser or an error. The proxy's client key is `SUBSCRIPTION_PROXY_API_KEY`
  (`secrets.env`), a fixed credential that selects nobody. The proxy lists every account's prefixed models on `GET /v1/models`, so an
  endpoint of a subscription provider must not set `models.fetch`. <!-- external -->
- The head does not compute one: `subscriptionFetch` asks the Settings service at every call, `accountPrefixes({ service, uid, email, model, account })` (`GET <TENANT_SETTINGS_URL>/v1/accounts/route?service=&model=&account=`, `model` the request's unprefixed model, `account` the one the person picked, read from `user.subscriptionAccount` only when it matches the credential-name charset, bearer `TENANT_SETTINGS_API_KEY`, the signed identity `x-vera-identity` of audience `settings` built from the session's id and email exactly as `tenantIdentity.js` signs it), and gets `{ accounts: [{ id, prefix }] }` in the order to try (the account with the most room first). `service` is `claude` or `codex`, from the provider map entry of the model (`service`), never from the request. The request goes with the first prefix; a `429`, `401`, `403` or the proxy's "no account" answer sends the same request again with the next account's prefix (at most eight), and the last answer, scrubbed of its prefix, is the person's. A Settings service that cannot be asked (no address or key) or that gives no account is the one refusal text and nothing is sent; one that is away (nothing listens there, or a 5xx) is asked again for up to 90 seconds, then the chat says that part of Vera is not answering. The route read is the head's own call: `tenantAccounts.js` forwards the browser's `next`, `PUT /:id/access`, `GET /choices[?person=]`, `sign-in/confirm` and the rest (`holders` is gone), never `route`. The error text above is the pool's wording.
- Specs: `packages/api/src/utils/subscriptionPrefix.spec.ts` (the rewrite, the failover, every refusal, the scrubbing, the signed ask),
  `endpoints/anthropic/initialize.spec.ts` (a real `ChatAnthropic` call: the prefixed model, thinking kept, no session user, the
  proxy's refusal), `endpoints/custom/initialize.spec.ts`, `agents/__tests__/run-summarization.test.ts`, `agents/ledger.spec.ts` and
  `packages/data-schemas/src/methods/ledger.spec.ts` (kind `subscription` is plan use, "would have cost", never spend).
