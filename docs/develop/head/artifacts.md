# The artifacts page

## What an agent publishes for a person to look at
An agent that wants a decision on a sketch, a set of options or a diagram publishes it as an artifact: a directory with `index.html`, whatever it references, an `artifact.json` manifest and an optional `thumb.png`, in the tenant's artifacts directory (`artifacts.dir`, default `~/.local/state/agent-artifacts`). The head lists the open ones and opens one full screen, from the phone too. Behind `features.artifacts` (default off, `docs/self-host/tenants.md`); nothing is mounted and the routes answer 404 without it.

- **Where it lives.** `/artifacts` (the list) and `/artifacts/<slug>` (one, full screen), an icon with a count in
  the left rail (`useUnifiedSidebarLinks`, `NavLink.badge`), the components in
  `client/src/components/PublishedArtifacts` (not `Artifacts`, which is upstream's own code-artifact panel). The entry
  shows only where `/api/config` says `artifactsEnabled`, true when `TENANT_ARTIFACTS_DIR` is set.
- **What reaches the head.** `render` bind-mounts the artifacts directory read-only at `/artifacts`
  (`VERA_ARTIFACTS` in `compose.env`) and writes `TENANT_ARTIFACTS_DIR=/artifacts` plus
  `TENANT_ARTIFACTS_RETENTION_DAYS` and `TENANT_ARTIFACTS_NOTICE_DAYS` into `librechat.env`. Nothing in the head
  writes there. It also writes `TENANT_ARTIFACTS_URL` (the artifacts service's loopback address, the
  api container runs on the host network) and `ARTIFACTS_API_KEY` (`secrets.env`: the service's one bearer, in the head's
  env like every credential the tenant declares). The service (`src/services/artifacts`, `docs/develop/servers/artifacts.md`) is the one writer
  of the directory; the head still reads it from the mount and posts only "it was opened".
- **Seen.** The list's "new" badge means not yet opened, not younger than a day. Asking for an artifact's ticket is
  opening it: the route posts `POST /artifacts/<slug>/seen` to the service (best effort, 3 s; a service that is down
  leaves the artifact unseen and opens it anyway), the service writes `seenAt` into `artifact.json`, and the manifest
  the list reads back carries `seen`. The client reads the list again when a ticket arrives. A replaced artifact is
  unseen again. The route stays `GET` only: the one write is the call out to the service.
- **The routes** (`api/server/routes/publishedArtifacts.js`, `services/publishedArtifacts.js`), `GET` only:
  `/api/artifacts/items` (manifests with `seen`, newest first, with the two day counts), `/items/:slug/thumb`,
  `/items/:slug/ticket` (all three need the session), `/view/:ticket/` (the frame, no session) and `/view/:ticket/*path` (the
  artifact's own files, no session).
- **Why a ticket.** An artifact is a page an agent wrote, and its script is not trusted. A frame cannot send the
  session's Bearer token, so the page asks `/items/:slug/ticket` with it and gets a path
  `/api/artifacts/view/<slug>.<expiry>.<signature>/` (the frame, below). The signature is an HMAC of slug and expiry under a key
  derived from `JWT_SECRET` with a label of its own (so it is never a valid token for anything else), valid for an
  hour, compared in constant time. It sits in the path, not the query, so the artifact's relative links
  (`style.css`, `img/a.png`) resolve under it. Every refusal (bad, expired or foreign ticket, a missing file, an
  unconfigured deployment) is the same bare 404.
- **One standard frame.** `/view/<ticket>/` answers a small shell document, not the
  page: a sheet (a hairline box with a 12px radius, the head's `presentation` ground and `surface-primary` sheet in light and dark, the
  width cap and side insets of `PAGE_FRAME`, 20px above and 16px inside on a phone, 24px each from 768px) whose one child is the
  artifact's `index.html` in a nested iframe with the same `sandbox`. The head's viewer frames the shell (`?theme=light|dark` from the
  head's own theme, so a change of theme reloads it) and "Open in a new tab" opens the same address with no `theme`, so the shell
  follows the system setting there and the frame is the same. Every `text/html` file under a ticket is sent whole (a `200` with its
  own length, never a range) with one `<style>` put in after the doctype and `<head>` start tag (`services/artifactFrame.js`,
  `injectReset`): `html,body{margin:0!important}` and the theme's `color-scheme` (the page's own CSS wins over that one), so a page that
  asks for its own outer margin gets the frame's inset and nothing more, and a page that paints no background shows the sheet's ground
  with the theme's text colour. A page larger than 16 MiB is sent as it is. **Who may frame it.** The agent's page does not carry
  `frame-ancestors 'self'` and drops the app's `X-Frame-Options: SAMEORIGIN` (its parent would be an opaque-origin document, which
  Chromium matches against nothing), so the route refuses a frame by what the browser says instead: a request whose `Sec-Fetch-Dest` is a
  frame (`iframe`, `frame`, `embed`, `object`, `fencedframe`) is answered only when `Sec-Fetch-Site` is `same-origin`, for the shell and
  every file under the ticket (`mayBeFramed`); a page of another site, or another port of the same host, gets the bare 404. A tab, a
  download, a script or an image the page itself asks for, and a client that sends no fetch metadata, are not frames and are not
  refused. The headers are the browser's, a page cannot write or hide them (`publishedArtifacts.frame.spec.js` measures it in Chromium,
  with the attacker's page at the ticket's own path, with and without a referrer). **So the shell is not sandboxed:** it is a
  real-origin document that holds no script (its policy is `default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'` plus
  `frame-ancestors 'self'`, no `sandbox`, its text escaped), and the head's viewer frames it with no `sandbox` attribute; a sandboxed
  shell would have an opaque origin and its frame of the page would look like another site's. The agent's page, the shell's one child,
  is sandboxed by the `sandbox` attribute of that frame and by its own policy, with no `allow-same-origin`, and cannot reach the shell
  or the head above it (the same spec). The cost is that a page cannot frame another file of its own artifact (its frame is opaque and
  so cross-site): it can link to it, open it in a tab and load its images, styles and scripts. The shell wears the other headers of the
  route; it carries a copy of the head's tokens, which `artifactFrame.spec.js` compares with `packages/client/src/theme/defaults.css`
  (and the insets with `PAGE_FRAME`). The questions are never the page's: `ArtifactQuestions.tsx` is a card under the shell with the
  sheet's width, side inset, hairline and radius, and the `publishing-artifacts` skill tells an agent not to draw its own.
