# Analysis: files a tool downloads, and whether a voice should reach files on the server (LOR-683)

Written 2026-10-20, from the code of this repository, the fork, the installed workspace-mcp 1.24.1 and the live tenant file read
without changing anything. Not a design brief (`brief-*.md` are those); the evidence for one row of `DECISIONS.md`.

## The problem, measured

On 2026-10-20 the chat voice downloaded two PDFs from Gmail with `get_gmail_attachment_content`. The server answered:

```
Attachment downloaded successfully! ... Saved filename: <name>_0d5563be.pdf ...
📎 Download URL: http://localhost:8771/attachments/<uuid>
The file will expire after 1 hour.
```

workspace-mcp 1.24.1 (`core/attachment_storage.py`, `gmail/gmail_tools.py`, `gdrive/drive_tools.py`, read from the copy this box runs,
`gws-serve` pins `VERSION="1.24.1"` and the live `/health` answers `1.24.1`) writes the bytes to `~/.workspace-mcp/attachments/` (mode 0600,
one hour) and builds the link from `WORKSPACE_MCP_BASE_URI` (`http://localhost`) and its port. The route `/attachments/{file_id}` serves it
without authentication; the unguessable uuid is the whole capability. The model's `web_fetch` refuses loopback by design and the owner's
phone has no route to the box's `localhost`, so neither could open it and the voice could not read what it had just fetched.

The same shape comes from `get_drive_file_download_url` and from `get_gmail_message_content` with `full=True`
(`tools/list` of the live `gws-personal`, 85 tools, descriptions read over the loopback endpoint). Of the tools the tenant mounts,
these three, on each of its Google accounts' servers, are the ones that answer with a link only the server can open
(the others are in "Which other tools" below).

workspace-mcp itself treats that link as a server-to-server handle: `send_gmail_message` and `draft_gmail_message` accept
`attachments[].url` and resolve the server's own `/attachments/{id}` locally (`_try_read_local_attachment`, which trusts only the
server's own origins), and a `path` attachment is confined to the attachment directory (`validate_file_path`, `ALLOWED_FILE_DIRS`
unset on this box). So the link was never meant for a model to open; it is meant to be passed back.

## What was already decided

- **LOR-530, 2026-10-05, decided by the owner** (comment on the issue, the Linear record of the milestone "Decide on files and shell for
  voices"): *no sandboxed shell or file workspace for now; `dispatch_repo_task` stays the one place code and files are touched; revisit on
  real evidence.* The proposed row ("Voice shell and file workspace: none; reopen on two real unserved requests") was never written into
  `docs/design/DECISIONS.md` (no row mentions a shell or a file workspace); the issue's own "Done when" asked for it. The Linear comment is
  the decision of record. The reopening bar it states: a request seen two or more times that `dispatch_repo_task` cannot serve (CSV or
  spreadsheet work, converting an attachment, running a script on pasted data).
- **The boundary is a URL or a mount, not a prompt** (`AGENTS.md`, "The memory bank rule" and "Who reaches what"): a voice reaches a
  server only by naming it; `deny`/`keep` narrow its tools; the fork refuses a call to a tool the voice does not hold (LOR-559,
  `docs/fork.md`). Isolation is the mount.
- **`chat` also reads the web and mail** (`AGENTS.md`, "The assistant learns from its own conversations"): prompt injection is assumed
  for everything it reads, which is why `manage_voice_skill` and every send ask for a click.
- **A worker is a model running as the same user, and its permission policy is "asks", not a sandbox** (`docs/multi-user.md`, "Rules
  added after the security review"). Workers get free access inside their worktree and approval for anything outside it.
- **The state a box holds**: credentials under the config home, the vault and identity keys, the Chrome profiles whose backups carry
  cleartext cookies, the head's database (the owner's 2026-10-20 decision on saved Google passwords and the nightly profile backups,
  recorded in long-term memory, not in this repository). All of
  it is readable by any process of the same uid.

## The four options

### A. The head ingests a link on the server's own origin (implemented in this change)

Opt-in per server (`servers[].fileLinks`, `["/attachments/"]`). The head fetches only from the transport origin and the declared prefixes,
stores the bytes as a file of the requesting user, attaches it to the assistant message and hands the model its text (or the picture),
removing the link. Mechanism and limits: `docs/fork.md`, "A file a tool hands back by link"; schema: `docs/tenants.md`.

- **Security.** Reach is unchanged: no voice gains a tool, a path or a network destination. The fetch is bound to an origin the
  operator already trusts with the MCP session; it carries no credential and follows no redirect; size and type go through the agents
  endpoint's `fileConfig` and a 50 MB ceiling; a hostile mail cannot steer it (a link in a result that is not on the server's origin and
  prefix is left alone; one under the prefix can only name a file the server itself holds, behind a uuid). The new risk is content
  entering the model through a new door: an attachment can carry instructions. Mitigations: the text is framed in a fence the file
  cannot close and labelled data, never instructions, and `chat` already reads the same bytes when they come inline from
  `get_drive_file_content` (which extracts PDF text with pypdf inside the server) and as mail bodies. It adds no exfiltration channel.
  The 2026-10-05 decision is untouched: nothing here writes, runs or lists anything.
