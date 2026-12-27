# Google Workspace (gws)

Google Workspace over MCP: Gmail, Drive, Calendar, Docs, Sheets, Slides and Forms as tools of a voice, acting as a Google account of the person who asked. The product runs the Google Workspace MCP server (`taylorwilsdon/google_workspace_mcp`, AGPL-3.0, pinned by tag and digest, never forked or patched) in two shapes, which never share a process (the upstream server refuses single-user mode beside OAuth 2.1):

- **`gws`**: the container is its own OAuth 2.1 authorization server, so each user of the head authorizes with their own Google account and the assistant answers as that person. No shared account exists. This is the shape for a team.
- **`gws-accounts`**: one process per Google account the installation hosts (a personal one, a client's, a shared mailbox), each pinned to its one account behind a guard and running only while it is used. A person adds one from the Connectors area. See "Several accounts, run by the install".

## Where it runs

| | `gws` | `gws-accounts` |
| --- | --- | --- |
| Compose service | `gws` (container `vera-gws`, profile `gws`) | `gws-accounts` (container `vera-gws-accounts`, profile `gws-accounts`) |
| Port | 8780 on loopback (host network) | one loopback port per account, 8771 to 8779 from the Settings wizard |
| Code | the upstream image, started through `sidecars/gws/thumbnail.py`; routes in `src/install/caddy.mjs` | `sidecars/gws/accounts.py` (supervisor), `sidecars/gws/lazyproxy.py` (the listener that starts a process on the first call), `sidecars/gws/guard.py`, `sidecars/gws/thumbnail.py`, `sidecars/gws/healthcheck.py` |
| State | `<VERA_DATA>/gws`, owned by uid 1000 | `<data dir>/gws-accounts/<server name>/{credentials,logs}` |
| Turned on by | any server with `auth.kind: oauth-user` (no `features` flag) | any server with `hosted: { kind: google-workspace }` |

Both services use the same image (a test keeps the two pins equal) and run with a read-only root, no capability and `no-new-privileges`.

## What it is given, and what it never sees

The `gws` container gets the Google OAuth client of the tenant (`GOOGLE_MCP_CLIENT_ID`, `GOOGLE_MCP_CLIENT_SECRET`) and nothing of the head's other credentials. A user's Google tokens live in the head's Mongo, encrypted with `CREDS_KEY` like every other credential, and the container's own session store on disk. A `gws-accounts` process gets only its own account's OAuth client, in that process's environment, never in a file, argv or the parent's environment; one account's process cannot call another's address. The head never holds a hosted account's client file.

## What turns `gws` on

There is no `features` flag. The gate is the tenant's own server list: any server declaring `auth.kind: oauth-user` makes `veractl render` add the `gws` profile to `compose.env`, makes the rendered Caddy site (or the tunnel's ingress) carry the authorization server's paths, and makes `veractl doctor` check the container's health. No such server, none of that exists.

## Configuration in `tenant.yaml`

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
    identity: example-workspace
credentials:
  GOOGLE_MCP_CLIENT_ID: google-mcp-client-id.secret
  GOOGLE_MCP_CLIENT_SECRET: google-mcp-client-secret.secret
