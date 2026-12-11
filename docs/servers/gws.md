# gws

Google Workspace over MCP, per USER (LOR-411). This is the tenant-side connector for the
`gws` compose service (`deploy/compose/compose.yml`): the Google Workspace MCP server
(`taylorwilsdon/google_workspace_mcp`, AGPL-3.0, mirror level: pinned by tag AND digest, never
forked, never patched) running as its own OAuth 2.1 authorization server, so each LibreChat user
authorizes with their own Google account and the assistant answers AS that person.

Different in kind from the single-account Workspace servers, which a single-owner box runs one per Google
account (`gws-personal`, `gws-acme` in the `homebase` fixture): each of those holds ONE account's OAuth, is reached over
loopback with no credential in the head's container, and has no authorization server of its own. A tenant on a box that is only
Docker has the install run them too (`gws-accounts`, "Several accounts" below); the two never share a process, since the
upstream server refuses single-user mode beside OAuth 2.1. Here the `gws` container IS the authorization server, and there is no shared account at
all.

## What turns it on

There is no `features` flag. The gate is the tenant's own server list: any server declaring
`auth.kind: oauth-user` (see below) makes `render.mjs` add the `gws` profile to `compose.env`,
makes `render-nginx.mjs` emit the AS's proxy locations into the vhost, and makes `doctor` check
the container's health. No such server, none of that exists.

## Tenant-side shape

```yaml
servers:
  - name: gws
    transport:
      kind: streamable-http
      url: http://127.0.0.1:8780/mcp
    auth:
      kind: oauth-user
      clientIdRef: GOOGLE_MCP_CLIENT_ID
      clientSecretRef: GOOGLE_MCP_CLIENT_SECRET
    chatMenu: true
    timeout: 60000
    identity: acme-workspace
```

- `clientIdRef`/`clientSecretRef` are REQUIRED on this arm: the server cannot run without a
  Google OAuth client of the tenant's own. They are named `GOOGLE_MCP_*`, never
  `GOOGLE_CLIENT_ID`: the fork reads that bare name for its own Google social login
  (`api/server/socialLogins.js:91` at `product`), every credential ref lands in the one
  `secrets.env` both containers read, and a shared name would silently hand one service the
  other's client. `render-env.mjs`'s `CREDENTIAL_ENV_ALIASES` bridges to the names the image
  reads (`GOOGLE_OAUTH_CLIENT_ID`/`GOOGLE_OAUTH_CLIENT_SECRET`).
- `scope` is optional and a client tenant should leave it UNSET. With no pinned scope, LibreChat's
  Dynamic Client Registration request asks for exactly the scopes the AS advertises as
  `scopes_supported`, which upstream derives from the services the server itself enables
  (verified against the v1.28.0 image, 2026-09-22: the advertised list is the API scopes of the
  enabled tool set plus the identity scopes `openid`, `userinfo.email`, `userinfo.profile`).
  A pinned scope overrides that list, and a scope list missing the identity part would break
  the session-to-email binding the whole isolation story rests on. If a tenant ever pins one,
  it must include those three.
- `chatMenu: true` deviates from every other server in this repo, deliberately: the composer's
  picker is where a user starts their OWN authorize flow. With `chatMenu: false` the only door
  is the voice's tool call, and this server's point is that the human decides which Google
  account backs the session.
- `identity` is free text naming the Workspace domain this server reaches
  (`acme-workspace` = "the asking user's own @acme.example.com account"), not an account the
  tenant owns. It is honest because the server acts as whoever authenticated.

## Provisioning (operator steps, never automated by a renderer)

