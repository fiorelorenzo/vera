# Artifacts

Artifacts are the place where an assistant puts something for a person to look at and decide on: a mockup, an option sheet, a diagram, as a self-contained HTML page, optionally with questions the person answers on the page. An artifact is evidence while a decision is open and gone afterwards. It is never a source of truth: the decision goes where it belongs (a decisions file, an issue, memory) and then the artifact is closed.

## Where it runs

| | |
| --- | --- |
| Compose service | `artifacts` (container `vera-artifacts`, profile `artifacts`), on `features.artifacts` (default off; on in the standard install) |
| Code | `src/services/artifacts/` (`server.mjs`, `http.mjs`, `store.mjs`, `tools.mjs`, `thumbnail.mjs`) |
| Port | 8327 on `127.0.0.1` (`ARTIFACTS_PORT` or `--port`; the port of the tenant's `artifacts` server entry) |
| Store | the directory `artifacts.dir` (default `~/.local/state/agent-artifacts`), which the head mounts read-only and the escalation service watches |
| Auth | a bearer in the file the `ARTIFACTS_API_KEY` credential names, plus the signed identity of the person; a second bearer for the box's own tools ("The operator key") |

An HTTP API and an MCP endpoint run over one store. Clients are the head's Artifacts page, the `chat` voice, sessions of the owner's own tools (Claude Code, omp) and a command-line client of the API that an operator keeps on the box. It needs no outside network: it listens on loopback and every client is on the same box or reaches it through the head.

## What it is given, and what it never sees

The service reads the tenant (`VERA_TENANT_DIR`) and the identity keyring ([identity.md](../identity.md), mounted read-only) on every call, and it writes only the artifacts directory. It never sees a conversation or a credential of a person. A page is data: it is stored as written, returned only as a JSON string, and shown to a person only by the head, inside a sandbox (below).

## One store, one writer

The store is a directory:

```
<dir>/<id>/index.html        the page, stored as written
<dir>/<id>/artifact.json     { slug, title, project, question, by, createdAt, expiresAt?, seenAt?, questions?, conversationId?, posted?, userId?, share?, seenBy?, publicToken? }
<dir>/<id>/thumb.png         optional, 640x400
<dir>/<id>/...               whatever index.html references by relative path (images, css, sheet.png)
```

The service is the **only writer**: publish, close, seen and the expiry sweep all go through it, one at a time. A publish is staged in a `.tmp-*` directory and renamed in one step, so the push watcher and the head never see a half-written artifact. The id is the slug, `^[a-z0-9][a-z0-9-]{1,62}$`.

The head keeps reading the mounted directory instead of reading through the API. Its listing, thumbnails and sandboxed file serving (`apps/librechat/api/server/services/publishedArtifacts.js`) are hardened code with their own tests, and a read-only bind mount is the stronger guarantee that the head cannot write. The head's only call to the service is `POST /artifacts/<id>/seen`, with its own key. The command-line client does not write the store either: it is a thin client of the HTTP API and fails with a clear message when the service does not answer, because a second writer would duplicate the validation, the thumbnail, the size cap and the seen mark, and would race the sweep. Publishing therefore needs the service running, which `veractl doctor` checks.

## Whose an artifact is

An artifact (`docs/administer/multi-user.md`) belongs to
the person it was published for, and the manifest's `userId` says who:

- **Who calls.** The head signs the signed-in person into every call of the `artifacts` mount (`x-vera-identity`, audience
  `artifacts`, `src/tenant/access-export.mjs` renders the placeholder) and into its own `seen` call. The service reads the person from that
  header and from nowhere else (`src/tenant/service-access.mjs`): a user id in a body, an argument or `_meta` is never read (`publish_artifact`
  refuses an unknown argument, and a `userId` in a REST body is ignored). With no identity (and not the operator key, below), a forged one or one minted for another
  service, `/artifacts*` answers 401 and a tool answers an error. `/health` stays open.
- **Writer by writer.** The chat voice: the person whose conversation it is. A tool of the box's operator (a command-line
  client of the API, an omp or Claude Code session with the mount in its own config): the installation's owner, through the
  **operator key** below. A record written by an earlier release may carry a `runId` (the run that published it); nothing reads or writes it any more, and
  an `x-vera-run` header on a publish is ignored. An
  artifact is never published without a person. One with no `userId` is nobody's to this service; those an earlier release wrote are given to
  the owner as it starts.
