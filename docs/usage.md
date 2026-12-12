# Usage: the spend ledger, the usage API and the limit windows

What was spent, by whom, on what. One place holds it: the head's own `transactions` collection (the ledger), written by the head on every model call and for every coding-agent run. Nothing else keeps a second count: the Spend area of Settings and the API below all read that collection. Paths in this page are under `apps/librechat` unless they start with `src/`.

## The ledger

`transactions.enabled` is rendered `true` in every tenant's `librechat.yaml` (`src/render/render-librechat.mjs`), balance or not: the ledger is not a side effect of the spend cap (`spend`, [tenants.md](tenants.md)). A model call writes a prompt row and a completion row, priced by the head's own table (with the model's price override where `models.providers[].models[].price` sets one). A prompt row that used the prompt cache keeps `inputTokens`, `writeTokens` and `readTokens` apart. Every amount is stored negative (a spend subtracts from a balance); `tokenValue` is in credits, and one US dollar is 1,000,000 credits.

Each row says what it was for. All five fields are `null` when unknown, never a guess:

| Field | What it holds |
| --- | --- |
| `agentId` | the voice that ran the turn; a subagent's rows carry the voice that started it |
| `projectId` | the conversation's project |
| `providerId`, `providerKind` | the provider that served the row's own model: `anthropic`, `openai`, `google`, `bedrock`, `vertex`, `openai-compatible`, `subscription`, or `coding-agent` |
| `runId` | a coding-agent run's identifier; `null` on a chat turn |

The provider is resolved per row from the row's own endpoint and model, so a subagent or a summarisation call on another model carries its own provider, and one model id served by two providers (an OpenAI key and a ChatGPT plan, both on one model) resolves to the right one. The head reads `TENANT_MODEL_PROVIDERS`, a JSON map rendered into `librechat.env`: `{ "<endpoint>": { "<model id>": { "providerId": "...", "providerKind": "..." } } }`, where the endpoint is the agent's `provider` as the head records it (`anthropic`, `openAI`, `google`, `bedrock`, or a custom endpoint's name). The lookup is by endpoint and model; only when the endpoint is unknown is every endpoint scanned for the model. A model the map does not list, a missing variable and a malformed one all give `null`; the rows are still written. `packages/data-schemas/src/schema/transaction.ts` defines the indexes (by period and person, by voice and period, by project and period, and a unique partial index on `(runId, tokenType, context, tenantId)` for rows that carry a `runId`); the head builds them at start.

### Coding-agent runs

A dispatched run enters the ledger once its record carries `usage` (the agent sets it the moment it ends). The head learns of it when the person's run list is read (`GET /api/tenant/runs`, `api/server/services/tenantRunLedger.js`): every ended run with `usage` and no rows yet is written, owned by the person whose list it is, with `context: 'coding-agent'`, `runId`, the run's conversation and that conversation's project. While any of the person's runs is live the list is read again every 30 seconds (`TENANT_RUN_LEDGER_WATCH_MS`), so the rows land even if the tab that started the run was closed. A run that ended while the head was down is written the next time its person's list is read.

Pricing: the head's table prices the prompt and completion side by model. When the agent reported `costUsd` it is the truth: the rows are scaled so their credits sum to it, split as the table prices the two sides. The provider is the registry's when the run's model is listed in `TENANT_MODEL_PROVIDERS`, otherwise `providerKind: 'coding-agent'` with the harness as `providerId`. No balance is touched. The write is idempotent: the unique index makes a second write of the same run a duplicate key, which the writer counts as "already there", so a restart, two devices or two heads never write a run twice.

## `GET /api/tenant/usage`

```
GET /api/tenant/usage?from=2026-10-01&to=2026-10-31&groupBy=provider&scope=all
```

| Query | Meaning |
| --- | --- |
| `from`, `to` | ISO date or datetime. `from` is inclusive; a datetime `to` is exclusive; a date-only `to` names a whole day and includes it. Default: the last 30 days. `400` when `from >= to` or either is not a date |
| `groupBy` | `person`, `voice`, `model`, `provider`, `project`, `conversation` or `day` (UTC, `YYYY-MM-DD`). Default `day` |
| `scope` | `own` (default) or `all` |

The person is the verified session, never a value taken from the query. Everyone gets their own rows. An administrator (the owner, or a member of the `admin` role) who sends `scope=all` gets everyone's. Anyone else who sends `scope=all` is not refused: they get their own rows and the answer's `scope` says `own`.

```json
{
  "from": "2026-10-01T00:00:00.000Z", "to": "2026-11-01T00:00:00.000Z",
  "groupBy": "provider", "scope": "all", "currency": "USD",
  "groups": [
    {
      "key": "plan", "label": "...",
      "tokens": { "input": 500, "output": 100, "cacheRead": 0, "cacheWrite": 0 },
      "costUsd": 0.0007, "subscriptionCostUsd": 0.0007, "billableCostUsd": 0,
      "subscription": true, "rows": 2
    }
  ],
  "totals": { "tokens": { }, "costUsd": 0.01105, "subscriptionCostUsd": 0.0012, "billableCostUsd": 0.00985, "subscription": false, "rows": 8 }
}
```

- `tokens.input` is the prompt without what the cache served or stored; `cacheRead` and `cacheWrite` are those two. A model call is a prompt row and a completion row, so `rows` counts rows, not calls. Credit rows (a balance refill) never count.
- `key` is a user id, an agent id, a model, a provider id, a project id, a conversation id or a day; `null` for rows the tag does not apply to (a coding-agent run has no voice). `label` is the person's name (`person`) or the voice's name (`voice`) when known; the other groupings carry no label, so an administrator never reads another person's conversation titles or project names here.
- Groups are sorted by cost, biggest first; `day` runs oldest first. Totals cover every group.
- `subscription: true` marks a group whose rows are all of a `subscription` provider: a plan the person already pays for, so `costUsd` is what the same tokens would have cost on an API key, and the screen says so. `subscriptionCostUsd` is that share of `costUsd` in any group, and `billableCostUsd` is the rest, what a pay-per-use key was charged. A group that mixes both has `subscription: false` and both amounts.
- Every group and the totals also carry `agentCostUsd` and `agentSubscriptionCostUsd`: the part of `costUsd` that coding agents spent (rows with a `runId`), and the part of that a plan covered. So `costUsd - agentCostUsd` is what the conversation's own turns cost.
- Money is rounded to the micro-dollar.

Failures: `400` `{ code: "invalid", reason }`, `401` for a session without a person, `500` `{ code: "unavailable" }` when the database could not be read (never an empty answer in its place).

## `GET /api/tenant/usage/conversation/:conversationId`

One conversation's cost over all time, for the signed-in person only. It is the same aggregation as `groupBy=conversation`, so the composer's total and the Spend table's row for that conversation cannot disagree. The answer is that group (`costUsd`, `subscriptionCostUsd`, `billableCostUsd`, `agentCostUsd`, `agentSubscriptionCostUsd`, `tokens`, `rows`, `subscription`) plus `conversationId` and `currency`; a conversation with no spend answers zeros, not an error. `400` for an id that is not a UUID, `401` without a person, `500 { code: "unavailable" }` when the ledger cannot be read. Where dispatch exists (`TENANT_DISPATCH_ENABLED`) the route first writes the ledger rows of this conversation's ended agents, so an agent that has just ended is in the answer.

The ledger holds an agent only once it ended. The composer chip adds the agents still running by what their run reports so far and shows that part apart ("running now"): it is neither spent nor plan until the agent ends, when its rows replace it.

## What is not in the ledger

- A row written before it carried tags has `null` for all five fields. It is never rewritten, and the API reads it as what it can be told from its own data, at aggregation time:
  - **Provider.** A row with no `providerKind` takes the provider that `TENANT_MODEL_PROVIDERS` lists for its model, found by scanning every endpoint. That decides the subscription flag (an untagged row of a `subscription` model is "would have cost", not "spent") and the `provider` grouping key. A row whose model no provider lists stays billed and under key `null`. A row that has a `providerKind` is never reinterpreted. A model that moves to another provider later also moves its old rows, since nothing is stored.
  - **Voice.** Grouping by `voice`, a row with no `agentId` takes the `agent_id` of its conversation, joined by conversation and person. A conversation that is gone, belongs to another person or has no agent leaves the row under `null`.
  - Person, model, project, conversation and day were always readable from the row.
- Coding-agent rows (`providerKind: 'coding-agent'`) are a subscription ("would have cost") unless their model maps to an API-key provider in the map.
- Spend that is not a model call (a tool's own fee, a subscription's flat price) has no row.
- The Assistants API paths keep their old, untagged rows.

## Limit windows

The budget guard (`src/services/budget-guard/budget-guard.mjs`, every 10 minutes, `features.budgetGuard`) reads every provider and gives each reading one shape (`src/providers/usage-windows.mjs`):

```json
{ "providerId": "chatgpt", "kind": "subscription", "who": "ada@example.com", "userId": "6aa2...",
  "accountId": "codex-ada@example.com.json", "accountLabel": "ada@example.com", "service": "codex",
  "limits": [{ "id": "5h", "usedFraction": 0.42, "resetsAt": "2026-10-22T18:00:00.000Z" }] }
```

| Kind | Where it is read | One reading per | Limits |
| --- | --- | --- | --- |
| `subscription` | every account of the subscription proxy: the proxy asks the provider's usage endpoint with the account's own token, so none is read or logged here | account (a person with two accounts has two readings; `who` and `userId` are the owner's, from the account's note) | `5h` and `7d` of that account, with their reset time. An account nobody owns is not measured; one that cannot be read is logged `unmeasured` and left out |
| `api-key` (`providerId: "spend"`) | `spend.perUser` against the ledger: what pay-per-use providers billed that person this interval | person who spent | `budget`: `refill` credits over `interval`; the interval is anchored at the epoch (calendar months for `months`), and `resetsAt` is its end |

`usedFraction` is clamped to 0..1. A source that cannot be read is logged `unmeasured` and its readings are left out, never a zero. The guard measures, logs and notifies; it never pauses or limits the chat.

**Alerts.** `spend.alerts` (default 80% and 95%) are compared with every limit. One push per window per threshold goes to the devices of whoever the reading is about (`pushToEveryDevice` in `src/services/dispatch/librechat-say.mjs`, the path the escalation cards use): an account's alert to its owner alone (the text names the account, as in "Claude plan (ada@example.com) is at 80% of its 5-hour window"), the shared coding-agent credential's and the allowance's to every administrator. The push opens `/settings?area=usage`. A reading that crosses two thresholds at once sends one alert, for the higher, and remembers both. What was sent is kept in `alerts.json` beside the guard's log (`~/.local/state/vera-budget/`), keyed by provider, person, account and window; a window is the reset time rounded to five minutes, and one with no reset time begins again when use falls under the lowest threshold. A push that fails is not remembered and is tried on the next run.

**To the head.** Each run leaves `{ at, alerts, readings }` in `usage-windows.json` in the push directory the head mounts (`VERA_PUSH_STATE`). The ledger side of the budget needs the head's database.

### `GET /api/tenant/usage/windows`

```
GET /api/tenant/usage/windows?scope=all
-> { "at": "2026-10-22T10:00:00.000Z", "alerts": [0.8, 0.95], "scope": "all", "readings": [ ... ] }
```

An administrator who sends `scope=all` gets every reading; anyone else gets the readings whose `userId` is theirs (their accounts and their allowance), never the shared credential's or another person's, and `scope` says `own`. `400` for another `scope`. Before the guard has run, `readings` is empty and `at` is `null`.

## In the head

**The composer chip** (`client/src/components/Chat/Input/SpendChip/`) sits beside the model chip: the plan account the next turn spends, its windows drawn as concentric rings (the weekly window outside, the 5-hour window inside; each ring filled to its used share in its own state's colour, judged against the installation's alert thresholds), the tightest window's percentage beside the rings only in warning or error, and the conversation's total as an amount alone. A tap opens the details: the account and every window as bars, and a table of chat turns and agents, each as "Spent (API key)" and "Would have cost (plan)". A model on an API key has no account to name and the chip shows the cost alone; a chat with no spend and no account shows no chip. Each coding-agent card shows its cost: live while it runs, final once it ended, and "The agent reported no cost" (never a zero) when it reports none.

**The Spend table** is in Settings, Models and accounts (`?area=models`, administrators), a page of four tables; the old addresses `?area=usage` and `?area=accounts` still open it and scroll to the part. Spend is the ledger of everyone with a period chooser (7 days, 30 days, this month, custom) and a grouping (person, voice, model, provider, project, conversation, day); a row that includes agents' work says how much of it they spent. Totals sit above a grid with tokens and cost side by side, and under it the alert thresholds (`spend.alerts`, `settings.write`). Money is US dollars in the locale's format, never converted; a plan's figure is labelled "would have cost".

**A figure has one home.** A window's percentage and its time to reset are drawn in the row of the account (or the gateway, or the allowance) that has them; a cost and a count of tokens are drawn in the spend table only. Everywhere else the area says the state in words ("Ada work (Claude plan) is close to its Weekly window limit"), never a number. The bars of a plan account come from the proxy's own account list; the guard's `usage-windows.json` is read for what the proxy does not answer (the shared coding-agent credential's windows and the per-person allowance) and for the alert thresholds when the installation sets none.

Every person also has "My usage" in their Account settings, beside their plan accounts, with their own rows only: the same components, drawn for them.
