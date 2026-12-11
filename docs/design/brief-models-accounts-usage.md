# Brief: one Settings area for providers, accounts, models, coding agents, limits and spend (LOR-725, folding LOR-699)

Drafted 2026-10-26 for LOR-725, before any markup. The owner chose option A, one page of four tables, on 2026-10-26 (an option sheet of
two, `assistant-models-area` in the Artifacts page); it is built, and `DECISIONS.md` has what was built and where it differs from this brief. The taste axes in the
owner's taste profile apply and are not repeated; `brief-settings-area.md` (no drop-downs, dense forms, step dialogs, staged
edits) and `brief.md` apply as written. Lines marked *inferred* were filled from the repo and the profile; the rest were asked
(the owner, 2026-10-23: "too complicated", Models, Account and Usage into one).

```
Subject      Everything Vera spends or could spend, in one place: the providers it speaks to, the plan accounts and keys
             behind them, the models they offer, the coding agents on the box, who is given each, how close each is to its
             limit and what it cost. Settings, one area, replacing Models, Accounts and Usage. (inferred)
Audience     an administrator who is not technical: the owner of a one-person installation, or the person a team trusts.
             They know "connect my Claude plan" and "give Marta the cheaper model"; they do not know what a provider kind,
             a prefix or a window id is. A person who is not an administrator never sees this area; they keep their own
             accounts and "My usage" in their Account settings, drawn from the same rows scoped to them.
The job      Three things, in this order of frequency: add an account, a key or a provider in one short flow and see it
             work; give accounts, models and coding agents to people and say which model each voice starts on; answer
             "is something about to run out, and what did it cost" without opening a second screen.
Palette      No new value. The head's tokens: `surface-primary` page, `surface-secondary` a block on it, `surface-tertiary`
             a bar's track and a selected chip, `border-light` hairlines and `border-medium` the strong rule under a table
             header, `text-primary` / `text-secondary`. Hue only on a state, always pale surface plus saturated text
             (`status-success`, `status-warning`, `status-error`, `status-info`, `status-neutral` and their `-subtle`).
             The primary button is the head's neutral default button; Save and any "yes" are `surface-submit`; Remove and "No"
             are outlined `text-destructive` (the 2026-10-14 rule). A provider's mark is the existing `ServiceMark`; no
             `--provider-*` brand colour is used for text or for state. No raw hex, no new accent.
Type         Inter (the head's `--theme-font-family`), nothing else, no monospace. Row title `text-sm` semibold, second line
             `text-xs` `text-secondary`, table header `text-xs` semibold `text-secondary`. Every figure is `tabular-nums`
             and right-aligned in its column; a figure that is the point of its table (a total) goes up one existing step.
Density      Airy in reading, dense in entry (profile). A table row is two lines and about 68px on a desktop (the height of
             the Settings rows that exist: Skills, Connectors); a field in a dialog or a "given to" panel is compact, 44px
             controls as the Settings brief requires. Phone: a table is one column of cards, a card is the row's two lines
             plus its chips, never a horizontal scroll.
Signature    The **Given to** column: the same chip list (roles, then people, "Nobody yet" in amber when empty, "Everyone"
             when nothing narrows it), edited in the same panel, on an account, on a model and on a coding agent. The
             admin learns it once and the three cards of LOR-722, LOR-723 and LOR-730 are one gesture. The second memorable
             element is the strip at the top: one worst-of line ("2 things need you") naming what set it, never one
             indicator per provider.
States       In scope, each drawn: loading (skeleton shaped like the tables, one line in words after one second, the shared
             `Loading`), per-table error with a retry (a failing proxy never blanks the model list), the proxy off and the
             proxy down (the callouts that exist), guided empty (one sentence, one button: "Connect a plan or add a key"),
             an account that is ok / near its limit / at it / expired / disabled / given to nobody, a model that is
             offered / off / new / retired (and still used by a voice), a coding agent that is ready / installed but not
             signed in / not installed, a repeated sign-in to an account already connected, a conflict on save ("someone
             changed the settings, reload"), denied (an administrator without `credentials.write` sees the add flow
             disabled with its sentence), long content (a 40-character email, 30 models, a model name 20% longer in Italian).
Constraints  Every string a locale key, `en` and `it` identical (`com_tenant_settings_*`); Italian runs about 20% longer, so
             a chip wraps and a row grows instead of cropping. No drop-down anywhere: a value from a known set is a
             segmented control, a card or a tick list. Light and dark from tokens only; motion behind `motion-safe`,
             120ms ease on state changes. A state is colour, icon and words, never one alone. 390px: one column, 44px
             controls, axe 0 violations in both themes. Edits that are not a sign-in or a key are staged and reviewed in
             the foot bar like every other area; a sign-in and a key are made at once (they are not staged today). Old
             addresses keep working: `?area=models`, `?area=accounts` and `?area=usage` (the alert push opens
             `/settings?area=usage`, `docs/usage.md`) all open this area, the last two scrolled to their part.
Non-goals    Not the account pool's rules (which accounts a turn may use: LOR-722), the catalog's rules or how a new
             model is found (LOR-723, LOR-726), which agent a person may pick in the chat (LOR-730), the chat's own cost
             and account chip (LOR-724): this area configures and shows them, and none of them is built here. No
             pricing editor (the ledger keeps its table). No new area for a person: their own accounts and usage stay in
             their Account settings. Nothing is ever stopped by a limit (LOR-440 stands). No per-person budget editor.
```