- **Not found, not forbidden.** An artifact is private to its person until they share it (see "Sharing"). What each caller sees:
  - the owner: everything, and every write (`answers`, `posted`, `close`, `share`, the sweep);
  - a person it is shared with (a reader): it is in their list and `GET`, `GET ?html=1`, the thumbnail and `seen` work, read only; a
    write is a 403 `read_only` ("only the person it belongs to can ..."), which tells them nothing they cannot already see;
  - anyone else: list leaves it out and every route and tool (`GET`, thumbnail, `seen`, `answers`, `posted`, `close`, `share`, the MCP
    `get_artifact` and `close_artifact`) answers as for an id that does not exist.
  The id is global (it is the directory name), so a publish over an id someone else holds, or one the caller can only read, is a 409
  `exists` whether or not `replace` is set, which says the id is taken and nothing more. The caller's own artifact is replaced with
  `replace: true`, and stays theirs (private again).
- **Sweep.** `POST /artifacts/sweep` reaches only the caller's own artifacts, never one shared with them; the hourly sweep the service runs for itself reaches
  every person's, and removes `.tmp-*` leftovers either way.
- **The head.** It reads the mounted directory, not the API: its list, thumbnail and ticket routes keep an artifact only when the
  manifest's `userId` is the signed-in person's (or there is none and they are the owner), or the manifest's `share` names them or is
  `everyone` (`ownsRecord` in `apps/librechat/api/server/services/tenantAccess.js` and the share check beside it). A ticket is only minted for an
  artifact the session may read, and a reader's page is read only.
