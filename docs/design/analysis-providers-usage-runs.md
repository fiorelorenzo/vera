# Models, spend, skills and coding agents: the analysis behind the October 2026 round

Written 2026-10-22 from the owner's request of the same day. It records what exists, what the request needs, what the
outside world allows, and the shape every card of this round follows. Each card in Linear points here; a card that
disagrees with this file is the one to fix, and a decision that changes this file gets a row in `DECISIONS.md`.

## What was asked

1. Admins choose the models Vera uses, not only the agents and the voices.
2. Pay-per-use API keys and subscriptions both work, without omp's `auth-gateway`, which another installation will not
   have. Everything is configured by an admin from Settings.
3. Skills: admins give everyone a default set; whether a person may write their own is a setting.
4. A different model or subscription per conversation or per project.
5. Spend and limits: for an API key, what was spent, how many tokens, and on what; for a subscription, what it would
   have cost and how close each provider's 5-hour and weekly windows are. Proven libraries over a home-made meter.
6. Coding agents shown like Orca shows them: the sidebar says per conversation how many agents run and whether one
   waits on the person; inside the conversation only that conversation's agents, no global list; the whole ACP
   transcript (tool calls, thoughts, plans, diffs) plus a summary; a structured card when one starts, chips over the
   composer, with motion.
7. One name for "a coding agent working on a repo for you", used everywhere.

## What exists (measured on main at 32302a307)

- **One provider, through omp.** `render-librechat.mjs` `buildEndpoints` emits only `anthropic`, `bedrock` or
  `vertex`; the live tenant uses `models.endpoint: omp-gateway`, where LibreChat's `ANTHROPIC_REVERSE_PROXY` is omp's
  gateway and `ANTHROPIC_API_KEY` is a placeholder (`deploy/compose/librechat.env.tmpl`). `models.endpoint: anthropic`
  (a direct key), `bedrock` and `vertex` exist in the schema and are unused. Every voice is `claude-sonnet-5-5`.
- **The fork already speaks every provider.** LibreChat's agents run on `anthropic`, `openAI`, `google`, `bedrock`,
  `vertexai` and any OpenAI-compatible `endpoints.custom[]` entry, with per-model pricing and `computeUsageCostUSD`
  (`packages/api/src/agents/usage.ts`). Vera simply never renders anything but Anthropic.
- **The fork already keeps a ledger.** Every agent turn calls `recordCollectedUsage` (`spendTokens`,
  `spendStructuredTokens`), which writes `transactions` with user, conversation, model and token counts, priced by the
  fork's own table. Vera turns it on only with `tenant.spend` (balance), and `assistant report usage` (LOR-420) reads it
  per user per week. Nothing groups it by voice, project or provider, and nothing shows it in the head.
- **Subscription windows are read from omp only.** `harness-local/model-gateway.mjs` `usage()` runs
  `omp auth-gateway check --json`; `budget-guard` logs the verdict and never stops anything (LOR-440).
- **omp is also behind three other things**: dispatch narration translation (`ModelGateway.translate/complete`),
  `deep_research` and `web_search` (`packages/websearch-mcp`, `omp -p`), and the default worker harness. Claude Code,
  Codex and Gemini workers run over ACP already (LOR-606 to LOR-615).
- **Projects exist.** The fork has chat projects (`chatProject.ts`, the sidebar's project workspace, `chatProjectId` on a
  conversation). Nothing about a model hangs off them.
- **Skills**: learned skills are the owner's (LOR-696); the product trees go to everyone; no admin-authored team set and
  no per-person skills. The fork's own skills feature (DB-backed, per-user state) is hidden for non-admins.
- **Coding agents**: a run record per run (`~/.local/state/agent-pickup/runs/<slug>.json`) with `conversationId`, an
  events file with five ACP update kinds kept (`harness-local/acp-events.mjs`; thoughts, user chunks, commands and mode
  updates dropped; a diff reduced to `edited <path>`; tool input cut at 400 characters and output at 600). The head
  shows one global tray over the composer (`TenantTasksTray`, every run of the person), a tasks panel, an SSE log and a
  one-line reference in the message. The start of a run is plain text with its id. The sidebar shows nothing.
