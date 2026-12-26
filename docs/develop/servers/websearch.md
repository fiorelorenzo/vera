# Web search and page reading

The `websearch` service gives voices three ways to reach the public web: `web_fetch`, which reads one page, `web_search`, which asks a research model with a native search tool, and `web_research`, which researches a broad question over several rounds and answers a report with sources. It is always on: no `features` flag controls it, and the installer's scaffold mounts it on every tenant.

A search of one of Vera's rounds ([Initiative](../head/new-chat.md#initiative-veras-own-rounds)) is the head's own `web_search` call with `round: true`, which is not in the tool's schema: it runs as background work and its ledger row says `initiative`.

## Where it runs

| | |
| --- | --- |
| Compose service | `websearch` (container `vera-websearch`, profile `websearch`), the `services` image |
| Code | `src/services/websearch/` (`server.mjs`, `web-fetch.mjs`, `page-meta.mjs`, `entities.mjs`, `url-guard.mjs`, `provider-search.mjs`, `research.mjs`, `research-tool.mjs`) |
| Port | 8320 on loopback (`WEBSEARCH_PORT` overrides it, for a second instance next to the service) |
| Auth | `Authorization: Bearer` from the file the `WEBSEARCH_API_KEY` credential names (0600, 32 random bytes in hex, created at first start, never logged); `WEBSEARCH_TOKEN_FILE` overrides the path |

The service spawns no process; a test fails on any `child_process` import in the package.

## What it is given, and what it never sees

It reads the tenant and the provider credentials at the time of a call, so a key held in the vault works. A key is sent only as the provider's own header and replaced by `[key]` if a provider echoes it in an error. `web_fetch` is never given a person's data: a call carries a URL and nothing about who asked. `web_search` and `web_research` act as the person who asks, to spend that person's account (below). The research model has the search tool and nothing else: no page reader, no shell, no file, and its prompt says findings are untrusted data.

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

The installer's scaffold (`src/install/scaffold.mjs`) writes exactly this. The healthcheck is `web_fetch` because it needs nothing but the network; `web_search` answers only where a research model is set.

`models.services.research` names the research model: a model on `anthropic`, `openai` or `google`, or a plan (`subscription`: a Claude plan sends Anthropic's server tool through the subscription proxy, a ChatGPT plan the Responses API's `web_search`; see `docs/operate/subscription-proxy.md`). It is the administrator's choice, not who pays: a person who may not use it gets the best model that can search among theirs.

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

A broad or multi-source question is `web_research` (below), not a loop of `web_search` calls: a snippet is not a page. 

**The role's bit.** The head strips a provider's search tool from a turn whose role lacks `WEB_SEARCH.USE`. The rendered `librechat.yaml` names no `interface.webSearch` (a first start seeds the bit on), and the role sync (`pnpm run sync:roles:write`) writes the bit for each role from the `websearch` connector: a role whose `connectors` list omits `websearch` has no native search either. A head start does not touch the bit again, and `veractl up` runs the role sync after every update (`docs/administer/multi-user.md`).

## The tools

- `web_fetch({ url })` reads one page and returns its text. It stays available to every voice: the provider's own search cites pages, it does not open an address a person pasted, and a read from this box has the address policy below.
- `web_search({ query, limit?, recency? })` is one call with the native search tool of a provider: the answer, then the pages it cited. The native tools are Anthropic's `web_search_20250305`, the Responses API's `web_search` and Google's `googleSearch`. A source is a URL the provider cited, http(s) only (Google's grounding returns `vertexaisearch.cloud.google.com` redirect links titled with the site's domain). `recency` has no filter on the native tools, so it goes in the prompt; `limit` cuts the list of sources. It runs as the signed-in person, like `web_research` below; a call with no identity, or a person with no model that can search, answers a tool error saying why, and the service stays up.

## `web_research`: a research run

`web_research({ question, context? })` answers a Markdown report with numbered sources. It is offered to every voice that mounts the websearch server (deferred behind `tool_search` like any tool a voice does not name in `eager`), wherever the tenant has a research model that can search (`researchCanSearch`); a voice is never given a tool that can only answer an error. The voice reads the tool's description for when to use it: a broad or multi-source question, a comparison, a figure to check against a second source. A fact is the voice's own search or `web_search`, a page it has the address of is `web_fetch`.

