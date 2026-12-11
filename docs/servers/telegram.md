# telegram

The owner's own Telegram account, as an MCP server on the `chat` voice alone, the same shape as
`openwa` (`docs/servers/openwa.md`): a user session, not a bot, so it reads and sends as the
owner, with one tool per verb and a click in front of every send.

## What runs

[telegram-mcp](https://github.com/chigwell/telegram-mcp) v3.3.1 (Apache-2.0, Telethon over
MTProto), built from the tag's exact commit by `packages/telegram/docker-compose.yml`, project
`telegram`, since upstream publishes no image. Two containers:

- `telegram-mcp`, the server, with `MCP_TRANSPORT=http`. It is not published: it listens only on
  the compose network, because upstream's HTTP transport has no authentication at all.
- `gate`, a Caddy sidecar on `127.0.0.1:2786`, the one door. It proxies a request carrying one
  of two bearer tokens and answers 401 to anything else, so the account sits behind a
  credential file (as OpenWA's does behind a scoped key) instead of behind any process on the
  box that can open a loopback socket.

There is no unit: `restart: unless-stopped` brings both back after a reboot, and the session
file in the volume reconnects on its own. The LibreChat container reaches the gate on loopback
because it runs with `network_mode: host`.

## Where things live

| What | Where |
| --- | --- |
| Compose file, Caddyfile, `login.sh` (the devbox's own), `pair.py` (Settings') | `packages/telegram/`; `~/infra/telegram/` holds symlinks to the three |
| Env | `~/infra/telegram/telegram.env` (0600, not in git); the shape is `packages/telegram/telegram.env.example` |
| API id and hash | in that env file: the owner's own application from `my.telegram.org/apps` |
| The assistant's bearer | `<clients dir>/<tenant>/telegram-mcp-token.secret`, ref `TELEGRAM_MCP_TOKEN` in `tenant.yaml`; the same value is `TELEGRAM_MCP_TOKEN_ASSISTANT` in the env file |
| A second bearer, optional (LOR-768) | `hosted.userTokenFile` on the server (a name under the credential root): rendered as `TELEGRAM_MCP_TOKEN_USER` and let through the gate beside the assistant's (two lines on one header field are OR-ed, each rotated alone), for tools of the same machine that already speak to Telegram directly. The same value may not be both. Unset, only the assistant's passes. |
| The user-scope bridge's bearer | `~/.config/agents-mcp/clients/user/telegram.pat`; the same value is `TELEGRAM_MCP_TOKEN_USER` |
| The Telegram login | docker volume `telegram_telegram-data` (`/app/data/telegram.session`). It is the account: not backed up, not copied off the box |

## Run by the install (LOR-766, LOR-937)

On a box that is only Docker the install runs the pair itself: a server of the tenant file says `hosted: { kind: telegram }` and `assistant render` turns the `telegram` profile of `deploy/compose/compose.yml` on (`telegram-mcp` and `telegram-gate`, the same
images and hardening as `packages/telegram/docker-compose.yml`, which stays the devbox's own, standalone form). **Telegram is each person's own (LOR-937):** a user session of their own, a process of their own and a bearer of their own, so there is one `hosted: { kind: telegram }` server per person, with that person as its `owner`. The url is fixed and the same for all of them, `http://127.0.0.1:2786/mcp`; the door is the person's bearer at the gate, which sends it to that person's process:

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
      userTokenFile: telegram-ann-user.token  # optional: a second bearer for the same person's other tools (LOR-768)
credentials:
  CONN_TELEGRAM_ANN: conn-telegram-ann.secret
```

The tenant refuses a second Telegram server of the same owner, two with the same `account`, one with no owner, and two that name different application files: the installation has one Telegram application and one container.

- **Rendered, not copied.** `<state>/telegram.env` (0600) holds the API id and hash, `TELEGRAM_EXPOSED_TOOLS` (upstream's read-only set plus the four sends; nothing destructive is registered for any client), `TELEGRAM_TRANSCRIBE=off`, and each person's bearer (`TELEGRAM_MCP_TOKEN_<ACCOUNT>`, from the credential `auth.ref` names, which must not be empty: an empty one would let a bare `Bearer ` through; and `TELEGRAM_MCP_USER_TOKEN_<ACCOUNT>` when the server names `userTokenFile`). No two accounts may hold the same bearer value. `<state>/telegram/Caddyfile` is the gate: each person's bearer is proxied to that person's process (`telegram-mcp:<port>`, the first account on 8801, the next on 8802...), anything else is a 401. The gate reads the bearers from its environment, so they are in no file of the gate's own, and it is started again when a person is added or removed (the digest label `com.assistant.telegram-gate`). `<state>/telegram/accounts.json` (0644, no secret) lists each account's directory, port and the username it must be signed in as: it is what the supervisor reads.
- **One process a person.** The `telegram-mcp` container runs `packages/telegram/accounts.py` (mounted from the product's copy) instead of upstream's `main.py` alone: it starts upstream's server for each account that is signed in, on that account's port, with its own `TELEGRAM_SESSION_NAME`, aliases file and transcript cache in `/app/data/<account>/` and the installation's API id and hash, and **no bearer of the gate in its environment**. It starts an account when its session file appears (a person signing in from Connections) without anything restarted, starts it again on the new session when `linked.json` beside it changes (a person signing in again), stops it when the account leaves `accounts.json`, and starts a process that died again with a growing delay. Its healthcheck fails when an account that is signed in has no process answering.
- **`telegram-mcp` is built, once,** from the exact commit of its v3.3.1 tag by `docker compose` the first time the profile is started (`ASSISTANT_TELEGRAM_IMAGE` names an image built elsewhere; the installer's own offline path loads one). It needs network access and `git` in the process that runs compose.
- **The login is a named volume**, `librechat_telegram-data`: one directory a person with the Telethon session, the transcript cache and the aliases. `telegram-mcp` does not log in by itself (upstream refuses to prompt over a transport): an account with no session has no process.
- **Each person signs in from the Connections page** (LOR-782, LOR-937): Connectors, Add, Telegram makes the server above (the Settings service writes the entry and the person's bearer; the installation's application must be saved first, by an administrator, once), applies it, and then asks for the phone number, the code Telegram sends to its own app and the two-step password when there is one, and shows a count of the account's conversations. `packages/telegram/pair.py` runs in the install's idle `telegram-login` container (`docker exec -i -e TELEGRAM_SESSION_NAME=/app/data/<account>/telegram`, through the settings guard; the server's own image, user, volume and API id and hash), with its stdin and stdout as the only interface, so nothing typed is in argv, a log, an audit entry or a job; `docs/servers/settings.md`, "Linked accounts". The login is made under a session name of its own and moved over the real one only once Telegram accepted it, so a refused login never touches the session a process runs on; the account's process then starts on the new session by itself. Removing the account runs `packages/telegram/unlink.py` the same way: it signs the session out at Telegram (the device leaves the person's list) and deletes the person's directory. Or **carry an existing session over** (`docs/install.md`, "Carrying a login over"; the old volume is `telegram_telegram-data`, whose files belong in the person's directory) after stopping the old pair. The gate does not wait for any process (an account that is not signed in has none), so `up -d` of a fresh install succeeds.
- **An existing single Telegram server becomes one person's** (what an operator changes when an installation that hosted one Telegram for everyone moves to per-person accounts): give the server `owner: <the person's email>` and `hosted.account: <a name for their directory>`, move what the volume holds in its root into `/app/data/<account>/` (`telegram.session`, `aliases.json`, `transcripts/`, and `linked.json` when there is one; the command is in `docs/install.md`, "Carrying a login over"), and list the old gate's other bearer, if the person's other tools use one, as `hosted.userTokenFile`. The bearer in `auth.ref` and the application files need no change, and `TELEGRAM_EXPECTED_USERNAME`, which was one environment variable, is now `hosted.expectedUsername` of the server. Nobody signs in again.
- **Linked as, expired:** the row on the Connections page reads the server. A session that is in the person's directory while their process does not answer as signed in on it (the account ended it under Settings, Devices on the phone, or Telegram revoked it) shows as "Link expired"; Link again replaces the session.
- **`doctor`** asks both containers (running, healthy). A person's Telegram server declares no `healthcheck`: an account its owner has not signed in yet would fail a call every minute, and the row on the Connections page runs the real `get_me` call through the gate with the person's bearer.


## Signing in on a devbox

On a compose install this is Settings (above). A devbox's own standalone project is signed in with `login.sh`, run by hand in a terminal on the box (it needs a TTY). It asks for the API id and
hash when the env file has none, mints the two bearers when they are missing, builds the image,
stops the server (a Telethon session must not be used by two connections at once), then
Telethon asks for the phone number, the code Telegram sends to the app, and the two-step
verification password if the account has one, without echoing it. The session lands in the
volume and the script brings the project up. Nothing secret reaches argv or a log. Afterwards,
set `TELEGRAM_EXPECTED_USERNAME` in the env file, so the server refuses to start on a session
that belongs to somebody else, and `docker compose up -d` (a `restart` does not re-read
`env_file`).

The device shows up in Telegram's Settings, Devices as `Assistant (devbox)`. Terminating it
there signs the server out; `login.sh` again signs it back in.

## What the assistant can and cannot do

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
- Eager, one door: `list_chats`. Everything else waits behind `tool_search`. `get_history` was
  meant as the second door and was deferred because it took the `chat` voice over its 20,000
  ceiling (20,514 measured on 2026-10-27).

Not mounted: drafts, folders, the contact book and aliases (the alias file is the server's own
state), media download and file sends (they need allowed roots inside the container), polls,
scheduled messages, inline buttons, and voice transcription, which is off on the server
(`TELEGRAM_TRANSCRIBE=off`) because the default engine uploads the recording to a hosted API.

## Rotating a bearer

Write a new value into the env file and into the client's credential file, then
`docker compose up -d gate` for the gate and `assistant up --tenant <id>` for the assistant.
The other bearer keeps working throughout.
