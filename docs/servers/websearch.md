# Web search and page reading

The `websearch` service gives voices two ways to reach the public web: `web_fetch`, which reads one page, and `web_search`, which asks a research model with a native search tool. It is always on: no `features` flag controls it, and `veractl scaffold` mounts it on every tenant.

## Where it runs

| | |
| --- | --- |
| Compose service | `websearch` (container `vera-websearch`, profile `websearch`), the `services` image |
| Code | `src/services/websearch/` (`server.mjs`, `web-fetch.mjs`, `url-guard.mjs`, `provider-search.mjs`) |
| Port | 8320 on loopback (`WEBSEARCH_PORT` overrides it, for a second instance next to the service) |
| Auth | `Authorization: Bearer` from the file the `WEBSEARCH_API_KEY` credential names (0600, 32 random bytes in hex, created at first start, never logged); `WEBSEARCH_TOKEN_FILE` overrides the path |

The service runs no coding agent and spawns no process; a test fails on any `child_process` import in the package.

## What it is given, and what it never sees

It reads the tenant and the credentials of the research model (`models.services.research`, see below), each at the time of a call, so a key held in the vault works. A key is sent only as the provider's own header and replaced by `[key]` if a provider echoes it in an error. It is never given a person's data: a call carries a query or a URL and nothing about who asked. The research model has the search tool and nothing else: no page reader, no shell, no file, and its prompt says findings are untrusted data.

## Configuration in `tenant.yaml`

```yaml
credentials:
  WEBSEARCH_API_KEY: websearch.token
servers:
  - name: websearch
    transport:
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

`veractl scaffold` writes exactly this. The healthcheck is `web_fetch` because it needs nothing but the network; `web_search` answers only where a research model is set.

`models.services.research` names the research model: a model on `anthropic`, `openai` or `google`, or a plan (`subscription`: a Claude plan sends Anthropic's server tool through the subscription proxy, a ChatGPT plan the Responses API's `web_search`; see `docs/servers/subscription-proxy.md`). A plan pays with the accounts given to the research service; none given is a tool error saying so.

## Who searches how

A voice whose own model can search does not get the MCP `web_search`: the model searches, reads and cites in the turn it is already in.

| A voice whose model is on | Searches with | Offered `web_search` (MCP)? | `web_fetch` (MCP)? |
| --- | --- | --- | --- |
| `anthropic` (an API key) | Anthropic's `web_search_20250305` server tool, `model_parameters.web_search: true` | no | yes |
| `subscription`, `service: claude` | the same server tool, through the subscription proxy | no | yes |
| `openai` | the Responses API's `web_search` (LibreChat switches the turn to the Responses API) | no | yes |
| `subscription`, `service: codex` | the same, through the proxy's `POST /v1/responses` | no | yes |
| `vertex`, `bedrock`, `google`, `openai-compatible` | nothing of its own | yes, where the tenant has a research model on `anthropic`, `openai` or `google`; else no | yes |

`hasNativeWebSearch` (`src/providers/model-providers.mjs`) is the one place this table lives; `agentModelFields` writes the agent's parameter from it, and `webSearchToolOffered` and `offeredToolKeys` decide the MCP tool, so `veractl sync` and the rest of the stack never disagree. A voice is never given a tool that can only fail, and a voice that searches natively never gets a slower second search. Native search with the voices' own function tools next to it is enabled only for the providers listed above; on the others a wrong guess would fail every message of the agent, not just the search.

A broad or multi-source question is `dispatch_research` (`docs/servers/dispatch.md`, "Research runs"): a coding agent that searches and reads pages, not a loop of search calls inside a tool.

**The role's bit.** The head strips a provider's search tool from a turn whose role lacks `WEB_SEARCH.USE`. `interface.webSearch` is `true` in the rendered `librechat.yaml`, and `veractl sync-roles` writes the bit for each role from the `websearch` connector: a role whose `connectors` list omits `websearch` has no native search either. The head re-seeds the bit at every start, so a role that dropped the connector holds it again until the next `veractl apply --roles` (`docs/multi-user.md`).

## The tools

- `web_fetch({ url })` reads one page and returns its text. It stays available to every voice: the provider's own search cites pages, it does not open an address a person pasted, and a read from this box has the address policy below.
- `web_search({ query, limit?, recency? })` is one call to the research model with its provider's native search tool: the answer, then the pages it cited. The native tools are Anthropic's `web_search_20250305`, the Responses API's `web_search` and Google's `googleSearch`. A source is a URL the provider cited, http(s) only (Google's grounding returns `vertexaisearch.cloud.google.com` redirect links titled with the site's domain). `recency` has no filter on the native tools, so it goes in the prompt; `limit` cuts the list of sources. With no research model set, a call answers that no research model is set; an unreadable or refused key answers a tool error and the service stays up.

## The page reader and its address policy

`web_fetch({ url })` reads one page and returns its text (`src/services/websearch/web-fetch.mjs`,
policy in `url-guard.mjs`). The service is always on for every tenant, so the policy is the same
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

Other services reuse the guarded reader with `import { fetchPage, htmlToText } from "../websearch/web-fetch.mjs"`; `fetchPage(url, { maxBytes?, maxRedirects?, timeoutMs? })` resolves to `{ status, url, type, body, truncated }` or rejects with `BlockedTargetError` (`url-guard.mjs`).

## Checking it

`veractl doctor` shows `server websearch` (a real `web_fetch` of `https://example.com/` with the bearer) and `service vera-websearch` (running and healthy). A `refused:` answer to a public URL points at the box's DNS or egress, not at the service.

## Limits

`web_fetch` caps are in the list above: 15 s, 2 MiB, 100,000 characters, five redirects. `web_search` is bounded by the research model's provider quota, and the proxy-hosted plans by the plan's own limits. Evidence: `src/services/websearch/provider-search.test.mjs`, `src/providers/model-providers.test.mjs`, `src/render/sync-roles.test.mjs`.