- **Settings keys `models`, `spend`, `skills`, `dispatch` are the operator's** (`docs/servers/settings.md`): the head
  shows them read-only. This round changes that for `models`, `spend` and part of `skills`, on purpose.

## What the providers allow (read 2026-10-22, sources in the card bodies)

| Plan | In a product like Vera | Route |
| --- | --- | --- |
| Anthropic API key, Bedrock, Vertex | allowed | LibreChat native endpoints |
| OpenAI, Google AI Studio, any OpenAI-compatible API key | allowed | LibreChat native endpoints, `endpoints.custom[]` |
| **ChatGPT Plus/Pro** | **allowed for open-source and self-hosted apps** through Sign in with ChatGPT plan usage (dynamic client registration, PKCE, a persisted host id per installation, Responses API with `store: false` and `stream: true`); a paid or remotely hosted app needs OpenAI's partner form | a per-person sign-in held by Vera |
| **Claude Pro/Max** | **not allowed**: Anthropic's legal page (February 2026 clarification) forbids routing Free, Pro or Max credentials through any other product, the Agent SDK included; only the unmodified Claude Code binary signed in by its user | none in the product; a Claude Code worker signed in by its user stays possible |
| Gemini (Code Assist) | **not allowed** in third-party software (Gemini CLI terms, enforced since March 2026) | Gemini API or Vertex key only |
| GitHub Copilot | unresolved (terms replaced 2026-03-05, not read) | none until read |

Consequence: the product offers API keys for every provider and a subscription only where the provider allows it
(ChatGPT). The omp gateway stays one provider kind among others, for an installation whose owner chooses it, and is
never required. Whether this installation keeps Claude Max through omp is the owner's decision, recorded in Linear.

## The shape of the work

### Providers and models (no omp required)

- `models.providers[]` in `tenant.yaml`: `id`, `kind` (`anthropic`, `openai`, `google`, `bedrock`, `vertex`,
  `openai-compatible`, `subscription`, `omp-gateway`), `label`, `credential` (a name in the `credentials` map, the value
  in the vault), `baseURL` where the kind needs one, `models[]` (id, label, and optional price override). `models.endpoint`
  is removed in the same change (clean cutover, the fixtures and the live tenant migrated).
- A model is always addressed as `<provider id>/<model id>`: `voices[].model`, `models.routing.*`, a project's default,
  a conversation's override, a role's allowlist.
- `render-librechat` emits one native endpoint per kind and one `endpoints.custom[]` entry per OpenAI-compatible or
  `subscription` provider of the ChatGPT service; `sync-agents` writes each voice's agent with the provider LibreChat expects.
- `ModelGateway.complete/translate` and `deep_research`/`web_search` get a path that uses the registry, so a tenant
  with no omp loses nothing.
- Settings gets a **Models** area: providers with their state (key present, test call passed, models listed), add a key
  through the vault, the default model per voice and per use (titles, memory, translation), and which models each role
  may pick. `models` moves to the `settings.write` allowlist, keys to `credentials.write`.
- **The catalog (LOR-723, LOR-726)**: the Models area also lists, per provider, every model the provider says it serves, read on a schedule
  (daily) and on demand by the settings service and kept in a state file, not in `tenant.yaml`. A model nobody enabled is *available* or *new*
  and offered to nobody; enabling it is a change to the provider's `models[]`, giving it to people is `roles[].models`, a voice's default is
  `voices[].model`. A model the provider stops listing is flagged *retired* with what uses it and never removed by a refresh. See
  `docs/servers/settings.md`, "The model catalog", and the 2026-10-26 row of `DECISIONS.md`.

### A subscription through the subscription proxy

- A loopback container (CLIProxyAPI, `features.subscriptionProxy`) holds each person's own Claude or ChatGPT plan sign-in,
  refreshes it, and serves LibreChat an Anthropic and an OpenAI-compatible endpoint. The account a turn spends is chosen by a
  prefix the head derives from the verified session user and puts in front of the model, never by a header or a name the model can set.
- Sign-in starts from the person's own Settings, Accounts area; the provider redirects to a loopback address that does not load on a
  phone, so the person pastes it back.
- A plan is per person by construction: one person's subscription never serves another person's turn
  (`docs/servers/subscription-proxy.md`).
