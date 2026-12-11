# Install proof: the servers an install hosts, in a clean Docker-in-Docker server, 2026-11-01 (LOR-766)

> **Superseded (LOR-769) as the proof that an install needs nothing of the box.** That is now a check that runs in CI on the trunk and on demand: `deploy/install/isolation-proof.sh`, the `isolation` job of `.github/workflows/ci.yml`, described in `docs/install.md`, "Proof". This file stays as the record of the hosted servers (two Google accounts, OpenWA, Telegram) measured on the real images, which that check does not install.

A throwaway `docker:dind` (Docker 29.9.2) with nothing on it: the product's services image built from this branch, the head's base image loaded, `mongo`, the Google Workspace
image, OpenWA and Caddy pulled by the digests `compose.yml` names. Run under `~/.cache/tmp/dind.lock`, memory off (`--features minimal`), ingress `none`, removed afterwards (container, volume, images).

1. `install.sh --version <tag> --head-image <base> --domain proof.example.test --ingress none --features minimal --yes`: exit 0. The overlay build ran `npm ci` for `deploy/overlay/mcp` and
   copied the browser guard: the head image has `/app/browser-guard` (shim, hook, HTTP client, no tests) and `/app/mcp/node_modules/@bytebase/dbhub` (starts, asks for a database configuration), and the
   head container's mounts carry nothing of the checkout. `doctor` ended with `install-server install-servers: pass (none of the 1 servers names a port or a path of the box)`.
2. Four servers added to the installed tenant: two Google accounts (8771, 8772; the second pinned with `hosted.email`), OpenWA (2785), Telegram (2786), and the credential files they name. `assistant up`
   rendered `gws-accounts.json`, `openwa.env`, `telegram.env`, `telegram/Caddyfile`, copied the two OAuth client files for `gws-accounts` alone, turned the three profiles on, and started:

```
assistant-gws-accounts   Up (healthy)      assistant-openwa          Up (healthy)
assistant-telegram-mcp   Up (healthy)      assistant-telegram-gate   Up (healthy)
```

   The guard logged `pinned gws-personal to me@example.test` (from the account's stored sign-in) and `pinned gws-work to work@example.test` (from `hosted.email`). The gate answered 401 with no bearer and with a wrong one.
   OpenWA's operator key was minted with the admin key the render seeded (`API_MASTER_KEY`), and written to the credential file `OPENWA_API_KEY` names. The head listed 87 tools on each account and 51 on OpenWA through the in-install addresses (`sync`).
3. `assistant doctor --tenant assistant --compose <product>/deploy/compose/compose.yml`, exit 0:

```
server websearch: pass (tools/call ok)
server gws-personal: pass (answers tools/list, 87 tools (a call needs the account's own sign-in, which doctor does not make))
server gws-work: pass (answers tools/list, 87 tools (...))
server openwa: pass (tools/call ok)            <- SessionFindAll with the minted operator key
server telegram: pass (tools/call ok)          <- get_me through the gate, with the bearer
unit assistant-gws-accounts / -openwa / -telegram-mcp / -telegram-gate: pass
install-server install-servers: pass (none of the 5 servers names a port or a path of the box)
```

4. The carry-over of `docs/install.md` (`up --no-start`, copy the old project's volume, `up -d`) on a volume with a marker file: the marker was in `librechat_openwa-data` and OpenWA came back healthy on it.

**Stubbed.** The Google OAuth clients and the first account's stored sign-in are invented (no Google call is made: `doctor` proves the process answers `tools/list`). The WhatsApp account has no phone linked (`SessionFindAll` answers an empty list). `telegram-mcp`'s upstream process is replaced by a 40-line stand-in image
(`ASSISTANT_TELEGRAM_IMAGE`) that answers the MCP calls doctor makes: upstream refuses to start without a logged-in Telegram session, which cannot be made offline. The real gate, compose wiring, volume, credentials, healthchecks and the `up` flow are what ran. The head's own `sync` could not list the stand-in's tools (the stand-in does not speak the head's session handshake), which is the stand-in's limit.

**Also measured on the real Google Workspace image (1.28.0, digest above), outside compose:** two accounts, one process each, both `/health` 200; `tools/list` 87 tools; a call with the other account's address is refused by the guard before any Google call, naming the sibling that holds the address.