- **The push.** `src/services/escalation/artifacts-watch.mjs` reads `userId` and `share` from the manifest and pushes to that audience (see "The
  push"); nothing is pushed for an artifact with no stamp.

## The operator key

A static MCP header cannot carry a signed identity that lives a minute, so the box's own tools get a second bearer. `ARTIFACTS_OPERATOR_KEY`
is its name; its file is `artifacts-operator.token`, beside the file `ARTIFACTS_API_KEY` names (for example
`<clients dir>/<tenant>/artifacts-operator.token`), 0600, created by the service on first start when missing, never printed, read again on
every request. `ARTIFACTS_OPERATOR_TOKEN_FILE` overrides the path. It is deliberately **not** a `credentials` entry of the tenant file:
`veractl render` writes every declared credential into the head's `secrets.env`, and the head must not hold this key.

- A call that presents the operator key acts as the installation's owner (`access.owner`, stamped with the owner's head id,
  `access.ownerUserId`, so it and what the head made for the owner are the same person's). It reads, replaces and closes the owner's
  artifacts, including every one with no `userId`, and nobody else's: another person's artifact is "not found" to it, and an id of
  theirs is taken. An `x-vera-identity` header beside the operator key is ignored.
- The head's key (`ARTIFACTS_API_KEY`) without an identity stays a 401 with several users, so a head code path that forgets to sign
  can never act as the owner. If the two files ever hold the same value, the head's reading wins and the key needs an identity.
- `access.owner` must be set for the operator key to work with several users (it is required); set `access.ownerUserId`
  as well, or the operator cannot reach an artifact the head published for the owner.
- A compose service whose credentials mount is read-only and lacks `artifacts-operator.token` starts with the operator key off and logs it. On the compose profile the service is given its own copy of that file when the credential root has one (`veractl render` copies it beside `artifacts.token`, and a missing one is only reported), so an operator key the box's own tools already hold keeps working; the service never creates one there.

**Mounting it** (the key's file is read at connect time, so no value sits in the config):

omp, `~/.omp/agent/mcp.json`:

```json
{
  "mcpServers": {
    "artifacts": {
      "type": "http",
      "url": "http://127.0.0.1:8327/mcp",
      "headers": {
        "Authorization": "!printf 'Bearer %s' \"$(cat <clients dir>/<tenant>/artifacts-operator.token)\""
      }
    }
  }
}
```

Claude Code:

```bash
claude mcp add --transport http --scope user artifacts http://127.0.0.1:8327/mcp \
  --header "Authorization: Bearer $(cat <clients dir>/<tenant>/artifacts-operator.token)"
```

A command-line client and any `curl` use the same file: `-H "Authorization: Bearer $(cat <clients dir>/<tenant>/artifacts-operator.token)"`. The
key's file is a credential like the others.

## Configuration in `tenant.yaml`

`features.artifacts` turns on the `artifacts` compose service.
The tenant file refuses to load with the flag on and no `ARTIFACTS_API_KEY` credential, no `artifacts` server
entry (`http://127.0.0.1:<port>/mcp`, header auth on `ARTIFACTS_API_KEY`, healthcheck `list_artifacts`), or an
entry whose `writeTools` lacks `close_artifact`. The service's port is the entry's port (default 8327); the
directory, retention days and size cap come from the tenant's `artifacts:` block.

```yaml
features:
  artifacts: true
credentials:
  ARTIFACTS_API_KEY: artifacts.token
servers:
  - name: artifacts
    transport: { kind: streamable-http, url: http://127.0.0.1:8327/mcp }
    auth: { kind: header, header: Authorization, ref: ARTIFACTS_API_KEY, scheme: Bearer }
    healthcheck: { tool: list_artifacts, args: {} }
    chatMenu: false
    timeout: 60000
    identity: sam
    writeTools: [close_artifact]
artifacts:            # all optional
  dir: ~/.local/state/agent-artifacts
  retentionDays: 14
  noticeDays: 10
  maxBytes: 33554432  # one request and one artifact, decoded
```

The rendered mount also carries `x-vera-identity: {{VERA_IDENTITY:artifacts}}`, which the head fills per
request. The service reads the tenant (`VERA_TENANT_DIR`) and the identity keyring ([identity.md](../identity.md),
mounted read-only into the compose service) per call, so an access change shows without a restart of the service; restart it after an access change,
as for the other services.

A voice mounts it with `servers: [..., artifacts]`. Keep the four tools deferred behind `tool_search` (do not list
them in `eager`): publishing is an occasional act and the schemas cost tokens in every conversation.

**One key.** The bearer is the file `ARTIFACTS_API_KEY` names under the tenant's credential directory (for example
`<clients dir>/<tenant>/artifacts.token`), 0600, created by the service on first start when it is
missing, never printed, read again on every request. Everyone who calls the service holds it: local agents, the MCP
mount, an operator's command-line client, `doctor`, and the head. The head holds it because `veractl render` writes every credential
the tenant declares into `secrets.env`, which the api container loads, and that is also how every header-auth MCP
server's bearer reaches LibreChat; a second, "narrower" key for the head would sit next to this one in the same
file and limit nothing. The boundary is loopback plus the key file's mode, the same as for pages.

`TENANT_ARTIFACTS_URL` (`librechat.env`) tells the head where the service is. The api container runs on the host
network, so that is the host's loopback.

## HTTP API

JSON in, JSON out, `Authorization: Bearer <key>` (and the signed `x-vera-identity`, above). A request body must be a JSON object. The request is cut at about
`artifacts.maxBytes * 4/3 + 64 KiB` before it is parsed (413; files travel base64, so an artifact of exactly
`maxBytes` still fits), and the decoded artifact is checked against `maxBytes` (413). A request that is refused
without being read (no key, wrong key, over the cap) is read to its end, bounded, before the answer is sent, so a
client that is still writing gets the status and not a reset. Errors are `{ "error": { "code", "message" } }`.

| Request | Does |
| --- | --- |
| `GET /health` | `{ ok: true }`, the one route that needs no key |
| `GET /artifacts` | `{ count, retentionDays, maxBytes, items: [{ slug, title, project, question, by, createdAt, expiresAt, role, seen, seenAt, hasThumb, questions, answered, total, optionalAnswered, optionalTotal, complete, allAnswered, conversationId?, postedAt?, postDue, share?, seenBy?, url }] }`, newest first; the caller's artifacts and the ones shared with them. `share` (`{ everyone, users }`) and `seenBy` are in the owner's items only |
| `GET /artifacts/:id[?html=1]` | one item plus `files: [{ path, size }]`; `html=1` adds the page as a JSON string |
| `GET /artifacts/:id/thumb` | the thumbnail PNG |
| `POST /artifacts` | publish: `{ slug, title, project, question?, questions?, conversationId?, by?, html, files?, sheet?, replace?, expiresInDays?, thumbnail? }` (`question` is an optional caption and `questions` is optional too: an artifact may only show something; below; `expiresInDays`, under "Expiry and deletion") returns 201 `{ slug, createdAt, expiresAt, url, warnings }` |
| `POST /artifacts/:id/close` | delete it; owner only |
| `POST /artifacts/:id/seen` | the caller opened it; idempotent, the first time is kept (the owner's is `seenAt`, a reader's is their own entry of `seenBy`) |
| `POST /artifacts/:id/answers` | `{ answers: { <question id>: <value> } }`, one or several; all of them or none; answers the artifact as `GET` does (`answered`, `total`, `optionalAnswered`, `optionalTotal`, `complete`, `allAnswered`, `postDue`); owner only (a reader gets 403 `read_only`) |
| `POST /artifacts/:id/posted` | `{ messageId? }` the answers were posted into the conversation; idempotent, the first time is kept; 409 until every required question is answered; owner only |
| `POST /artifacts/sweep` | `{ days?, dryRun? }` delete the artifacts whose expiry has passed (the service also sweeps hourly); one with no expiry is never deleted, and `days` only sets the age at which one filed before `expiresAt` existed goes; with several users, the caller's own |
| `POST /artifacts/:id/public` | `{ enabled: boolean, expires?: boolean }`, owner only: turns the public view-only link on (mints the secret the first time; asking again keeps it) or off (removes it), answers the owner's view (`public`, `publicToken`). A reader gets 403 `read_only`, another person 404, a body with no boolean 400. See "The public link" |
| `POST /artifacts/:id/share` | `{ everyone?, users? }`, owner only: replaces who may read it, answers the owner's view (`role`, `share`). A reader gets 403 `read_only`, another person 404 |

`files` is `[{ path, content }]` for text or `[{ path, contentBase64 }]` for binary; a path is relative, `/`
separated, with no empty or dot-leading segment, and `index.html` and `artifact.json` are the service's. `sheet`
is a base64 PNG stored as `sheet.png`. A `thumb.png` among the files is used as the thumbnail; otherwise the
service renders one with the box's headless Chrome when it has one and says so in `warnings` when it cannot.
`thumbnail: false` skips the render. Publishing over an existing id needs `replace: true` (409 otherwise) and makes the artifact unseen again.
An external URL in the page is a warning, not a refusal: the page is only ever shown in a sandboxed frame.

**The html is data.** It is stored as written, returned only as a JSON string, and served to a person only by the
head under a signed ticket inside `sandbox allow-scripts allow-popups allow-forms` with no `allow-same-origin`.

**One standard frame.** The head never serves the page bare: the ticket's address answers a small shell document, a sheet
with the same padding, width and ground for every artifact, light and dark, whose one child is the page in a nested frame with the same
sandbox, and the page's own `html` and `body` margin is zeroed on the way out. What is inside the page stays the agent's. So a page
paints a background and a text colour together or neither, adds no outer padding of its own, and never draws option buttons, an answer
field or a form: every decision goes in `questions`, which the head draws in one card that floats over the corner of the page (`docs/develop/head/artifacts.md`, "The artifacts
page"; the `publishing-artifacts` skill tells the agent).

**Who may frame it.** An artifact is shown only in the head's own frame or in a tab of its own, never in a page of another site, even
one that holds the ticket's address. The route reads what the browser says a request is for: a request whose `Sec-Fetch-Dest` is a frame
(`iframe`, `frame`, `embed`, `object`, `fencedframe`) is answered, for the shell and for every file under the ticket, only when its
`Sec-Fetch-Site` is `same-origin`; any other frame (another site, or another port of the same host) gets the same bare 404 as a ticket
that does not exist. Both headers are set by the browser and cannot be written or hidden by a page. A tab, a download, and the images,
styles and scripts the page asks for are not frames and are not refused; a client that sends no fetch metadata (`curl`, an old
browser) is not guarded, and holds the ticket anyway. The shell is a real-origin document that holds no script (its policy allows
none and only this origin may frame it) and the page inside it is sandboxed with no `allow-same-origin`, so the page cannot reach the
shell or the head. The one cost: a page cannot frame another file of its own artifact, since its frame has an opaque origin.

## MCP tools

`POST /mcp` (streamable HTTP, JSON replies, stateless): `initialize` issues no `mcp-session-id`, no request needs one and a stale one is ignored, and a `GET` for a standing stream or a `DELETE` is a 405. The service is stopped when idle and started again by the next request (`docs/operate/running.md`, "Services that start on their first request"), and the head's MCP client does not start a new session on a 404, so there is no session to lose. The same holds for `pages`, `workspace`, `watch`, `skills` (`src/services/skills/mcp-http.mjs`) and `websearch`.

| Tool | Does |
| --- | --- |
| `publish_artifact` | `slug`, `title`, `project`, `html` required, and optionally a `question` (the caption) or `questions` (each may be `optional`); `conversationId`, `by`, `files`, `sheet`, `replace`, `expiresInDays`, `thumbnail`. Returns the link |
| `list_artifacts` | the open artifacts, yours and the ones shared with you, each with its `role`, `expiresAt` (null for never), `seen` and `answered` of `total` (required questions; `optionalAnswered` of `optionalTotal` for the rest), and `shared` (true when shared with anyone) for yours |
| `get_artifact` | `slug`, `includeHtml`: the manifest and its `role`, its files and `questions` with the `optional` flag and answer to each (`answer.value`), `complete`, `allAnswered`, `postedAt`; works for a shared artifact too |
| `close_artifact` | `slug`; deletes for good (the one tool in `writeTools`); an artifact shared with you is refused with `read_only: ...` |

## Expiry and deletion

- **Each artifact chooses its own expiry at publish.** `expiresInDays` is a whole number from 1 to 365, or `null` for an artifact that never
  expires (a report, a reference). Left out, it is `artifacts.retentionDays` (14): a decision that should clear itself needs nothing said.
  Anything else is a 400 `invalid_field`. The manifest keeps the result as `expiresAt` (an ISO time, or `null`), and `GET /artifacts`,
  `GET /artifacts/:id`, `list_artifacts` and `get_artifact` show it to everyone who may read the artifact, so the date is visible from the day
  it is published. A `replace` publish recomputes it from the new publish.
- **The sweep deletes only what has expired.** The hourly sweep and `POST /artifacts/sweep` remove an artifact once its `expiresAt` has passed,
  and never one whose `expiresAt` is `null`, whatever `days` a manual sweep passes. A manifest with no `expiresAt` field at all expires at `createdAt` plus `days` (default `retentionDays`), as it always did. The `.tmp-*` staging cleanup and
  `dryRun` are unchanged.
- **The owner deletes from the head.** The artifact's viewer and the owner's rows in the list have a delete button that asks first (the
  artifact's title, and that it cannot be undone) and then calls `POST /api/artifacts/items/<slug>/close`, which asks this service's
  `POST /artifacts/<id>/close` as the signed-in person. A reader gets the service's 403 and another person a 404.

## Sharing

An artifact is private by default. The person it belongs to can share it with chosen people of the installation, or with everyone in
it, and take that back, with `POST /artifacts/<id>/share` (the head calls it as the person, through `POST /api/artifacts/items/<id>/share`,
owner only; `GET /api/artifacts/items/<id>/people?q=` is the owner's search of the installation's people who hold the artifacts section).
There is no MCP tool for it: an agent must not widen who sees something.

**The panel** (the button beside the title) has one access choice: the people list (the owner first), the search under it, then
"General access", one choice of three: "Only people added" (`everyone: false`, public link off), "Everyone in Vera"
(`everyone: true`, public link off) and "Anyone with the link" (the public link on; `everyone` and `users` are left as they are, since
the link adds no one to a list). Where the installation has teams, "everyone" is the row of the installation's own team, the teams
the artifact already has are rows the owner can take away, and the choice speaks of the link alone ("No public link" or "Anyone
with the link"). Leaving "Anyone with the link" turns the link off first. One "Copy link" button in the footer copies
the address that works for the current choice: the public address when public, otherwise the artifact's address in the app
(`<origin>/artifacts/<slug>`). Nothing is saved until Share or Save is pressed; closing the panel drops what was chosen.

- **The share** is `share: { everyone: boolean, users: string[] }` in `artifact.json`, written only by the service. `users` are head user
  ids (`^[A-Za-z0-9._:-]{1,64}$`), at most 50, with no repeat and without the owner's own id. Sharing with nobody removes the field, so
  absent is private. A share replaces the previous one wholesale; an omitted `everyone` is false and an omitted `users` is none. A body
  that is not an object, an `everyone` that is not a boolean, `users` that is not an array of valid ids or has more than 50 is a 400
  `invalid_field`. A `userId` in the body is never read: the owner is the person the signed identity names.
- **A reader** finds the artifact in `GET /artifacts` and `list_artifacts`, opens it with `GET /artifacts/:id` (and `?html=1`), the
  thumbnail and `seen`, read only. Its `role` is `reader`; it carries no `share`, no `userId` and no `seenBy`, and `seen`/`seenAt` are the
  reader's own opening, recorded under `seenBy[<their id>]` in the manifest once. The book keeps the latest 100 readers and what the
  manifest's 16 KiB allows: when either is full the oldest openings are dropped, so a reader's opening is always recorded (one with no
  user id is answered without a write). Their opening never touches the owner's `seenAt`.
- **The owner** has `role: owner` and always a `share` in the view (`{ everyone: false, users: [] }` when private), and `seenBy`.
  Taking a person off the share also drops their `seenBy` entry.
- **Replacing it.** Publishing over an id with `replace` makes a new artifact: private, with no `seenBy`. An id a person can only read is
  taken for them (409 `exists`, whatever `replace` says), like another person's.
- **One rule, in the store.** The service (`store.mjs`, `roleOf`), the head's reads of the mount, the thumbnail and the new-artifact push
  agree on who sees an artifact: the owner, a person named in `share.users`, or anyone when `share.everyone`. The share is checked on the
  server against the signed identity, never a value the client sends, and the sweep a person asks for reaches only their own artifacts.

## The public link

The owner can turn on a link that anyone holding it opens with no sign-in, read only, from the viewer's Share dialog (the "Anyone with the
link" choice of its General access select). It is separate from the share above: it does not make the artifact appear in anyone's list.

- **How long.** A link turned on stops opening 90 days later (`publicExpiresAt` in `artifact.json`), with the artifact and the token
  kept: `{ enabled: true, expires: true }` renews it, one already expired included, and `expires: false` removes the end of that link.
  A link turned on before this has no `publicExpiresAt` and keeps no end. The head answers an expired link as one that does not exist,
  and the artifact's own expiry still ends everything with it.
- **The state** is `publicToken` in `artifact.json`, written only by the service (`POST /artifacts/<id>/public`, the head calls it as the
  person through `POST /api/artifacts/items/<id>/public`). It is 24 random bytes as base64url (32 characters, 192 bits) from
  `crypto.randomBytes`, kept while the link is on and removed when it is off, so the old address is dead at once and a later "on" is a new
  one. The owner is whoever the signed identity names; a reader or another person is refused as for every owner-only write. A replaced
  artifact starts with no link. Closing or sweeping the artifact deletes its directory, and with it the link.
- **Who sees the secret.** Only the owner's view (`public: true`, `publicToken`). A reader's view says `public` and nothing else; the list
  the head draws, the service's `GET /artifacts` and the MCP tools never carry the secret (the owner's `GET /artifacts/:id` and the answer to
  `POST /artifacts/:id/public` do). The push (`src/services/escalation/artifacts-watch.mjs`) reads `userId` and `share` only: a link adds no one to its
  audience and its secret is in no payload or ledger.
- **The address** is `/api/artifacts/public/<slug>/<secret>/` on the head's own origin, so it goes through the same tunnel as everything
  else: no new port. The head reads the manifest on every request (`isPublicLink`, a constant-time compare of a token that must match the
  32-character shape), so turning the link off or closing the artifact stops it with the next request. A wrong or guessed token, a link
  that is off, another artifact's token and a missing artifact are the same bare 404 (`ARTIFACT_NOT_FOUND`), except for a person who
  follows the link itself in a tab: the head redirects that navigation to its public page `/artifact-unavailable`, which says the same
  thing whatever the reason.
- **What it serves** is what `/view/<ticket>/` serves, by the same code (`serveArtifact`): the script-free shell and the page in a
  sandboxed frame, the same `Content-Security-Policy`, `nosniff`, `no-referrer`, and `mayBeFramed` (a page of another site cannot frame
  the shell or the page). It adds `X-Robots-Tag: noindex, nofollow`, and neither the public path nor a ticket ever serves `artifact.json`: the manifest names the owner,
  the readers, the conversation and the questions with their answers. There is no session, no cookie, no question form and no route of the
  head under it; only `GET` is registered.
- **The viewer says so.** While the link is on the owner's viewer shows a "Public link on" mark, and the dialog says the artifact is public;
  Copy link then copies the public address.

## "Nuovo" means unseen

The list's badge is `!seen`, not "younger than a day". The head posts `seen` the first time a person opens an
artifact (the route that mints the ticket), the service writes `seenAt` into `artifact.json` for the owner (or `seenBy[<id>]` for a
person it is shared with, so each reader has their own badge), and the list reads
it from the mount. A replaced artifact is new again.

## Questions: asked on the page, answered by the person, read back by the agent

An artifact may carry up to 6 `questions`, each `{ id?, text, kind?, options?, optional? }`: a **choice** (`options`, 2 to 6 of at most 80
characters, the person picks one) or an **open** question (a text of at most 600 characters). `id` defaults to `q1`, `q2`, and `kind` to
`choice` when `options` are given. An answer is never part of a publish; it comes from the person, on the artifact's page in the head,
and the agent has no tool that writes one. `question` is the one-line caption, optional: without it and without `questions` the artifact
only shows something (`total` 0, no question UI, no caption line), and with `questions` it defaults to the first question's text.
`optional: true` (a boolean, anything else is a 400 `invalid_question`) marks a question the person may skip; absent or false is
required. **An artifact with only a `question` has no questions** (`total` 0): the caption is only a caption, and answering it is a 409 `no_questions`. A caption is often a prompt for the chat ("A or B?"), so it is not turned into an open question that nobody would post back.

- **Who answers.** Only the person the artifact belongs to, through the head: the page calls `POST /api/artifacts/items/<id>/answers`
  (`apps/librechat/api/server/services/publishedArtifactAnswers.js`), which calls this service as that person (the head's key and, with several users, their
  signed identity). A person it is shared with (below) sees the questions and their answers, read only, through `get_artifact` and the
  page; `answers`, `posted`, `close` and `share` are refused to them with a 403 `read_only`. A person it is not shared with gets "not
  found", exactly as an id that never existed, on every route. A question can be answered again until the answers were
  posted into the conversation; after that they are final (409
  `already_posted`). Answering also counts as opening it. The record is `questions[].answer: { value, at }` in `artifact.json`; a choice
  must be one of its options, an open answer a non-empty text with its line breaks kept. A manifest that would pass 16 KiB (the most the
  head and the push watcher read) is refused with a 413 and left as it was.
- **At a glance.** The head's list and the page show `N of M answered` (`answered`, `total` on the manifest and in
  `list_artifacts`), counting the REQUIRED questions only; `optionalAnswered` and `optionalTotal` count the optional ones, and an
  artifact with only optional questions shows no counter. `complete` is at least one question and every required one answered;
  `allAnswered` is every question, optional ones too.
- **The agent reads them back.** `get_artifact` returns `questions` with each `optional` flag and `answer.value` (no `answer` on a skipped optional one), `complete` and `allAnswered`. The agent calls it
  before it acts, and the message posted into its conversation (below) names the artifact's id so it knows which to read.
- **The conversation.** Where the answers go is `conversationId` in the manifest, recorded at publish time. The service takes it from
  the MCP call's `_meta` (`librechat/conversationId`, which the head adds to a call to a loopback server: the same carrier the escalation service reads,
  never an argument the model could set), and otherwise from an explicit `conversationId` in the publish body or arguments (a
  command line). With neither the artifact has no conversation and the page
  offers the answers as a message instead.
- **The post-back, once.** The answer that makes every question answered is posted by the head by itself; when every required
  question is answered but an optional one is empty, the page shows a "Send answers" button that posts what is there (the head's
  `postback` route), and a reader sees none. `POST /artifacts/<id>/posted` is accepted once every REQUIRED question is answered, and
  `postDue` is true only when every question is answered (the automatic case). The message marks an unanswered optional question as
  skipped. After the post the answers are final as before. The post is made by the head, in process, as Vera, into that
  conversation (`postNote` of the head's `routes/tenant.js`, the inbox route's own writer, under the person's own id and only into one of their
  conversations): one message with the artifact's title and id and each question with its answer. It is made exactly once: the message id
  is derived from the artifact (slug and `createdAt`), the conversation writes a message of a given id once (`once`), and the head then
  calls `POST /artifacts/<id>/posted`, after which `postDue` is false and `postedAt` is set. A retry (a double tap, a post that went
  through but could not be recorded) finds the message already there and records it. The host side is not involved: nothing here
  runs `librechat-say`, so no inbox token and no live state of the box is touched.
- **A plan's drawing.** An artifact published from the chat of a plan is one of its drawings, and its answers, once sent, are the plan's: the
  `planning` service reads the manifest and starts the plan's next turn ([planning.md](planning.md)).
- **When the head cannot post.** The conversation is gone, the person is not its owner, the head failed: the answers stay saved and the
  page says so and offers the same words as a prompt (`/c/<conversation>?prompt=...`, or `/c/new` when there is none), one tap from the
  composer, plus a "Send to the conversation" button that tries again.
- **Not here.** Closing the artifact stays the agent's call (`close_artifact`) once it has recorded the decision.

## The push

`src/services/escalation/artifacts-watch.mjs` watches the same directory, so a publish through the service is pushed
once, keyed on the slug and `createdAt`, and a close clears the notification. A seen mark rewrites the manifest
but neither its slug nor its `createdAt`, so it never pushes again. An artifact published again under the same slug
while its notification stands (or within five minutes, while a phone push may still be held back) is a correction and pushes nothing;
once the notification has left the devices, or a day after it was told, it is pushed again.

The title is the artifact's and the text says how many questions it asks. Artifacts published for the same person
within a minute are one notification, which counts and names them, opens `/artifacts` and is taken down once every
one of them is gone.

- **The audience** is the artifact's person (the manifest's `userId`, none is the owner), then `share.users`, then, when `share.everyone`
  is set, every person that has a push subscription (the file `pushToSubscribers` reads, `subscriberIds` in `src/services/notify/librechat-say.mjs`). Each
  one is pushed to under their own id with the chat's routing. Where the installation has teams (`features.teams`), "everyone" is the
  installation's own team and is pushed to nobody, like a share with any team: the owner and `share.users` alone are told, and what
  was pushed before stays. One artifact alone has the tag `artifact-<slug>` and the path `/artifacts/<slug>`.