- A coding agent's spend enters the same ledger from its ACP `usage_update` and final usage, tagged with the run and
  the conversation that started it.
- Limit windows: `ModelGateway.usage()` becomes per provider: omp's for `omp-gateway`, each account's for
  `subscription` (what the provider reports through the proxy), a budget for an API key (`spend`). Alert thresholds (default 80 and
  95 percent) push to admins once per window; nothing is ever stopped by the guard (LOR-440 stands).
- The head gets a **Usage** area: admins see everyone, grouped by person, voice, model, provider, project or
  conversation over a period, tokens and cost side by side; every person sees their own.
- Libraries: the fork's own pricing and usage code is the proven piece already in the tree; no gateway (LiteLLM's proxy
  needs Postgres and a second process, and its enterprise directory is under another licence) unless an installation
  asks for virtual keys. A price missing from the fork's table is added there or as a tenant override, not in a
  second table.

### Skills

- Three layers: the product's skills (everyone), the installation's **team skills** (written by admins from Settings,
  everyone gets them), and **personal skills** (written by a person for themselves, only where their role allows it,
  `skills.create`). Learned skills stay the owner's (LOR-696).
- Defaults: admins write team skills; members may not create personal ones until a role says so.

### Coding agents in their conversation

- **Transcript**: the ACP mapper keeps every update kind (thought chunks, user chunks, commands, mode and config
  updates), keeps a diff as path plus old and new text, keeps terminal output, and bounds a run's log by bytes (a
  per-run cap with a visible "truncated" marker), not by cutting every field. The head reads it in pages and streams the
  tail.
- **Scope**: runs are listed per conversation (`conversationId`, an index kept by the dispatch server); the global tray
  goes; the sidebar gets, per conversation, the number of live agents and a "waiting on you" mark (Orca's attention
  order: waiting first, then working, then done).
- **Launch card**: the start tool returns a structured result (agent, repo, title, branch, state) that the head draws
  as a card in the message, updated live; the text line with the id goes.
- **Chips over the composer**: one chip per live or unseen agent of this conversation, state as colour, icon and text,
  opening the transcript in the right panel (a sheet on a phone).
- **Transcript view**: tool calls as rows (completed collapsed, failed open, bursts over five folded), thoughts folded
  after the answer arrives with their duration, the plan as a checklist, diffs with `+n -m`, a summary strip at the end
  (files changed, lines, PR, cost).
- Motion: 120 ms ease on state changes, a chip entering and leaving, the live dot; all behind
  `prefers-reduced-motion: no-preference`.
- Inspiration only: loombox (the owner's, MIT) for the transcript rules; Paseo is AGPL-3.0, so no code is copied, only
  ideas (the subagent track scoped to its parent); Orca for the attention order.

### The name

Open until the owner picks it (Linear card "Pick one name for coding agents"). Proposed, in Italian and English:

| Option | The worker | The work | Example |
| --- | --- | --- | --- |
| A (recommended) | agente (agent) | incarico (assignment) | "Incarico affidato a Claude Code", "2 agenti al lavoro" |
| B | agente (agent) | delega (delegation) | "Delega a Codex in corso" (collides with the F24 "delega") |
| C | sessione di codice (coding session) | sessione | "Sessione di codice avviata" |

Whatever is picked applies to the head's strings, the voices' prompts, the tool descriptions and the docs; "run"
stays internal for one attempt, and "subagent" stays LibreChat's own child agents. Renaming the MCP tools
(`dispatch_issue`, `dispatch_repo_task`, `list_runs`) is its own card because the tenant's tool lists change with it.

## Risks

- `tenant.mjs`, `render-librechat.mjs`, `sync-agents.mjs` and both locale catalogues are conflict magnets: one owner
  per wave, keys inserted next to their own prefix, never appended at the end.
- Moving the live tenant off `omp-gateway` changes what Vera costs. It is the owner's call; the code ships with the
  gateway still selected.
- A per-conversation model that is not Anthropic loses Anthropic-only behaviour (`web_search: false` on the agent,
  prompt caching); the resolver must keep each provider's own parameters.
- Full transcripts grow fast; the byte cap per run and the reaper's retention bound them.