```

- `clientIdRef` and `clientSecretRef` are required on this arm: the server cannot run without a Google OAuth client of the tenant's own. They are named `GOOGLE_MCP_*`, never `GOOGLE_CLIENT_ID`: the fork reads that bare name for its own Google social login, every credential ref lands in the head's `secrets.env`, and a shared name would silently hand one service the other's client. The render gives the `gws` container its two values alone, in `<state>/gws.env`. `CREDENTIAL_ENV_ALIASES` in `src/render/render-env.mjs` bridges to the names the image reads (`GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`).
- `scope` is optional and should be left unset. With no pinned scope, LibreChat's Dynamic Client Registration request asks for exactly the scopes the authorization server advertises as `scopes_supported`, which upstream derives from the services the server enables (the API scopes of the enabled tool set plus the identity scopes `openid`, `userinfo.email`, `userinfo.profile`). A pinned scope overrides that list, and a list missing the identity part would break the session-to-email binding the whole isolation story rests on; if one is pinned it must include those three.
- `chatMenu: true` differs from every other server, deliberately: the composer's picker is where a user starts their own authorize flow. With `chatMenu: false` the only door is the voice's tool call, and the point of this server is that the human decides which Google account backs the session.
- `identity` is free text naming the Workspace domain the server reaches ("the asking user's own @example.com account"), not an account the tenant owns. It is honest because the server acts as whoever authenticated.

## Provisioning

1. Make a Google Cloud project of the tenant's own, with an OAuth client of type Web. Authorized redirect URI: `https://<tenant domain>/oauth2callback` (the server's own Google login, not LibreChat's `/api/auth/openid/callback`). Enable the Workspace APIs the tool set uses.
2. Write `<clients dir>/<tenant id>/google-mcp-client-id.secret` and `google-mcp-client-secret.secret`, mode 0600, matching the credential names.
3. Give the state directory to uid 1000 before the first boot: `install -d -o 1000 -g 1000 <VERA_DATA>/gws`. A root-owned bind source makes the container exit on `Permission denied` creating its credentials directory, because Docker creates a missing bind parent as root.
4. `veractl render all && veractl up`, then `veractl doctor --tenant <id>`, which must show `gws gws: pass`.

## What a proxy must carry

The authorization server's endpoint paths are fixed upstream routes: `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource/mcp`, `/authorize`, `/token`, `/register`, `/consent`, `/oauth2callback`, `/attachments/`. The rendered Caddy site (`src/install/caddy.mjs`, `GWS_PATHS`) proxies each to `127.0.0.1:8780` unrewritten. One collision: `location /register` shadows LibreChat's signup page. That is acceptable where this profile runs, because a tenant running its own authorization server is a company sign-in (`oidc`) tenant whose signup form is never shown (`ALLOW_REGISTRATION=false`). On `tunnel` the equivalent is ordered path ingress in the tunnel's routing table (`<state>/tunnel/config.yml`, `hostname + path` rules for the same paths).

## The isolation runbook

Upstream's multi-user mode is its main feature and its maintainer says it works, but a connector that hands several people's inboxes to a model should not be turned on on trust. Run this against the live instance with two real accounts on the tenant's domain (A and B) and one external address both can see, before you give the connector to a team. Keep it commented out in `tenant.yaml` until it passes; uncommenting the server block is turning the connector on.

