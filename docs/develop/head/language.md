# Language in the head

## The Italian locale review

Not every change in the fork is tenant-specific. `client/src/locales/it/translation.json`
only exists on this fork (upstream manages locales through Locize, not through the repo), so a
real content fix to it has nowhere else to live yet, even though it is true for every tenant
using this fork and not for one deployment. `docs/develop/i18n.md` is the full account; the commits are
`147040a25` (the full review, 609 missing keys filled), `48342c68a` (a shorter label for the
message font size, it clipped at 390px) and `c729874f0` (five values Locize's QA flagged on
import, written the day the review went to Locize as 704 proposals, `docs/develop/i18n.md`, "a) The accepted contribution path: Locize, not a JSON pull request").

The change lives in the fork only because upstream does not have it yet, and it goes the day upstream's own Locize project carries a native Italian review. Nothing marks it: it is an
ordinary commit, and the place a merge of upstream would show a conflict if upstream ever
touched that file.

## The head opens in the tenant's language

The client picked its language from the `lang` cookie, then the stored setting, then the browser's. A tenant whose people all read Italian got an English head for anyone whose browser said English.

- **Server.** `packages/api/src/html/locale.ts` (`injectTenantLocaleBootstrap`) puts
  `defaultLocale` into `window.__LIBRECHAT_CONFIG__`, ahead of the app, from `TENANT_DEFAULT_LOCALE`
  (rendered from `tenant.locale.default` as the head's own resource code, `docs/self-host/tenants.md`), through
  the same bootstrap helper the footer answer uses. Nothing is injected when the variable is empty.
  `api/server/index.js` takes the shell's `lang` attribute in the same order.
- **Client.** `client/src/locales/tenantDefault.ts` reads it; `detectInitialLanguage` in
  `i18n.ts` and the `lang` atom in `store/language.ts` put it after the cookie and the stored choice
  and before `navigator.language`. A person who picked a language keeps it.
- **`supported` is not read by the head.** The default wins over any browser language, so a browser
  language outside `supported` gets the default too; `supported` is the tenant's claim of what its
  text is fit for and is checked at render time against the locales the head ships
  (`src/render/client-locales.mjs`, compared with the fork's `i18n.ts` by a test whenever the
  fork's files are on disk).
- **Tests** (fork): `packages/api/src/html/locale.spec.ts` (injection, absent without a value, not
  stacked, inert against a closing script tag, CSP nonce) and `client/src/locales/tenantDefault.spec.ts`
  (default over browser, cookie and stored choice over default, blank ignored; detector and atom).
- **A merge of upstream must keep** the three edits (`api/server/index.js`, `i18n.ts`, `store/language.ts`): a
  dropped one shows as the browser's language winning again for one of the two paths.

## What the server writes to a person

`personLanguage` (`packages/api/src/utils/personLanguage.ts`) is the one place that says which language a person reads: the order is the page's own (above): the `lang` cookie the language setting writes, else `TENANT_DEFAULT_LOCALE`, else the browser's `Accept-Language`, and English for a language the server has no words in. The approval card, the second reader's line, the push of a paused chat, the model and voice refusals and the sign-in test page use it. The choice is kept by the browser alone, so a run no browser started (a scheduled chat, a connected machine) is written in the installation's language, whatever the person chose on their devices. Node's `fetch` sends `Accept-Language: *`, which counts as no preference.

## Fork server errors: which a person can read

The question: the fork's own routes answer English error strings over HTTP, and a head whose people read Italian must not show them. **Result: no person reads any of these strings, so there is no code to return and no key to add, and this issue shipped no fork patch.**

| Route and string | Who reads it | Why it stays English |
| --- | --- | --- |
| `POST /api/agents/chat/resume` (`resume.ts`, `resume.js`): `Every paused tool call must be decided`, `Invalid tool approval decisions`, `Decision not permitted for one or more tools`, `This decision targets a stale action`, the ask-user answers, the schedule refusals | The browser's approval and ask-user cards, which read **only the HTTP status**: 409 is `com_ui_approval_expired`, anything else is `com_ui_approval_error` (`com_ui_ask_answer_error` on the batched question card) (`ApprovalContext.tsx`, `isExpiredError`). The resume controller's own errors carry an `error` field and no `message`; the shared chat middleware does set a `message` on some refusals, and `postGenerationRequest` puts it in the thrown `Error.message`, but nothing reads `error.message` or `response.data`, only `response.status`. | Observed: a real 400 (`Every paused tool call must be decided`, decisions emptied in the request) showed "Si è verificato un errore durante l'invio della decisione. Riprova."; a real 409 (`This decision targets a stale action`) showed "Questa richiesta è scaduta o è già stata gestita." Neither server string was in the page. |
| `POST /api/tenant/inbox`: `tenant inbox is not configured`, `unauthorized`, `text is required`, `no conversation to post into`, `message not saved`, `internal error` | `librechat-say.mjs` on the host and the two CLI reporters (`packages/cli/lib/report-eval.mjs`, `report-usage.mjs`), all with a bearer token and never a browser; each throws it into a log line or onto the operator's terminal (`inbox refused the message (<status>): ...`). | The reader is the operator, not a person in the head. <!-- historic --> |
| `GET /api/tenant/push/key`, `POST /api/tenant/push/subscribe`, `POST /api/tenant/presence` (and `DELETE /api/tenant/push/subscribe`, which nothing in the head calls): `push is not configured`, `endpoint and keys.p256dh/keys.auth are required`, `deviceId and active are required`, `internal error` | `useTenantInbox.ts`: the key answer is read as `ok` or not, the subscribe answer is not read, the presence call is `.catch(() => undefined)`. | No toast, no text: the client never shows the body. |

The guard is the shape, not a test: a route that later puts a server string in front of a person (a toast, a card) returns a code and the client maps it to a key in `en` and `it` (`docs/develop/i18n.md`, the parity check holds the two sets together), the way `useSteering` already maps `response.data.code`.

## Welcome, footer and voices in the reader's language

A tenant that gives its welcome, footer and voices in two languages still showed all of them in its default one: the head serves one string for each (`interface.customWelcome`, `CUSTOM_FOOTER`, a model spec's label and description, an agent's name and description) and nothing server side knows who is asking.

- **Server.** `packages/api/src/tenant/texts.ts` parses `TENANT_TEXTS` (rendered by `render-env.mjs` from the
  tenant's translated fields, `docs/self-host/tenants.md`): JSON of the default language's code and, per translated field,
  `language code -> text` (`welcome`, `footer`, `voices.<id>.label` and `.description`, a voice keyed by its id,
  which is the model spec's `name`). A zod schema accepts only language codes as keys and strings as texts, the
  size is capped at 64 KiB (the renderer refuses the same bound, since Linux refuses a 128 KiB environment string),
  the variable is read once at boot so a malformed one is logged at startup, and anything unset, empty, malformed or empty of texts is ignored with a log line, so the head
  then behaves as it always did. `routes/config.js` puts the result in the authenticated `/api/config` as
  `tenantTexts` (never in the unauthenticated answer, which carries no custom footer), and `buildSharedLinkStartupPayload`
  puts the footer map alone into a shared link's startup config, since that page shows a footer and nothing else.
- **Client.** `client/src/utils/tenantTexts.ts` picks. The reader's language is `store.lang`, the one the head
  already resolved for the interface (`lang` cookie, stored choice, `TENANT_DEFAULT_LOCALE`; the browser's only when the person picked Automatic,
  `docs/develop/i18n.md`). `useGetStartupConfig` is a `select` over the cached answer: the welcome, the footer and each
  spec's label and description, so a change of language re-reads the text with no second request and every
  consumer (picker, landing, mention list, favourites) reads one answer. `useListAgentsQuery` and
  `useGetAgentByIdQuery` lay a voice's name and description over the agent record, matched to its spec by
  `preset.agent_id`, because the author of a message, the landing and the schedule list read the agent, not the
  spec; the two cannot disagree. The expanded record (`useGetExpandedAgentByIdQuery`, what the builder edits and
  saves) is not overlaid, so a save never writes a translation back, and the builder's own basic read (`AgentPanel`) passes
  `{ localize: false }` for the same reason, and nothing here touches `instructions`: what
  the model is told does not depend on the reader.
- **The head's own text stays for the default language.** The client replaces a text only when the reader's
  language is another one the tenant gave, so an agent renamed in the builder or a welcome changed through a role
  override is not overwritten for the people who read the default language. A language the map lacks reads the
  head's text as well.
- **A tag maps to a map key** by the key itself, then its primary subtag (`en-US` reads `en`), and a bare `pt` or
  `zh` and the `zh-CN`, `zh-TW` family read the variant the head loads for them (`pt-PT`, `zh-Hans`, `zh-Hant`);
  `auto` is the browser's language, as the language setting reads it. `tenantTexts.spec.ts` checks it against
  `normalizeLocale` for every language the head ships and these aliases. It does not import `~/locales/i18n` (loading it starts
  i18next, which several data-hook specs mock out).
- **Why the client picks and not the config route.** The `lang` cookie is written only when a person changes
  language, the stored choice is in localStorage where a server cannot read it, and a route that answered per
  language would need the config query keyed by language to refetch on a switch.
- **Tests** (fork): `packages/api/src/tenant/texts.spec.ts` (every field, the apostrophe escape, every malformed
  shape, the size cap, the footer-only view), `config.spec.js` (carried, absent for one language, absent for an
  anonymous caller), `shared-links/config.test.ts`, `client/src/utils/tenantTexts.spec.ts` and
  `client/src/data-provider/__tests__/tenantTexts.test.tsx` (a real query client: English, Italian, a language the
  tenant lacks, a switch without a fetch, a caller's own `select`, one-language identity, the agent hooks).
  `Agents/__tests__/queries.test.ts` and `useAgentsMap.spec.tsx` now render inside a `RecoilRoot`, which the
  app always has.
- `lang=it` the Italian; no cookie with `navigator.language` en-US the default (Italian); `lang=de` the default text under a German interface; a switch in Settings re-reads the text with no `/api/config` or `/api/agents` request; the stored agent's `name`, `description` and `instructions` are identical for `lang=it` and `lang=en`. A one-language tenant: both fixtures render the same 31 and 27 files as `main`, and `/api/config` on this image equals `main`'s, byte for byte, once the build stamp and the agent ids two databases mint are normalised.
- **Not covered.** Push notification text, a scheduled chat's title and a voice's own writing are not translated.
  The unauthenticated `/api/config` has no `customFooter` and no `tenantTexts`, so the login page is unchanged. The
  marketplace is off for these tenants (`interface.marketplace.use: false`) and its listing is not overlaid; the
  favourites list reads the overlaid agent list and falls back to an unlocalized single fetch only for an agent the
  person cannot list.
  A script or region the tenant did not list (`zh-Hant` against `zh-Hans`) reads the default language.
- **A merge of upstream must keep** the `tenantTexts` field of `TStartupConfig` and `TSharedLinkStartupConfig`
  (`packages/data-provider/src/config.ts`), the `getTenantTexts` read in `routes/config.js`, the `select` in
  `useGetStartupConfig`, `useGetSharedStartupConfig`, `useListAgentsQuery` and `useGetAgentByIdQuery`: a dropped
  one shows as one surface staying in the default language while the others change.

## The walk-through's wording, content and a11y fixes

Product patches, all small; a merge of upstream must keep them.

- `ui/Collapse` and `SkillsSection` already did.
- **One memory.** `hooks/Nav/useSideNavLinks.ts` no longer builds the `memories` panel (LibreChat's own, with its "use memory" toggle); `SidePanel/Memories`
  stays in the tree for upstream merges. The memory is Hindsight's `/memory` page.
- **Observation that repeats its fact.** `services/memoryBrowser.js` `restatesItsSource`: an observation whose text (case and white space folded) equals a
  source fact it was built from is not returned; only a source that could be read proves it. The counts above the list are Hindsight's and still include it.
- **Models "Given to".** An offered model no role holds says "Administrators only, for now" (neutral note, `emptyNote`), never "Nobody yet" with a warning:
  an administrator may pick every model.
- **Schedules.** `useClockFormat` reads the app's language when it differs from the browser's (`clockLocale`): an Italian screen on an en-US browser is 24-hour.
  A plain cron expression (`plainCadenceOfCron`) is summarised in words; the voice, not the agent, in the form's words; a new schedule starts in
  `startupConfig.defaultTimezone` (`locale.timezone`, `TENANT_TIMEZONE`) else the browser's. Every voice is also told the date and time (`agents/currentDateTime.ts`) in that zone, else the request's, else UTC: in a chat each of the person's messages starts, in the model's copy alone, with the time it was sent, and a subagent run (or an API call) reads one line in its instructions. A scheduled run's conversation is titled with the schedule's name
  (`metadata.scheduleName` in the fire envelope, `req._scheduleTitle` from the verified trigger, used by `Endpoints/agents/title.js` instead of a model call) and
  its header names the voice it ran on (`getDisplayValue` reads the spec whose `preset.agent_id` is the agent when the picker has no agents endpoint).
- **Model chip label.** `/api/config` carries `modelLabels` (`{ endpoint: { modelId: label } }`, the whole catalog, names only); `resolveVoiceModel` falls
  back to it, so a voice's model the role may not pick reads "Sonnet 5.5", not the id. Where the voice is on a plan the person has no
  account for, the chip names the model that will answer (`answeringModel`: the chat's `autoModel`, else `/api/config`'s `voiceModels`).
- **Voices a person may not use are not named.** `tenantVoices.js` `withoutHiddenVoices`: a voice description that names other voices (a voice description such as "calls the client voices...") loses the ones the role cannot use, in `modelSpecs` and in `tenantTexts` (`filterTenantTexts`, which also drops those voices' texts);
  `localizeAgent` reads the spec's description, so the landing shows the cut text and not the agent record's.
- **Team skill form.** The Tab hint is drawn only where a fine pointer exists (`[@media(pointer:fine)]`); the "Use when" hint is Italian prose around the one
  English marker the lint requires.
