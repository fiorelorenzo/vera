# Usage: the spend ledger, the Usage API and the limit windows (LOR-704, LOR-705, LOR-706)

What was spent, by whom, on what. One place holds it: the fork's own `transactions` collection (the ledger), written by the
fork on every model call and by the head for every coding-agent run. Nothing else keeps a second count: the head's Usage
area (a later card) and the API below all read that collection.

## The ledger

`transactions.enabled` is rendered `true` in every tenant's `librechat.yaml` (`render-librechat.mjs`), balance or not: the
ledger is not a side effect of the spend cap (`tenant.spend`). A prompt row and a completion row per model call, as before,
priced by the fork's own table (`getMultiplier`, with the model's `endpoints` price override where a provider sets one).
A prompt row that used the prompt cache keeps `inputTokens`, `writeTokens` and `readTokens` apart. Every amount is stored
negative (a spend subtracts from a balance); `tokenValue` is in credits, and one US dollar is 1,000,000 credits.

Each row now says what it was for (all five are `null` when unknown, never a guess):

| Field | What it holds | Where it comes from |
| --- | --- | --- |
| `agentId` | the voice (agent) that ran the turn; a subagent's rows carry the voice that started it | the turn's agent |
| `projectId` | the conversation's `chatProjectId` | the request |
| `providerId`, `providerKind` | the provider that served the row's own model: `anthropic`, `openai`, `google`, `bedrock`, `vertex`, `openai-compatible`, `subscription`, or `coding-agent` | `TENANT_MODEL_PROVIDERS` (below) |
| `runId` | a coding-agent run's identifier; `null` on a chat turn | the dispatch run |

The provider is resolved per row from the row's own endpoint and model, so a subagent or a summarisation call on another
model is tagged with its own provider, not its parent's, and one model id served by two providers (an OpenAI key and a
ChatGPT plan, both on `gpt-5`) resolves to the right one. `TENANT_MODEL_PROVIDERS` is a JSON map rendered into the head's
`librechat.env`: `{ "<endpoint>": { "<model id>": { "providerId": "...", "providerKind": "..." } } }`, where `<endpoint>` is
the agent's `provider` as the head records it (`anthropic`, `openAI`, `google`, `bedrock`, or a custom endpoint's name). The
lookup is by (endpoint, model): a chat turn's endpoint is its voice's, a subagent's is the `provider` of its own call. Only
when the endpoint is unknown (none given, or one the map does not have) is every endpoint scanned for the model; an endpoint
the map has that does not list the model gives `null`. A model the map does not list, a missing variable and a malformed
one all give `null` (the rows are still written). A coding-agent run's record names no endpoint, so its model is found by
that scan.

Indexes (`packages/data-schemas/src/schema/transaction.ts`): by period and person, by voice and period, by project and
period, and a unique partial index on `(runId, tokenType, context, tenantId)` for rows that carry a `runId`. The fork builds
them at start (`MONGO_AUTO_INDEX` unset); an existing database gets them on the first start after the upgrade.

### Coding-agent runs