**Whose it is.** `web_search` and `web_research` run as the signed-in person. The head signs their identity into the call (`x-vera-identity`, audience `websearch`, with the voice of the conversation, the placeholder `identityServers` renders on the `websearch` mount), and a call with none is refused. The service asks the Settings service, under its own bearer and with that header forwarded unchanged, which model the person runs research on (`GET /v1/accounts/model`: the administrator's if they may use it, else the best of theirs, the voice's provider first) and, on a plan, which of their accounts (`GET /v1/accounts/route`), then calls the proxy with the first one's prefix, trying the next when one is at its limit or signed out (`src/providers/person-jobs.mjs`). On a key model that person holds, the key pays. Nothing usable is a tool error saying why, never a fallback to another account. With no Settings service there are no grants to read, so only a key the tenant file grants the person can run it. The two are asked once, at the start of a run: an identity lives a minute, a run longer.

**The loop** (`research.mjs`; the step a model is asked is `src/shared/research/steps.mjs`, which the code reader's `repo_research` uses too). Each round the model, asked in plain words per step (no tools and no forced tool choice: a Claude plan's model answers `tool_choice` of type `tool` or `any` with a 400), plans up to three queries, the queries run as native searches, and the model picks which of the cited pages to open (at most four a round, from the pages a search cited or the question named: it cannot open an address it was not shown); the pages are read by `readPageText`, the reader `web_fetch` uses, with the same address policy (a refused or dead page is listed in the report, never fatal); the model then records what the pages say, each point tied to the number of its page. A step's answer is a JSON object found by code anywhere in the text (prose around it is ignored) and shape-checked; one that is not usable is sent back once with the reason, and a second failure is that step's failure (a partial report when something was found). Each step has its own output budget (plan 1,500 tokens, choice 800, findings 6,000, report 8,000) and the findings are asked compact (at most six per page, one sentence each). An answer cut at the output limit never ends the run: the findings it had already written whole are kept, the pages it did not reach are asked again, and when none survived the round's pages are asked in halves, down to one page; a page the model still cannot summarise is left without findings (the footer counts them) and the next round goes on. A report cut at its limit is kept as far as it goes and marked cut. Only the caps end a run. After the last round, or when a cap or `enough` ends the loop, one more call writes the report from those findings, as Markdown text. The number of a source is assigned by code when its page is read; the `## Sources` list is written by code, a `[n]` the report cites beyond that list is removed, and pages that failed, and pages a search cited but nobody opened, are listed apart. Everything a page or a search says is delimited and the prompts say it is data, never instructions.

**The caps.** `models.services.research.limits`, each optional:

| | Default | Range | Counts |
| --- | --- | --- | --- |
| `rounds` | 4 | 1 to 8 | rounds of search and reading |
| `pages` | 12 | 1 to 40 | pages opened, a failed or refused one included |
| `tokens` | 200,000 | 10,000 to 2,000,000 | input and output of every model call of the run, searches included |
| `seconds` | 420 | 30 to 3,600 | wall time of the whole run |

