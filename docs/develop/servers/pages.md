# Pages

Pages is a small document store for the assistant: saved drafts and documents that a voice creates, reads, edits and restores. Every change names the revision it was made from, and a change made from any other revision is refused without writing, so two writers (or a stale read) cannot silently overwrite each other. Pages makes no outbound request, interprets nothing and fetches no URL: content is stored and returned as text, and a URL, markup or instruction inside a page is only characters.

## Where it runs

| | |
| --- | --- |
| Compose service | `pages` (container `vera-pages`, profile `pages`), on `features.pages` (default off; the installer's scaffold turns it on for the standard install) |
| Code | `src/services/pages/` (`server.mjs`, `pages.mjs`, `store.mjs`, `tools.mjs`) |
| Port | 8325 on `127.0.0.1` (`PAGES_PORT` or `--port`; a tenant picks another by changing the URL of its `pages` server entry, and the service follows it) |
| State | `pages.json` in `VERA_STATE_DIR` (0600, in a 0700 directory) |
| Auth | a bearer in the file the `PAGES_API_KEY` credential names (`PAGES_TOKEN_FILE` overrides), created 0600 at first start and never printed |

## What it is given, and what it never sees

It reads the tenant (`VERA_TENANT_DIR`) and the identity keyring ([identity.md](../identity.md)) on each call, and nothing else: no model, no network, no other service's state. A call carries the signed identity of the person (`x-vera-identity`, audience `pages`); a call with no identity, a forged one or one minted for another service is refused. Restart the service after an access change.

**Several users.** Each page belongs to the person whose conversation created it (`userId` on the page in `pages.json`; a page with none is nobody's, and those an earlier release wrote are given to the owner as the service starts). The server reads the person from the header only: a `userId` argument is refused as unknown. `page_read`, `page_list` (and its `query`), `page_edit`, `page_delete`, `page_history` and `page_restore` see only the caller's pages, and another person's id answers "no page with id", as one that never existed does. A `parentId` must be the caller's own page. The page and size caps count the caller's own pages, so one person filling theirs never refuses another (`docs/administer/multi-user.md`).

## Tools

The server advertises these names; the head adds `_mcp_pages` when it builds an approval key.

| Tool | Does |
| --- | --- |
| `page_create` | `title`, `content` (default empty), `parentId`. Returns the id and revision 1 |
| `page_read` | `id`. Title, content, revision, `updatedAt` |
| `page_list` | optional `parentId` (a page id, or `root` for top-level pages) and `query`. Id, title, parent, revision, `updatedAt`, newest change first, at most 50 (the answer says how many matched in total) |
| `page_edit` | `id`, **`baseRevision` (required)**, then either `title` and/or `content` (whole body) or `find` and `replace` (patch) |
| `page_delete` | `id`, `baseRevision`. A page with children cannot be deleted |
| `page_history` | `id`: the kept previous revisions (revision, title, time, size). With `revision`, that revision's full title and content |
| `page_restore` | `id`, `revision`, `baseRevision`: writes an old title and body back as a NEW revision |

`query` is a case-insensitive substring search over titles and contents. It is a plain scan, not an
index.

## The version check

A page has a `revision`, 1 at creation. `page_read`, `page_create` and every successful write
return the new one. A write names the revision it was built on:

- `baseRevision` equal to the current revision: applied, the revision goes up by exactly 1, the
  previous title and body go into the history.
- Anything else: refused with an error that states the current revision (`conflict: page <id> is
  at revision N, not M ... nothing was written`) and writes nothing. The loser re-reads the page
  and redoes its change on top of what is there. `baseRevision` missing, not a whole number or
  below 1 is refused too.

The check and the write happen under one in-process mutex per server, and the state file is only
replaced after the new state is on disk, so two calls racing on one page with the same
`baseRevision` always end with exactly one applied and one refused. (Two servers on one state
directory are not supported: the mutex is per process.) The test for it fires two `page_edit`
calls with `Promise.all` against the real HTTP transport.

**Patch form.** `{ id, baseRevision, find, replace }` replaces the single place where `find`
occurs. Zero matches and two or more matches are both refused, with the count, and write nothing;
`replace` may be empty to delete the matched text, and is inserted literally (no `$` patterns).
A whole-content rewrite built from a stale read loses the text somebody else added in between; a
patch on the same stale base is refused by the revision check, and a patch on a fresh base only
touches the lines it names. The patch form cannot be combined with `title` or `content`. An edit
that changes nothing is refused instead of bumping the revision.

**History and restore.** The last 20 previous revisions of a page are kept, so any edit is
reversible within 20 steps. `page_restore` copies an old title and body into a new revision on top
(the history only grows forward), and the body it replaced is itself kept. `page_delete` removes
the page together with its history and cannot be undone.

## Limits

| What | Limit |
| --- | --- |
| content | 200 KiB (bytes, UTF-8), also after a patch |
| title | 200 characters, one line, no control characters |
| pages | 500 |
| nesting | 4 levels; a parent must exist; a page has its parent from creation and never moves, so the tree cannot hold a cycle |
| history | 20 previous revisions per page |
| everything stored, history included | 64 MiB; a write that would pass it is refused (shrinking is always allowed) |
| `page_list` | 50 results |

Ids are random 16 hex characters and anything else is refused before it is looked up. Unknown
arguments are refused rather than ignored, so a misspelt `baseRevision` cannot slip through as a
no-check write.

The seven tools cost about 2,800 budget tokens as deferred tools (`tool-cost.mjs`'s
characters-to-tokens factor over the advertised schemas), none of them eager.

## Operating

State: `pages.json` in `VERA_STATE_DIR` (default `~/.local/state/vera/pages`), 0600, in a
0700 directory. Every write goes to a temp file in the same directory, is `fsync`ed, and is
renamed over `pages.json`; a crash between the temp write and the rename leaves the previous file
whole, and the next start deletes the stray `pages.json.*.tmp`. An unreadable `pages.json` stops the
server at start (it would otherwise start empty and overwrite the file at the first write). A write
that fails (disk full) leaves the in-memory state as the file is and the call reports an error.

Bearer: `PAGES_TOKEN_FILE`, else the file the tenant's `PAGES_API_KEY` credential names (under
`<clients dir>/<tenant>/`, `VERA_CLIENTS_DIR`), created
0600 on first start, never printed. Binds `127.0.0.1` only.

## Configuration in `tenant.yaml`

```yaml
features:
  pages: true
credentials:
  PAGES_API_KEY: pages.token
servers:
  - name: pages
    transport:
      kind: streamable-http
      url: http://127.0.0.1:8325/mcp
    auth:
      kind: header
      header: Authorization
      ref: PAGES_API_KEY
      scheme: Bearer
    healthcheck:
      tool: page_list
      args: {}
    chatMenu: false
    timeout: 60000
    identity: sam
    writeTools:
      - page_create
      - page_edit
      - page_delete
      - page_restore
voices:
  - id: chat
    servers:
      - pages
```

The tenant file refuses to load when `features.pages` is on without the `PAGES_API_KEY` credential, without a `pages` server entry on `http://127.0.0.1:<port>/mcp` with header auth on that credential and the `page_list` healthcheck (`writeTools` is the tenant's choice: pages keep versions and `page_restore` brings an old one back, so a tenant may leave the four write tools unlisted and let them run without a card). A voice can mount `pages` only while the flag is on. Unlike `watch`, pages posts nothing, so it needs no inbox user.

`writeTools` carries the full tool names: the head drops a leading `<server>_` (here `pages_`) from a tool name before it builds the approval key, and `page_edit` does not start with `pages_`, so the key is `page_edit_mcp_pages`. The four write tools ask for a click when they are listed; `page_read`, `page_list` and `page_history` do not.

Put the token in place first, because `veractl render` reads every credential file and the server only creates its own after it starts:

```
umask 077; openssl rand -hex 32 > <clients dir>/<tenant id>/pages.token
veractl up --tenant <tenant id>
```

## Checking it

`veractl doctor` shows `service vera-pages` (running, or stopped while idle: it starts on its first request, `docs/operate/running.md`, "Services that start on their first request") and `server pages`, a real `page_list` call with the bearer from that file, made as the owner.
