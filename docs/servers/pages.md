# pages

Saved drafts and documents for the assistant, with writes that cannot silently overwrite each
other (LOR-545). A standalone streamable-HTTP MCP server on `127.0.0.1:8325` (`PAGES_PORT` or
`--port`). It replaces Google Docs as the place the assistant keeps what it writes: the measured problem
with the gws Docs tools was that a write built from indices read before another edit corrupted the
text, and the tools expose no revision to check. Here every change names the revision it was made
from, and a change made from any other revision is refused without writing.

Pages make no outbound request, interpret nothing and fetch no URL: content is stored and
returned as text, and a URL, markup or instruction inside a page is just characters.

**Wiring.** `features.pages` (default off) renders `assistant-pages.service`
(the `pages` compose service): the server on the loopback port of the tenant's
`pages` server entry, its bearer in the file `PAGES_API_KEY` names, state under
`~/.local/state/assistant/<tenant>/pages`. The tenant file refuses to load when the flag is on
without the `PAGES_API_KEY` credential, without a `pages` server entry (`http://127.0.0.1:<port>/mcp`,
header auth on `PAGES_API_KEY`, healthcheck `page_list`), or with a `pages` entry whose
`writeTools` lacks any of `page_create`, `page_edit`, `page_delete`, `page_restore`. Unlike
watch it posts nothing, so it needs no inbox user. A voice can mount `pages` only while the flag is
on. `assistant doctor` shows the unit (`is-active`) and the `pages` server row, a real `tools/call`
of `page_list` with the bearer from that file. Port 8325 collides with nothing in the repo or the
other units (dispatch 8319, websearch 8320, escalation 8321, broker 8322, skills 8323, watch
8324); a tenant picks another by changing the URL, and the unit follows it.

**Several users.** Each page (`docs/multi-user.md`) belongs to the person whose conversation created it
(`userId` on the page in `pages.json`; a page with none, every page written before, is the owner's). The head signs the person
into every call of the `pages` mount (`x-assistant-identity`, audience `pages`) and the server reads the person from that header only:
a `userId` argument is refused as unknown, and a call with no identity, a forged one or one minted for another service is refused.
`page_read`, `page_list` (and its `query`), `page_edit`, `page_delete`, `page_history` and `page_restore` see only the caller's
pages, and another person's id answers "no page with id", as one that never existed does; a `parentId` has to be the caller's
own page. The 500-page and 64 MiB caps count the caller's own pages, so one person filling theirs never refuses another. The
version check is unchanged and is made on the caller's page. The
unit and the compose service read the tenant (`ASSISTANT_TENANT_DIR`) and the identity key per call; restart the service after
an access change. `assistant doctor` makes its `page_list` call as the owner.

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

State: `pages.json` in `ASSISTANT_STATE_DIR` (default `~/.local/state/assistant/pages`), 0600, in a
0700 directory. Every write goes to a temp file in the same directory, is `fsync`ed, and is
renamed over `pages.json`; a crash between the temp write and the rename leaves the previous file
whole, and the next start deletes the stray `pages.json.*.tmp`. An unreadable `pages.json` stops the
server at start (it would otherwise start empty and overwrite the file at the first write). A write
that fails (disk full) leaves the in-memory state as the file is and the call reports an error.

Bearer: `PAGES_TOKEN_FILE`, else the file the tenant's `PAGES_API_KEY` credential names (under
`<clients dir>/<tenant>/`, `ASSISTANT_CLIENTS_DIR`), created
0600 on first start, never printed. Binds `127.0.0.1` only.

## Enabling it on a tenant

Nothing here is enabled until the tenant's own `tenant.yaml` (a separate repository) says so. The
owner adds these lines to it:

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
      - pages          # appended to chat's list
    deny:
      pages: []
```

`writeTools` carries the full tool names, not `create`/`edit`: the head drops a leading
`<server>_` (here `pages_`) from a tool's name before it builds the approval key, and `page_edit`
does not start with `pages_`, so the key is `page_edit_mcp_pages`.
`render-librechat.test.mjs` derives the keys from the tools the real server advertises. The four
write tools ask; `page_read`, `page_list` and `page_history` do not.

Then, on the box (the token first, because `render` reads every credential file and the server
only creates its own after it starts; `cp` because the units are installed by hand, nothing runs
`systemctl` for a `tunnel` tenant):

```
umask 077; openssl rand -hex 32 > <clients dir>/homebase/pages.token
node packages/cli/bin/assistant.mjs up --tenant homebase
node packages/cli/bin/assistant.mjs up --tenant homebase
```