A dispatched run enters the ledger once its record carries `usage` (the agent sets it the moment it ends, even while an issue
run's `state` stays `running` until its PR merges). The head learns of it when the person's run list is read
(`GET /api/tenant/runs`, `services/tenantRunLedger.js`): every ended run with `usage` and no rows yet is written, owned by the
person whose list it is, with `context: 'coding-agent'`, `runId` = the run's identifier, the run's `conversationId` and the
conversation's project. While any of that person's runs is still live the list is read again every 30 seconds
(`TENANT_RUN_LEDGER_WATCH_MS`), so the rows land even if the tab that started the run was closed. A run that ended while the
head was down is written the next time its person's list is read; a run dismissed before the head ever read its usage is not
written (the list is the head's only view of runs).

Pricing: the fork's own table prices the prompt and completion side by model. When the agent reported `costUsd` it is the
truth: the rows are scaled so their credits sum to it, split as the table prices the two sides (by token share when the
table has no price). The provider is the registry's when the run's model is listed in `TENANT_MODEL_PROVIDERS`, otherwise
`providerKind: 'coding-agent'` with the harness (`omp`, `claude-code`...) as `providerId`. No balance is touched.

Idempotent: the unique index makes a second write of the same run a duplicate key, which the writer counts as "already
there". A restart, two devices or two heads never write a run twice.

## `GET /api/tenant/usage`

```
GET /api/tenant/usage?from=2026-10-01&to=2026-10-31&groupBy=provider&scope=all
```

| Query | Meaning |
| --- | --- |
| `from`, `to` | ISO date or datetime. `from` is inclusive; a datetime `to` is exclusive; a date-only `to` names a whole day and includes it. Default: the last 30 days. `400` when `from >= to` or either is not a date. |
| `groupBy` | `person`, `voice`, `model`, `provider`, `project`, `conversation` or `day` (UTC, `YYYY-MM-DD`). Default `day`. |
| `scope` | `own` (default) or `all`. See below. |

Every group and the totals also carry `agentCostUsd` and `agentSubscriptionCostUsd` (LOR-724): the part of `costUsd` that coding agents
spent (rows with a `runId`; a chat turn has none), and the part of that a plan covered. The rest is the head's own turns, so
`costUsd - agentCostUsd` is what the conversation's turns cost and `agentCostUsd - agentSubscriptionCostUsd` is what the agents were
really charged on an API key. The composer chip's total and a `groupBy=conversation` row are the same number (below).

Whose rows. The person is the verified session, never a value taken from the query. Everyone gets their own rows. An
administrator (the owner, a member of the `admin` role in `access.roles`) who sends `scope=all` gets everyone's. Anyone
else who sends `scope=all` is not refused: they get their own rows and the answer's `scope` says `own`. With no readable
`TENANT_ACCESS` nobody is an administrator.

```json
{
  "from": "2026-10-01T00:00:00.000Z", "to": "2026-11-01T00:00:00.000Z",
  "groupBy": "provider", "scope": "all", "currency": "USD",
  "groups": [
    {
      "key": "plan", "label": "…",
      "tokens": { "input": 500, "output": 100, "cacheRead": 0, "cacheWrite": 0 },
      "costUsd": 0.0007, "subscriptionCostUsd": 0.0007, "billableCostUsd": 0,
      "subscription": true, "rows": 2
    }
  ],
  "totals": { "tokens": { … }, "costUsd": 0.01105, "subscriptionCostUsd": 0.0012, "billableCostUsd": 0.00985, "subscription": false, "rows": 8 }
}
```

- `tokens.input` is the prompt without what the cache served or stored; `cacheRead` and `cacheWrite` are those two. A
  model call is a prompt row and a completion row, so `rows` counts rows, not calls. Credit rows (a balance refill) never count.
- `key` is a user id, an agent id, a model, a provider id, a project id, a conversation id or a day; `null` for rows the
  tag does not apply to (a coding-agent run has no voice). `label` is the person's name (`person`) or the voice's name
  (`voice`) when known; the other groupings carry no label, so an administrator never reads another person's conversation
  titles or project names here.
- Groups are sorted by cost, biggest first; `day` runs oldest first. Totals cover every group.
- `subscription: true` marks a group whose rows are all of a `subscription` provider: a plan the person
  already pays for (a `subscription` row is a turn on the person's own Claude or ChatGPT account, `docs/servers/subscription-proxy.md`), so `costUsd` is what the same tokens **would have cost** on an API key and the screen says so.
  `subscriptionCostUsd` is that share of `costUsd` in any group, and `billableCostUsd` is the rest, what a pay-per-use key was
  charged. A group that mixes both has `subscription: false` and both amounts.
- Money is rounded to the micro-dollar.

Failures: `400` `{ code: "invalid", reason }`, `401` for a session without a person, `500` `{ code: "unavailable" }` when the
database could not be read (never an empty answer in its place).

## `GET /api/tenant/usage/conversation/:conversationId`

One conversation's cost, over all time, for the signed-in person only (LOR-724): the same aggregation as `groupBy=conversation` above
(`aggregateUsage` with a `conversationId`, the same `shape()`), so the composer's total and the Spend table's row for that conversation
cannot disagree. The answer is that group (`costUsd`, `subscriptionCostUsd`, `billableCostUsd`, `agentCostUsd`,
`agentSubscriptionCostUsd`, `tokens`, `rows`, `subscription`) plus `conversationId` and `currency`; a conversation with no spend answers
zeros, not an error. `400` for an id that is not a UUID, `401` without a person, `500 { code: "unavailable" }` when the ledger cannot be read.
Where dispatch exists (`TENANT_DISPATCH_ENABLED`) the route first writes the ledger rows of this conversation's ended agents (the writer of
"Coding-agent runs" above), so an agent that has just ended is in the answer; a dispatch that cannot be reached is logged and the ledger is
read as it stands.

The ledger holds an agent only once it ended. The composer chip adds the agents still running by what their run reports so far
(`liveUsage`, `docs/servers/dispatch.md`) and shows that part apart ("running now"): it is neither spent nor plan until the agent ends,
when its rows replace it. The chip therefore equals the Spend table's conversation figure whenever no agent is running.

## What is not in the ledger

- A row written before this change has no tags (`null` for all five); it is never rewritten, and the API reads it as what
  it can be told from its own data, at aggregation time, on every request:
  - **Provider.** A row with no `providerKind` takes the provider that `TENANT_MODEL_PROVIDERS` lists for its `model`, found by
    scanning every endpoint (the first endpoint that lists the model wins, as in the lookup above). That decides the
    subscription flag (an untagged row of a `subscription` model is "would have cost", not "spent") and
    the `provider` grouping key (its `providerId`). A row whose model no provider lists stays billed and under key `null`.
    A row that has a `providerKind` is never reinterpreted. The route builds the map with `modelProviderIndex()`
    (`packages/api/src/agents/ledger.ts`) and passes it to `aggregateUsage` as `modelProviders`; without it untagged rows
    stay unknown. A model that moves to another provider later also moves its old rows, since nothing is stored.
  - **Legacy provider.** Before LOR-698 Vera rendered one chat endpoint, LibreChat's `anthropic`. An untagged row whose
    model no provider lists (a model id the tenant has since replaced) takes the provider that renders to that endpoint
    today, as a fallback after the model lookup (`legacyChatProvider()`, passed as `legacyProvider`). A tagged row is never
    re-attributed.
  - **Coding-agent rows** (`providerKind: 'coding-agent'`) run on the agent CLI's own sign-in (Claude Code, Codex, or omp where installed:
    its own account): a subscription, "would have cost", unless their model maps to an api-key provider (`anthropic`, `openai`,
    `google`, `openai-compatible`, `bedrock`, `vertex`) in the map.
  - **Voice.** Grouping by `voice`, a row with no `agentId` takes the `agent_id` of its conversation, joined by
    `conversationId` and the same person. The join stays cheap: rows are first folded per (conversation, person) and only
    those groups are looked up, once per distinct conversation of the period, through the conversations' unique index
    (`conversationId` is its first key). A conversation that is gone, belongs to another person or has no `agent_id` leaves
    the row under `null`. No other grouping reads conversations.
  - Everything else (person, model, project, conversation, day) was already readable from the row and is unchanged; a
    row has no project unless it was tagged, so old rows stay under `null` for `project`.
- Spend that is not a model call (a tool's own fee, a subscription's flat price) has no row.
- The assistants (`api/server/services/Threads`) and the Assistants API paths keep their old, untagged rows.

## Limit windows (LOR-706)

The guard (`src/services/budget-guard/budget-guard.mjs`, every 10 minutes)
reads every provider and gives each reading one shape (`src/providers/usage-windows.mjs`):

```json
{ "providerId": "chatgpt", "kind": "subscription", "who": "ada@example.com", "userId": "6aa2...",
  "accountId": "codex-ada@example.com.json", "accountLabel": "ada@example.com", "service": "codex",
  "limits": [{ "id": "5h", "usedFraction": 0.42, "resetsAt": "2026-10-22T18:00:00.000Z" }] }
```

| Kind | Where it is read | One reading per | Limits |
| --- | --- | --- | --- |
| `subscription` | every account of the subscription proxy (`createProxyClient().windows()`: the proxy asks Anthropic's `oauth/usage` or ChatGPT's `wham/usage` with the account's own token, so none is read or logged here) | account (a person with two accounts has two readings; `who` and `userId` are the owner's, from the account's note) | `5h` and `7d` of that account, with their reset time. `providerId` is the first `subscription` provider of the account's service, else the service's name (`claude`, `codex`). An account nobody owns is not measured; one that cannot be read is logged `unmeasured` and left out |
| `api-key` (`providerId: "spend"`) | `spend.perUser` against the ledger: what pay-per-use providers billed that person this interval | person who spent | `budget`: `refill` credits (a million to the dollar) over `interval`; the interval is anchored at the epoch (calendar months for `months`), `resetsAt` is its end |

`usedFraction` is clamped to 0..1. A source that cannot be read is logged `unmeasured` and its readings are left out, never a zero.

**Alerts.** `spend.alerts` (default 80% and 95%, `docs/tenants.md`) are compared with every limit. One push per window per threshold goes to
the devices of whoever the reading is about (`pushToEveryDevice`, the path the escalation cards use): an account's alert to its **owner** alone
(the text names the account, `Claude plan (ada@example.com) is at 80% of its 5-hour window`), the shared omp credential's and the allowance's to
every administrator, titled with the persona, opening
`/settings?area=usage`. A reading that crosses two thresholds at once sends one alert, for the higher, and remembers both. What was sent is
kept in `alerts.json` beside the guard's log (`~/.local/state/assistant-budget/`), keyed by provider, person, account and window; a window is the
reset time rounded to five minutes, and one with no reset time begins again when use falls under the lowest threshold. A push that fails is
not remembered and is tried on the next run. Nothing is ever stopped (LOR-440).

**To the head.** Each run leaves `{ at, alerts, readings }` in `usage-windows.json` in the push directory the head mounts
(`ASSISTANT_PUSH_STATE`, `TENANT_PUSH_DIR` in the container). The ledger side of the budget needs the head's database: `mongoUri()`
(`ASSISTANT_MONGO_URI`, `MONGO_PASSWORD_FILE`, else the devbox's loopback address).

### `GET /api/tenant/usage/windows`

```
GET /api/tenant/usage/windows?scope=all
-> { "at": "2026-10-22T10:00:00.000Z", "alerts": [0.8, 0.95], "scope": "all", "readings": [ ... ] }
```

An administrator who sends `scope=all` gets every reading; anyone else gets the readings whose `userId` is theirs (their accounts and their
allowance), never the shared omp credential's or another person's, and `scope` says `own`. `400` for another `scope`. Before the guard has
run, `readings` is empty and `at` is `null`.

## The composer's account and cost chip (LOR-724)

Beside the model chip (`components/Chat/Input/SpendChip/`): the plan account the next turn spends, its windows drawn as concentric
rings (the weekly window outside, the 5-hour window inside, one ring for an account with one window; each ring is filled to its used share in
its own state's colour, the thresholds being the installation's alerts, the guard's `alerts`), the tightest window's percentage beside the
rings only in warning or error ("83%"), and the conversation's total as an amount alone. The chip's accessible name and tooltip say every
window in words ("Weekly window: 61% used, Within limits"). The chips of the row (model, usage and cost, coding agent) are 28px high
(`composerChipClasses`), with the hit area extended past 44px under 768px. A tap opens the details: the account and every window as the account row's bars, and a table of "chat turns" and
"agents", each as **Spent (API key)** and **Would have cost (plan)**, with a total row. The account is the pool's own pick
(`GET /api/tenant/accounts/next?service=claude|codex`, `docs/servers/subscription-proxy.md`); a model on an API key or the shared
credential has no account to name and the chip shows the cost alone, and a chat with no spend and no account shows no chip. Each agent
card shows its agent's cost: live while it runs (`liveUsage.costUsd`), final once it ended (`usage.costUsd`), and "The agent reported no
cost" (never a zero) when it reports none; the transcript's end strip says "Not reported" for the same case.

## Spend, in the Models and accounts area (LOR-705, LOR-725)

Settings, area **Models and accounts / Modelli e account** (`?area=models`, administrators), one page of four tables; the Usage area is part of it. Its
old address `?area=usage` (the one the limit-alert push opens) and `?area=accounts` still open the area and scroll to the part: the spend table and the
accounts table. **Spend** is the ledger of everyone with a period chooser (7 days, 30 days, this month, custom) and a grouping (person, voice, model,
provider, project, conversation, day); a row that includes agents' work says how much of it they spent ("of which agents $0.50 + $0.40 would have cost");
totals sit above a grid with tokens and cost side by side; under it, the alert thresholds (`spend.alerts`, `settings.write`). Money is US dollars in the
locale's format, never converted; a plan's figure is labelled "would have cost" / "avrebbe speso".

**A figure has one home.** A window's percentage and its time to reset are drawn in the row of the account (or the gateway, or the allowance) that has
them, as the bars of "Accounts and keys"; a cost and a count of tokens are drawn in the spend table only. Everywhere else the area says the state, with the
account and the window, in words: the strip at the top ("Ada work (Claude plan) is close to its Weekly window limit"), never a number. The bars of a plan
account come from the account list the proxy answers (`GET /api/tenant/accounts`); the guard's `usage-windows.json` is read for what the proxy does not
answer, the shared omp credential's windows (on the gateway's row) and the per-person allowance (`spend.perUser`, a row of its own), and for the alert
thresholds when the installation sets none. The guard's reading of a plan account is not drawn again beside the account's own row, so the two ten-minute-apart
readings of one window can no longer disagree on screen. The thresholds a bar is judged against are the installation's `spend.alerts` (`[0.8, 0.95]` when absent).

Every person also has **My usage / I miei consumi** in their Account settings, beside their plan accounts, with their own rows only (`scope=own`, no grouping by
person): the same components, drawn for them.