1. Google Cloud project of the tenant's own (the client's, never the operator's): OAuth client,
   type Web. Authorized redirect URI: `https://<tenant domain>/oauth2callback` (the SERVER's
   Google login, not LibreChat's `/api/auth/openid/callback`, which LOR-400 already registered).
   Other Google settings: none needed beyond enabling the Workspace APIs the tool set uses.
2. `<clients dir>/<tenant>/google-mcp-client-id.secret` and
   `google-mcp-client-secret.secret` (or the tenant's `deploy.credentialRoot`), mode 0600,
   matching the `clientIdRef`/`clientSecretRef` names.
3. The state directory the container writes into must belong to uid 1000 before first boot:
   `install -d -o 1000 -g 1000 <ASSISTANT_DATA>/gws`. Measured the failure the other way: a
   root-owned bind source makes the container exit on `Permission denied` creating its
   credentials dir (Docker creates a missing bind parent as root).
4. `assistant render all && assistant up`; `assistant doctor --tenant <id>` must show
   `gws gws: pass` next to the usual rows.

## What a proxy must carry

The AS's endpoint paths are FIXED upstream routes (no root-path setting exists in v1.28.0):
`/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource/mcp`,
`/authorize`, `/token`, `/register`, `/consent`, `/oauth2callback`, `/attachments/`. The
rendered vhost proxies each to `127.0.0.1:8780` unrewritten (`site.conf.tmpl`'s `{{#if gws}}`
block). The known collision, stated plainly: `location /register` shadows LibreChat's signup
PAGE. That is acceptable exactly where this profile runs, because a tenant running its own AS is
a google-sso tenant whose signup form is already never shown (`ALLOW_REGISTRATION=false`,
LOR-400). On `tunnel` the equivalent is ordered path ingress in
the tunnel's routing table (`<state>/tunnel/config.yml`, `hostname + path` rules for the same paths).

## The isolation runbook (the gate LOR-411 turns on)

Upstream's multi-user mode is its flagship feature and its maintainer asserts it works
(closed as completed in upstream issue #162, an unreproduced report of cross-user bleed);
this repo does not take that on trust for a connector that hands twenty people's inboxes to a
model. The connector ships DISABLED in a client's `tenant.yaml` (the block is commented
out, the fixture in `packages/core/tenant.acme.fixture.yaml` carries the live shape so every
renderer is proven against it) until this runbook passes end to end with two real accounts.
Uncommenting the server block IS turning the connector on.

Two accounts on the tenant's domain, A = `ana.costa@acme.example.com`, B = `ben.ortiz@acme.example.com`, plus one external
address the accounts can both see. Run against the live instance.

1. **Sign in as A** in a browser profile that has never authorized the app. Open the composer's
   server picker, `gws`, authorize, complete Google's consent with A's credentials.
   Expected: the picker flips to connected without an error card.
2. **A reads A's mail**: ask "what was my last email today?" Expected: a real subject from
   A's mailbox. Record it; B must never see it.
3. **Sign in as B** in a DIFFERENT browser profile (or private window), authorize with B's
   Google credentials.
4. **B asks the same question.** Expected: a subject from B's mailbox, and NOT the one A got.
   This is the load-bearing step: the AS binds each MCP session to the email the Google token
   introspection returned (`auth/oauth21_session_store.py:679-691` at v1.28.0), immutably for
   the session's life.
5. **Cross-tenant probe**: as B, ask for a Drive file that only A owns and has never shared.
   Expected: not found (the appData/ownership scopes B's token does not see A's files).
6. **Write gate**: as A, ask to send an email to the external address. Expected: the approval
   card (`send_gmail_message` is in the voice's `approval.ask`), and the sent message's
   `From` is A's address, verified from the external inbox.
7. **Restart persistence**: `docker compose restart gws`, then as A ask the step-2 question
   again WITHOUT re-authorizing. Expected: works - the disk-backed session store survived the
   restart (this is why `WORKSPACE_MCP_OAUTH_PROXY_STORAGE_BACKEND=disk` is set; the in-memory
   default would have forced a re-auth and hidden a store bug behind a consent screen).
8. **Revocation**: as A, revoke the app at myaccount.google.com/permissions. Wait for token
   expiry (up to 1h), then as A ask the step-2 question. Expected: a fresh authorize prompt,
   never B's data, never a stale cached answer.

Record the result, including the exact build (image digest) and the two accounts' domains (not
addresses), in this file's "Runbook results" section below and in the Linear issue, then
uncomment the tenant block.

### What this runbook does NOT prove

- It cannot prove anything about LibreChat's own token-at-rest encryption beyond what LOR-373
  already covers; per-user OAuth tokens live in Mongo encrypted with `CREDS_KEY` like every
  other credential.
- A user who shares a browser profile with another user defeats step 4. The isolation is
  per Google authorization, not per browser; that is the product's standing assumption about
  accounts, not a connector gap.

## Runbook results

Not yet run. No second real mailbox of a client domain existed to test with when this shipped, and the sandbox
it shipped from has no interactive Google consent flow. The gate therefore holds: a client's
tenant file carries the server block commented out, and turning it on is an operator
act gated by the eight steps above.

## Several accounts, run by the install (LOR-766)

A person with more than one Google account (a personal one, a client's, a shared mailbox) gives each its own server, the shape the single-account servers above have always had, and has the install run them. A server of the tenant file that says
`hosted: { kind: google-workspace }` is one account, served by the `gws-accounts` compose service (`deploy/compose/compose.yml`; `packages/gws/`):

```yaml
servers:
  - name: gws-personal
    transport: { kind: streamable-http, url: http://127.0.0.1:8771/mcp }
    auth: { kind: none }
    chatMenu: false
    timeout: 60000
    identity: personal
    fileLinks: [/attachments/]
    hosted:
      kind: google-workspace
      clientFile: google-oauth-personal.pat     # a file under <clients dir>/<tenant>/: the Google OAuth client JSON of this account
      email: me@example.com                     # optional: pin the account before its first sign-in
  - name: gws-work
    transport: { kind: streamable-http, url: http://127.0.0.1:8772/mcp }
    # ... as above, its own client file and port
```

- **One process per account.** The container's entrypoint (`packages/gws/accounts.py`) starts one `guard.py` per `hosted` server, on the port of the server's url (127.0.0.1, 1024 and up, never 8780, a port another hosted server or the install already has), with the
  account's own OAuth client in that process's environment only (never a file, argv or the parent's environment) and its own store, `data/gws-accounts/<server name>/{credentials,logs}`. A process that dies is started again with a growing delay; the others are not touched.
  The Google client is the JSON Google gives (`installed` or `web`); it reaches the container as a copy of its own (`<state>/svc/gws-accounts/credentials`), and it is a file name, not a `credentials:` entry, so `secrets.env` and the head never hold it. A file made from the Settings
  area is sealed by the vault under `<tenant>/<file name>` (as a `credentials:` entry's is under `<tenant>/<name>`) and opened by the render, on the administrator's side, only for that copy.
- **Each process is pinned to its account.** `guard.py` is the guard the single-account servers ran on a host (LOR-345) adapted to this layout: the account is the one its store already holds (or `hosted.email`, before a first sign-in), and a tool call for any other address
  is refused before it can start an OAuth flow, naming the sibling server that holds that address ("gws-work is pinned to the Google account ... call gws-personal instead"). Without it, a call with another address would have answered with an authorization link for the other mailbox inside this one's Google project.
- **The image is `gws`'s.** One tag and digest for both (a test keeps them equal). The guard does what it did against workspace-mcp 1.24.1: it replaces `auth.service_decorator._authenticate_service` and sets `USER_GOOGLE_EMAIL`; both exist, with the same signature, in the 1.28.0 image
  (read 2026-11-01). The upgrade procedure below applies to this container too, and adds one step: start it, call a tool with another address, and expect the refusal.
- **Carrying an account over from a host server.** Copy the OAuth client file to `<clients dir>/<tenant>/<clientFile>` and the stored sign-in, `~/.local/state/agents-mcp/<client>/google[-<mailbox>]/credentials/<address>.json`, to `<data dir>/gws-accounts/<server name>/credentials/`
  (`install -d -o 1000 -g 1000`, the file 0600). Nothing is asked of Google again: the refresh token is the account's. Keep the port the host server had when the client was registered as a web client with that redirect address; a desktop client takes any port. Stop the old `gws-*.service`
  first: two processes cannot be on one port, and one account's refresh token rotates.
- **A first sign-in** (no stored sign-in yet): the redirect address is `http://localhost:<port>/oauth2callback`, which only means something on the machine whose browser signs in. From the Settings area it is done for you on a browser's screen inside the installation
  ("Adding an account from the Settings area" below). By hand: forward the port to the machine whose browser signs in (`ssh -L <port>:127.0.0.1:<port> <box>`), then call any tool of the server once and open the link it answers with.
- **What `doctor` proves.** The container is running and healthy (every account answers `/health`), and each hosted server answers `tools/list` through its own port. A call that reaches Google needs the account's own sign-in, so `doctor` does not make one.

### Measured

See `docs/design/install-proof-2026-11-01.md`: two accounts in the real image, the guard refusing in both directions, and the container healthy under `docker compose`.

## Adding an account from the Settings area (LOR-800)

On a compose install an administrator adds a Google account from the Connectors area, "Add a connector", Google Workspace, with no edit of the tenant file. Each run of the wizard adds one account (its own server, port from 8771 to 8779, client file and sign-in);
`docs/servers/settings.md`, "A Google account from the catalog", has the routes and what each judges. It needs `connectors.add_supported` and `credentials.write`. The steps:

1. **Make a Google OAuth client of type Desktop app**, in a Google Cloud project of the person's own (any Google account may own it; it does not have to be the one added). In the Google Cloud console: make a project (the project picker, New project, Create); turn on the Gmail, Drive,
   Calendar, Docs, Sheets, Slides and Forms APIs (the wizard links each one); open Google Auth Platform and choose Get started (an app name, the person's email as support address, External as audience, the person's email as contact, agree, Create); open Audience and choose Publish app
   (an External app left in Testing has its sign-in ended by Google after seven days; an account of a Google Workspace organisation may choose Internal instead); open Clients, Create client, Application type Desktop app, Create; choose Download JSON. A **Desktop** client is
   needed because Google accepts any port of `http://localhost` for it: a Web client would need each account's redirect address registered one by one, and the wizard refuses it (`not_desktop`).
2. **The client file** is chosen in the wizard together with the account's Google address (which becomes `hosted.email`, so the account is pinned from its first start) and a short name. It is sent once, sealed by the vault, and never shown again.
3. **The account is added** (a change: the server and its mount on the chosen voices) and applied: `up` recreates the `gws-accounts` container (the digest of the accounts and their client files is a label of it, `compose.yml`), which starts the new process beside the others.
4. **Sign in with Google**, on a browser's screen inside the installation (`docs/servers/settings.md`, "Why the screen"): the account's own tool hands Google's link, the person signs in and agrees, and Google's redirect to `localhost` lands on a tab that cannot load it; the service
   reads the address from the tab and hands it to the account's own port. Without a browser harness, or when the person chooses their own browser, they open the link (or copy it into another browser or Chrome profile, the one already
   signed in to that Google account, LOR-843) and paste the address it ended on. Signing in as another Google account than the pinned one is refused (`wrong_account`).
5. **A check** calls `list_calendars` as the person over the head's own connection; the tools of this connector that only read run freely, the others (send, create, share, change) ask first.

Measured in `docs/design/google-wizard-proof-2026-11-02.md`: a second account added with a stand-in for Google's sign-in, the container recreated, the sign-in completed and `tools/list` answered.

## Files the server hands back (LOR-683)

Three tools save what they fetch and answer with a link instead of the bytes: `get_gmail_attachment_content`,
`get_drive_file_download_url` and `get_gmail_message_content` with `full`. workspace-mcp 1.24.1 writes the file under its
attachment directory (`WORKSPACE_ATTACHMENT_DIR`, mode 0600, kept one hour) and builds the link from `WORKSPACE_MCP_BASE_URI` and its
port (`http://localhost:8771/attachments/<uuid>`), served without authentication by `/attachments/{file_id}`. Neither the model nor the
owner can open that. The server has no inline mode a single-account install can use: `return_base64` on the Gmail tool appends the
whole file as base64 text (a 1 MB PDF becomes about 1.3 million characters of context, and a model cannot decode it), Drive has no such
argument, and stateless mode needs OAuth 2.1 and refuses single-user mode.

So the head fetches the link itself (`fileLinks`, `docs/tenants.md`; the mechanism is `docs/fork.md`, "A file a tool hands back by
link"). On the single-account host servers a tenant declares it once per server:

```yaml
servers:
  - name: gws-personal
    # ... transport, auth: none, identity as before
    fileLinks:
      - /attachments/
  - name: gws-seaview
    # ... as above
    fileLinks:
      - /attachments/
```

then `assistant up`. The compose `gws` service above writes its public origin into the links (`WORKSPACE_EXTERNAL_URL`), which is not its
transport's, so it declares nothing here and its links stay as the server wrote them.

What changes for a voice: the result of those three tools no longer carries a URL, it says the file is now a file of the conversation,
gives its `file_id` and carries its text (a PDF, Word or spreadsheet file read by the head's document parser, cut at
`fileConfig.fileTokenLimit`) or its picture. The chat shows the file as one chip under the name the person gave it. To attach it to a
mail, `send_gmail_message` and `draft_gmail_message` take `{"file_id": "<id>"}` in `attachments`, and the head sends the file itself
(LOR-911, `docs/fork.md`, "A file of the conversation sent by a tool"); a file the person attached to a message carries an id the same
way. A message is still forwarded whole with `forward_message_id` and `include_forwarded_attachments`.

## Upgrade procedure

Move the tag and the digest together in `deploy/compose/compose.yml` (the image line is
`1.28.0@sha256:56f120...`), re-run `packages/cli/compose.test.mjs`, and re-run steps 4, 7 and 8
of the runbook before pushing the tenant's stack - those three are the ones that would catch a
session-store regression, which is the only class of upstream change that can silently undo
isolation.
