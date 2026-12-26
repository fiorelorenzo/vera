# Telegram

Telegram gives a person's own Telegram account to their voices as an MCP server: a user session, not a bot, so it reads and sends as that person, with one tool per verb and a click in front of every send. It has the same shape as WhatsApp (`docs/develop/servers/openwa.md`). Each person signs in to their own account; one process per person runs inside one container, behind one gate.

## What runs

[telegram-mcp](https://github.com/chigwell/telegram-mcp) v3.3.1 (Apache-2.0, Telethon over MTProto), built from the tag's exact commit by `docker compose` the first time the profile starts, since upstream publishes no image. Three containers of `deploy/compose/compose.yml` (profile `telegram`):

| Compose service | Container | What | Address |
| --- | --- | --- | --- |
| `telegram-mcp` | `vera-telegram-mcp` | the servers, one process per signed-in person, started on the person's first call and stopped when idle (`sidecars/telegram/accounts.py`), each upstream's HTTP transport, which has no authentication of its own | the compose network only, ports 8801 and up |
| `telegram-gate` | `vera-telegram-gate` | a Caddy gate, the one door: it proxies a request carrying a person's bearer to that person's process and answers 401 to anything else | `127.0.0.1:2786` |
| `telegram-login` | `vera-telegram-login` | idle; the Settings service runs `sidecars/telegram/pair.py` in it to sign a person in | none |

`restart: unless-stopped` brings them back after a reboot, and each session file in the volume reconnects on its own. The head reaches the gate on loopback because it runs with `network_mode: host`. Other files: `sidecars/telegram/Caddyfile` (the gate's template), `sidecars/telegram/lazyproxy.py` (the listener that starts an account's process on its first call), `sidecars/telegram/healthcheck.py`, `sidecars/telegram/unlink.py`.

## What it is given, and what it never sees

`<state>/telegram.env` (0600) holds the installation's Telegram application (API id and hash, the installation's own from `my.telegram.org/apps`), the exposed tool set, and each person's bearer. A process gets its person's own session directory in the volume and **no bearer of the gate in its environment**. The Telegram login is a named volume, `vera_telegram-data` (`/app/data/<account>/telegram.session`): it is the account, not backed up, not copied off the box. A person's voice reaches only their own process, because the gate routes by the bearer they hold.

## Configuration in `tenant.yaml`

A server of the tenant file says `hosted: { kind: telegram }` and `veractl render` turns the `telegram` profile of `deploy/compose/compose.yml` on (`telegram-mcp`, `telegram-gate` and `telegram-login`). **Telegram is each person's own:** a user session of their own, a process of their own and a bearer of their own, so there is one `hosted: { kind: telegram }` server per person, with that person as its `owner`. The url is fixed and the same for all of them, `http://127.0.0.1:2786/mcp`; the door is the person's bearer at the gate, which sends it to that person's process:

```yaml
servers:
  - name: telegram-ann                      # `telegram-<key>`, the key a slug of the email before the @
    owner: ann@example.com                  # whose it is: only their chats reach it, and only they sign in again or remove it
    transport: { kind: streamable-http, url: http://127.0.0.1:2786/mcp }
    auth: { kind: header, header: Authorization, ref: CONN_TELEGRAM_ANN, scheme: Bearer }
    gateUnclassified: true
    readTools: [get_me, list_chats, get_chat, get_history, list_messages, get_message_context, search_messages, search_global, get_pinned_messages, get_message_reactions, search_contacts, get_direct_chat_by_contact, resolve_username, get_participants]
    # ... chatMenu, timeout, identity
    hosted:
      kind: telegram
      account: ann                          # this person's directory of the volume, /app/data/ann/ (session, aliases, transcripts); it does not move when the server is renamed
      apiIdFile: telegram-api-id.secret     # files under <clients dir>/<tenant>/: the installation's own application from my.telegram.org/apps; every telegram server names the same two
      apiHashFile: telegram-api-hash.secret
      expectedUsername: ann_tg              # optional: the process refuses to start on a session of anybody else
      userTokenFile: telegram-ann-user.token  # optional: a second bearer for the same person's other tools
credentials:
  CONN_TELEGRAM_ANN: conn-telegram-ann.secret
```

The tenant refuses a second Telegram server of the same owner, two with the same `account`, one with no owner, and two that name different application files: the installation has one Telegram application and one container.