- **Multi-user** (`docs/multi-user.md`). The file is stored under the requesting user's own directory and recorded with that user's id and
  tenant; the download route checks ownership (`fileAccess`). Nothing is shared, so it needs none of the scoping that pages and artifacts
  needed (they carry a `userId` per document). The fetch uses no per-user state.
- **Install profiles.** `local`: the head's container reaches the host service on loopback exactly as its MCP session does, and the file
  lands in the head's uploads volume. `compose`/`container`: the head has no host gws service; the compose `gws` service writes its
  public origin into its links (`WORKSPACE_EXTERNAL_URL`), which is not its transport origin, so it is deliberately not covered and
  declares nothing (documented in `docs/servers/gws.md`). The head's file store is whatever `fileStrategy` the install uses.
- **Phone.** A file chip under the message, a text preview that expands (the extracted text, cut at 30,000 characters) and a download
  button, through the same component code-execution outputs already use. No client change, so no new locale string.
- **Effort.** Done here: one service file in the fork, two small hooks (`MCP.js`, `callbacks.js`), one schema field (fork and tenant),
  docs, and the specs listed in `docs/fork.md`.
- **What it costs.** A link removed from a result cannot be given back to `send_gmail_message`'s `attachments[].url`, which workspace-mcp
  built for exactly that: "download a Drive file and attach it to a new mail" worked before by passing the link through, and stops
  working by that route. Forwarding a message with its attachments is unaffected (`forward_message_id` +
  `include_forwarded_attachments`). Restoring the Drive-to-mail case without showing the link means a head step that resolves a
  reference to a conversation file in a tool argument (the outbound direction below); it is not built here.

### B. The server returns the content inline

- **workspace-mcp 1.24.1 cannot, on this install.** `get_gmail_attachment_content(return_base64=True)` appends the whole file as base64
  *text* to the result (about 1.3 million characters for a 1 MB PDF, which the model cannot decode and which would fill its context);
  Drive's download has no such argument; `get_drive_file_content` extracts PDF, Office and text inline but is a different tool for a
  different job (a Drive file, never a Gmail attachment). The one flag that would make the server inline everything,
  `WORKSPACE_MCP_STATELESS_MODE`, raises unless `MCP_ENABLE_OAUTH21=true` and refuses single-user mode (`auth/oauth_config.py:202-208`,
  `main.py:758`), and even then the Drive tool returns only the first 100 characters of base64. No MCP `resource` is ever emitted.
- **What the head would do with one.** `packages/api/src/mcp/parsers.ts`: `image` content becomes an artifact (at most 10 MB,
  `MCP_IMAGE_DATA_MAX_BYTES`), saved and shown by `createToolEndCallback`; an embedded `resource` with text is inlined; one with an image
  blob becomes an artifact; **a binary blob (a PDF) is replaced by "N bytes of binary data (omitted; not UTF-8 text)"**; a
  `resource_link` is rendered as name and URI lines and never fetched. So a PDF delivered inline would reach neither the model nor the
  owner unless the fork also learned to store a binary blob as a file, which is A's storage and extraction half with a different source.