## What exists today (read from the tree on main, 5f3b86249)

- Three Settings areas that overlap: **Models** (`areas/Models.tsx`: provider rows with test and key, the default model per
  voice and per use, "Who may pick what" per role), **Accounts** (`areas/Accounts.tsx`, only with the subscription proxy:
  plan accounts, each with its 5-hour and weekly bars) and **Usage** (`areas/Usage.tsx`: the same bars again for every
  reading, the ledger grouped by person, voice, model, provider, project, conversation or day, the alert thresholds).
- **A window is drawn twice and read from two sources.** `AccountRow` draws `LimitBar` from the account list the proxy answers
  live; `UsageWindows` draws the same `LimitBar` from the budget guard's last reading (`usage-windows.json`, every ten
  minutes, `docs/usage.md`). The two can disagree for ten minutes on the same account.
- **Adding an account is a four-step dialog** (`accounts/AddAccountDialog.tsx`: which plan, open the sign-in page, paste the
  address it ends on, wait for the answer) that lives in another area than the provider it feeds; adding a provider is
  another four-step dialog (`models/AddProviderDialog.tsx`: kind, details, models, test and summary).
- A person has the same rows in their own Account settings (`Nav/SettingsTabs/Account/PlanAccounts.tsx` and `MyUsage.tsx`
  render `AccountsPanel`, `UsageWindows` and `UsagePanel`, scoped to them). Those components are the ones this area reuses.
- Nothing shows the coding agents the box has: `dispatch.harnesses` and `defaultHarness` are two lines of `tenant.yaml`.

## One rule that ends the duplication

**A measurement has one home; anywhere else shows the state it implies and a way to the home.** A measurement is a percentage
of a window, a time to reset, a cost, a token count. The state is colour, icon and words ("Near its weekly limit"). A count of
things (three models, two accounts) is not a measurement and may repeat.

| Figure | Its one home | Elsewhere it is |
| --- | --- | --- |
| Window used and reset time of an account, or of an API allowance | that account's (or key's) row | the strip names the account and the state, never the percentage |
| Cost and tokens, for any grouping | the spend ledger | a row says nothing about cost; the person's "My usage" is the same ledger scoped to them |
| A conversation's cost | the ledger grouped by conversation, with its parts (the head's turns, each agent) | the chat's own total (LOR-724) is the same computation, proved equal by one shared function and a test, not a second figure |
| Which model a voice or a use starts on | the model's own panel ("Make it the default for"), stored where it is today (`voices[].model`, `routing.*`) | the "Default for" column of the catalog is read from it, never typed twice |
| Which models a role may pick | the catalog's "Given to" | the role card in People and roles says "Models: set in Models" and links; it holds no second list |
| One source for windows | the account list the proxy answers; the guard keeps the omp credential's and the allowance's readings | `UsageWindows` as an area disappears; the guard still sends the alerts |

## The add flow, the same in both options

One button, **Add**, always visible at the top of the area, opens one dialog of at most three steps (the Settings brief's step
dialog: progress bar, "Step 2 of 3", Back and Next, the last step says in words what will change).

1. **What do you connect?** Cards, never a drop-down: Claude plan, ChatGPT plan, then keys (Anthropic, OpenAI, Google Gemini,
   Amazon Bedrock, Google Cloud Vertex AI, another service). A plan can be added again (several accounts are the point); a key
   kind already there says "Already added".
2. **Sign in or paste the key.** A plan: "1. Open the sign-in page", "2. Paste the address it ends on", both on the one step,
   the field validated as today (`redirectProblem`). A key: a name, the address or region where the kind needs one, the key
   in a password field, a **Test**. A plan for which no provider exists yet creates the provider in the same change; the
   administrator never meets the word "provider" for a plan.
3. **Done.** What was found, in words ("Claude plan, ada@example.com, works", "6 models found, off until you turn them
   on"), and **Give it to**: the Given-to panel, here, so connecting and giving is one flow. Default: nobody (a person given
   nothing is the safe state, drawn amber until they are chosen). A repeated sign-in to an account that is already connected
   replaces this step with the question of LOR-722: "This account is already here, given to Ada. Keep it as it is, or give
   it to Luca instead?" with two buttons that name the action. Whether the first is the only answer (refuse) or the second
   exists (ask to move) is the owner's call on LOR-722; the step is drawn so that dropping the second button changes nothing else.

