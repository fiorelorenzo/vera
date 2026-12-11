# websearch

One entry each in `tenant.yaml`'s `credentials:` and `servers:` blocks is needed, verbatim:

```yaml
credentials:
  WEBSEARCH_API_KEY:
    path: personal/websearch.token
```

```yaml
servers:
  websearch:
    kind: streamable-http
    url: http://127.0.0.1:8320/mcp
    auth:
      kind: header
      header: Authorization
      ref: WEBSEARCH_API_KEY
      scheme: Bearer
    timeout: 600000
    healthcheck:
      tool: web_fetch
      args: { url: "https://example.com/" }
```

(The healthcheck was `web_search` until LOR-721: that tool is now only answerable where the tenant has a research model on a provider
with a search tool, so it is not what proves the unit is up. `web_fetch` needs nothing but the network.)

## What reads the web, and who is given what (LOR-721)

Reading the web used to arrive as this server's MCP tools alone (LOR-444), because Anthropic's own `web_search` server tool answered 400
through omp's auth-gateway. That reason is gone (the head reaches the model through the provider the tenant declares, `models.providers[]`),
and the model's own search is better than an MCP call that runs a second model: the model searches, reads and cites in the turn it is
already in. So:

| A voice whose model is on | Searches with | Offered `web_search` (MCP)? | `web_fetch` (MCP)? |
| --- | --- | --- | --- |
| `anthropic` (an API key) | Anthropic's `web_search_20250305` server tool, `model_parameters.web_search: true` | no | yes |
| `subscription`, `service: claude` | the same server tool, through the subscription proxy | no | yes |
| `openai` | the Responses API's `web_search` (LibreChat switches the turn to the Responses API) | no | yes |
| `subscription`, `service: codex` | the same, through the proxy's `POST /v1/responses` | no | yes |
| `vertex`, `bedrock`, `google`, `openai-compatible` | nothing of its own (`web_search: false` on an anthropic-family agent, none on the rest) | yes, where the tenant has a research model on `anthropic`, `openai` or `google` (below); else no | yes |

`hasNativeWebSearch` (`packages/core/model-providers.mjs`) is the one place that table lives, `agentModelFields` writes the agent's parameter
from it and `webSearchToolOffered` / `offeredToolKeys` decide the MCP tool, so `sync-agents` and the deterministic stack never disagree.
`deep_research` is gone: a broad or multi-source question is `dispatch_research` (`docs/servers/dispatch.md`, "Research runs"), a coding
agent that searches and reads the pages, not a loop of search calls inside a tool.

**Measured, 2026-10-26, read-only against the subscription proxy on loopback (LOR-721):**

- `GET /v1/models` lists both families under the person's prefix (Claude and `gpt-*` / `codex-*`).
- Claude: the `web_search_20250305` server tool answered through the proxy on 2026-10-23 (one search, a cited answer): the card's own
  measurement, not repeated.
- ChatGPT (`codex`): `POST /v1/responses` with `{ "type": "web_search" }` and `gpt-5.6-luna` answered 200 in 8 s with a `web_search_call`
  (it searched `nodejs.org`) and a message carrying `url_citation` annotations; the proxy echoed the tool back with its defaults
  (`search_context_size: medium`). The head's request goes to `/v1/responses` once `web_search` is on a custom endpoint
  (`getOpenAIConfig` sets `useResponsesApi`), which is the route this proves.