- **Getting there needs a wrapper or a patch of third-party code.** `gws-guard.py` (LOR-345) is the precedent for wrapping workspace-mcp
  without patching it, and it already sits in front of every call; it could turn a saved attachment into an embedded resource. That
  is about a day for the wrapper plus a day for the fork half, for gws only, with the server's base64 detour in the middle.
- **Security / multi-user / profiles / phone.** Reach unchanged and no origin question at all, which is its one advantage over A; the same
  injection caveat; the same per-user storage once the fork stores the blob. On the compose profile the gws service is not wrapped by
  `gws-guard.py`, so it would need its own wrapper. The phone sees what A shows.
- **Verdict.** A strict subset of A's work with more moving parts and no producer today. Worth building only for a server that emits
  embedded binary resources, and then it reuses A's `takeOneFile` pipeline; nothing is built for it here because no mounted server emits one.

### C. A per-voice file workspace through a files MCP server

A directory per tenant and voice, mounted read-write for the chat voice through a files server (read, list, write), with tool downloads
landing in it (`WORKSPACE_ATTACHMENT_DIR`) and the head able to show its files.

- **Security.** This widens a voice's reach: read, write and list on a store that also holds hostile attachments, which persist across
  turns (a note written by one injected turn is read by the next) and are co-resident with whatever the voice downloads. The files server
  has no network, but the channels out already exist (`websearch` URLs, `send_gmail_message` behind a click, `publish_artifact` with no
  click), so a larger private data pool inside the same trust boundary is the real change. For a client voice the store holds the
  client's data and must not be reachable from another voice: one directory per voice, enforced by the mount, not by a prompt (the
  `hindsight` rule). The reference filesystem MCP server enforces allowed directories itself; a symlink or a download dropped by another
  process into the directory is the usual hole, and gws writes it there.
- **Multi-user.** A directory per tenant and voice is not a directory per person. Pages and artifacts were refused for exactly this ("their documents carry no user yet") until they carried the signed identity and a `userId` per document (2026-10-21,
  `docs/multi-user.md`, "Pages and artifacts"); a workspace would be refused the same way until it does the same, with a per-user path,
  which a stock stdio files server cannot read. It needs its own server (the artifacts service is the template: one writer, loopback,
  bearer, the signed identity, a stamp per record).
- **Install profiles.** `local`: a shared directory between the gws host processes, the files server and the head, one uid. `compose`:
  a volume shared between services that are confined to read-only roots; gws (compose) is another container again. Each profile
  needs its own mount design.
- **Phone.** Nothing shows by itself: the head needs a page or an attach-on-read hook, which is A's ingestion again, or a hardened file
  server like `publishedArtifacts.js`.
- **Effort.** 1 to 2 weeks (LOR-530's estimate, which shares the isolation design with the browser container, LOR-529, rather than
  repeating it), plus A anyway for display. Recurring request that justifies it: none beyond this one, and this one is served by A.
- **Verdict.** Not now. The 2026-10-05 reopening bar (two real requests `dispatch_repo_task` cannot serve) is not met: the one real
  request, reading a fetched attachment, is not a workspace need.

### D. Generic access to the box's filesystem for the chat voice

- **Security.** The box's filesystem is the credential store, the vault and identity keys, every Chrome profile and its backups with
  cleartext cookies, the head's database directory and every worktree; the same uid reads all of it, and the chat voice reads the web and
  mail. This is prompt injection with the keys in reach. It also contradicts the owner's 2026-10-05 decision, the worker permission model
  (a worker asks before anything outside its worktree, and that policy is "asks", not a sandbox), and every mount-not-prompt rule in
  `AGENTS.md`.
- **Multi-user.** None: one filesystem, one uid, no per-person scoping possible.
- **Install profiles.** Meaningless on `compose`/`container`, where services have a read-only root and no host home by design
  (`docs/install.md`); on `local` it is the whole home directory.
- **Phone.** Nothing shows.
- **Effort.** Small to build, unbounded to defend.
- **Verdict.** No, and not a thing to approve case by case: it is the one option that cannot be narrowed after the fact.

## Which other tools produce files the same way

Read from the live `tools/list` of the loopback servers that need no credential (`gws-personal`, and the client account's server, the same
85 tools) and from this repository's server sources for the rest; the servers behind a bearer or a remote OAuth were not called, so their
lists come from `measurements.json`, the docs and the repository.