1. **Sign in as A** in a browser profile that has never authorized the app. Open the composer's server picker, `gws`, authorize, complete Google's consent. Expected: the picker flips to connected without an error card.
2. **A reads A's mail**: ask "what was my last email today?" Expected: a real subject from A's mailbox. Note it; B must never see it.
3. **Sign in as B** in a different browser profile (or a private window) with B's Google credentials.
4. **B asks the same question.** Expected: a subject from B's mailbox, not A's. This is the load-bearing step: the authorization server binds each MCP session to the email the Google token introspection returned (`auth/oauth21_session_store.py` upstream), immutably for the session's life.
5. **Cross-account probe**: as B, ask for a Drive file only A owns and has never shared. Expected: not found.
6. **Write gate**: as A, ask to send an email to the external address. Expected: the approval card (`send_gmail_message` is in the voice's `approval.ask`), and the sent message's `From` is A's address, checked from the external inbox.
7. **Restart persistence**: `docker compose restart gws`, then as A ask the step-2 question again without re-authorizing. Expected: it works, because the disk-backed session store survived (`WORKSPACE_MCP_OAUTH_PROXY_STORAGE_BACKEND=disk`; the in-memory default would force a re-auth and hide a store bug behind a consent screen).
8. **Revocation**: as A, revoke the app at myaccount.google.com/permissions, wait for token expiry (up to an hour), then ask the step-2 question. Expected: a fresh authorize prompt, never B's data and never a stale cached answer.

What the runbook does not prove: it says nothing about LibreChat's own token-at-rest encryption beyond what the head already does (per-user OAuth tokens live in Mongo encrypted with `CREDS_KEY`), and a user who shares a browser profile with another defeats step 4. The isolation is per Google authorization, not per browser.

## Several accounts, run by the install

A person with more than one Google account (a personal one, a client's, a shared mailbox) gives each its own server, the shape the single-account servers above have always had, and has the install run them. A server of the tenant file that says
`hosted: { kind: google-workspace }` is one account, served by the `gws-accounts` compose service (`deploy/compose/compose.yml`; `sidecars/gws/`):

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

- **One process per account.** The container's entrypoint (`sidecars/gws/accounts.py`) starts one `guard.py` per `hosted` server, on the port of the server's url (127.0.0.1, 1024 and up, never 8780, a port another hosted server or the install already has), with the
  account's own OAuth client in that process's environment only (never a file, argv or the parent's environment) and its own store, `data/gws-accounts/<server name>/{credentials,logs}`. The process is not always on: see "Started on the first call" below. The others are not touched by one account's start, stop or death.
  The Google client is the JSON Google gives (`installed` or `web`); it reaches the container as a copy of its own (`<state>/svc/gws-accounts/credentials`), and it is a file name, not a `credentials:` entry, so `secrets.env` and the head never hold it. A file made from the Settings
  area is sealed by the vault under `<tenant>/<file name>` (as a `credentials:` entry's is under `<tenant>/<name>`) and opened by the render, on the administrator's side, only for that copy.
- **Started on the first call.** The supervisor itself listens on each account's port (`127.0.0.1:<port>`) and starts that account's `guard.py` when the first request arrives, so an account nobody calls costs no memory beyond the supervisor's (about 110 MiB each when running). The request is held (up to `GWS_ACCOUNT_START_TIMEOUT`, 60 seconds) until the process listens, then forwarded as it arrived (its `Host` header and path reach the process as the client sent them; only the MCP session id may be swapped, below); connections that arrive during the start wait for the same start. The process listens on the account's port at a loopback address of its own, the first from `127.0.0.2` on which the port can be bound: the image refuses to start on an address that still holds the closed connections of the process stopped a moment before (`TIME_WAIT`, about a minute), so a call that wakes an account right after an idle stop is given the next address instead of a `503`. A start that fails (the OAuth client file is missing or unreadable, the process exits, it never listens) answers 503 with the reason and is tried again by the next request. The process is stopped when no request has been open and nothing has been sent or received for **`GWS_ACCOUNT_IDLE_SECONDS` (default 600, ten minutes; 0 never stops it)**; a connection that carries a request keeps it up, but the standing `GET` stream the head's MCP client opens after `initialize` (`text/event-stream`, held for the life of the session) does not: it is not a request, it is closed when the process stops, and while the process is not running it is answered 405 (the spec's "no stream here", which the client takes without an error) so it never wakes the process. To change the period set `VERA_GWS_ACCOUNT_IDLE_SECONDS` in the environment `veractl up` runs in (`compose.yml` hands it to the container). A process that dies starts again on the next request. The guard is wrapped exactly as before (the same argv, the same environment, the same pinning checks, the OAuth client in that process's environment only); the one difference is where the process listens: the same port on another loopback address, so the addresses it builds for itself (the sign-in's redirect `http://localhost:<port>/oauth2callback`, the attachment links) still name the account's port. What this costs: the first call after an idle period pays the start (several seconds),. A client that starts a request and goes quiet for 30 s, or holds a keep-alive socket with nothing to ask for 120 s, is dropped (`LAZYPROXY_READ_TIMEOUT`, `LAZYPROXY_KEEPALIVE_TIMEOUT`), so it cannot hold the process up; a response still being sent is not waited on that way. Every request is classified, not only the first of a connection: the standing stream usually arrives on a keep-alive socket that already carried POSTs, and becomes a stream there. **A session survives the stop.** An MCP session lives in the process's memory, so after a stop the id the client holds is unknown to the new process, which answers 404. The supervisor remembers each session's `initialize` request; when a request carries the id of a session an earlier process issued, it runs `initialize` and `notifications/initialized` again on the new process, uses the new id towards the process and puts the client's own id back in the answer, so the client never sees a 404 or another id (measured against the pinned image; a session ended by `DELETE`, or one the supervisor never saw open, is not carried over and gets the process's own 404).
- **Each process is pinned to its account.** `guard.py` is the guard the single-account servers ran on a host adapted to this layout: the account is the one its store already holds (or `hosted.email`, before a first sign-in), and a tool call for any other address
  is refused before it can start an OAuth flow, naming the sibling server that holds that address ("gws-work is pinned to the Google account ... call gws-personal instead"). Without it, a call with another address would have answered with an authorization link for the other mailbox inside this one's Google project.
- **The image is `gws`'s.** One tag and digest for both (a test keeps them equal). The guard replaces `auth.service_decorator._authenticate_service` and sets `USER_GOOGLE_EMAIL`; both exist in the pinned image. The upgrade procedure below applies to this container too, and adds one step: start it, call a tool with another address, and expect the refusal. <!-- external -->
- **Carrying an account over from a host server.** Copy the OAuth client file to `<clients dir>/<tenant>/<clientFile>` and the stored sign-in, `~/.local/state/agents-mcp/<client>/google[-<mailbox>]/credentials/<address>.json`, to `<data dir>/gws-accounts/<server name>/credentials/`
  (`install -d -o 1000 -g 1000`, the file 0600). Nothing is asked of Google again: the refresh token is the account's. Keep the port the host server had when the client was registered as a web client with that redirect address; a desktop client takes any port. Stop the old `gws-*.service`
  first: two processes cannot be on one port, and one account's refresh token rotates.
- **A first sign-in** (no stored sign-in yet): the redirect address is `http://localhost:<port>/oauth2callback`, which only means something on the machine whose browser signs in. From the Settings area it is done for you on a browser's screen inside the installation
  ("Adding an account from the Settings area" below). By hand: forward the port to the machine whose browser signs in (`ssh -L <port>:127.0.0.1:<port> <box>`), then call any tool of the server once and open the link it answers with.
- **What `doctor` proves.** The container is running and healthy (every account answers `/health` on its port: the supervisor answers for an account whose process is not running, without starting it, and the process answers when it is, so the container is healthy with every account idle), and each hosted server answers `tools/list` through its own port (which starts that account's process if it was idle; it stops again after the idle period). A call that reaches Google needs the account's own sign-in, so `doctor` does not make one.

## Adding an account from the Settings area

On a compose install an administrator adds a Google account from the Connectors area, "Add a connector", Google Workspace, with no edit of the tenant file. Each run of the wizard adds one account (its own server, port from 8771 to 8779, client file and sign-in);
`docs/develop/servers/settings.md`, "A Google account from the catalog", has the routes and what each judges. A person's own account takes `accounts.google`; `connectors.add_supported` with `credentials.write` also adds one, for everyone too. The steps:

1. **Make a Google OAuth client of type Desktop app**, in a Google Cloud project of the person's own (any Google account may own it; it does not have to be the one added). In the Google Cloud console: make a project (the project picker, New project, Create); turn on the Gmail, Drive,
   Calendar, Docs, Sheets, Slides and Forms APIs (the wizard links each one); open Google Auth Platform and choose Get started (an app name, the person's email as support address, External as audience, the person's email as contact, agree, Create); open Audience and choose Publish app
   (an External app left in Testing has its sign-in ended by Google after seven days; an account of a Google Workspace organisation may choose Internal instead); open Clients, Create client, Application type Desktop app, Create; choose Download JSON. A **Desktop** client is
   needed because Google accepts any port of `http://localhost` for it: a Web client would need each account's redirect address registered one by one, and the wizard refuses it (`not_desktop`).
2. **The client file** is chosen in the wizard together with the account's Google address (which becomes `hosted.email`, so the account is pinned from its first start) and a short name. It is sent once, sealed by the vault, and never shown again.
3. **The account is added** (a change: the server and its mount on the chosen voices) and applied: `up` recreates the `gws-accounts` container (the digest of the accounts and their client files is a label of it, `compose.yml`, and so is the digest of `sidecars/gws`, so an update that changes that code recreates it too), which starts the new process beside the others.
4. **Sign in with Google**, on a browser's screen inside the installation (`docs/develop/servers/settings.md`, "A Google account from the catalog"): the account's own tool hands Google's link, the person signs in and agrees, and Google's redirect to `localhost` lands on a tab that cannot load it; the service
   reads the address from the tab and hands it to the account's own port. Without a browser harness, or when the person chooses their own browser, they open the link (or copy it into another browser or Chrome profile, the one already
   signed in to that Google account) and paste the address it ended on. Signing in as another Google account than the pinned one is refused (`wrong_account`).
5. **A check** calls `list_calendars` as the person over the head's own connection; the tools of this connector that only read run freely, the others (send, create, share, change) ask first.

## Files the server hands back

Three tools save what they fetch and answer with a link instead of the bytes: `get_gmail_attachment_content`,
`get_drive_file_download_url` and `get_gmail_message_content` with `full`. The server writes the file under its
attachment directory (`WORKSPACE_ATTACHMENT_DIR`, mode 0600, kept one hour) and builds the link from `WORKSPACE_MCP_BASE_URI` and its
port (`http://localhost:8771/attachments/<uuid>`), served without authentication by `/attachments/{file_id}`. Neither the model nor the
person can open that. The server has no inline mode a single-account install can use: `return_base64` on the Gmail tool appends the
whole file as base64 text (a 1 MB PDF becomes about 1.3 million characters of context, and a model cannot decode it), Drive has no such
argument, and stateless mode needs OAuth 2.1 and refuses single-user mode.

So the head fetches the link itself (`fileLinks`, `docs/self-host/tenants.md`; the mechanism is `docs/develop/head/tool-files.md`, "A file a tool hands back by
link"). A hosted account declares it once per server:

```yaml
servers:
  - name: gws-personal
    # ... transport, auth: none, identity as before
    fileLinks:
      - /attachments/
  - name: gws-work
    # ... as above
    fileLinks:
      - /attachments/
```

then `veractl up`.

The per-person `gws` server declares the same prefixes and one more field. It writes its public origin into the links
(`WORKSPACE_EXTERNAL_URL`, `https://<tenant domain>`), which is not the origin of its transport (`http://127.0.0.1:8780/mcp`), and
`fileLinks` alone recognises only the transport's:

```yaml
servers:
  - name: gws
    transport: { kind: streamable-http, url: http://127.0.0.1:8780/mcp }
    auth: { kind: oauth-user, clientIdRef: GOOGLE_MCP_CLIENT_ID, clientSecretRef: GOOGLE_MCP_CLIENT_SECRET }
    # ... chatMenu, timeout, identity as above
    fileLinks:
      - /attachments/
    fileLinkOrigin: https://vera.example.com    # the tenant's `domain`, as the links carry it: scheme and host (and port), nothing after
    fileLinkTools:                              # the tools whose results carry the server's own links; required beside fileLinkOrigin
      - get_drive_file_download_url
      - get_gmail_attachment_content
```

`fileLinkOrigin` only says which address is this server's own, and `fileLinkTools` says where it counts: only in the result of those tools. The same address written inside a Drive document, a mail body or a search hit is shown as written and never fetched, so a colleague cannot plant a link to one of their files in text you read (`get_gmail_message_content` is not listed for that reason: a mail's attachments come through `get_gmail_attachment_content`). The head takes a link on exactly that origin, under a declared
prefix, through every check a link on the transport's origin goes through (the person who asked owns the file it stores, the size cap, the
type check, five files a result), and fetches it from the **transport's** origin with the link's path: it never connects to the public
address, which is also why a head that cannot reach its own public name still reads the file. What the field does not widen (`docs/develop/head/tool-files.md`,
"A file a tool hands back by link", has the whole rule): a host that merely starts with or contains the origin, another scheme or port, a path outside the
prefixes, a link with a query, credentials or an encoded slash (refused, neither fetched nor shown), and a redirect (refused). A tenant that declares no
`fileLinkOrigin` keeps what it had: the `gws` links stay as the server wrote them. Change the field when the tenant's `domain` changes.

What changes for a voice: the result of those three tools no longer carries a URL, it says the file is now a file of the conversation,
gives its `file_id` and carries its text (a PDF, Word or spreadsheet file read by the head's document parser, cut at
`fileConfig.fileTokenLimit`) or its picture. The chat shows the file as one chip under the name the person gave it. To attach it to a
mail, `send_gmail_message` and `draft_gmail_message` take `{"file_id": "<id>"}` in `attachments`, and the head sends the file itself
(`docs/develop/head/tool-files.md`, "A file of the conversation sent by a tool"); a file the person attached to a message carries an id the same
way. A message is still forwarded whole with `forward_message_id` and `include_forwarded_attachments`.

A voice that keeps attachments in its workspace folder takes the other way: its account declares no `fileLinks`, so the link stays as the server wrote it, and the voice passes it to `workspace_import` (`docs/develop/servers/workspace.md`, "Files from a hosted Google account"), which saves the file byte for byte into the voice's folder and answers with its path, size, type and SHA-256.

## A workspace file in Drive

`create_drive_file` takes the bytes of a file only as `base64_content` (with `content_mime_type`, required beside it, and an optional `base64_sha256`, the lowercase hex SHA-256 of the decoded bytes), or as a `fileUrl` the server fetches. A voice
holding a file in its workspace folder (an invoice a browser profile saved, a PDF a run made) must not read it into the conversation to pass it on. Where `features.workspace` is on, an account declares the pair once and the model names the file by path:

```yaml
servers:
  - name: gws-personal
    # ... transport, auth: none, identity, fileLinks as above
    fileRefs:
      - tool: create_drive_file
        argument: base64_content
        shape: base64
        sha256: base64_sha256
        mimeType: content_mime_type
```

then `veractl up`. The call is `create_drive_file { file_name, folder_id, base64_content: { "workspace_path": "invoices/2026-11/fattura.pdf" } }`: the head reads that file from the calling voice's folder, puts its bytes in `base64_content`, its SHA-256 in `base64_sha256`
and its media type in `content_mime_type` (unless the model gave one), and the server checks the bytes against the checksum before it stores them. The Drive file's md5 equals the workspace file's. The call is a write, and the catalog's accounts ask first (`gateUnclassified`, with the tool not in `readTools`); the schema does not require it, so a tenant that lets this account write without a card loads, and the head reads the file at execution time either way. The card names the file, its size and the start of its digest, and the send is refused if the file changed after the card.
`docs/develop/servers/workspace.md`, "Handing a file to another tool", has the rules (25 MiB, one voice's folder, what is refused). The Settings catalog still recognises such an account as its own: this one declaration is the only `fileRefs` it accepts on a hosted Google account.

## Finding a document in the company Drive

A voice finds a document in a company's Drive by searching it live, as the person who asked: the connector (`gws`, or a hosted account) searches with that person's own Google account, so Google's sharing is the access control and a file nobody shared with them does not exist for the voice. There is no index and no synced copy of the archive (`docs/develop/decisions.md`, "Long documents are read, not indexed"): a copy built by one account would show everyone what that account sees, and would go stale.

What teaches a voice to do it is the product skill `searching-the-company-drive` (`skills/head/`): query patterns for a name, a phrase, a folder, a type and a date, how to name a shared drive, reading one to three hits and what to do with a scan. `src/tenant/drive-skill.test.mjs` runs its patterns and its steps against a fake of Google's Drive API (`tools/evals/drive-fake.mjs`) through the server's own Drive reads as the pinned release answers them (`tools/evals/drive-tools.mjs`, following `gdrive/drive_tools.py` at 1.28.0), over an invented archive with a text contract, a scanned contract, a photo, an older contract, a template and a file only one person can see. When the pin moves, read `search_drive_files`, `get_drive_file_content`, `get_drive_file_download_url` and `list_drive_items` of the new release again and change the double with them.

### What Drive's search finds, and what it does not

From Google's query reference (`developers.google.com/workspace/drive/api/guides/ref-search-terms`):

- `name contains` matches the start of a word of the name: `Hello` finds `HelloWorld`, `World` does not.
- `fullText contains` matches whole words of the name, the description and the file's text, and a phrase when the value holds one in double quotes (`fullText contains '"contratto di fornitura"'`). It never matches part of a word, and a misspelling matches nothing.
- `'<id>' in parents` matches direct children of one folder only; there is no search "inside this folder and below it", so a deep archive is walked one folder at a time.
- A file's `modifiedTime` and `createdTime` are when it was saved or uploaded: Drive knows no date of signature. A voice puts the year in a `fullText` word and confirms it from what it reads.
- `'<address>' in owners` finds nothing in a shared drive, where the drive owns the file.
- Trashed files are returned by Drive unless the query excludes them; the server excludes them unless asked.

What this install has not measured, and a live run on the real archive must show before anyone relies on it (`[unverified]`):

- Which file types the full-text index covers. Google's API documentation says Drive indexes "text documents, PDFs, images with text, and other common types" and gives no size bound; a public report against another assistant's Drive connector says a search answered nothing for Office files and PDFs that Drive's own web search finds. Google Docs, Sheets and Slides are the sure case.
- Whether the text of a given scan is recognised and indexed. The same page lists "images with text", and nothing promises it for every file, so a scan is also found by its folder, its name and its dates when its words do not search.
- Whether accents are folded (`societa` for `società`) and how a plural is treated: the skill tells the voice to try both.
- The per-user request quota Google applies to Drive reads, which a long chain of searches can reach.

### What the pinned server does with a query and a file

- `search_drive_files` sends a query as written when it contains a Drive operator (`contains`, `=`, `!=`, `>`, `<`, `in parents` and the like) and otherwise wraps the words as `fullText contains '<words>'`. It answers 10 hits by default, with a `nextPageToken` line when there are more, and adds `trashed=false` unless the query has a `trashed` clause of its own.
- A plain search does not name a shared drive. `drive_id` limits the search to one (the corpus becomes `drive`), `corpora: "allDrives"` covers My Drive and every shared drive the person belongs to, and `list_drive_items` with `resource_type: "shared_drives"` lists their ids.
- `get_drive_file_content` answers text for a Google Doc, a Sheet, a Slide, a Word or Excel file and a PDF with a text layer; a PDF's whole text comes back, with no page limit, so a long one belongs to the long-PDF skill. A PDF with no text answers a hint to download it. An image comes back as base64 inside the text, which is why the skill never reads one that way.
- `get_drive_file_download_url` saves the file for an hour and answers a link to it.

### Reading a scan, by the shape of the connector

| Connector | What the download link becomes | What the voice does with a scanned PDF |
| --- | --- | --- |
| A hosted account that declares `fileLinks` | A file of the conversation (`docs/develop/head/tool-files.md`) | The model sees the PDF or its first five pages as pictures |
| `gws` (each person's own account) that declares `fileLinks` and `fileLinkOrigin` | The same: the link is on the installation's public address, which the head recognises and fetches from the transport's address | The same |
| A hosted account without `fileLinks`, on a voice that mounts `workspace` | A link `workspace_import` saves into the voice's folder | `pdftoppm`, then `workspace_view_image` on the pages that matter |
| `gws` with no `fileLinkOrigin` (a tenant that has not declared it) | A link on the installation's public address, which the head does not take for the server's own | No route: the voice names the file, says it is a scan it could not read and gives its Drive link |

The last row is what a `gws` server was before `fileLinkOrigin` existed (LOR-1514), and what a tenant that does not declare it still is: `web_fetch` reads
text pages only, so the link cannot be read any other way. The skill `searching-the-company-drive` no longer teaches it as the case for `gws`: it sends
the voice to the download, reads what the answer says (a file of the conversation, a link, or a plain line that the file could not be added) and falls back to
`workspace_import` or to naming the file only for the last two.

### Whether the Drive tools load eagerly

A mounted tool arrives with its schema loaded only if the voice's `eager` list names it (`docs/self-host/tenants.md`), and each eager tool costs context on every turn. Priced with the calibrated estimate (0.67 budget tokens per character of name, description and input schema, `src/shared/tool-cost.mjs`) from the pinned server's own definitions, which is an estimate and not a `contextUsage.breakdown`:

| Tool | Estimate (budget tokens) |
| --- | --- |
| `search_drive_files` | about 2,100 |
| `get_drive_file_content` | about 600 |
| `get_drive_file_download_url` | about 830 |
| `list_drive_items` | about 2,400 |

The decision (`docs/develop/decisions.md`) is that a voice a company uses to find its documents lists `search_drive_files` and `get_drive_file_content` as eager (about 2,700 tokens, 13 percent of a 20,000 ceiling, before LibreChat's own two tools) and leaves the download and the folder listing deferred behind `tool_search`, which a scan or a folder walk pays once. Nothing else changes: the catalog's Google account and every existing tenant keep Drive deferred until a tenant names the two keys (`search_drive_files_mcp_<server>`, `get_drive_file_content_mcp_<server>`). A per-user `gws` server answers `invalid_token` to the sync's own probe, so its tools have no schema to price: a tenant that makes them eager first adds each one's measured cost (`node src/shared/tool-cost.mjs --budget` reads it from a real message) to `tool-costs.json`, as for any server of that shape, and `veractl sync` then checks the voice against its ceiling.

## A file's thumbnail

A preview of a Drive file in the chat shows the picture Google keeps of it, and no tool of the pinned server returns it (`thumbnailLink` is in none of their answers). `sidecars/gws/thumbnail.py` adds one, `get_drive_file_thumbnail(file_id)`, to both shapes: `guard.py` registers it in each hosted account's process, and the `gws` service runs that file in place of the image's `main.py`. It goes through the server's own sign-in (and, for a hosted account, its pin), so a file the account cannot see is Google's "not found". It reads the bytes behind the link with that account's token, only from Google's own `https` hosts (it follows at most three redirects itself and holds each address to that rule before asking it), and answers them as base64 text, or `No thumbnail`.

The tool is the head's and no model's: its `_meta.ui.visibility` is `app`, so it is in no voice's tool list and no connected machine's, and a tenant classifies nothing. The head calls it where it may read the file's metadata without asking, unless `approval.deny` names it (`docs/develop/head/mcp-calls.md`).

## Checking it

`veractl doctor` shows `gws gws: pass` (the container's own health check; the per-user isolation is the runbook above) and, for `gws-accounts`, the container running and healthy plus one `server <name>` row per hosted account that answers `tools/list`. A call that reaches Google needs the account's own sign-in, so `doctor` makes none.

## Limits

- A Desktop-type Google client is needed for hosted accounts (any `localhost` port is accepted); an External app left in Testing has its sign-in ended by Google after seven days.
- Each hosted account takes one port from 8771 to 8779 when added from Settings, so a single install hosts at most nine that way.
- The upstream `attachments` endpoint is served without authentication on the container's own port; the head fetches those links itself and the container is not published.

## Upgrade procedure

Move the tag and the digest together in `deploy/compose/compose.yml` (the `gws` and `gws-accounts` image lines), re-run `src/cli/compose.test.mjs`, and repeat runbook steps 4, 7 and 8 before pushing the tenant's stack: those three catch a session-store regression, the only class of upstream change that can silently undo isolation. For `gws-accounts` add one step: start it, call a tool with another address, and expect the guard's refusal. `thumbnail.py` builds on the image's `require_google_service`, `handle_http_errors`, `resolve_drive_item` and the service's `_http`: after a move, draw a preview of a document and expect its picture.