- **Rendered, not copied.** `<state>/telegram.env` (0600) holds the API id and hash, `TELEGRAM_EXPOSED_TOOLS` (upstream's read-only set plus the four sends; nothing destructive is registered for any client), `TELEGRAM_TRANSCRIBE=off`, and each person's bearer (`TELEGRAM_MCP_TOKEN_<ACCOUNT>`, from the credential `servers[].auth.ref` names, which must not be empty: an empty one would let a bare `Bearer ` through; and `TELEGRAM_MCP_USER_TOKEN_<ACCOUNT>` when the server names `userTokenFile`). No two accounts may hold the same bearer value. `<state>/telegram/Caddyfile` is the gate: each person's bearer is proxied to that person's process (`telegram-mcp:<port>`, the first account on 8801, the next on 8802...), anything else is a 401. The gate reads the bearers from its environment, so they are in no file of the gate's own, and it is started again when a person is added or removed (the digest label `com.vera.telegram-gate`). `<state>/telegram/accounts.json` (0644, no secret) lists each account's directory, port and the username it must be signed in as: it is what the supervisor reads.
- **One process a person, started on the first call.** The `telegram-mcp` container runs `sidecars/telegram/accounts.py` (mounted from the product's copy, with `lazyproxy.py` beside it) instead of upstream's `main.py` alone. It listens on each account's port itself (8801 and up, on the container's network, where the gate reaches it), and **starts upstream's server for an account when the first request for it arrives**: on the loopback and a port the OS chooses, with its own `TELEGRAM_SESSION_NAME`, aliases file and transcript cache in `/app/data/<account>/` and the installation's API id and hash, and **no bearer of the gate in its environment**. Nothing runs for an account until it is called (a signed-in person who is not using the assistant costs no memory beyond the supervisor's). A request that arrives while the process starts waits for it (up to `TELEGRAM_ACCOUNT_START_TIMEOUT`, 60 seconds) and is then forwarded as it arrived; a start that fails answers the gate 503 with the reason and is tried again by the next request. The process is stopped when no request has been open and nothing has been sent or received for **`TELEGRAM_ACCOUNT_IDLE_SECONDS` (default 600, ten minutes; 0 never stops it)**; a connection that carries a request keeps it up, but the standing `GET` stream the head's MCP client opens after `initialize` (`text/event-stream`, held for the life of the session) does not: it is not a request, it is closed when the process stops, and while the process is not running it is answered 405 (the spec's "no stream here", which the client takes without an error) so it never wakes the process. To change the period set `VERA_TELEGRAM_ACCOUNT_IDLE_SECONDS` in the environment `veractl up` runs in (`compose.yml` hands it to the container). An account with no session file has nothing to run (upstream refuses to prompt over a transport): a request for it is answered 503 and starts nothing, and it starts normally the first call after a person signs in from Connections, with nothing restarted. When `linked.json` beside the session changes (a person signing in again) a running process is stopped and the next request starts it on the new session. An account that leaves `accounts.json` has its port closed and its process stopped. The bearer check is the gate's and is unchanged. The container's healthcheck connects to each signed-in account's port, which the supervisor answers with the process not running, so the container is healthy with every account idle and the check wakes none; it fails when a signed-in account's port is not listened on. A client that starts a request and goes quiet for 30 s, or holds a keep-alive socket with nothing to ask for 120 s, is dropped (`LAZYPROXY_READ_TIMEOUT`, `LAZYPROXY_KEEPALIVE_TIMEOUT`), so it cannot hold the process up; a response still being sent is not waited on that way. Every request is classified, not only the first of a connection: the standing stream usually arrives on a keep-alive socket that already carried POSTs, and becomes a stream there. **A session survives the stop.** An MCP session lives in the process's memory, so after a stop the id the client holds is unknown to the new process, which answers 404. The supervisor remembers each session's `initialize` request; when a request carries the id of a session an earlier process issued, it runs `initialize` and `notifications/initialized` again on the new process, uses the new id towards the process and puts the client's own id back in the answer, so the client never sees a 404 or another id (measured against the pinned image; a session ended by `DELETE`, or one the supervisor never saw open, is not carried over and gets the process's own 404).
- **`telegram-mcp` is built, once,** from the exact commit of its v3.3.1 tag by `docker compose` the first time the profile is started (`VERA_TELEGRAM_IMAGE` names an image built elsewhere; the installer's own offline path loads one). It needs network access and `git` in the process that runs compose.
- **The login is a named volume**, `vera_telegram-data`: one directory a person with the Telethon session, the transcript cache and the aliases. `telegram-mcp` does not log in by itself (upstream refuses to prompt over a transport): an account with no session has no process.
- **Each person signs in from the Connections page**: Connectors, Add, Telegram makes the server above (the Settings service writes the entry and the person's bearer; the installation's application must be saved first, by an administrator, once), applies it, and then asks for the phone number, the code Telegram sends to its own app and the two-step password when there is one, and shows a count of the account's conversations. `sidecars/telegram/pair.py` runs in the install's idle `telegram-login` container (`docker exec -i -e TELEGRAM_SESSION_NAME=/app/data/<account>/telegram`, through the settings guard; the server's own image, user, volume and API id and hash), with its stdin and stdout as the only interface, so nothing typed is in argv, a log, an audit entry or a job; `docs/develop/servers/settings.md`, "Linked accounts". The login is made under a session name of its own and moved over the real one only once Telegram accepted it, so a refused login never touches the session a process runs on; the account's process then starts on the new session by itself. Removing the account runs `sidecars/telegram/unlink.py` the same way: it signs the session out at Telegram (the device leaves the person's list) and deletes the person's directory. The gate does not wait for any process (an account that is not signed in has none), so `up -d` of a fresh install succeeds.
- **An existing single Telegram server becomes one person's** (what an operator changes when an installation that hosted one Telegram for everyone moves to per-person accounts): give the server `owner: <the person's email>` and `hosted.account: <a name for their directory>`, move what the volume holds in its root into `/app/data/<account>/` (`telegram.session`, `aliases.json`, `transcripts/`, and `linked.json` when there is one), and list the old gate's other bearer, if the person's other tools use one, as `hosted.userTokenFile`. The bearer in `servers[].auth.ref` and the application files need no change, and `TELEGRAM_EXPECTED_USERNAME`, which was one environment variable, is now `hosted.expectedUsername` of the server. Nobody signs in again.
- **Linked as, expired:** the row on the Connections page reads the server. A session that is in the person's directory while their process does not answer as signed in on it (the account ended it under Settings, Devices on the phone, or Telegram revoked it) shows as "Link expired"; Link again replaces the session.
- **`doctor`** asks both containers (running, healthy). A person's Telegram server declares no `healthcheck`: an account its owner has not signed in yet would fail a call every minute, and the row on the Connections page runs the real `get_me` call through the gate with the person's bearer.


## What a voice can and cannot do

Two layers. The server registers upstream's read-only set plus four sends and nothing else
(`TELEGRAM_EXPOSED_TOOLS=read-only+send_message,reply_to_message,forward_message,send_reaction`),
so no client of it can delete, ban, edit a group, join by link or touch the profile, whatever
its own list says. Each client then keeps an allowlist of its own: the `chat` voice's `keep`
list, and the bridge's `tools` list at user scope, the same 18 tools.

- Reads, 14: `get_me`, `list_chats`, `get_chat`, `get_history`, `list_messages`,
  `get_message_context`, `search_messages`, `search_global`, `get_pinned_messages`,
  `get_message_reactions`, `search_contacts`, `get_direct_chat_by_contact`, `resolve_username`,
  `get_participants`. None of them marks a chat as read (only `mark_as_read` does, and it is not
  registered).
- Writes, 4, each pausing for a click through `approval.ask`: `send_message`,
  `reply_to_message`, `forward_message`, `send_reaction`.
- Eager, one door: `list_chats`. Everything else waits behind `tool_search`. `get_history` is deferred because making it eager takes the `chat` voice over its 20,000 ceiling.

Not mounted: drafts, folders, the contact book and aliases (the alias file is the server's own
state), media download and file sends (they need allowed roots inside the container), polls,
scheduled messages, inline buttons, and voice transcription, which is off on the server
(`TELEGRAM_TRANSCRIBE=off`) because the default engine uploads the recording to a hosted API.

## Rotating a bearer

Write a new value into the person's credential file (the file `servers[].auth.ref` names), then run `veractl up --tenant <id>`: the render rewrites `<state>/telegram.env` and the gate's Caddyfile, and the gate is started again on the new digest. The person's other bearer (`hosted.userTokenFile`) keeps working throughout.

## Checking it

`veractl doctor` shows `service vera-telegram-mcp` and `service vera-telegram-gate` (running, healthy). A person's Telegram server declares no `healthcheck`, so its `server` row is `skipped`; the row on the Connections page runs a real `get_me` through the gate with the person's bearer.

## Limits

One Telegram application and one container per installation; one server per owner. The device shows up in the person's Telegram under Settings, Devices; terminating it there signs the account out and the Connections row reads "Link expired" until they link again. A person's process counts against the container's memory limit in `deploy/compose/compose.yml` only while it runs. The first call after an idle period pays the start (a few seconds),.
