# Development

What a change needs before it is a pull request is in [CONTRIBUTING](../CONTRIBUTING.md); the rules of the code are in [AGENTS.md](../AGENTS.md).

## Build it

You need [Rust](https://rustup.rs), [Node.js](https://nodejs.org) 24 or later with [pnpm](https://pnpm.io), and [what Tauri asks of your system](https://tauri.app/start/prerequisites/). Then:

```sh
pnpm build
```

It installs what is missing and builds everything: the interface, the app, the server and the runner. `pnpm check` and `pnpm test` are what a pull request must pass; the tests start a Postgres in Docker and drive the gallery and the server's pages in the Chrome you have installed. `pnpm dev` opens the app.

The app signs in to the server its build names in `VERA_SERVER` (`https://…`, or `http://` to this machine); a development build also takes it from its environment. Signing in happens in the system's browser, which comes back through the app's `com.letsrebase.vera://` link; on macOS that needs the bundled app (`pnpm --filter @vera/app tauri build --debug --bundles app`). A development build can be given a program to run instead of the browser in `VERA_BROWSER`, and a session in `VERA_TOKEN` (from `dev-session` below) instead of signing in.

## A server on your machine

A server needs a Postgres, three passwords for its database roles and its own address. This starts a Postgres in Docker, prepares it and runs the server. A developer needs no mail server: `dev-session` opens an account on the server's machine.

```sh
docker run -d --name vera-dev-db -e POSTGRES_PASSWORD=dev -e POSTGRES_DB=vera -p 127.0.0.1:5432:5432 postgres:18-alpine
until docker exec vera-dev-db pg_isready -q -h 127.0.0.1 -d vera; do sleep 1; done
export VERA_GATE_PASSWORD=gate VERA_APP_PASSWORD=app VERA_KEYS_PASSWORD=keys
export VERA_DATABASE=postgres://127.0.0.1:5432/vera VERA_URL=http://localhost:8740
VERA_ADMIN_DATABASE=postgres://postgres:dev@127.0.0.1:5432/vera cargo run -p vera-server -- migrate
cargo run -p vera-server -- serve &
until curl -s -o /dev/null http://127.0.0.1:8740; do sleep 1; done
cargo run -p vera-server -- dev-session --name "Luca Ferri" --email luca@example.com
```

The last one prints a token, and is refused when `VERA_URL` names anything but this machine. A device connects to `ws://127.0.0.1:8740/live` with `Authorization: Bearer <token>`. `docker rm -f vera-dev-db` throws the database away.

The app makes agents. The server's machine can also make one:

```sh
cargo run -p vera-server -- dev-agent --email luca@example.com --name Elia
```

## Model accounts

To try it with your own accounts, stop the server above (`kill %1`) and, in the same shell:

```sh
export VERA_ACCOUNTS_SECRET="$(openssl rand -base64 32)"
pnpm --filter @vera/accounts start &          # port 8741, or VERA_ACCOUNTS_PORT
openssl rand -base64 32 > ../vera-master.keys  # outside the repository, never in it
export VERA_ACCOUNTS_URL=http://127.0.0.1:8741 VERA_MASTER_KEYS=$PWD/../vera-master.keys
cargo run -p vera-server -- serve &
export VERA_SERVER=http://127.0.0.1:8740
export VERA_TOKEN="$(cargo run -p vera-server -- dev-session --name "Luca Ferri" --email luca@example.com)"
pnpm dev                                       # the app
```

Connect them in the app, in Settings, Models and accounts. The device listens where Claude and ChatGPT send the browser back; where it cannot hear, copy the whole `localhost` address the browser ends on and paste it in the app.

## Pictures of the README

The pictures in the README are the built app with invented data. Take them again when a screen changes, and look at them before committing:

```sh
VERA_README_PICTURES="$PWD/docs/images" pnpm vitest run apps/app/src/pictures.test.ts
```

## Where things are

|Folder|What it is|
|---|---|
|`crates/protocol`|What the app, the server and the runner say to each other. The types of the interface are made from it|
|`crates/domain`|The rules of the product, with no network, no database and no clock|
|`crates/database`|Postgres: tables, roles, and the one way in|
|`crates/vault`|Sealed values: a key for each space and person, wrapped by a master key, and the tokens of runners|
|`services/accounts`|The account service: what only omp's library knows of model providers, sign-in, renewal and each one's language|
|`crates/server`|The server|
|`crates/omp`|Drives omp, the engine of every agent|
|`crates/settings`|omp's settings as the product offers them: who sees each, what wins, and the file omp reads|
|`crates/runner`|Runs a person's agents on one computer|
|`crates/device`|What the app keeps on the desktop and the phone: the encrypted copy of the conversations, the connection and what waits to leave|
|[`crates/line`](../crates/line/README.md)|`vera-line`, a device on the command line for development: not given to people|
|`packages/client`|The door between the interface and the Rust core|
|`packages/ui`|Tokens, shared components, and the words and formats of the two languages|
|`packages/conversation`|A conversation on the screen|
|`apps/app`|The app, one for desktop and phone|
|`apps/gallery`|Every component in every state: `pnpm --filter @vera/gallery dev`|
|`brand`|Vera's mark: the masters, and `node brand/render.mjs`, which draws every icon of the app, the site and the server's pages from them (it needs Chrome)|
|`site`|The public pages of vera.letsrebase.com: plain files, no build, with the privacy policy and the terms. The same command copies into it the typeface, the greeting pebble and the screens of `docs/images`|

The risky parts were tried one at a time before starting: see [the trials](../spikes/README.md).
