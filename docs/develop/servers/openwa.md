# OpenWA (WhatsApp)

OpenWA gives a person's own WhatsApp account to their voices as an MCP server: one tool per verb, reads that run freely and every send behind a click. It is a user session of a linked device, not a business API, so it reads and sends as that person. Each person links their own phone; one container holds a session and an operator key for each of them.

## Where it runs

| | |
| --- | --- |
| Compose service | `openwa` (container `vera-openwa`, profile `openwa`), the pinned image of [OpenWA](https://github.com/rmyndharis/OpenWA) 0.34.0 (MIT), `ghcr.io/rmyndharis/openwa` |
| Port | `127.0.0.1:2785`, and its own `POST /mcp` is the MCP endpoint (`MCP_ENABLED=true`); the head reaches it on loopback |
| Sidecar files | `sidecars/openwa/openwa.env.example` is the shape of `<state>/openwa.env` |
| State | the named volume `vera_openwa-data` (Chromium profile and SQLite): each person's linked device. It is the account: not in the install's data directory, but carried by its backup, copied while OpenWA runs (a file written at that instant can be torn, and the person then links the device again: `docs/operate/running.md`, "Backup and restore") |
| Container | read-only root, no capability beyond what the entrypoint needs to drop privileges, `mem_limit: 2g`, no `docker.sock` |

Engine `whatsapp-web.js`: a real headless Chromium, which upstream rates as the lower ban-risk engine and the only one whose `MessageHistory` can read a chat. One session per linked account costs about 300 to 500 MB inside the 2g ceiling: two or three people fit, more need a larger `mem_limit` in `deploy/compose/compose.yml`. Upstream's `docker-proxy` sidecar and `docker.sock` mount are left out on purpose (a socket handed to the app is host-root-equivalent), and so are its Postgres, Redis and MinIO profiles: it runs on SQLite and local storage.

Going back to an older image is not a pin change: OpenWA migrates its `main.sqlite` at boot and refuses a file migrated by a newer release, and a rollback that crosses a Chrome major drops the logins. An update that moves the image copies the volume aside before the new image first starts and puts it back when the update is undone (`docs/operate/running.md`, "Updating, rolling back and the version"); `veractl rollback` across such a release is refused, and the way back is a backup taken before the update.

## What it is given, and what it never sees

The container is given the rendered `<state>/openwa.env` (the tenant's time zone, `locale.timezone` else UTC, and the admin key that seeds a fresh volume) and nothing of the installation's credentials. Each person's door is an `operator` key whose `allowedSessions` is that person's one session, so their key cannot read another person's chats. The key must carry no `allowedIps` (there is no client IP over MCP and OpenWA rejects such a key); `allowedChats` is unset because the person's voice manages the whole account. The admin key is never given to a voice or a person; only the Settings service uses it, to make sessions and keys.

## Configuration in `tenant.yaml`

A server of the tenant file says `hosted: { kind: openwa }`, and `veractl render` turns the `openwa` profile on. **WhatsApp is each person's own:** one `hosted: { kind: openwa }` server per person, with that person as its `owner`. The URL is the same for all of them, `http://127.0.0.1:2785/mcp`, and the door is a bearer, so `auth` is `header` with the credential that holds that person's operator key.

```yaml
servers:
  - name: whatsapp-ann                    # `whatsapp-<key>`, the key a slug of the email before the @
    owner: ann@example.com                # whose it is: only their chats reach it, and only they link, relink or remove it
    transport: { kind: streamable-http, url: http://127.0.0.1:2785/mcp }
    auth: { kind: header, header: Authorization, ref: CONN_WHATSAPP_ANN, scheme: Bearer }
    gateUnclassified: true                # every tool outside `readTools` (a send, a reply, a forward, a reaction, group changes) asks first
    readTools: [SessionFindAll, SessionFindOne, SessionGetChats, MessageList, MessageHistory, MessageGetReactions, ContactFindAll, ContactFindOne, ContactCheckNumber, ContactResolvePhone, GroupFindAll, GroupFindOne]
    # ... chatMenu, timeout, identity
    hosted:
      kind: openwa
      account: ann                        # this person's session in the container and the name of their key (`mcp-ann`); it does not move when the server is renamed
      adminKeyFile: openwa-admin.secret   # one file under <clients dir>/<tenant>/ for the whole installation (every OpenWA server names the same): the key a FIRST start seeds
credentials:
  CONN_WHATSAPP_ANN: conn-whatsapp-ann.secret
```

The tenant refuses a second OpenWA server of the same owner, two with the same `account`, one with no owner, and two that name different `adminKeyFile`s: the installation has one container, started once.

- **Settings are rendered, not copied.** `<state>/openwa.env` (0600) holds what `sidecars/openwa/openwa.env.example` holds, plus `API_MASTER_KEY` (32 characters or more) when the file `adminKeyFile` names exists. The key only seeds a volume that has none; on a volume carried over it is ignored.
- **Each person links their own phone from the Connections page.** Connectors, Add, WhatsApp makes the server above (the Settings service writes the entry, an empty credential file for the door and, when the installation has none, the admin key file) and applies it. The page then shows the QR code OpenWA draws (or, on a phone, asks for the phone number and shows the 8-character code to type into WhatsApp under Linked devices) and reads the session's state back on the row (`docs/develop/servers/settings.md`, "Linked accounts"). It calls OpenWA on `127.0.0.1:2785` with the admin key, makes the session named after the account when OpenWA has none (a session is found by its name, never another person's) and, on the first link, mints the operator key (`mcp-<account>`, role `operator`, `allowedSessions` the session's id), writes it to the person's own credential file and renders the install. Removing the account from the same row logs the session out and deletes it, revokes the key and takes the server and its door out of the tenant file.
- **An existing single OpenWA server becomes one person's** by giving the server `owner: <the person's email>` and `hosted.account: <the name of the session it uses>` (the session that is already linked, whatever it is called). The session, its operator key and the credential in `servers[].auth.ref` need no change, so nothing is linked again. Other people then add their own from Connections; the first of them finds `adminKeyFile` already named.

WhatsApp allows four linked devices per account.

### The admin key

The first boot of a fresh volume prints the bootstrap admin key in the container log banner (`docker logs vera-openwa`). Replace it: mint a new admin key with it, store that as the `adminKeyFile`, delete the bootstrap key (`Default Admin Key`) with `DELETE /api/auth/api-keys/<id>` and drop `API_MASTER_KEY` from the env. Filter any later log tail (`grep -v 'API Key'`) so a banner is not printed again.

### Linking by hand

The Connections page does this for a person. By hand, with the admin key in `K`:

```bash
curl -s -X POST localhost:2785/api/sessions/<id>/start -H "X-API-Key: $K"
curl -s -X POST localhost:2785/api/sessions/<id>/pairing-code -H "X-API-Key: $K" \
  -H 'Content-Type: application/json' -d '{"phoneNumber":"<digits with country code>"}'
```

The 8-character code goes into WhatsApp on the phone: Linked devices, Link a device, Link with phone number instead. The session status moves `created`, `initializing`, `ready`. A session that later reads `disconnected` or `failed` needs the same again. The QR route (`GET /api/sessions/<id>/qr`, a PNG data URL) also works, but a QR printed as text in a terminal is not scannable and it rotates about every 20 seconds.

### Rotating a person's key

Mint a new `operator` key with `allowedSessions` set to the session id (`POST /api/auth/api-keys` with the admin key), replace the credential file, run `veractl up --tenant <id>` (`docker compose restart` does not re-read `env_file`), then `DELETE /api/auth/api-keys/<old id>`. The plaintext comes back once; never print it.

## What Vera can and cannot do

A voice mounts the server with a `keep` list (an allowlist, so a tool added by a later OpenWA release is absent until somebody decides it belongs). The standard list is 18 tools:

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
only), so the head turns each such file into a file of the conversation: the person can open it in the message, a PDF or text file is
read back to the model as extracted text, a photo is shown to it, and the base64 is replaced in the result by a note with the file's
id. At most 5 files per result, under the usual file size limit; one that cannot be taken in leaves a note saying why
(`docs/develop/head/tool-files.md`, "A file a tool carries inline").

Not mounted, and why: block/unblock, group create/add/rename, the group invite code (a
transferable join capability), mark
read/unread (the other side sees the ticks), typing and presence, labels (a WhatsApp Business
feature), webhooks and automation rules (gateway administration), and template, sticker,
location, contact-card, video and audio sends. Adding one is a line in the `keep` list plus,
for anything that sends, a pattern in the server's `approval.ask`.

## Ban risk

OpenWA is an unofficial client of a protocol WhatsApp does not license, and upstream tells operators not to connect a primary number. What reduces the exposure: whatsapp-web.js rather than baileys, a send that pauses for a human click, and a prompt rule that a voice never opens a conversation with a number the person has no history with (what WhatsApp's reach-out restriction punishes). OpenWA also has an opt-in send governor (`SEND_PACING_ENABLED`, a per-day allowance and a cold-conversation cap). It is off, because its schedule assumes a brand-new number and would refuse legitimate replies on a long-lived one; turn it on in `openwa.env` if a restriction ever shows up.

## Checking it

`veractl doctor` shows `service vera-openwa` (running, healthy by OpenWA's own `/api/health/ready`). A person's WhatsApp server declares no `healthcheck`: an account its owner has not linked yet would fail a call every minute, so `doctor` reports it `skipped` and the row on the Connections page reads the real state from OpenWA. The tool the page uses is `SessionFindAll`. <!-- external -->

## Limits

`SessionGetChats` without `limit` returns about 47 KB, so the prompt tells a voice to always pass one. Sessions share the container's 2 GiB. Session lifecycle (create, start, logout) is not an MCP tool; it is the Settings service's and the admin key's.