Today a plan takes four steps and two dialogs in two areas; this takes three steps in one.

## What this area hosts from the parallel cards

| Card | What it puts in the area | Where | Rows and states it needs |
| --- | --- | --- | --- |
| LOR-722 pool | accounts given to one or more people, several per person; the move question above | the Given-to column of an account, and step 3 | account given to nobody (amber), to several, taken away (the next turn stops using it: the row says so in words) |
| LOR-723 catalog | one catalog of every model of every provider and account; enable, give to roles or people, voice default | the model table | offered / off, "Given to", "Default for" |
| LOR-726 refresh | new and retired models, "Refresh now", when it last ran | the model table's header line and two states | **New** (info, icon plus word, off until enabled, a filter chip "New"), **Retired** (warning, "still used by Titles: choose another" with the model panel's default control) |
| LOR-730 agents | the agents the box actually has: installed, signed in, enabled per role or person, a default | the coding-agent table, the same Given-to column and a "Default" marker | ready / installed, not signed in / not installed; "signed in" is read from the box, never from our record of having asked (profile) |
| LOR-724 cost | a conversation's total equal to the chat's, agents included, each part real spend or "would have cost" | the ledger grouped by conversation, a row opens in place into its parts | a part with no reported cost says "the agent reported none", never zero |
| LOR-699 (folded) | the provider's state, key, test call, default per voice and use, who may pick | the account-and-key table (key, test), the model panel (defaults, who) | all of its existing rules stay: a key is typed once and never rendered back; a model a voice uses cannot be removed |

## The two structures drawn

The option sheet draws the same content in two shapes. Both hold the same signature, rule and add flow; they differ in what the
administrator navigates by.

- **A. One page, four tables.** The area is one page: the worst-of strip, an Add button, anchor chips (Accounts, Models,
  Agents, Spend; jumps, not tabs), then four gridded tables, each a list of one kind of thing across every provider. A provider
  is a column, not a level. Optimises: the catalog is one catalog, as LOR-723 words it; "who gets what" reads down one
  column; two navigation levels on a phone (Settings list, then the area). Costs: the page is long (about four screens on a
  desktop), and everything about one provider (its account, its models, its limit) is in three places that share a name.
- **B. Provider cards that open.** The area is a list of cards: Claude plan, ChatGPT plan, each key, Coding agents, then
  Spend. A card says its state in one line and opens in place to its accounts, its models and who has them; Spend is the last
  card and the only ledger. Optimises: everything about one provider together, and a first view of four short lines.
  Costs: the catalog is split by provider (a search field filters across cards), "who has this model" needs the right card
  open, and on a phone an open card is a page of its own, three levels deep.

Recommended: **A**. The three new cards are all "give a list of things to people", and A makes that one column; B's cards
repeat it inside each provider. A keeps the owner's gridded ledger for "who has what" and has one navigation level fewer on a
phone, where the owner is most of the time. Recorded in `DECISIONS.md` once the owner answers.

## Built from what exists (for the implementer, after approval)

New files go under `components/TenantSettings/`: the area is `areas/Models.tsx`, which absorbs `areas/Accounts.tsx` and
`areas/Usage.tsx`; both are deleted, as are their entries in `SettingsView.tsx` (`accounts` and `usage` become aliases of
`models`). Reuse `AccountsPanel`'s rows, `LimitBar`, `UsagePanel`, `ProviderRow`, `ProviderEditor`, `KindCards`, `ServiceMark`,
`StepDialog` and the Choices controls; the person's Account settings keep rendering the same components. The Given-to panel
is one new component under `ui` or a folder of its own, used three times. Locale keys for every string in both catalogs.
Tests only for consumer-visible behaviour: a figure drawn in one place, the alias URLs, the repeated sign-in question, a
member seeing none of it.

## Not here

The account pool's routing and the catalog's rules (their own cards), automatic model discovery (LOR-726), the chat's chip
and agent cards (LOR-724, LOR-730), editing prices, a per-person budget, Gemini or Copilot plans, adding a new kind of coding
agent, and the member's own Account settings beyond reading the same components.

## Decision

Option A, chosen by the owner on 2026-10-26 and built under LOR-725. `docs/design/DECISIONS.md`, the row of 2026-10-26 "Briefs for the merged Models,
accounts and usage area", records what was built; it follows this brief with these differences: a conversation's spend row says its agents' share in its
cost cell and does not open into a line per agent (the ledger answers them as one sum), a plan provider with accounts is not edited or removed from the page
(its row appears for that once its accounts are disconnected), and a new account starts given to nobody by putting the signer out of its holders unless they
tick themselves.
