# Watch

Watch reads a web page on a schedule and sends one phone notification when it changes, contains a phrase or shows a price under a threshold. It is a standalone streamable-HTTP MCP server with its own loop that runs the checks. It is not part of the head's scheduler, so a watch keeps running while the head is down, and a check costs no model call.

## Where it runs

| | |
| --- | --- |
| Compose service | `watch` (container `vera-watch`, profile `watch`), on `features.watch` (default off) |
| Code | `src/services/watch/` (`server.mjs`, `engine.mjs`, `store.mjs`, `tools.mjs`, `fetch-page.mjs`, `failure.mjs`) |
| Port | 8324 on `127.0.0.1` (`WATCH_PORT` or `--port`; changing the URL of the `watch` server entry moves the service) |
| State | `watch.json` in `VERA_STATE_DIR`, 0600, replaced atomically |
| Auth | bearer from `WATCH_TOKEN_FILE`, else the file the `WATCH_API_KEY` credential names; created 0600 at first start, never printed |
| Loop | wakes every 30 s (`WATCH_TICK_MS`) |

## What it is given, and what it never sees

It gets the tenant (to resolve each person's inbox sender and the tenant's `locale`), the identity keyring ([identity.md](../identity.md)), and the push keys, and posts each alert as the person who owns the watch. It reads only the pages a person's watches name, through the web reader's address policy (below). It never sees a conversation, a credential of the person or any other service's state, and an alert never quotes the page.

## Configuration in `tenant.yaml`

```yaml
features:
  routineNotify: true
  watch: true
credentials:
  WATCH_API_KEY: watch.token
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
voices:
  - id: chat
    servers:
      - watch
```

The tenant file refuses to load when `features.watch` is on without the `WATCH_API_KEY` credential, without a `watch` server entry (`http://127.0.0.1:<port>/mcp`, header auth on that credential, `watch_list` healthcheck) or without any `inbox.senders` (the alert needs a sender to post as). A voice can mount `watch` only while the flag is on. `features.routineNotify` is the notifier of `docs/develop/scheduling.md`.

`writeTools` is `create` and `delete`: the head drops a leading `<server>_` from a tool name before it builds the key the approval card is matched against (`create_mcp_watch`). Listing them is the tenant's choice and `features.watch` does not require it (a watch can be stopped and recreated, so neither is irreversible); when listed, both ask and the other four do not. The six tools cost about 1,570 budget tokens as deferred tools, none of them eager.

Put the token in place first, because `veractl render` reads every credential file and the server only creates its own after it starts:

```
umask 077; openssl rand -hex 32 > <clients dir>/<tenant id>/watch.token
veractl up --tenant <tenant id>
```

## Checking it

`veractl doctor` shows `service vera-watch` (running) and `server watch`, a real `watch_list` call with the bearer from that file.

## Tools

| Tool | Does |
| --- | --- |
| `watch_create` | `title`, `url`, `condition` (`change` default, `contains`, `price_below`), `value`, `intervalMinutes` (15 to 10080, default 60) |
| `watch_list` | every watch: rule, state, last check, last error |
| `watch_check_now` | one check immediately, once a minute per watch at most |
| `watch_pause`, `watch_resume`, `watch_delete` | control; resuming clears a failure pause |

At most 20 watches can be active at once and 100 can exist, per person. A
watch is a persistent outbound GET to a host a model chose, so it is rate limited: the interval
floor is 15 minutes, two
scheduled checks of one host are at least 5 minutes apart whatever the watches (a due watch waits
for the next 30 s pass), `watch_check_now` is once a minute per watch, and a second active watch
with the same URL and rule is refused. A voice that mounts
these tools can create standing outbound traffic, so mount them only on voices whose people may do that.

## Semantics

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
  fifth failure in a row. A failing watch says nothing while it retries by itself
  and alerts once, when it pauses.
- An alert states the rule that matched (the page changed, the phrase, the parsed price) and
  names the URL the person gave, never the post-redirect one, and never quotes the page: it is posted
  as an assistant message, and page text, headers and redirect targets are untrusted. A failure is
  reduced to a fixed sentence (HTTP status, blocked address, timeout, not a text page, too many
  redirects, network error) in the alert and in `watch_list`, so no server-supplied substring
  travels with it. The alert text is the tenant's `locale` (`chatStrings(locale).watch`;
  the service passes `--tenant`, English without one); `watch_list` keeps the English sentence.
  The push is shorter than the message: the watch's title (with the price it found, for a price) and one fact
  (`docs/develop/head/notifications.md`, "What a notification says").
- Delivery: an alert is stored on the watch until `src/services/notify/librechat-say.mjs` accepts it, so a refused
  send is retried on the next pass and never re-reads the page. A watch belongs to no conversation,
  so its alert is a push to every device and is written into no chat.
- Overdue after downtime: one check runs, not one per missed interval.

## Reading pages

`fetch-page.mjs` exports `fetchPage(url) -> { url, text }`, the only place the engine touches the
web, and it delegates to the web reader's own fetch (`src/services/websearch/web-fetch.mjs`).
A watch is therefore held to the same policy as `web_fetch`: http(s) only, public
addresses only (judged on the address the socket connects to, including hex-mapped IPv6, NAT64
and 6to4 forms), every redirect hop judged again, no cookies or credentials, 15 s timeout, 2 MiB
cap, text-like content types only. There is no second guard in this package.

What the watch adds: a non-2xx answer is an error (so the watch backs off instead of treating an
error page as content), `&euro;` and `&pound;` are decoded (the reader does not, and shops write
prices that way), and the text is capped at 64 KiB. Pages that need JavaScript to render are read
as their static HTML only. `fetchPage(url, opts)` passes the reader's test hooks (`transport`,
`resolver`) through.

## Operating

In any test run, set `LIBRECHAT_INBOX_URL` and `LIBRECHAT_PUSH_FILE` to throwaway values, both, or an alert reaches the live inbox and phone.

## Several users

A watch belongs to the user who created it: `/mcp` reads the signed identity (`x-vera-identity`,
audience `watch`; the bearer is unchanged and still required) and every `watch_*` tool shows and touches only the caller's
watches. Another user's id answers "no such watch", as an unknown id does; the same page and rule can be watched by two
users, and the limits (20 active, 100 stored) count per user. An alert is posted to the watch's owner through
`say({ userId })`: that user's own inbox sender and that user's devices. A watch that names nobody is nobody's: it is neither checked
nor alerted; those an earlier release wrote are given to the owner as the service starts. A call with no identity, or a forged one, is refused. With one user nothing is
stamped, nothing is filtered and the service keeps pinning the one sender's token file (`LIBRECHAT_INBOX_TOKEN_FILE`); with
several users it leaves that variable empty and `say` resolves each recipient's sender from the tenant.