- **Why the script cannot use the session.** Every file under `/view/` but the shell carries
  `Content-Security-Policy: sandbox allow-scripts allow-popups allow-forms` (and `frame-ancestors 'self'` on all of them but the page):
  no `allow-same-origin`, so the document has an opaque origin, in the frame and in its own tab alike (the header
  applies to a top-level load too). The page's frame inside the shell has the same `sandbox` attribute. Its script cannot
  read the head's `localStorage`, `sessionStorage`, cookies or IndexedDB, cannot reach the parent page, and a
  credentialed request to `/api` is not readable (the head's `cors()` answers `*`, which a browser refuses with
  credentials) and does not carry the `SameSite=Strict` refresh cookie. `nosniff` keeps a file of an unknown type
  from being run as another, `Referrer-Policy: no-referrer` keeps the ticket out of any request the artifact makes.
  `api/server/routes/__tests__/publishedArtifacts.sandbox.spec.js` runs this in a real Chromium against the real route
  (skipped with no browser installed), with a control page that does read the storage so the probe can fail.
- **Which file is served.** A request names path segments; none may be empty, start with a dot, hold a separator or a
  control character, and the path is bounded. The real path of what they name must stay under the artifact's own real
  directory (a symlink out is refused, one that stays inside is followed), the artifact directory itself must not be a
  symlink, and the file is opened without following a final symlink and without blocking on a FIFO, then checked as a
  regular file of at most 50 MB from its descriptor, whose `/proc/self/fd/<n>` target must still sit under the artifact's
  directory (a directory swapped for a symlink between the path check and the open cannot be raced past). The body is
  streamed with `pipeline`, so an aborted download closes the file, and stops at the size the header promised. The type comes from a table of extensions, anything else is
  `application/octet-stream`.