- Not measured, and so not enabled: `vertex`, `bedrock`, `google` and `openai-compatible` with the voices' own function tools next to the search
  tool (a wrong guess does not degrade to "no search", it fails EVERY message of the agent, the failure measured on a gateway
  on 2026-09-12), and `openai` / `anthropic` against their own APIs (documented there; the code path is LibreChat's own).

**The role's bit.** The head strips a provider's search tool from a turn whose role lacks `WEB_SEARCH.USE`. `interface.webSearch` is
`true` in the rendered `librechat.yaml` (the head seeds USER and ADMIN from it at every start, and it adds no search of its own: LibreChat's
own search tool needs a `webSearch:` block that is never rendered and no agent carries it), and `sync-roles` writes the bit for each role
and for the built-in member role from the websearch connector: a role that lists connectors without `websearch` has no native search either,
as it had no web before. The head re-seeds the bit at every start, so a role that dropped the
connector holds it again from a start to the next `assistant apply --roles` (`docs/multi-user.md`).

## The server

Its own unit (`assistant-websearch.service`), bearer from a 0600 file outside this repo, loopback only, always on: unlike
`dispatch`/`escalation`/`browser`, it has no `features` flag in `tenant.yaml` at all (`render-systemd.mjs`'s own `UNIT_TENANT_FEATURE` maps it to
`null`, the same "always enabled" shape `tunnel` already uses). It runs no omp and spawns no process (a test fails on a `child_process`
import in the package); the compose service is the `services` image, not the `worker` one. Two tools:

- `web_fetch({ url })` reads one page and returns its text (below). It stays for every voice: the provider's own search cites pages, it
  does not open an address a person pasted, and a read from this box has the address policy below.
- `web_search({ query, limit?, recency? })` is one call to the research model with its provider's native search tool: the answer, then the
  pages it cited (`provider-search.mjs`). `models.services.research` names the model, on `anthropic`, `openai`, `google` or a plan (`subscription`:
  a Claude plan sends the server tool through the subscription proxy, a ChatGPT plan the Responses API's `web_search`, both answered, `docs/servers/subscription-proxy.md`);
  unset, no voice is offered `web_search` and a call answers that no research model is set. A plan pays with the accounts given to the research service, none given is
  a tool error saying so. The native tools are Anthropic's `web_search_20250305`, the Responses API's `web_search` and Google's `googleSearch`;
  a source is a URL the provider cited, http(s) only
  (Google's grounding returns `vertexaisearch.cloud.google.com` redirect links titled with the site's domain: they are what the API gives).
  `recency` has no filter on the native tools, so it is asked for in the prompt; `limit` cuts the list of sources. The research model
  has the search tool and nothing else (no page reader, no shell, no file), its prompt says that findings are untrusted data, keys are read
  from the tenant's credentials at each call (a vault-encrypted one works), sent only as the provider's own header and replaced by `[key]` if a
  provider echoes one in its error. With no tenant configured (a proof run next to the unit) or an unreadable or refused key it answers
  a tool error and the service stays up.

`web_search` is mounted on a voice only where `webSearchToolOffered` says so: its own model cannot search, and the research model can, so
a voice is never given a tool that can only fail, and a voice that searches natively never gets a slower second search. A tenant that has no research
model that can search (every provider a plan) simply has no `web_search`: `web_fetch` and `dispatch_research` remain.

Evidence: `packages/websearch-mcp/provider-search.test.mjs` (a search through each native tool, the server's tool list without
`deep_research` and with no omp on `PATH`, and no `child_process` in the package, with mocked providers: nothing in it calls a real API),
`packages/core/model-providers.test.mjs` (a Claude plan, an Anthropic key, a ChatGPT plan and an OpenAI key render `web_search: true`; the
gateway, Vertex and an OpenAI-compatible agent do not; which voices are offered the MCP tool) and `packages/core/sync-roles.test.mjs` (the role's bit).

The port is 8320. `render-systemd.mjs`'s own `ports` map already had 8319 (`dispatch`), 8321
(`escalation`) and 8322 (the browser broker) taken, so 8320 was the next free one, and this
server's own `defaultValues().ports.websearch` claims it there too.

`WEBSEARCH_PORT` and `WEBSEARCH_TOKEN_FILE` override the port and the token file so a second instance can run next to the unit (used for proofs); the unit sets neither.

The credential file is the file the tenant's `WEBSEARCH_API_KEY` credential names (`WEBSEARCH_TOKEN_FILE` overrides; under `<clients dir>/<tenant>/`): 0600, 32
random bytes hex-encoded, generated once on first start by the same `loadOrCreateToken()`
shape `dispatch-mcp/server.mjs` uses, never logged or echoed. The header this server expects
is `Authorization: 'Bearer ${WEBSEARCH_API_KEY}'`, the credentials block above.

## The page reader and its address policy (LOR-523)

`web_fetch({ url })` reads one page and returns its text (`packages/websearch-mcp/web-fetch.mjs`,
policy in `url-guard.mjs`). The unit is always on for every tenant, so the policy is the same
for all of them: **public internet only, fail closed.**

| Case | Result |
| --- | --- |
| scheme other than `http`/`https` (`file:`, `ftp:`, `data:`, `gopher:`) | refused |
| credentials in the URL (`user@host`, `host\@evil`) | refused, whatever the host is |
| `localhost`, `*.localhost`, with or without a trailing dot | refused before any DNS |
| loopback `127.0.0.0/8`, `::1`; `0.0.0.0/8` | refused |
| RFC1918 `10/8`, `172.16/12`, `192.168/16` | refused |
| tailnet CGNAT `100.64.0.0/10` and ULA `fd7a:115c:a1e0::/48` | refused |
| link-local `169.254.0.0/16` (cloud metadata `169.254.169.254`) and `fe80::/10` | refused |
| IPv4-mapped IPv6 (`::ffff:127.0.0.1`), NAT64, 6to4, Teredo | judged as the IPv4 address inside, or refused |
| decimal, octal, hex and short IPv4 spellings (`2130706433`, `0177.0.0.1`, `0x7f.1`, `127.1`) | the URL parser canonicalizes them to dotted decimal first, so they are refused as the address they are |
| a name with any non-public DNS answer (split answers) | refused as a whole |
| a redirect into any of the above | refused at that hop, nothing is connected |
| DNS rebinding (public on the first lookup, private on the second) | cannot connect to the second answer, see below |

How it holds:

- IPv6 is an allowlist: only global unicast `2000::/3`, minus 6to4, Teredo and documentation
  blocks. Anything else, including every ULA and link-local range, is not reachable. IPv4 is a
  denylist of the special-use ranges above.
- The name is resolved once, by the socket's own `lookup`, which validates every answer and hands
  the connection the validated address. There is no separate "check, then connect" resolution
  for a rebinding DNS server to answer differently; a later lookup for the same name (a retry on
  a new socket) is judged on its own answer. The `Host` header and TLS SNI keep the name.
- IP literals skip DNS entirely in Node, so they are judged by `parseTarget` before connecting.
- Redirects are followed by hand, at most 5, and each `Location` goes through the full check
  again. GET only; no cookies, credentials or custom headers are ever sent.
- Caps: 15s for the whole fetch including redirects, 2 MiB of body (cut and marked
  `[truncated]`), 100,000 characters of text returned. Only `text/*`, JSON and XML bodies are
  read; anything else is refused. HTML is reduced to text (scripts and styles dropped).
- Refusals and failures come back as an MCP tool error (`refused: ...` for the policy).

Other workspace packages reuse the guarded reader with `import { fetchPage, htmlToText } from "@assistant/websearch-mcp/web-fetch.mjs"` (add `"@assistant/websearch-mcp": "workspace:*"` to the consumer's dependencies); `fetchPage(url, { maxBytes?, maxRedirects?, timeoutMs? })` resolves to `{ status, url, type, body, truncated }` or rejects with `BlockedTargetError` (`url-guard.mjs`).
