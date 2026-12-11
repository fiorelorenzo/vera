# A shared account key: mount it read-only

Some hosted MCP servers authenticate with one API key generated once at account level (a
marketing platform's "MCP server API key", a billing vendor's restricted key). There is no
per-user OAuth: the key's own documentation says it grants the whole account, so every read it
makes, every record it shows, is the company's single account seen whole by whoever asks, and a
write would be the company's account acting with nobody's identity behind it. That is why such a
server is mounted **read-only, not per-user**. (Per-user servers: `docs/servers/per-user-server.md`.)

## Two layers, both present

- `approval.deny` on the server block, rendered into `endpoints.agents.toolApproval.deny`: write-family
  globs (`*upsert_*`, `*delete_*`, `*send_*`, `*cancel_*`, `*import_*`, `*unblock_*`, ...), refused
  at runtime by the SDK's policy hook (`deny -> ask -> allow -> bypass`) that no model judgement can
  wave through. The leading `*` keeps each glob independent of the tool's wire-name prefix. An
  over-broad deny can only ever cost a read call, while an under-broad one silently unmounts the
  read-only promise. Tools that send something to the vendor itself (a feedback tool) are denied
  too.
- the voice's `deny: <server>: [...]`: the exact non-read tools of the current list, so
  `sync-agents.mjs` never puts them in front of the model at all. The globs and the exact list are
  deliberately both present: the globs survive a rename the vendor ships tomorrow, the exact list
  keeps the sync's tool-count measurement honest.

## Re-deriving the list

The server may refuse unauthenticated `tools/list`, so this cannot be a cron; it is a step for
whoever next holds a token: `npx @modelcontextprotocol/inspector` against the URL with the bearer
header, `List Tools`, and everything whose name is not a read (`*_get_*`, `lookup`, `list_*`)
belongs on the write lists above. Record the count and the date next to the list. The same
`tools/list` round verifies the healthcheck actually answers.

## Healthcheck

A header-auth server is the one kind `doctor` CAN probe from the host: `checkServer`'s real path
runs `healthcheck` as one `tools/call`, never the `Initialized` banner. Pick the account-details or
a list call that needs no arguments, so a wrong or missing key shows up as this line failing and
its success or failure is a credential verdict, not a data question.

## The limit, in the user's language

Use the server's `limit` field (rendered into the per-server `description` the MCP picker shows)
to state the shared-key caveat in the tenant's default language: it is the one place a user reads
before they reach for the server.

## A billing vendor, read-only

A billing connector (`billing-production`, `payments-production`) is the same decision for a
different reason: the voice sees the same records as a coding worker started in the client's
project, and nothing it does should change one.

- The key is a restricted key named for the read-only role, created in the vendor's console in live
  mode through the client's browser profile (`docs/servers/browser-profile.md`): every resource on
  Read, none on Write. Write-only resources stay at None. Rotating it may need the account holder's
  phone, so note that next to the credential.
- A tool that writes (`*_api_write`) is denied structurally even though the key could not write
  anyway: a widened key later still cannot move money from a chat. A tool that posts feedback to
  the vendor is denied too.
- Every tool is deferred behind `tool_search`, so the voice's eager ceiling is untouched.
- An OAuth-style passthrough for a server that wants a key answers 401 `missing_api_key`: the
  server wants a key, not a grant.
- The healthcheck is the account-info (or the cheapest list) call.