- **Byte ranges.** Every file carries `Accept-Ranges: bytes`, because Safari and iOS WebKit play audio and
  video only from a server that answers a range: one range gets a `206` with `Content-Range` and only those bytes, a
  range that starts past the end (or a zero-length suffix, or any range of an empty file) a `416` with
  `Content-Range: bytes */<size>`, both with the same isolating headers and after the same ticket check. Several ranges
  (no multipart), a header that does not parse (`bytes=5-2` included), another unit and any `If-Range` (these responses
  carry no validator) get the whole file with a `200`. The header is parsed in the route, not with Express's
  `req.range`, whose parser answers "unsatisfiable" for a malformed header too. A `206` adds `no-transform` to its
  `Cache-Control`, which keeps the app's `compression()` from gzipping a slice of a text file under a `Content-Range`
  that names the plain bytes.
- **The push.** A new artifact is pushed once by the escalation service (`src/services/escalation/artifacts-watch.mjs`,
  which holds the VAPID key), tagged `artifact-<slug>` so the cross-device close works (`docs/develop/head/notifications.md`): handled on one device, closed on the
  rest, and closed everywhere when the artifact is. The service worker (`client/sw/tenant-push.js`) learned one field,
  `path`, a path on this origin the tap opens (`/artifacts/<slug>`); anything that is not one is ignored.
- **A ticket is renewed, not kept.** The page asks for a new one ten minutes before the hour is up (never sooner than a
  minute), which gives the frame a new address and reloads it; the alternative is an artifact whose images stop loading.
  A visit always mints its own.
- **Several users.** An artifact belongs to the person it was published for (`userId` in its
  manifest, none meaning the owner's). `services/publishedArtifacts.js` takes the signed-in `req.user` in `listArtifacts`,
  `readManifest` and `readThumb` and answers as if another person's artifact did not exist (a call that names no user sees
  nothing); the list, thumbnail and ticket routes pass it, and `markSeen` signs the person for the audience `artifacts`
  (and sends nothing without an identity). `ownsRecord` and `isOwner` in `services/tenantAccess.js` are the rule, cross-checked
  by a spec against `src/tenant/scope.mjs`. `/view/<ticket>/` keeps no session: a ticket is minted only for an artifact the
  session owns.
