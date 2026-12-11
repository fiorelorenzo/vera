# watch

Watch a web page or a price and get one phone notification per change (LOR-551). A standalone
streamable-HTTP MCP server on `127.0.0.1:8324` (`WATCH_PORT` or `--port`) with its own loop that
runs the checks; it is not part of the head's scheduler, so a watch keeps running while the api
container is down and costs no model call.

**Wiring (LOR-560).** `features.watch` (default off) renders `assistant-watch.service`
(the `watch` compose service): the server on the loopback port of the tenant's
`watch` server entry, its bearer in the file `WATCH_API_KEY` names, alerts posted as the tenant's
one inbox user, state under `~/.local/state/assistant/<tenant>/watch`. The tenant file refuses to
load when the flag is on without the `WATCH_API_KEY` credential, without a `watch` server entry
(`http://127.0.0.1:<port>/mcp`, header auth on `WATCH_API_KEY`, healthcheck `watch_list`), or with
several inbox users (the alert token reaches one phone). A voice can mount `watch` only while the
flag is on. `assistant doctor` shows the unit (`is-active`) and the `watch` server row, a real
`tools/call` of `watch_list` with the bearer from that file. The port 8324 collides with nothing
in `docs/` or the other units (dispatch 8319, websearch 8320, escalation 8321, broker 8322,
skills 8323); a tenant picks another by changing the URL, and the unit follows it.

The entries (the same lines for a real tenant are the last section of this page):

```yaml
credentials:
  WATCH_API_KEY: watch.token
```

```yaml
servers:
  - name: watch
    transport:
      kind: streamable-http
      url: http://127.0.0.1:8324/mcp
    auth:
      kind: header
      header: Authorization
      ref: WATCH_API_KEY
      scheme: Bearer
    healthcheck:
      tool: watch_list
      args: {}
    chatMenu: false
    timeout: 60000
    identity: sam
    writeTools:
      - create
      - delete
```

`writeTools` is `create` and `delete`: the head drops a leading `<server>_` from a tool's name
before it builds the key the approval card is matched against (`create_mcp_watch`,
`stripServerNamePrefix` in the fork's `librechat-data-provider`), the same way dispatch's own
entries are `issue` and `repo_task`. The unprefixed names are the canonical spelling, and
`features.watch` refuses a `watch` entry whose `writeTools` lacks either one;
`render-librechat.test.mjs` derives the keys from the tool names the real server advertises.
Both tools make the box fetch, or stop fetching, URLs on the owner's
behalf, so both ask; the other four do not. The six tools cost about 1,570 budget tokens as
deferred tools (estimated with `tool-cost.mjs`'s own estimator against the running server), none
of them eager, so they add nothing to `chat`'s ceiling until a call loads them.

## Tools

| Tool | Does |
| --- | --- |
| `watch_create` | `title`, `url`, `condition` (`change` default, `contains`, `price_below`), `value`, `intervalMinutes` (15 to 10080, default 60) |
| `watch_list` | every watch: rule, state, last check, last error |
| `watch_check_now` | one check immediately, once a minute per watch at most |
| `watch_pause`, `watch_resume`, `watch_delete` | control; resuming clears a failure pause |

At most 20 watches can be active at once (the cap OpenBot gives routines) and 100 can exist. A
watch is a persistent outbound GET to a host a model chose, so it is rate limited: the interval
floor is 15 minutes (OpenBot's routine floor; OpenMuse allows 1, deliberately not copied), two
scheduled checks of one host are at least 5 minutes apart whatever the watches (a due watch waits
for the next 30 s pass), `watch_check_now` is once a minute per watch, and a second active watch
with the same URL and rule is refused. A voice that mounts
these tools can create standing outbound traffic, so mount them on the owner's voice only.

## Semantics

Modelled on OpenMuse's monitors (`apps/server/src/engine/service.ts`, `observe` and the failure
branch), re-implemented here.

- `change`: the first look is only a baseline. Every later different text alerts, once; the text
  is whitespace-normalised first, so reflowing is not a change. A page that goes A, B, A alerts
  at B and again at A.
- `contains`: case-insensitive. Alerts when it becomes true (also on the first look) and again
  only after it was false in between.
- `price_below`: any amount written next to `$ € £ USD EUR GBP`, before or after, in either
  decimal convention (`12,99 €`, `$1,299.00`) and with `.`, `,`, space, NBSP, narrow NBSP or `'`
  between groups of three (`1 299,00 €`, `1'299.00 €`); a bare number is not a price, and neither
  is a number glued to a letter or longer number. **Every price on the page counts**, the old
  price and a "Save €20" badge included, so `price_below` fires when ANY of them is under the
  threshold; point it at a page that shows one product. A number before a marker that is followed
  by another number (`Sleeps 4 € 1299`) is read as belonging to the second, unless it is written
  with decimals, so `20 € 15 €` loses the 20. Alerts on the false to true edge, like `contains`.
- Failure: the check backs off 2, 4, 8, 16, 32 minutes (capped at 60) and the watch pauses at the
  fifth failure in a row. Unlike OpenMuse, which alerts at each retry, a failing watch alerts at
  the start of a streak and when it pauses (the same "say it once" rule as
  `docs/scheduling.md`).
- An alert states the rule that matched (the page changed, the phrase, the parsed price) and
  names the URL the owner gave, never the post-redirect one, and never quotes the page: it is posted
  as an assistant message, and page text, headers and redirect targets are untrusted. A failure is
  reduced to a fixed sentence (HTTP status, blocked address, timeout, not a text page, too many
  redirects, network error) in the alert and in `watch_list`, so no server-supplied substring
  travels with it. The alert text is the tenant's `locale` (`chatStrings(locale).watch`, LOR-567;
  the unit passes `--tenant`, English without one); `watch_list` keeps the English sentence.
- Delivery: an alert is stored on the watch until `librechat-say.mjs` accepts it, so a refused
  send is retried on the next pass and never re-reads the page. Alerts land in the latest
  conversation and push to the phone.
- Overdue after downtime: one check runs, not one per missed interval.

## Reading pages

`fetch-page.mjs` exports `fetchPage(url) -> { url, text }`, the only place the engine touches the
web, and it delegates to the web reader's own fetch (`packages/websearch-mcp/web-fetch.mjs`,
LOR-523). A watch is therefore held to the same policy as `web_fetch`: http(s) only, public
addresses only (judged on the address the socket connects to, including hex-mapped IPv6, NAT64
and 6to4 forms), every redirect hop judged again, no cookies or credentials, 15 s timeout, 2 MiB
cap, text-like content types only. There is no second guard in this package.