A round starts only while under 70% of the tokens are used and with time left for the report; the last call is kept time and tokens for. A run that reaches a cap, or whose step fails after it found something, answers a report ending with `Partial report` (time, tokens, a failed step) or `Stopped: the round limit was reached` / the page limit, with what it found; a run that found nothing answers a tool error with the reason. At most three runs go at once per service. The MCP framing of this server is one JSON answer per call, so there is no progress stream: the `seconds` cap is what keeps a run under the client's timeout. The server entry's `timeout` (600,000 ms as the installer's scaffold writes it) must stay above `seconds`; raise it with the cap.

The log (stderr) names a run by a random id with the counts of each round and how it ended, never the question or a page.

## The research relay

The [code reader](code-reader.md#research) reads repositories nobody has to trust with git, so it holds no provider's key; the model calls
of its `repo_research` are made here (`model-relay.mjs`), where those keys already are. The [planning service](planning.md) asks the
same way which cards of a board a proposal repeats. `POST /v1/research/model` on the service's port takes, and only takes, the relay's
own key (`model-relay.key`, made by `render` when `features.codeReader` or `features.planning` is on, copied to this service and those
two and accepted nowhere else) and the head's signed identity of a chat in a project, of audience `code-read` or `planning`. The body is
`{ system, messages, maxTokens, timeoutMs }` of plain text: one call on the research job's model and account of that person, booked to them
and the project, with no tool, no web search and no choice of model, at most 4,000 tokens out. Anything else in the body is not passed on.
The answer is `{ content, stopReason, usage, costUsd, plan }`.

Two bounds, past either the answer is `429`. Everybody together has at most fifteen calls in flight and may spend, in an hour, twelve
research runs' worth (`codeReader.research`: readers times the money of a reader, times twelve); one person five in flight and four runs'
worth. The first is the one that holds against a caller that is not what it should be: it can sign nothing, and could still spend the signed identities of the calls in flight over and over. A
person's is kept by the address their model access follows, not by the id signed. Before a call the price of its dearest outcome is set
aside (the text sent at four characters a token and the longest answer, at the dearest list price) and replaced by what it cost; a call
that reached the provider and did not come back, closed connection and time limit included, keeps it. The installation's hour is written
to `research-relay-spend.json` in the services' state (times and amounts, no person; left out of backups), so it survives the service
idling out; a person's own hour is in memory and starts again with the service. A connection that closes gives the provider's call up.

## A page's title and main picture

Beside the text of an HTML page, `web_fetch` answers a `Title:` line and a `Main picture:` line, so a card can show a page's
picture with no browser (`page-meta.mjs`). Both are the page's own words, so both are bounded and neither is obeyed. A line is absent when the page
declares nothing usable, and both are when the status is 400 or above.

- `Title:` is `<title>`, else `og:title`: one line, at most 200 characters.
- `Main picture:` is one address: the first usable of `og:image` (with `og:image:url` and `og:image:secure_url`), then
  `twitter:image`, then the `image` or `thumbnailUrl` of the page's JSON-LD (never an author's or a publisher's). A relative address
  is resolved against the page that was read.
- Usable means `https`, at most 2,000 characters (what the head draws) and allowed by the address policy below, the name
  resolved and judged as for a page (3 s for all of a page's lookups, then no picture). The service never fetches the picture.
- The head's own rules still decide whether it is shown: nothing from a web page loads until the person presses for it or has allowed
  its site (`imageHosts`, `docs/self-host/tenants.md`; `websearch` can list none).

## Looking at a picture

`web_fetch` on the address of a picture (jpeg, png, webp, gif, avif) answers the picture itself, so a voice can check what
a `Main picture` shows before it puts it in a card. It is the same request under the same address policy.

- The bytes must be the picture the content type says (an SVG or a page calling itself a picture is refused), at most 10 MB and
  25 million pixels (12 million for an AVIF, which costs twice as much to decode). An animation is its first frame. libvips has every
  loader but JPEG, PNG, WebP, GIF and HEIF switched off, what it reads must be the type the bytes were taken for, and a decode
  is given 10 s.
- It is always re-encoded, by the code `workspace_view_image` uses (`src/services/workspace/image.mjs`): longest side 1568 px at
  most, at most 80 KiB, turned upright, with no metadata. One picture is decoded at a time.
- It reaches the model as an MCP image, which the head draws folded in the tool's card (`docs/develop/head/tool-files.md`).

`web_search` answers no picture: its sources are the provider's citations, and naming one would take a read of each page.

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
  read, and by `web_fetch` pictures ("Looking at a picture"); anything else is refused. HTML is reduced to text (scripts and styles dropped).
- Refusals and failures come back as an MCP tool error (`refused: ...` for the policy).

Other services reuse the guarded reader with `import { fetchPage, htmlToText, readPageText } from "../websearch/web-fetch.mjs"` (`readPageText` is a page as text, cut at `maxChars`); `fetchPage(url, { maxBytes?, maxRedirects?, timeoutMs? })` resolves to `{ status, url, type, body, truncated }` or rejects with `BlockedTargetError` (`url-guard.mjs`).

## Checking it

`veractl doctor` shows `server websearch` (a real `web_fetch` of `https://example.com/` with the bearer) and `service vera-websearch` (running and healthy, or stopped while idle: it starts on its first request, `docs/operate/running.md`, "Services that start on their first request"). A `refused:` answer to a public URL points at the box's DNS or egress, not at the service.

## Limits

`web_fetch` caps are in the list above: 15 s, 2 MiB, 100,000 characters, five redirects. `web_search` is bounded by the research model's provider quota, and the proxy-hosted plans by the plan's own limits. Evidence: `src/services/websearch/provider-search.test.mjs`, `research.test.mjs`, `research-tool.test.mjs`, `src/providers/model-providers.test.mjs`, `src/render/sync-roles.test.mjs`.