- **Sharing.** An artifact is private to the person it was published for until they share it, from the button beside its title in the viewer,
  with chosen people of the installation or with everyone in it (`share: { everyone, users }` in the manifest, written only by the
  artifacts service, which refuses anyone but the owner). The manifest may also name teams (`share.teams`), which nothing gives yet:
  whoever is in one reads it, a rewrite of the share, an erasure and an export keep or say them, and the owner's share panel lists
  them and takes one away (`POST .../share` with `teams`, those that keep it, never a new one;
  [Teams as a principal](../identity.md#teams-as-a-principal)). Where the installation has teams, "everyone" is the row of the
  installation's own team in that panel, and the artifacts watcher pushes a share with everyone to nobody. `services/publishedArtifacts.js` reads the mount with one rule, `roleOf`:
  `owner` (`ownsRecord`), `reader` (shared with everyone, with the signed-in person's account id or with a team they are in) or nothing, which is "not found"
  as before. Every read goes through it: the list (rows carry `role`, the owner's `shared`), the ticket, the thumbnail and the answers
  module's own read, so a person it was not shared with gets the same 404 on each, and unsharing removes it on the next load. A
  reader gets no `share` and no other person's id, and `seen` is theirs (`seenBy`, recorded by the service when their ticket is asked
  for). **A reader changes nothing**: the answers and postback routes answer 403 `ARTIFACT_READ_ONLY` before any service call, and
  `ArtifactQuestions.tsx` draws the owner's answers as text with no control, under a "Read only" bar. The writes are a router of their
  own, `routes/publishedArtifactShare.js` (the page's read router stays `GET` only), session-bound and the owner's alone:
  `GET`/`POST /api/artifacts/items/:slug/share` (the share by name; `POST { everyone?, users? }` replaces it at the service as the
  signed-in person, the head first checking that every id is an account of this head and never sending the owner's own) and
  `GET /items/:slug/people?q=` (at most ten accounts whose name or address matches, the owner excluded and only people whose role
  shows the Artifacts section, searched with the upstream principal search, never the people picker's permission). The panel
  (`ArtifactShare.tsx`, `useArtifactAudience.ts`) writes nothing until Share or Save is pressed, then closes the public link first,
  replaces the share, and opens the link last, so a failure part way never leaves it more open than chosen. The push for a share goes through the escalation service, not here
  (`docs/develop/servers/artifacts.md`, "The push").
- **The public link.** The panel's "Anyone with the link" choice (under General access) calls `POST /api/artifacts/items/:slug/public `GET /api/artifacts/public-links` (the caller's own artifacts with a public link, open or past its end) and `DELETE /items/:slug/public` (turns one off) need no section, for the page of who can get in ([outside-doors.md](../outside-doors.md)). The list keeps an owner's linked artifact past its cap of 200.
  { enabled, expires? }` (`routes/publishedArtifactShare.js`; the panel also renews the link or removes its end, at once), which asks the artifacts service, as the signed-in person, to write or remove
  `publicToken` in the manifest (`docs/develop/servers/artifacts.md`, "The public link"). The head only reads it: `GET /api/artifacts/public/
  <slug>/<token>/*path` (`routes/publishedArtifacts.js`) checks the token against the manifest on every request (`isPublicLink`,
  constant time, 32-character base64url shape) and then runs the same `serveArtifact` as `/view/<ticket>/`: same shell, sandbox,
  headers and `mayBeFramed`, plus `X-Robots-Tag: noindex, nofollow`, and `artifact.json` is a 404 there and under a ticket. Off or closed is a 404 on the
  next request; every refusal is the bare `ARTIFACT_NOT_FOUND`, except a person following the link itself in a tab (`Sec-Fetch-Dest:
  document`, `Sec-Fetch-Mode: navigate`), who is redirected to the head's public page `/artifact-unavailable` (`ArtifactUnavailable.tsx`, signed in or not like `/share/:id`; it says the same thing whatever the reason). The owner reads "Anyone with the link", in the warning colour, on the button beside the title; a reader the link is on for sees a "Public link on" mark (`artifact-public`).
  `publishedArtifacts.public.spec.js` covers on, off, closed, guessed tokens, the paths that must not answer and the framing rule.
- **Questions.** An artifact may carry `questions` (`docs/develop/servers/artifacts.md`, "Questions"); the manifest the head reads then
  holds each one with its `answer`, the conversation it came from (`conversationId`) and when its answers were posted (`postedAt`).
  `readManifest` returns them clipped and checked (`readQuestions`: a malformed question or an answer outside a choice's options is
  left out), with `answered` and `total` (required questions), `optionalAnswered`, `optionalTotal`, `complete` (every required one answered) and `allAnswered`; the list carries the counts only, the ticket route the questions too. The list row
  says "N of M answered" and the full-screen page draws the questions in a card over the bottom-right corner of the visible area (`ArtifactQuestions.tsx`; the frame has no width cap, the sheet is as tall as the page, which posts its height from the script `artifactFrame.js` adds, and the area under the header is what scrolls, so the card stays in the screen's corner; a page that posts nothing keeps the full-height frame with its own scroll; the card collapses to a pill that still says the count, is open while a required question is unanswered or a partial send waits, collapsed otherwise, Escape collapses it, and on a phone open it is a sheet over the lower 60%; a page with no questions has neither card nor pill; a choice is buttons
  with `aria-pressed`, an open question a textarea and a Save button, no drop-down). **The one write is a router of its own**,
  `routes/publishedArtifactAnswers.js` (the page's other router stays `GET` only, and its spec says so), session-bound:
  `POST /api/artifacts/items/:slug/answers` (`{ answers, locale }`) and `POST /api/artifacts/items/:slug/postback`. Each goes to the
  artifacts service as the signed-in person (`services/publishedArtifactAnswers.js`: the head's key and, with several users, their
  signed identity, so an artifact that is not theirs is the same 404 as one that does not exist) and, once every question is answered (or, when only optional ones are left, the person presses "Send answers", which is the `postback` route),
  the head posts the answers into the artifact's conversation **in process**, as Vera: `postNote` of `routes/tenant.js` (the inbox
  route's own writer, factored out of it, with `once`), under the session's user id, so only into one of their own conversations. The
  message id is derived from the artifact, which makes a retry write nothing twice; the service then records the post
  (`POST /artifacts/<slug>/posted`). A post that cannot be made (`gone`, `failed`, no conversation named) never undoes the answers: the
  route says which, and the page offers the same words as a prompt (`/c/<conversation>?prompt=...`) and a button that tries again. The
  message is worded in English or Italian from the `locale` the page sends (the head has no server-side catalog).
- **Not covered.** Each artifact's own expiry (`expiresInDays` at publish, default `artifacts.retentionDays`, or never) is deleted by the publisher's sweep, the page only says when: the row's "Expires on <date>" from day one, amber in the last `retentionDays - noticeDays` days of it, nothing for an artifact that never expires. The owner can delete an artifact from its viewer or its row (`POST /api/artifacts/items/:slug/close`, `closeArtifact` in `services/publishedArtifactShare.js`, after a confirmation); the ticket's own expiry is `ticketExpiresAt`, since `expiresAt` is the artifact's. A ticket outlives a closed artifact for nothing: the file is read at each request, so a deleted
  artifact is a 404 at once.
- **A merge of upstream must keep** `routes/publishedArtifactShare.js` with its mount, `roleOf` in `services/publishedArtifacts.js`, `services/artifactFrame.js` and the shell and page branches of `serve()` in `routes/publishedArtifacts.js`, `routes/publishedArtifactAnswers.js` and their mounts in `api/server/index.js` and `routes/index.js`, `postNote` on `routes/tenant.js`'s export,
  `artifactsEnabled` in `routes/config.js` and `TStartupConfig`, the `artifacts` and `artifact-unavailable` routes in `client/src/routes/index.tsx`,
  the `badge` on `NavLink` and its drawing in `ExpandedPanel.tsx`, the `path` handling in `tenant-push.js`, and the `user`
  argument of `listArtifacts`, `readManifest`, `readThumb` and `markSeen` (an unscoped list on a multi-user head shows every
  person's artifacts to everyone).

## In the chat

Where the installation serves the sandbox origin of MCP Apps ([install.md](../../self-host/install.md#the-name-mcp-apps-are-served-from)), a preview card whose button opens an artifact also has **Open here** and **Full screen** (`client/src/components/PublishedArtifacts/inline`). Elsewhere the card is as it was. The store, the page, sharing, public links, thumbnails and the answers are the same.

- **The same runtime as an App view.** The head asks for a ticket, reads `index.html`, and runs it in the sandbox origin's opaque inner frame with its own bridge (`useAppBridge`, `standalone`). No MCP server stands behind it: the page is offered no tool, message or resource, and nothing it says changes anything. It can ask for a web link, which the head opens only from its own dialog showing the whole address, one at a time (an App view's links go the same way), and leave full screen (Escape).
- **Stricter than the artifact's own page.** The view's policy blocks fetches, frames and form posts. It does not cover WebRTC or a preconnect. It loads the head's two faces and, only for a page that names files of its own, those files under the ticket. A page that fetches from the web, a CDN included, does so on its own page and not here.
- **The head's look.** The host context carries the theme, the colour and font tokens, and the page gets the faces; its own CSS wins over all of it. Before the page's scripts the head puts in the few lines that speak the protocol for it (`artifactView.ts`): the handshake, its height, the theme, links.
- **Room.** Inline the view is as tall as the page up to 640 px, then it scrolls. It counts among the views open at once. Full screen covers the app, keeps the questions card over the page, and is a step of the browser's history, so the phone's back gesture leaves it.
