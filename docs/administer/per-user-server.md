<!-- reference: English only -->

# Servers that act as the signed-in person

On a client tenant with several users, "what can this server see" should have a per-person
answer: your own account, your own deals, your own week. Three ways to get there, and one
anti-pattern.

## 1. LibreChat's own per-user OAuth (`auth.kind: oauth`)

The user signs in as themselves from the composer's server picker, and the token is stored in
Mongo under their own id (the fork's `MCPOAuthHandler`/`MCPTokenStorage`). A configured `oauth`
block makes the connection user-scoped (`requiresUserScopedConnection`,
`apps/librechat/packages/api/src/mcp/utils.ts`). Three shapes of authorization server:

- **Dynamic Client Registration.** The server's `.well-known/oauth-authorization-server`
  advertises a `registration_endpoint`. There is no client id, no secret and no API token to
  place: no `oauth` block beyond `scope`, LibreChat registers its own client and holds the
  per-user token itself. `requiresOAuth` is left to auto-detect (a server declared `auth: none` is not: it renders `requiresOAuth: false`, so a public server
  that only advertises an optional OAuth never asks anybody to sign in). A notetaker or a tracker
  (`docs/administer/tracker.md`) usually looks like this. It authenticates by OAuth rather than a
  static bearer, so it cannot be wired from a file: somebody signs in from a browser, once, and
  until then the server sits unauthenticated and its tools are absent. `MCP_OAUTH_ON_AUTH_ERROR=false`
  in the env file does not block this: that setting stops a 401 from *inventing* an OAuth flow on
  a server that wanted a header, and these servers really do want OAuth.
- **A registered client.** The metadata carries no `registration_endpoint`, so the tenant's admin
  creates a connector in the vendor's developer console and the two resulting values go into the
  tenant's credential refs (`<VENDOR>_<TENANT>_CLIENT_ID`/`_CLIENT_SECRET`).
  `tokenExchangeMethod: default_post` is the tenant-file spelling of the advertised
  `client_secret_post`. PKCE is not a configuration item: LibreChat's MCP OAuth always sends a
  `code_verifier` with S256. No `scope` is requested when the vendor decides scopes at install
  time from the tools it exposes (an empty `scopes_supported` in the metadata says the same).
- **A confidential app whose endpoints split user and bot scopes.** Some vendors' better-known
  `oauth/v2/authorize` separates `scope` (bot) from a SEPARATE `user_scope` parameter, and
  LibreChat's oauth schema carries one `scope` string with no second field. Sending user scopes
  as `scope` there requests them as bot scopes instead. Use the vendor's user-only pair of
  endpoints (the Slack MCP server's `oauth/v2_user/authorize` + `api/oauth.v2.user.access`), whose
  `scope` IS the user-scope list because the endpoint issues nothing else.
  `tokenExchangeMethod: basic_auth_header` follows the vendor's own preference for client
  credentials. Request only scopes the vendor's table cites for read tools: a tool that cannot be
  granted is a stronger promise than a tool that is denied, so the mount needs no `approval`
  list. A server of the same name on two tenants is two clients, with two apps and two credential
  roots, never shared.

Pin the redirect URL explicitly in the tenant (`veractl render librechat --tenant <id>` prints
it: `https://<domain>/api/mcp/<server>/oauth/callback`, the value the fork derives from
`DOMAIN_SERVER`), so the string registered at the vendor and the string sent cannot quietly
diverge.

### Gating writes on an OAuth server

`writeTools: [manage_*]` gates a write-capable family by name with the in-chat confirm click
, so a tool the vendor adds later in that family is confirmed before it can run. With
`gateUnclassified: true` and the read tools listed by name as `readTools`, a tool that is neither
a write nor a listed read asks too, so a new name cannot slip through
un-gated. The list is unproven against a live `tools/list` because `doctor` cannot call an
`oauth` server.

### The healthcheck for a per-user server

`doctor` runs no host probe against an `oauth` server: the token lives in Mongo under a user id,
and `checkServer` reports that reason. The `healthcheck` field still names the one real
`tools/call` that proves the server for a signed-in user (a no-argument read such as the
account-details call), and that is the verification step in `docs/self-host/tenants.md`'s connector
runbook: a `tools/call`, never the `Initialized` banner (`docs/operate/cli.md`).

## 2. A personal token minted by the person

When the vendor offers a self-service token page, the bearer is a PERSONAL token labelled for the
Vera, revocable from that page without touching any other consumer. It is NEVER the service
token that sees everybody: what a call can see is then decided by the token's owner and never by
what the caller declares. Proof that a call carried this credential and not the session is the
token's `lastUsedAt` moving on the settings page. A read-only surface that is generated from the
product's own OpenAPI document needs no deny list, and a route added on the product's side
shows up without anybody remembering this page exists.

## 3. A per-user authorization server in a container

`docs/develop/servers/gws.md`: the container IS the authorization server and there is no shared account
at all.

## The anti-pattern: one shared key presented as per-user

A key that grants the whole account behind a server that has no per-user OAuth is not per-user, and
the tenant must say so where users will read it: `docs/administer/shared-key-readonly.md`.