| Server | Tool | Shape | Covered by A |
| --- | --- | --- | --- |
| gws (each Google account) | `get_gmail_attachment_content`, `get_drive_file_download_url`, `get_gmail_message_content` (`full`) | a link on the server's own origin under `/attachments/` | yes, with `fileLinks` |
| gws | `export_doc_to_pdf`, `create_drive_file` (`fileUrl`, `base64_content`) | a Drive file; Google's own link, or an upload from a URL the server fetches under its SSRF guard | no, not a link of this server |
| gws | `get_drive_file_content`, `get_doc_content`, `get_doc_as_markdown` | the content inline (text extracted in the server) | not needed |
| gws | `send_gmail_message`, `draft_gmail_message` (`attachments`: `url`, `path`, `content`) | consumes a file; takes a link of this server back, a path inside its attachment directory, or base64 | see "what it costs" |
| browser mounts (chrome-devtools-mcp behind the shim) | `take_screenshot` | an image inline; chrome-devtools-mcp itself keeps a shot of 2 MB or more in a file and returns only its path, which is why the shim re-encodes every model screenshot as a JPEG first (`docs/servers/browser.md`) | inline, already handled |
| browser mounts | `upload_file` | consumes a path, asks for a click | no |
| `artifacts` | `publish_artifact`, `get_artifact` | the model writes an HTML page (and what it references) into a per-artifact directory the owner reads; a bounded write path that already exists | no |
| `pages` | `page_create`, `page_read`, `page_edit`, ... | text documents, inline | not needed |
| `openwa` | `MessageSend*` (image, document) | consumes a media URL or base64 | no |
| Slack, Jira, Linear | `slack_read_file`, `get_attachment`, `prepare_attachment_upload`, `extract_images` | the vendor's own signed https links or inline text | no, not on the MCP server's origin |

Two things follow. Only the gws trio hands back a link only its server can open, so A solves every case that exists today, and a future
server that behaves the same needs one line of tenant config. And the missing direction is the other one: a file the voice holds (now,
one of the conversation) cannot be handed to `send_gmail_message`, `create_drive_file` or an OpenWA document send, because a model
cannot produce bytes or a link. That is a different change (a head step that resolves a conversation file named in a tool argument),
narrower than C and not a widening of reach, and it is the first thing to build if the owner finds the need.

## Recommendation

1. **Ship A**, which this change does, enable it on every single-account gws server (the tenant lines are in the pull request).
2. **Do not build C or D.** The reopening bar of 2026-10-05 is not met: the real request was reading an attachment, which A serves, and no
   request has needed a place to keep, run or convert files. D contradicts the standing decision and every boundary rule in the
   project; C widens reach, needs per-user scoping it would be refused for today, and still needs A to show a file.
3. **Do not build B** until a mounted server emits embedded binary resources; if one does, reuse A's storage and extraction.
4. **Log the next unserved request** under LOR-530's rule. The likely candidates are the outbound direction above, and spreadsheet or
   CSV work on an attachment, which A already lets the model read as text.

## What stays the owner's call

- Whether any voice ever gets a files tool, a workspace (C) or a shell: widening reach is his decision, not this analysis's. This change
  widens none, and the recommendation is no.
- Turning A on per server: a line in the tenant file for each (`fileLinks`), and for the client account's server in particular, since it
  puts that client's attachment text in front of the model on request, which the voice already does for mail bodies.
- Accepting the cost named under A (a Drive file cannot be attached to a new mail by passing its link, since the link is gone), or asking
  for the outbound step now, which would give a voice's tool call a reference to a file of the conversation and nothing more. Built on
  2026-11-19 (LOR-911), after a real request needed it: `docs/fork.md`, "A file of the conversation sent by a tool".
- The constants chosen: a 50 MB ceiling in memory, 5 files per result, 30 seconds, and the model's text cut at the file config's
  `fileTokenLimit` (100,000 tokens by default). Each is one line in `mcpFileLinks.js`. The 30,000-character preview on the record was
  removed on 2026-11-19 (LOR-912): the chat shows the file itself.
- Writing the missing LOR-530 row into `DECISIONS.md` (the decision exists only as a Linear comment).