- **The ledger** (`artifacts-pushed.json`) keeps who was pushed, `userIds` per artifact . A person is pushed once: a person added to the share later is pushed on the next pass (about every 15
  seconds), and one already pushed never again. A push that reached nobody is retried for ten minutes, counted from the artifact's
  creation for its first audience and from the first try for a person added later.
- **Taking it back.** A person removed from the share, or everyone turned off, has that notification closed on their devices on the
  next pass while the artifact still exists. Closing the artifact closes it for every person recorded, one `close` each.
- An artifact created more than ten minutes before the watcher started is recorded and never pushed, whoever it is shared with.

## Mounting it in an agent

With one user, use `artifacts.token` as below. With several users, use the operator key's file (`artifacts-operator.token`, "The operator key"
above): the head's key alone is refused there.

**omp** (`~/.omp/agent/mcp.json`, or `.omp/mcp.json` in a project). The header is built from the key file at
connect time, so no secret sits in the config:

```json
{
  "mcpServers": {
    "artifacts": {
      "type": "http",
      "url": "http://127.0.0.1:8327/mcp",
      "headers": {
        "Authorization": "!printf 'Bearer %s' \"$(cat <clients dir>/<tenant>/artifacts.token)\""
      }
    }
  }
}
```

Then `/mcp reload` and `/mcp test artifacts`.

