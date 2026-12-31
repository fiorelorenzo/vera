# Vera

An app where people and their agents work together: every job is a coding or assistant session that runs on your computer, on a server or in the cloud, and can be followed from anywhere.

It is being built, and there is nothing to install yet.

## Build it

You need [Rust](https://rustup.rs), [Node.js](https://nodejs.org) 24 or later with [pnpm](https://pnpm.io), and [what Tauri asks of your system](https://tauri.app/start/prerequisites/). Then:

```sh
pnpm build
```

It installs what is missing and builds everything: the interface, the app, the server and the runner. `pnpm check` and `pnpm test` are what a pull request must pass; the tests start a Postgres in Docker and drive the gallery in the Chrome you have installed. `pnpm dev` opens the app. Until sign-in exists, a development build connects to the server named by `VERA_SERVER` (`http://127.0.0.1:…`) as the holder of `VERA_TOKEN`.

To run a server, give a Postgres and its passwords in the environment, then open an account for yourself: there is no sign-in yet, and this command on the server's machine stands in for it.

```sh
export VERA_GATE_PASSWORD=... VERA_APP_PASSWORD=... VERA_DATABASE=postgres://127.0.0.1:5432/vera
VERA_ADMIN_DATABASE=postgres://postgres:...@127.0.0.1:5432/vera cargo run -p vera-server -- migrate
cargo run -p vera-server -- serve
cargo run -p vera-server -- dev-session --name "Luca Ferri" --email luca@example.com
```

The last one prints a token. A device connects to `ws://127.0.0.1:8740/live` with `Authorization: Bearer <token>`.

|Folder|What it is|
|---|---|
|`crates/protocol`|What the app, the server and the runner say to each other. The types of the interface are made from it|
|`crates/domain`|The rules of the product, with no network, no database and no clock|
|`crates/database`|Postgres: tables, roles, and the one way in|
|`crates/server`|The server|
|`crates/omp`|Drives omp, the engine of every agent|
|`crates/settings`|omp's settings as the product offers them: who sees each, what wins, and the file omp reads|
|`crates/runner`|Runs a person's agents on one computer|
|`crates/device`|What the app keeps on the desktop and the phone: the encrypted copy of the conversations, the connection and what waits to leave|
|`packages/client`|The door between the interface and the Rust core|
|`packages/ui`|Tokens, shared components, and the words and formats of the two languages|
|`packages/conversation`|A conversation on the screen|
|`apps/app`|The app, one for desktop and phone|
|`apps/gallery`|Every component in every state: `pnpm --filter @vera/gallery dev`|

What the product does and how it is made: [the experience](docs/experience.md) and [the architecture](docs/architecture.md).

## The trials

The risky parts were tried one at a time before starting, in `spikes/`. A trial is never imported by the product.

|Trial|Question|Answer|
|---|---|---|
|[`spikes/01-drive-omp`](spikes/01-drive-omp/README.md)|Can our program drive [omp](https://github.com/can1357/oh-my-pi) through everything a job needs, and can jobs talk to each other?|Yes, with a small extension of ours in every session|
|[`spikes/02-move-a-job`](spikes/02-move-a-job/README.md)|Can a job change computer while it works, with nothing lost and nothing done twice?|Yes, also between a Mac and a Linux server|
|[`spikes/03-assistant`](spikes/03-assistant/README.md)|Can omp be an everyday assistant, with none of its rules for coders left?|Yes, with one extension and settings of our own. Sonnet did ten requests out of ten|
|[`spikes/04-accounts`](spikes/04-accounts/README.md)|Is it cheap enough to write accounts, passkeys, invites and devices in Rust?|Yes. The server stays in Rust|
|[`spikes/05-memory`](spikes/05-memory/README.md)|Is our own Postgres enough for the memory, without a separate service?|Yes. It answered as well as Hindsight on a real memory. Things that change need a design of their own|
|[`spikes/06-slow-network`](spikes/06-slow-network/README.md)|Can the app feel immediate on a phone with a slow network that comes and goes?|Yes, in a browser of the size of a phone. A real phone is still to try|
|[`spikes/07-agent-browser`](spikes/07-agent-browser/README.md)|Which tool should an agent use to drive our browser?|A small one of ours: same work, never more expensive, and the agent never holds the connection|
|[`spikes/08-one-app`](spikes/08-one-app/README.md)|Can one interface run on desktops and phones with Tauri?|Yes, on Windows, macOS, Linux and phones: 120 pictures a second on a real Pixel. A cheap phone is still to measure|
|[`spikes/09-watch-browser`](spikes/09-watch-browser/README.md)|Can a person watch and use the agent's browser from a phone?|Yes, without a remote desktop. A touch shows its effect in 0.13 seconds on 4G, and the page scrolls as the phone's own|
|[`spikes/10-learned-sites`](spikes/10-learned-sites/README.md)|Can the agent learn the sites people use, and share it safely?|Yes, where things are hard to find: half the time, and a cheap model goes from 7 to 11 right of 12. A simple site gains nothing|
|[`spikes/11-provider-accounts`](spikes/11-provider-accounts/README.md)|Can a service of ours sign a person in to every provider omp supports, seal the credentials and give runners a token that can be taken back?|Yes, with a service of our own on omp's library: its broker and gateway cannot keep two people apart. Every kind of sign-in against stand-ins, Claude and ChatGPT with real plans|
|[`spikes/12-sealed-access`](spikes/12-sealed-access/README.md)|Can a person stay signed in with a small sealed packet for each site instead of a whole browser profile?|Yes on invented sites, except where a key cannot leave the browser: that site needs a folder. Real sites are still to try|

The first Vera, a self-hosted assistant, lives on the [`legacy`](https://github.com/letsrebase/vera/tree/legacy) branch and gets urgent fixes only. The two share the repository and its history, and no code.

Licensed under [AGPL-3.0](LICENSE). `third_party/` keeps its own licenses.
