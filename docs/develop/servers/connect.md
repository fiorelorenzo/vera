# The connect service

A hosted Vera has one app of its own at each provider, and a provider accepts one return address, or few. The connect service (`src/services/connect`) is that address and the only holder of the apps' client secrets: it finishes every tenant's sign-ins, hands the tokens to the tenant that asked, renews and revokes them, and keeps none. It is part of a hosted deployment alone. An installation at home has no such service and nothing in it changes: each server signs in with its own client, directly.

## What a tenant sets

```yaml
connect:
  url: https://connect.example.com
servers:
  - name: tracker
    auth: { kind: oauth, connect: tracker, scope: read }
```

`connect.url` alone changes nothing. A server with `servers.auth.connect` signs in with Vera's app at that provider and takes no client of its own (`scope` is the only other field). The render gives the head the service's addresses and the client id `vera-connect:<provider>`, so switching a server to or from Vera's app makes each person sign in again.

**Which server may receive the tokens is the service's to say, not the tenant's.** An administrator, and a person adding a connector of their own, choose a server's address, and the app at the provider is Vera's. So each app lists its MCP server addresses (`providers.<name>.servers`), the head sends the server's address when it starts a sign-in, trades a code and renews, and the service refuses one that is not listed, whole. The head also talks to no other connect service than the one its environment names (`TENANT_CONNECT_URL`, rendered from `connect.url`), whatever a server's configuration says, and revokes a token of Vera's app there or nowhere.

Today this covers the sign-in of MCP connectors. The GitHub App's people's sign-ins, Vera Code's Linear app and the Google accounts still use the installation's own apps.

## A sign-in

1. The head asks `POST /v1/start` with the provider, the server's name and the scopes, signed as the person (`x-vera-identity`, audience `connect`, [the signed identity](../identity.md)). It gets a state and the address to open.
2. The person's browser opens `GET /start?state=...`. The service sets a cookie that binds the sign-in to this browser and redirects to the provider, with `<publicUrl>/callback` as the return address and a PKCE challenge where the provider has it.
3. The provider sends the browser to `GET /callback`. The service checks the state and the cookie and redirects to the tenant's own `/api/mcp/<server>/oauth/callback`, at the address it has registered for that tenant.
4. The head checks, as for any sign-in, that this browser is the one of the person who started it, and only then asks `POST /v1/token` to trade the code. The answer carries the tokens, which the head stores as it stores any other.

A state is signed by the service, names the tenant, the person, the server and the provider, lasts ten minutes, and is traded once. Refused: a state that was altered, is too old or was used; one opened or answered in another browser; a trade asked by another tenant or another person; a code that did not come back with that state. The browser check of step 4 is what stops a person from sending somebody else the address of their own sign-in.

A refresh token is handed out tagged for its tenant and person (`vc1.<tag>.<token>`). `POST /v1/token` with `grant_type: refresh_token` renews it for them alone, so a token that leaks cannot be renewed through another tenant. `POST /v1/revoke` takes a token back. A provider's refusal reaches the head as its code (`invalid_grant` sends the person to sign in again); a provider that does not answer is a 503 and is asked again later.

## Running it

```sh
node src/services/connect/server.mjs --config connect.json
```

It runs from the services image, listens on loopback by default (`listen`, `port`) and expects TLS in front of it. Whatever terminates TLS must log no query string: `/start` and `/callback` carry states and codes there. Paths in the file are relative to it.

```json
{
  "publicUrl": "https://connect.example.com",
  "stateDir": "state",
  "keyFile": "connect.key",
  "tenants": {
    "acme": { "url": "https://acme.example.com", "keyring": "tenants/acme/keyring.json" }
  },
  "providers": {
    "tracker": {
      "clientId": "...",
      "clientSecretFile": "secrets/tracker",
      "authorizationUrl": "https://tracker.example.com/oauth/authorize",
      "tokenUrl": "https://tracker.example.com/oauth/token",
      "revocationUrl": "https://tracker.example.com/oauth/revoke",
      "tokenAuth": "client_secret_post",
      "pkce": true,
      "scopes": "read write",
      "servers": ["https://mcp.tracker.example.com/mcp"],
      "params": { "prompt": "consent" }
    }
  }
}
```

- `tenants.<id>.url` is the head's public address (its `DOMAIN_SERVER`), and `keyring` the public keys its render made (`<config home>/identity/<id>.keyring/keyring.json`). Only the head's key is taken.
- **Only heads that Vera runs are listed under `tenants`, never a self-hosted installation.** What stops one person from sending another the address of their own sign-in is the head's check of the browser at its callback, not the service. Whoever runs a listed head can skip it, take the code and trade it with their own key, and receive the other person's tokens.
- `providers.<name>.scopes` is what the app is registered for, and `servers` the MCP addresses its tokens are for; both are required. A tenant may ask for some of the scopes, never for others. `pkce` is on unless said otherwise, `tokenAuth` is `client_secret_post` unless said otherwise.
- A tenant or a provider added to the file applies without a restart.
- `keyFile` is the service's own secret, made at the first start. Replacing it ends the sign-ins in flight and every renewal: people sign in again.

It writes one file, `<stateDir>/connect-flows.json`: hashes of the sign-ins in flight under their random number, dropped after ten minutes. It holds no token, code or name. Its log is one JSON line per event with the tenant, the provider and a short code.

One process writes that file, so the service runs as one instance.