**Claude Code**:

```bash
claude mcp add --transport http --scope user artifacts http://127.0.0.1:8327/mcp \
  --header "Authorization: Bearer $(cat <clients dir>/<tenant>/artifacts.token)"
```

**Anything else** speaks the HTTP API with `curl -H "Authorization: Bearer $(cat <key file>)"`. A command-line
client on the operator's side may wrap the same API (publish a directory or an HTML file with a slug, a title,
a project and a question); it finds the key file through its own configuration, reads the service's `maxBytes`
first and refuses a source over it with the numbers, sends the page byte for byte and refuses a page that is not
valid UTF-8.

## Limits

| What | Limit |
| --- | --- |
| one artifact, decoded | `artifacts.maxBytes`, 32 MiB  |
| one request | `maxBytes * 4/3 + 64 KiB` |
| files per artifact | 1000 |
| title, project, question (also each question's text), by | 120, 64, 300, 64 characters, one line |
| questions per artifact, options per choice, an option, an open answer | 6, 6, 80 characters, 600 characters |
| thumbnail | 2 MiB PNG |
| expiry, per artifact | `expiresInDays` 1 to 365, or `null` for never; default `artifacts.retentionDays`, 14 |
| people an artifact is shared with by name, readers whose first opening is recorded (the latest; the oldest make room) | 50, 100 |

## The thumbnail render

The page is written by an agent and its script runs while the thumbnail is made, so headless Chrome is started
with every host name resolving to nothing and every request sent to a proxy that is not there (loopback included,
so the box's own services are unreachable), a throwaway profile and its sandbox on; the service's container runs with
`no-new-privileges`, which leaves Chrome's user-namespace
sandbox alone. JavaScript stays on, so a page that draws itself with a script still gets a picture. The render
happens before the store's lock is taken: a slow one (up to 60 s) holds up only its own publish.

## Checking it

`veractl doctor` shows `service vera-artifacts` (running, or stopped while idle: it starts on its first request and once a day to sweep expired artifacts, `docs/operate/running.md`, "Services that start on their first request") and `server artifacts`, a real `list_artifacts` call with the bearer from the credential file, made as the owner. `GET /health` answers `{ ok: true }` without a key.
