# openwa

A person's own WhatsApp account, as an MCP server on that person's voices alone. On the devbox's standalone project it is the owner's (one account, on the `chat` voice); on an install that runs OpenWA itself it is each person's own (LOR-937, "Run by the install"). It replaces
the WhatsApp Web tab that used to sit in the owner's own Chrome profile (2026-09-15 to
2026-09-29), which reached their conversations through the generic browser tools and so could
not carry a gate on "sent a WhatsApp message" (`docs/write-approval-gate.md`, the browser
paragraph). OpenWA has one tool per verb, so the gate lands on the verb.

## What runs

[OpenWA](https://github.com/rmyndharis/OpenWA) 0.34.0 (MIT), one container from
`packages/openwa/docker-compose.yml`, project `openwa`, bound to `127.0.0.1:2785`. Its own
`POST /mcp` is the MCP endpoint (`MCP_ENABLED=true`), the LibreChat container reaches it on
loopback because it runs with `network_mode: host`. There is no unit: the compose file's
`restart: unless-stopped` and `AUTO_START_SESSIONS=true` bring the container and the linked
session back after a reboot, the same as Hindsight.

Going back to an older image is not just a pin change: from 0.24.0 OpenWA migrates its
`main.sqlite` at boot and refuses a file migrated by a newer release, and a rollback that
crosses a Chrome major drops the whatsapp-web.js logins. Both are in the `openwa-data` volume.
An update that moves the image copies that volume aside before the new image first starts and puts it back when the
update is undone, so the same update can be run again (`docs/install.md`, "Updating"); a later `assistant rollback`
across that release is refused, and the way back is a backup taken before the update.

Engine `whatsapp-web.js`: a real headless Chromium, which upstream rates as the lower ban-risk
engine, and the only one whose `MessageHistory` can read a chat (on baileys it returns the last
message preview only). One session per linked account, about 300-500 MB each, inside the compose file's 2g ceiling.

Left out of upstream's own compose on purpose: the `docker-proxy` sidecar and the `docker.sock`
mount (they only serve the dashboard's one-click Postgres/Redis/MinIO, and a socket handed to
the app is host-root-equivalent), and those three profiles. SQLite and local storage.

## Where things live

| What | Where |
| --- | --- |
| Compose file | `packages/openwa/docker-compose.yml`; `~/infra/openwa/docker-compose.yml` is a symlink to it |
| Env | `~/infra/openwa/openwa.env` (0600, not in git); the shape is `packages/openwa/openwa.env.example` |
| ADMIN key | `~/infra/openwa/admin.key` (0600). The first-boot seed was revoked on 2026-09-29, see below. Never given to the assistant |
| The assistant's key | `<clients dir>/<tenant>/openwa-api-key.secret`, ref `OPENWA_API_KEY` in `tenant.yaml` |
| The WhatsApp login | docker volume `openwa_openwa-data` (Chromium profile plus SQLite). It is the account: not backed up, not copied off the box |

The first boot prints the bootstrap ADMIN key in the container log banner (`docker logs
openwa-api`), and it did land in a session transcript on 2026-09-29. So the first thing to do on a
fresh volume is mint a replacement ADMIN key with it, write that to `admin.key`, `DELETE` the
bootstrap key (`Default Admin Key`), and drop `API_MASTER_KEY` from `openwa.env`. Filter any
later log tail (`grep -v 'API Key'`) so a new banner is not printed again.

## Run by the install (LOR-766, LOR-937)

On a box that is only Docker the install runs OpenWA itself: a server of the tenant file says `hosted: { kind: openwa }` and `assistant render` turns the `openwa` profile of `deploy/compose/compose.yml` on, with the same image, hardening and loopback
publication as `packages/openwa/docker-compose.yml` (which stays the devbox's own, standalone form). **WhatsApp is each person's own (LOR-937):** one container, and in it a session and an operator key for each person who linked theirs, so there is one `hosted: { kind: openwa }` server per person, with that person as its `owner`. The url is fixed and the same for all of them, `http://127.0.0.1:2785/mcp`, and the door is a bearer, so `auth` is `header` with the credential that holds that person's operator key (the key limited to their session):

```yaml
servers:
  - name: whatsapp-ann                    # `whatsapp-<key>`, the key a slug of the email before the @; the person may be given another name
    owner: ann@example.com                # whose it is: only their chats reach it, and only they link, relink or remove it
    transport: { kind: streamable-http, url: http://127.0.0.1:2785/mcp }
    auth: { kind: header, header: Authorization, ref: CONN_WHATSAPP_ANN, scheme: Bearer }
    gateUnclassified: true                # every tool outside `readTools` (a send, a reply, a forward, a reaction, group changes) asks first
    readTools: [SessionFindAll, SessionFindOne, SessionGetChats, MessageList, MessageHistory, MessageGetReactions, ContactFindAll, ContactFindOne, ContactCheckNumber, ContactResolvePhone, GroupFindAll, GroupFindOne]
    # ... chatMenu, timeout, identity
    hosted:
      kind: openwa
      account: ann                        # this person's session in the container, and the name of their key (`mcp-ann`); it does not move when the server is renamed
      adminKeyFile: openwa-admin.secret   # one file under <clients dir>/<tenant>/ for the whole installation (every OpenWA server names the same): the key a FIRST start seeds
credentials:
  CONN_WHATSAPP_ANN: conn-whatsapp-ann.secret
```

The tenant refuses a second OpenWA server of the same owner, two with the same `account`, one with no owner, and two that name different `adminKeyFile`s: the installation has one container, started once.

- **Settings are rendered, not copied.** `<state>/openwa.env` (0600) holds what `packages/openwa/openwa.env.example` holds, with the tenant's time zone (`locale.timezone`, else UTC) and, when the file `adminKeyFile` names exists, `API_MASTER_KEY` (32 characters or more). The key only seeds a volume that has none: on a volume carried over it is ignored.
- **The login is a named volume**, `librechat_openwa-data` (project `librechat`): each person's WhatsApp linked device, a session each. It is not in the install's data directory and is not backed up by it.
- **Carrying an existing login over** (instead of linking again): stop the old container (two clients on one linked device unlink it), then follow `docs/install.md`, "Carrying a login over". The old project's volume is `openwa_openwa-data`; the session in it is the account of one person (below).
- **Each person links their own phone from the Connections page** (LOR-782, LOR-937): Connectors, Add, WhatsApp makes the server above (the Settings service writes the entry, an empty credential file for the door and, when the installation has none, the admin key file), applies it, and then shows the QR code OpenWA draws (or, on a phone, asks for the phone number and shows the 8-character code to type into WhatsApp under Linked devices) and reads the session's state back on the row (`docs/servers/settings.md`, "Linked accounts"). It calls OpenWA on `127.0.0.1:2785` with the admin key, makes the session named after the account when OpenWA has none (never another person's: a session is found by its name), and, on the first link, mints the operator key (`mcp-<account>`, role `operator`, `allowedSessions` the session's id) and writes it to the person's own credential file, so that person's key cannot read another's chats, and renders the install. A person removes their account from the same row: the session is logged out and deleted, the key revoked, the server and its door taken out of the tenant file. "Linking the phone" below is the same by hand, for the devbox's own standalone project.
- **An existing single OpenWA server becomes one person's** (what an operator changes when an installation that hosted one OpenWA for everyone moves to per-person accounts): give the server `owner: <the person's email>` and `hosted.account: <the name of the session it uses>` (the session that is already linked, whatever it is called: `assistant` for the installation of LOR-782). The session, the operator key limited to it (name `assistant-mcp`, which is only a label) and the credential in `auth.ref` need no change: the key is still valid for that session, so nothing is linked again. Other people then add their own from Connections and get sessions and keys of their own; the first of them finds `adminKeyFile` already named.
- **`doctor`** asks the container (running, healthy: its own `/api/health/ready`). A person's WhatsApp server declares no `healthcheck`: an account its owner has not linked yet would fail a call every minute, and the row on the Connections page reads the real state from OpenWA.

Resources: whatsapp-web.js drives a real headless Chromium, about 300 to 500 MB for each linked session, inside the container's 2g ceiling: two or three people fit, more need a larger `mem_limit` (`deploy/compose/compose.yml`).

## Credentials

The assistant's key is an `operator` key with `allowedSessions` set to the one session id, minted with
the ADMIN key:

```bash
K=$(cat ~/infra/openwa/admin.key)
curl -s -X POST localhost:2785/api/auth/api-keys -H "X-API-Key: $K" -H 'Content-Type: application/json' \
  -d '{"name":"assistant-mcp","role":"operator","allowedSessions":["<session id>"]}'
```

The plaintext comes back once; write it to the `.secret` file (mode 0600), never print it. To
rotate: mint a new key, replace the file, run `assistant up --tenant <id>`
(`docker compose restart` does not re-read `env_file`), then delete the old key with
`DELETE /api/auth/api-keys/<id>`. The key must not carry `allowedIps`: there is no client IP
over MCP and OpenWA rejects such a key. `allowedChats` is unset on purpose, the assistant manages the
whole account; setting it later would narrow it to a list of chats.

## Linking the phone

Session lifecycle (create, start, logout) is deliberately not an MCP tool, so it is done with
the ADMIN key against the REST API, by hand:

```bash
K=$(cat ~/infra/openwa/admin.key)
curl -s -X POST localhost:2785/api/sessions/<id>/start -H "X-API-Key: $K"
curl -s -X POST localhost:2785/api/sessions/<id>/pairing-code -H "X-API-Key: $K" \
  -H 'Content-Type: application/json' -d '{"phoneNumber":"<digits with country code>"}'
```

The 8-character code goes into WhatsApp on the phone: Linked devices, Link a device, Link with
phone number instead. The session status moves `created` -> `initializing` -> `ready`. A
session that later reads `disconnected` or `failed` needs the same again; the assistant is told to say
so once and stop.

The QR route (`GET /api/sessions/<id>/qr`, a PNG data URL) works too, but a QR printed as
text in a terminal is not scannable (wrapped lines, inverted colours) and it rotates every
~20 seconds. What worked on 2026-09-29: a throwaway page on `127.0.0.1` that proxied the QR
PNG with the ADMIN key server-side and refreshed it every 3 seconds, exposed to the Mac with
`ssh -N -R 127.0.0.1:8899:127.0.0.1:8899 mac` and opened there in a browser. Stop both
afterwards, and never bind such a page to anything but loopback.

WhatsApp allows four linked devices. The old `personal` Chrome profile link is a separate
device and can be unlinked from the phone once this one works; nothing here depends on it.

## What the assistant can and cannot do

A keep-list on the `chat` voice (an allowlist, so a tool added by a later OpenWA release is
absent until somebody decides it belongs), 18 of the 53 tools:

- Reads, 12: `SessionFindAll`, `SessionFindOne`, `SessionGetChats`, `MessageList`,
  `MessageHistory`, `MessageGetReactions`, `ContactFindAll`, `ContactFindOne`,
  `ContactCheckNumber`, `ContactResolvePhone`, `GroupFindAll`, `GroupFindOne`.
- Writes, 6, each pausing for a click through `approval.ask` on the server
  (`MessageSend*`, `MessageReply`, `MessageForward`, `MessageReact`): text, image, document,
  reply, forward, react.
- Eager, the three doors to reading: `SessionFindAll` (every other call takes the session id),
  `SessionGetChats`, `MessageHistory`. Everything else waits behind `tool_search`.

Media comes back readable. OpenWA returns a message's media only as base64 inside the result of `MessageHistory` and `MessageList`
with `includeMedia: true`, which the model cannot read. The rendered server entry carries `inlineFiles: true` (the hosted openwa kind
only), so the head turns each such file into a file of the conversation: the owner can open it in the message, a PDF or text file is
read back to the model as extracted text, a photo is shown to it, and the base64 is replaced in the result by a note with the file's
id. At most 5 files per result, under the usual file size limit; one that cannot be taken in leaves a note saying why
(`docs/fork.md`, "A file a tool carries inline").

Not mounted, and why: block/unblock, group create/add/rename, the group invite code (a
transferable join capability, the class `gws-personal` denies for Drive sharing), mark
read/unread (the other side sees the ticks), typing and presence, labels (a WhatsApp Business
feature), webhooks and automation rules (gateway administration), and template, sticker,
location, contact-card, video and audio sends. Adding one is a line in the `keep` list plus,
for anything that sends, a pattern in the server's `approval.ask`.

## Ban risk, stated once

OpenWA is an unofficial client of a protocol WhatsApp does not license, and upstream tells
operators not to connect a primary number. This one is the owner's own, on the owner's call. What
reduces the exposure without touching the assistant: whatsapp-web.js rather than baileys, a send that
pauses for a human click, and the prompt rule that it never opens a conversation with a
number the owner has no history with (what WhatsApp's reach-out restriction punishes). OpenWA also
has an opt-in send governor (`SEND_PACING_ENABLED`, a per-day allowance and a cold-conversation
cap); it is off, because its schedule assumes a brand-new number and would refuse legitimate
replies on a long-lived one. Turn it on in `openwa.env` if a restriction ever shows up.

## Measured

Verified 2026-09-29, against the linked session (`ready`): `tools/list` under the scoped key
returns 51 tools; `SessionFindAll`, `SessionFindOne`, `SessionGetChats` (chats come most recent
first) and `MessageHistory` answer; `SessionGetChats` without `limit` returns 47 KB, which is
why the prompt tells the assistant to always pass one. The healthcheck `doctor` runs is the
`SessionFindAll` call.