What the watch adds: a non-2xx answer is an error (so the watch backs off instead of treating an
error page as content), `&euro;` and `&pound;` are decoded (the reader does not, and shops write
prices that way), and the text is capped at 64 KiB. Pages that need JavaScript to render are read
as their static HTML only. `fetchPage(url, opts)` passes the reader's test hooks (`transport`,
`resolver`) through.

## Operating

State: `watch.json` in `ASSISTANT_STATE_DIR` (default `~/.local/state/assistant/watch`), 0600,
replaced atomically. Bearer: `WATCH_TOKEN_FILE`, else the file the tenant's `WATCH_API_KEY` credential names (under
`<clients dir>/<tenant>/`), created 0600 on first start, never printed.
The loop wakes every 30 s (`WATCH_TICK_MS`). In any proof run set `LIBRECHAT_INBOX_URL` and
`LIBRECHAT_PUSH_FILE` to throwaway values, both, or the alert reaches the live inbox and phone.

## Several users (LOR-637)

A watch belongs to the user who created it: `/mcp` reads the signed identity (`x-assistant-identity`,
audience `watch`; the bearer is unchanged and still required) and every `watch_*` tool shows and touches only the caller's
watches. Another user's id answers "no such watch", as an unknown id does; the same page and rule can be watched by two
users, and the limits (20 active, 100 stored) count per user. An alert is posted to the watch's owner through
`say({ userId })`: that user's own inbox sender and that user's devices. A watch written before the installation had several
users carries no user and is the owner's. A call with no identity, or a forged one, is refused. With one user nothing is
stamped, nothing is filtered and the unit keeps pinning the one sender's token file (`LIBRECHAT_INBOX_TOKEN_FILE`); with
several users the unit renders that variable empty and `say` resolves each recipient's sender from the tenant.

## Enabling it on a tenant

Nothing here is enabled until the tenant's own `tenant.yaml` (a separate repository) says so. The
owner adds these lines to it (`features.routineNotify` is the
notifier of `docs/scheduling.md`, same two-step):

```yaml
features:
  routineNotify: true
  watch: true
credentials:
  WATCH_API_KEY: watch.token
servers:
  # the `watch` entry above, with writeTools create and delete
voices:
  - id: chat
    servers:
      - watch          # appended to chat's list
    deny:
      watch: []
```

then, on the box (the token first, because `render` reads every credential file and the server
only creates its own after it starts; `cp` because the units are installed by hand, nothing
runs `systemctl` for a `tunnel` tenant):

```
umask 077; openssl rand -hex 32 > <clients dir>/homebase/watch.token
node packages/cli/bin/assistant.mjs up --tenant homebase assistant-routine-notify.service
node packages/cli/bin/assistant.mjs up --tenant homebase
```
